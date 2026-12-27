import { isGoogleEntityId, validateCurrency, validateDateRange, validateAdults } from './proxyConfig.js';

const CURRENCY_SYMBOLS = new Map([
    ['$', 'USD'],
    ['US$', 'USD'],
    ['€', 'EUR'],
    ['£', 'GBP'],
    ['₹', 'INR'],
    ['¥', 'JPY'],
    ['CA$', 'CAD'],
    ['C$', 'CAD'],
    ['A$', 'AUD'],
    ['AU$', 'AUD'],
    ['CHF', 'CHF'],
]);

const MONTH_MAP = new Map([
    ['jan', 1], ['january', 1],
    ['feb', 2], ['february', 2],
    ['mar', 3], ['march', 3],
    ['apr', 4], ['april', 4],
    ['may', 5],
    ['jun', 6], ['june', 6],
    ['jul', 7], ['july', 7],
    ['aug', 8], ['august', 8],
    ['sep', 9], ['sept', 9], ['september', 9],
    ['oct', 10], ['october', 10],
    ['nov', 11], ['november', 11],
    ['dec', 12], ['december', 12],
]);

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ENTITY_ID_IN_URL_RE = /\/travel\/hotels\/entity\/(Ch[A-Za-z0-9_-]{4,})/;
const ENTITY_ID_RE = /^Ch[A-Za-z0-9_-]{4,}$/;
const NON_OTA_URL_HOST_RE = /(^|\.)(gstatic\.com|googleusercontent\.com|ggpht\.com|schema\.org|w3\.org)$/i;

/**
 * Strips HTML tags, script/style blocks, and collapses whitespace for block detection.
 *
 * @param {string} html
 * @returns {string}
 */
function stripHtmlToVisibleText(html) {
    if (typeof html !== 'string' || html.length === 0) {
        return '';
    }
    return html
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Detects Google Sorry/CAPTCHA pages, consent walls, HTTP 429/403 blocks,
 * and empty or unhydrated SPA shells.
 *
 * @param {{ html?: string, text?: string, url?: string, status?: number }} [pageState]
 * @returns {{ blocked: boolean, reason: string | null }}
 */
export function detectPageBlock({ html = '', text = '', url = '', status = 200 } = {}) {
    const safeHtml = typeof html === 'string' ? html : '';
    const safeText = typeof text === 'string' ? text : '';
    const safeUrl = typeof url === 'string' ? url : '';
    const numericStatus = typeof status === 'number' && Number.isFinite(status) ? status : 200;

    if (numericStatus === 429) {
        return { blocked: true, reason: 'http_429_rate_limited' };
    }
    if (numericStatus === 403) {
        return { blocked: true, reason: 'http_403_forbidden' };
    }
    if (numericStatus === 401 || numericStatus === 407) {
        return { blocked: true, reason: `http_${numericStatus}_auth_blocked` };
    }
    if (numericStatus >= 500) {
        return { blocked: true, reason: `http_${numericStatus}_server_error` };
    }

    if (/sorry\.google\.|ipv[46]\.google\.com\/sorry|\/sorry\/index/i.test(safeUrl)) {
        return { blocked: true, reason: 'google_sorry_url' };
    }
    if (/^https?:\/\/consent\.google\./i.test(safeUrl)) {
        return { blocked: true, reason: 'google_consent_wall_url' };
    }

    const visibleFromHtml = stripHtmlToVisibleText(safeHtml);
    const effectiveText = safeText.trim() || visibleFromHtml;
    const combined = `${safeHtml}\n${safeText}`;

    if (
        /unusual traffic from your computer network|our systems have detected unusual traffic|please show you(?:'|’)?re not a robot|verify you are human/i.test(combined)
    ) {
        return { blocked: true, reason: 'google_unusual_traffic_captcha' };
    }

    if (
        /id=["']captcha-form["']|action=["'][^"']*\/sorry\/index|class=["'][^"']*g-recaptcha|recaptcha\/api\.js/i.test(safeHtml)
    ) {
        return { blocked: true, reason: 'google_captcha_challenge' };
    }

    if (
        /before you continue to google/i.test(combined)
        || /action=["']https?:\/\/consent\.google\.com\/save/i.test(safeHtml)
    ) {
        return { blocked: true, reason: 'google_consent_wall' };
    }

    if (safeHtml.trim() === '' && safeText.trim() === '') {
        return { blocked: true, reason: 'empty_response' };
    }

    if (safeHtml.trim() !== '') {
        const hasShellMarkers = /<script\b|<c-wiz\b|id=["'](?:yDmH0d|app|root)["']|enable javascript|loading\.{0,3}$/i.test(safeHtml);
        if (effectiveText.length === 0) {
            return { blocked: true, reason: 'unhydrated_empty_shell' };
        }
        if (hasShellMarkers && effectiveText.length < 40 && !/\$\s*\d|\d+\s*(?:USD|EUR|GBP|INR|JPY)/i.test(effectiveText)) {
            return { blocked: true, reason: 'unhydrated_shell' };
        }
    } else if (/^(?:loading\.{0,3}|please wait\.{0,3}|.*enable javascript.*)$/i.test(safeText.trim())) {
        return { blocked: true, reason: 'unhydrated_shell' };
    }

    return { blocked: false, reason: null };
}

/**
 * Parses a numeric price and currency from a raw scalar or money string.
 *
 * @param {unknown} raw
 * @param {string | null} [fallbackCurrency=null]
 * @returns {{ amount: number, currency: string | null } | null}
 */
export function parsePriceValue(raw, fallbackCurrency = null) {
    const normalizedFallback = normalizeCurrencyOptional(fallbackCurrency);

    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw < 0) {
            return null;
        }
        return { amount: raw, currency: normalizedFallback };
    }

    if (typeof raw !== 'string') {
        return null;
    }

    const trimmed = raw.trim();
    if (!trimmed) {
        return null;
    }

    let detectedCurrency = normalizedFallback;
    for (const [symbol, code] of CURRENCY_SYMBOLS.entries()) {
        if (trimmed.includes(symbol)) {
            detectedCurrency = code;
            break;
        }
    }
    const isoMatch = /\b([A-Z]{3})\b/.exec(trimmed);
    if (isoMatch) {
        detectedCurrency = isoMatch[1];
    }

    const numTokenMatch = /(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(Cr|L|K)?\b/i.exec(trimmed);
    if (!numTokenMatch) {
        return null;
    }

    let numStr = numTokenMatch[1].replace(/\s+/g, '');
    if (numStr.includes(',') && numStr.includes('.')) {
        if (numStr.lastIndexOf(',') > numStr.lastIndexOf('.')) {
            numStr = numStr.replace(/\./g, '').replace(',', '.');
        } else {
            numStr = numStr.replace(/,/g, '');
        }
    } else if (numStr.includes(',')) {
        if (/,\d{1,2}$/.test(numStr) && !/,\d{3}$/.test(numStr)) {
            numStr = numStr.replace(',', '.');
        } else {
            numStr = numStr.replace(/,/g, '');
        }
    }

    let amount = Number(numStr);
    if (!Number.isFinite(amount) || amount < 0) {
        return null;
    }

    const suffix = numTokenMatch[2]?.toLowerCase();
    if (suffix === 'cr') {
        amount = Math.round(amount * 10_000_000);
    } else if (suffix === 'l') {
        amount = Math.round(amount * 100_000);
    } else if (suffix === 'k') {
        amount = Math.round(amount * 1_000);
    }

    return { amount, currency: detectedCurrency };
}

/**
 * @param {unknown} val
 * @returns {string | null}
 */
function normalizeCurrencyOptional(val) {
    if (typeof val !== 'string' || val.trim() === '') {
        return null;
    }
    try {
        return validateCurrency(val);
    } catch {
        return null;
    }
}

/**
 * Checks whether a string looks explicitly formatted as currency/price.
 *
 * @param {string} str
 * @returns {boolean}
 */
function hasExplicitCurrencyToken(str) {
    if (typeof str !== 'string') {
        return false;
    }
    const trimmed = str.trim();
    if (trimmed.length > 40) {
        return false;
    }
    return /(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥]|\b(?:USD|EUR|GBP|INR|JPY|CHF|CAD|AUD)\b)\s*\d|\d\s*(?:[$€£₹¥]|\b(?:USD|EUR|GBP|INR|JPY|CHF|CAD|AUD)\b)/i.test(trimmed);
}

/**
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
function normalizeOtaUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        return null;
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return null;
    }
    if (
        trimmed.startsWith('/travel/clk')
        || trimmed.startsWith('/travel/lodging/clk')
        || trimmed.startsWith('/aclk')
    ) {
        return `https://www.google.com${trimmed}`;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        if (NON_OTA_URL_HOST_RE.test(parsed.hostname)) {
            return null;
        }
        if (parsed.hostname.endsWith('google.com') && parsed.pathname.startsWith('/travel/hotels')) {
            return null;
        }
        return parsed.toString();
    } catch {
        return null;
    }
}

/**
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
function normalizeHotelUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
        return null;
    }
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith('/')) {
        return `https://www.google.com${trimmed}`;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return parsed.toString();
        }
        return null;
    } catch {
        return null;
    }
}

const NON_PROVIDER_PATTERNS = [
    /\b\d+\s+(?:king|queen|double|twin|full|single|sofa|bunk)\s+beds?\b/i,
    /^(?:king|queen|double|twin|full|single)\s+beds?$/i,
    /^(?:(?:standard|deluxe|classic|superior|executive|luxury|accessible|junior|presidential|compact|economy|comfort|family|studio|business)\s+){0,2}(?:king|queen|double|twin|single|studio|guest|deluxe|standard)?\s*(?:room|suite|bed|beds|villa|apartment|loft)s?(?:\s*[-–—,(].*)?$/i,
    /^(?:free cancellation|breakfast included|non-?refundable|refundable|pay at property|pay later|no prepayment|no credit card|visit site|get price|book now|view prices?|more options|official site|official website|total per night|nightly price.*|stay total.*)$/i,
    /^[\d\s.,$€£₹¥+-]+$/,
];

/**
 * Checks whether a candidate provider label represents a real booking provider (OTA or official hotel)
 * rather than a room type (e.g. "1 queen bed", "2 double beds"), amenity, or UI action label.
 *
 * @param {unknown} provider
 * @returns {boolean}
 */
export function isValidBookingProvider(provider) {
    if (typeof provider !== 'string') {
        return false;
    }
    const trimmed = provider.trim();
    if (trimmed.length < 2) {
        return false;
    }
    return !NON_PROVIDER_PATTERNS.some((re) => re.test(trimmed));
}

/**
 * Checks whether a heading looks like a search-results count header (e.g. "New York · 14,323 results").
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isResultsListHeading(text) {
    if (typeof text !== 'string') {
        return false;
    }
    const trimmed = text.trim();
    return /\b\d[\d,]*\s+results?\b/i.test(trimmed)
        || /^(?:Where to stay|Search for accommodations)\b/i.test(trimmed);
}

/**
 * Adds a whole number of days to an ISO YYYY-MM-DD string in UTC.
 *
 * @param {string} isoDate
 * @param {number} days
 * @returns {string | null}
 */
function addDaysIso(isoDate, days) {
    if (!ISO_DATE_RE.test(isoDate) || !Number.isInteger(days) || days < 1 || days > 365) {
        return null;
    }
    const [y, m, d] = isoDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days));
    if (Number.isNaN(dt.getTime())) {
        return null;
    }
    return dt.toISOString().slice(0, 10);
}

/**
 * Validates and formats year/month/day integers as canonical YYYY-MM-DD.
 *
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {string | null}
 */
function toValidIsoDate(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
        return null;
    }
    if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
        return null;
    }
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
        return null;
    }
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Parses a date parameter string according to explicit param semantics.
 *
 * @param {string} value
 * @param {'auto' | 'mdy' | 'dmy'} [slashOrder='auto']
 * @returns {string | null}
 */
function parseUrlDateParam(value, slashOrder = 'auto') {
    if (typeof value !== 'string') {
        return null;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return null;
    }

    const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (isoMatch) {
        return toValidIsoDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    }

    const ymdCompact = /^(20\d{2})(\d{2})(\d{2})$/.exec(trimmed);
    if (ymdCompact) {
        return toValidIsoDate(Number(ymdCompact[1]), Number(ymdCompact[2]), Number(ymdCompact[3]));
    }

    const mdyCompact = /^(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(20\d{2})$/.exec(trimmed);
    if (mdyCompact) {
        if (slashOrder === 'dmy') {
            return toValidIsoDate(Number(mdyCompact[3]), Number(mdyCompact[2]), Number(mdyCompact[1]));
        }
        return toValidIsoDate(Number(mdyCompact[3]), Number(mdyCompact[1]), Number(mdyCompact[2]));
    }

    const dmyCompact = /^([0-2]\d|3[01])(0[1-9]|1[0-2])(20\d{2})$/.exec(trimmed);
    if (dmyCompact && slashOrder === 'dmy') {
        return toValidIsoDate(Number(dmyCompact[3]), Number(dmyCompact[2]), Number(dmyCompact[1]));
    }

    // Dashed dates are read only when the caller knows the order is DD-MM-YYYY
    const slashMatch = (slashOrder === 'dmy' ? /^(\d{1,2})[/-](\d{1,2})[/-](20\d{2})$/ : /^(\d{1,2})\/(\d{1,2})\/(20\d{2})$/).exec(trimmed);
    if (slashMatch) {
        const a = Number(slashMatch[1]);
        const b = Number(slashMatch[2]);
        const year = Number(slashMatch[3]);
        if (slashOrder === 'dmy') {
            return toValidIsoDate(year, b, a);
        }
        return toValidIsoDate(year, a, b);
    }

    return null;
}

/**
 * Computes stay length in nights (>= 1) from ISO check-in and check-out dates.
 *
 * @param {string | undefined} checkInDate
 * @param {string | undefined} checkOutDate
 * @returns {number}
 */
export function computeStayNights(checkInDate, checkOutDate) {
    if (typeof checkInDate !== 'string' || typeof checkOutDate !== 'string') {
        return 1;
    }
    if (!ISO_DATE_RE.test(checkInDate.trim()) || !ISO_DATE_RE.test(checkOutDate.trim())) {
        return 1;
    }
    const startMs = Date.parse(`${checkInDate.trim()}T00:00:00Z`);
    const endMs = Date.parse(`${checkOutDate.trim()}T00:00:00Z`);
    const diff = Math.round((endMs - startMs) / 86400000);
    return Number.isInteger(diff) && diff >= 1 ? diff : 1;
}

/**
 * Unwraps nested redirect parameters (`pcurl`, `turl`, `destinationURL`, `adurl`, `url`, `u`)
 * from a Google `/travel/lodging/clk` outbound link, ordered deepest-first.
 *
 * @param {string} rawUrl
 * @returns {string[]}
 */
function unwrapRedirectUrls(rawUrl) {
    let currentUrlStr = rawUrl.trim();
    const visitedUrls = [currentUrlStr];

    for (let depth = 0; depth < 5; depth += 1) {
        try {
            const parsed = new URL(currentUrlStr, 'https://www.google.com');
            const wrapped = parsed.searchParams.get('pcurl')
                ?? parsed.searchParams.get('turl')
                ?? parsed.searchParams.get('destinationURL')
                ?? parsed.searchParams.get('adurl')
                ?? parsed.searchParams.get('url')
                ?? parsed.searchParams.get('u');
            if (!wrapped || !/^https?:\/\//i.test(wrapped) || visitedUrls.includes(wrapped)) {
                break;
            }
            currentUrlStr = wrapped;
            visitedUrls.unshift(currentUrlStr);
        } catch {
            break;
        }
    }

    return visitedUrls;
}

/**
 * Extracts check-in and check-out ISO dates from a Google Hotels `/travel/lodging/clk` URL
 * (by recursively unwrapping `pcurl`, `turl`, `destinationURL`, `adurl`, `url`, `u`).
 *
 * @param {unknown} otaUrl
 * @returns {{ checkInDate: string | null, checkOutDate: string | null }}
 */
export function extractDatesFromOtaUrl(otaUrl) {
    if (typeof otaUrl !== 'string' || otaUrl.trim() === '') {
        return { checkInDate: null, checkOutDate: null };
    }

    const visitedUrls = unwrapRedirectUrls(otaUrl);

    for (const candidateStr of visitedUrls) {
        let parsed;
        try {
            parsed = new URL(candidateStr, 'https://www.google.com');
        } catch {
            continue;
        }
        const sp = parsed.searchParams;

        let checkInDate = null;
        let checkOutDate = null;

        const dmyHost = parsed.hostname === 'besthoteldealsglobal.com' || parsed.hostname.endsWith('.besthoteldealsglobal.com')
            ? 'dmy'
            : undefined;

        for (const key of ['check_in', 'checkIn', 'checkin', 'check-in', 'checkin-date', 'checkin_at', 'checkInDate', 'startDate', 'arrivee', 'from', 'ci', 'CI', 'begin', 'arrival']) {
            const val = sp.get(key);
            const dt = val ? parseUrlDateParam(val, dmyHost) : null;
            if (dt) {
                checkInDate = dt;
                break;
            }
        }
        if (!checkInDate && sp.get('datein')) {
            checkInDate = parseUrlDateParam(sp.get('datein'), 'mdy');
        }
        if (!checkInDate && sp.get('fecha_entrada')) {
            checkInDate = parseUrlDateParam(sp.get('fecha_entrada'), 'dmy');
        }
        // ixigo: checkinDate=10022027 (DDMMYYYY)
        if (!checkInDate && sp.get('checkinDate')) {
            checkInDate = parseUrlDateParam(sp.get('checkinDate'), 'dmy');
        }

        for (const key of ['check_out', 'checkOut', 'checkout', 'check-out', 'checkout-date', 'checkout_at', 'checkOutDate', 'endDate', 'depart', 'to', 'co', 'CO', 'end']) {
            const val = sp.get(key);
            const dt = val ? parseUrlDateParam(val, dmyHost) : null;
            if (dt) {
                checkOutDate = dt;
                break;
            }
        }
        if (!checkOutDate && sp.get('dateout')) {
            checkOutDate = parseUrlDateParam(sp.get('dateout'), 'mdy');
        }
        if (!checkOutDate && sp.get('fecha_salida')) {
            checkOutDate = parseUrlDateParam(sp.get('fecha_salida'), 'dmy');
        }
        if (!checkOutDate && sp.get('checkoutDate')) {
            checkOutDate = parseUrlDateParam(sp.get('checkoutDate'), 'dmy');
        }

        // Traveloka spec=10-02-2027.14-02-2027.4.1...
        if (!checkInDate && sp.get('spec')) {
            const specMatch = /^(\d{2})-(\d{2})-(20\d{2})\.(\d{2})-(\d{2})-(20\d{2})/.exec(sp.get('spec'));
            if (specMatch) {
                checkInDate = toValidIsoDate(Number(specMatch[3]), Number(specMatch[2]), Number(specMatch[1]));
                checkOutDate = toValidIsoDate(Number(specMatch[6]), Number(specMatch[5]), Number(specMatch[4]));
            }
        }

        // Split Year/Month/Day params (Agoda CkInYear, müv checkinYear, Closest Hotel checkInYear, Accor/Koddi dayIn/monthIn/yearIn/nightNb)
        if (!checkInDate && sp.get('CkInYear') && sp.get('CkInMonth') && sp.get('CkInDay')) {
            checkInDate = toValidIsoDate(Number(sp.get('CkInYear')), Number(sp.get('CkInMonth')), Number(sp.get('CkInDay')));
        }
        if (!checkOutDate && sp.get('CkOutYear') && sp.get('CkOutMonth') && sp.get('CkOutDay')) {
            checkOutDate = toValidIsoDate(Number(sp.get('CkOutYear')), Number(sp.get('CkOutMonth')), Number(sp.get('CkOutDay')));
        }
        if (!checkInDate && sp.get('checkinYear') && sp.get('checkinMonth') && sp.get('checkinDay')) {
            checkInDate = toValidIsoDate(Number(sp.get('checkinYear')), Number(sp.get('checkinMonth')), Number(sp.get('checkinDay')));
        }
        if (!checkOutDate && sp.get('checkoutYear') && sp.get('checkoutMonth') && sp.get('checkoutDay')) {
            checkOutDate = toValidIsoDate(Number(sp.get('checkoutYear')), Number(sp.get('checkoutMonth')), Number(sp.get('checkoutDay')));
        }
        if (!checkInDate && sp.get('checkInYear') && sp.get('checkInMonth') && sp.get('checkInDay')) {
            checkInDate = toValidIsoDate(Number(sp.get('checkInYear')), Number(sp.get('checkInMonth')), Number(sp.get('checkInDay')));
        }
        if (!checkOutDate && sp.get('checkOutYear') && sp.get('checkOutMonth') && sp.get('checkOutDay')) {
            checkOutDate = toValidIsoDate(Number(sp.get('checkOutYear')), Number(sp.get('checkOutMonth')), Number(sp.get('checkOutDay')));
        }
        if (!checkInDate && sp.get('checkin_year') && sp.get('checkin_month') && sp.get('checkin_day')) {
            checkInDate = toValidIsoDate(Number(sp.get('checkin_year')), Number(sp.get('checkin_month')), Number(sp.get('checkin_day')));
        }
        if (!checkOutDate && sp.get('checkout_year') && sp.get('checkout_month') && sp.get('checkout_day')) {
            checkOutDate = toValidIsoDate(Number(sp.get('checkout_year')), Number(sp.get('checkout_month')), Number(sp.get('checkout_day')));
        }
        if (!checkInDate && sp.get('yearIn') && sp.get('monthIn') && sp.get('dayIn')) {
            checkInDate = toValidIsoDate(Number(sp.get('yearIn')), Number(sp.get('monthIn')), Number(sp.get('dayIn')));
        }

        // Path date pairs (Wego /2026-12-31/2027-01-01, Catchit _1002202714022027_)
        if (!checkInDate) {
            const pathPair = /\/(20\d{2}-\d{2}-\d{2})\/(20\d{2}-\d{2}-\d{2})(?:\/|\?|$)/.exec(parsed.pathname);
            if (pathPair) {
                checkInDate = parseUrlDateParam(pathPair[1]);
                checkOutDate = checkOutDate ?? parseUrlDateParam(pathPair[2]);
            } else {
                const pathSingle = /\/(20\d{2}-\d{2}-\d{2})\/(\d{1,3})(?:\/|\?|$)/.exec(parsed.pathname);
                if (pathSingle) {
                    checkInDate = parseUrlDateParam(pathSingle[1]);
                    if (checkInDate && !checkOutDate) {
                        checkOutDate = addDaysIso(checkInDate, Number(pathSingle[2]));
                    }
                } else {
                    const catchitMatch = /_(\d{2})(\d{2})(20\d{2})(\d{2})(\d{2})(20\d{2})_/.exec(parsed.pathname);
                    if (catchitMatch) {
                        checkInDate = toValidIsoDate(Number(catchitMatch[3]), Number(catchitMatch[2]), Number(catchitMatch[1]));
                        checkOutDate = checkOutDate ?? toValidIsoDate(Number(catchitMatch[6]), Number(catchitMatch[5]), Number(catchitMatch[4]));
                    }
                }
            }
        }

        // Fallback checkOut computation from nights/duration/los/nightNb when checkIn is known
        if (checkInDate && !checkOutDate) {
            for (const durKey of ['nights', 'los', 'duration', 'length_of_stay', 'nightNb']) {
                const rawDur = sp.get(durKey);
                if (rawDur && /^\d+$/.test(rawDur)) {
                    const computed = addDaysIso(checkInDate, Number(rawDur));
                    if (computed) {
                        checkOutDate = computed;
                        break;
                    }
                }
            }
        }

        if (checkInDate || checkOutDate) {
            return { checkInDate, checkOutDate };
        }
    }

    return { checkInDate: null, checkOutDate: null };
}

/**
 * Extracts embedded stay total, tax, fees, before-tax total, and currency from partner `pcurl`/`turl` URLs.
 * Only parses partners carrying an explicit currency code so cross-currency false comparisons never happen.
 *
 * @param {unknown} otaUrl
 * @returns {{ totalWithTax: number | null, tax: number | null, fees: number | null, beforeTax: number | null, currency: string | null }}
 */
export function extractPriceAndTaxFromOtaUrl(otaUrl) {
    if (typeof otaUrl !== 'string' || otaUrl.trim() === '') {
        return { totalWithTax: null, tax: null, fees: null, beforeTax: null, currency: null };
    }

    const parseFiniteNum = (raw) => {
        if (raw === null || raw === undefined || String(raw).trim() === '') {
            return null;
        }
        const n = Number(String(raw).replace(/,/g, ''));
        return Number.isFinite(n) && n >= 0 ? n : null;
    };

    const visitedUrls = unwrapRedirectUrls(otaUrl);

    for (const candidateStr of visitedUrls) {
        let parsed;
        try {
            parsed = new URL(candidateStr, 'https://www.google.com');
        } catch {
            continue;
        }
        const sp = parsed.searchParams;

        // Check Wego base64 wego_price="USD:959.17:..."
        const wegoRaw = sp.get('wego_price');
        if (wegoRaw) {
            try {
                const decodedWego = Buffer.from(wegoRaw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
                const wMatch = /^([A-Z]{3}):(\d+(?:\.\d+)?):/.exec(decodedWego);
                if (wMatch) {
                    const total = parseFiniteNum(wMatch[2]);
                    if (total !== null) {
                        return { totalWithTax: total, tax: null, fees: null, beforeTax: null, currency: wMatch[1] };
                    }
                }
            } catch {
                // ignore
            }
        }

        // Determine explicit currency in this partner URL (critical to avoid cross-currency mismatches)
        let currency = null;
        for (const currKey of [
            'display_currency', 'selected_currency', 'currency', 'Currency', 'mpg', 'curr',
            'click_currency', 'quoted_currency', 'currencyCode', 'moneda', 'USER-CURRENCY',
            'hpa_u_currency', 'user_currency', 'wego_currency',
        ]) {
            const c = normalizeCurrencyOptional(sp.get(currKey));
            if (c) {
                currency = c;
                break;
            }
        }
        if (!currency) {
            continue;
        }

        let totalWithTax = null;
        for (const totalKey of [
            'display_all_inclusive_price',
            'ext_price_total',
            'mpf',
            'br',
            'PriceTotal',
            'disp_total',
            'total',
            'pdtotal',
            'priceDisplayedTotal',
            'hpa_d_total',
            'click_price_total',
            'quoted_price',
            'ad-total',
            'refp',
            'preferredRate',
            'price',
        ]) {
            const val = parseFiniteNum(sp.get(totalKey));
            if (val !== null && val > 0) {
                totalWithTax = val;
                break;
            }
        }

        if (totalWithTax === null) {
            continue;
        }

        let tax = null;
        for (const taxKey of [
            'ext_price_tax',
            'mpj',
            'tf',
            'PriceTax',
            'disp_tax',
            'tax',
            'pdtax',
            'priceDisplayedTax',
            'hpa_d_tax',
            'price_tax',
        ]) {
            const val = parseFiniteNum(sp.get(taxKey));
            if (val !== null) {
                tax = val;
                break;
            }
        }

        let fees = 0;
        for (const feeKey of ['mpr', 'PriceFee', 'fees', 'price_fees']) {
            const val = parseFiniteNum(sp.get(feeKey));
            if (val !== null) {
                fees = val;
                break;
            }
        }

        // Compute beforeTax only when partner broke out a positive tax/fee figure.
        // Note: on Bluepillow (`fees === tax` sometimes duplicates the same tax+fee bundle), avoid double subtracting!
        let beforeTax = null;
        if (tax !== null && tax > 0) {
            const effectiveFees = (fees > 0 && Math.abs(fees - tax) < 0.02) ? 0 : fees;
            const rawBefore = totalWithTax - tax - effectiveFees;
            if (rawBefore > 0 && rawBefore < totalWithTax) {
                beforeTax = Math.round(rawBefore);
            }
        }

        return { totalWithTax, tax, fees, beforeTax, currency };
    }

    return { totalWithTax: null, tax: null, fees: null, beforeTax: null, currency: null };
}

/**
 * Verifies that displayed stay totals match prices embedded in partner `otaUrl` links (same currency).
 *
 * @param {Array<{ provider?: string, totalStayWithTax?: number | null, pricePerNight?: number | null, currency?: string | null, otaUrl?: string | null }>} otaRates
 * @param {{ nights?: number }} [options]
 */
export function verifyRateLinkPrices(otaRates, options = {}) {
    const nights = Number.isInteger(options.nights) && options.nights >= 1 ? options.nights : 1;
    const list = Array.isArray(otaRates) ? otaRates : [];

    let checkedCount = 0;
    let matchedCount = 0;
    const mismatchedLinks = [];

    for (const rate of list) {
        if (!rate || !rate.otaUrl) {
            continue;
        }
        const displayedTotal = rate.totalStayWithTax ?? (rate.pricePerNight !== null && rate.pricePerNight !== undefined
            ? Math.round(rate.pricePerNight * nights)
            : null);
        if (typeof displayedTotal !== 'number' || !Number.isFinite(displayedTotal) || displayedTotal <= 0) {
            continue;
        }

        const linkInfo = extractPriceAndTaxFromOtaUrl(rate.otaUrl);
        if (linkInfo.totalWithTax === null) {
            continue;
        }
        if (rate.currency && linkInfo.currency && rate.currency !== linkInfo.currency) {
            continue;
        }

        checkedCount += 1;
        const tolerance = Math.max(2, Math.round(displayedTotal * 0.02));
        if (Math.abs(displayedTotal - linkInfo.totalWithTax) <= tolerance) {
            matchedCount += 1;
        } else {
            mismatchedLinks.push({
                provider: rate.provider ?? 'unknown',
                displayedTotal,
                linkPrice: linkInfo.totalWithTax,
                currency: rate.currency ?? linkInfo.currency ?? null,
            });
        }
    }

    if (mismatchedLinks.length > 0) {
        return {
            verified: false,
            reason: 'rate_link_price_mismatch',
            checkedCount,
            matchedCount,
            mismatchedCount: mismatchedLinks.length,
            mismatchedLinks,
        };
    }

    return {
        verified: true,
        reason: null,
        checkedCount,
        matchedCount,
        mismatchedCount: 0,
        mismatchedLinks: [],
    };
}

/**
 * Verifies each OTA rate row individually against embedded partner link dates and prices.
 * Any individual provider row failing date or price verification is dropped and returned in
 * `droppedRates` so the hotel only fails if zero verified rows remain (or zero dated rows when required).
 *
 * @param {Array<Record<string, any>>} otaRates
 * @param {{
 *   checkInDate?: string,
 *   checkOutDate?: string,
 *   nights?: number,
 *   requireRateLinkDates?: boolean,
 * }} [options]
 */
export function filterVerifiedOtaRates(otaRates, options = {}) {
    const {
        checkInDate,
        checkOutDate,
        nights = 1,
        requireRateLinkDates = false,
    } = options;
    const stayNights = Number.isInteger(nights) && nights >= 1 ? nights : 1;
    const list = Array.isArray(otaRates) ? otaRates : [];

    const verifiedRates = [];
    const droppedRates = [];
    let dateCheckedCount = 0;
    let priceCheckedCount = 0;

    for (const rate of list) {
        if (!rate || typeof rate !== 'object') {
            continue;
        }

        // 1. Per-row date verification
        let dateChecked = false;
        if (rate.otaUrl) {
            const extractedDates = extractDatesFromOtaUrl(rate.otaUrl);
            if (extractedDates.checkInDate || extractedDates.checkOutDate) {
                const inOk = !checkInDate || extractedDates.checkInDate === checkInDate;
                const outOk = !checkOutDate || !extractedDates.checkOutDate || extractedDates.checkOutDate === checkOutDate;
                if (!inOk || !outOk) {
                    droppedRates.push({
                        provider: rate.provider ?? 'unknown',
                        reason: 'rate_link_date_mismatch',
                        expectedCheckIn: checkInDate ?? null,
                        expectedCheckOut: checkOutDate ?? null,
                        decodedCheckIn: extractedDates.checkInDate ?? null,
                        decodedCheckOut: extractedDates.checkOutDate ?? null,
                    });
                    continue;
                }
                dateChecked = true;
            }
        }

        // 2. Per-row price verification
        let priceChecked = false;
        if (rate.otaUrl) {
            const displayedTotal = rate.totalStayWithTax ?? (rate.pricePerNight !== null && rate.pricePerNight !== undefined
                ? Math.round(rate.pricePerNight * stayNights)
                : null);
            if (typeof displayedTotal === 'number' && Number.isFinite(displayedTotal) && displayedTotal > 0) {
                const linkPrice = extractPriceAndTaxFromOtaUrl(rate.otaUrl);
                if (linkPrice.totalWithTax !== null && (!rate.currency || !linkPrice.currency || rate.currency === linkPrice.currency)) {
                    const tolerance = Math.max(2, Math.round(displayedTotal * 0.02));
                    if (Math.abs(displayedTotal - linkPrice.totalWithTax) > tolerance) {
                        droppedRates.push({
                            provider: rate.provider ?? 'unknown',
                            reason: 'rate_link_price_mismatch',
                            expectedPrice: displayedTotal,
                            decodedPrice: linkPrice.totalWithTax,
                            currency: rate.currency ?? linkPrice.currency ?? null,
                        });
                        continue;
                    }
                    priceChecked = true;
                }
            }
        }

        if (dateChecked) {
            dateCheckedCount += 1;
        }
        if (priceChecked) {
            priceCheckedCount += 1;
        }
        verifiedRates.push({
            ...rate,
            dateChecked,
            priceChecked,
        });
    }

    if (verifiedRates.length === 0) {
        const failReason = droppedRates[0]?.reason
            ?? (requireRateLinkDates ? 'missing_rate_link_dates' : 'empty_extraction');
        return {
            verified: false,
            reason: failReason,
            verifiedRates: [],
            droppedRates,
            dateCheckedCount,
            priceCheckedCount,
        };
    }

    if (requireRateLinkDates && dateCheckedCount === 0) {
        const hadDateMismatch = droppedRates.some((d) => d.reason === 'rate_link_date_mismatch');
        return {
            verified: false,
            reason: hadDateMismatch ? 'rate_link_date_mismatch' : 'missing_rate_link_dates',
            verifiedRates: [],
            droppedRates,
            dateCheckedCount,
            priceCheckedCount,
        };
    }

    return {
        verified: true,
        reason: null,
        verifiedRates,
        droppedRates,
        dateCheckedCount,
        priceCheckedCount,
    };
}

/**
 * Verifies that dates embedded in extracted OTA rate links match the requested stay dates.
 *
 * @param {Array<{ provider?: string, otaUrl?: string | null }>} otaRates
 * @param {string | undefined} expectedCheckIn
 * @param {string | undefined} expectedCheckOut
 * @param {{ requireRateLinkDates?: boolean }} [options]
 */
export function verifyRateLinkDates(otaRates, expectedCheckIn, expectedCheckOut, options = {}) {
    const { requireRateLinkDates = false } = options;
    const list = Array.isArray(otaRates) ? otaRates : [];

    let checkedCount = 0;
    let matchedCount = 0;
    const mismatchedLinks = [];

    for (const rate of list) {
        if (!rate || !rate.otaUrl) {
            continue;
        }
        const extracted = extractDatesFromOtaUrl(rate.otaUrl);
        if (!extracted.checkInDate && !extracted.checkOutDate) {
            continue;
        }

        checkedCount += 1;
        const inOk = !expectedCheckIn || extracted.checkInDate === expectedCheckIn;
        const outOk = !expectedCheckOut || !extracted.checkOutDate || extracted.checkOutDate === expectedCheckOut;

        if (inOk && outOk) {
            matchedCount += 1;
        } else {
            mismatchedLinks.push({
                provider: rate.provider ?? 'unknown',
                observedCheckIn: extracted.checkInDate,
                observedCheckOut: extracted.checkOutDate,
            });
        }
    }

    if (mismatchedLinks.length > 0) {
        return {
            verified: false,
            reason: 'rate_link_date_mismatch',
            checkedCount,
            matchedCount,
            mismatchedCount: mismatchedLinks.length,
            mismatchedLinks,
        };
    }

    if (requireRateLinkDates && checkedCount === 0) {
        return {
            verified: false,
            reason: 'missing_rate_link_dates',
            checkedCount,
            matchedCount,
            mismatchedCount: 0,
            mismatchedLinks: [],
        };
    }

    return {
        verified: true,
        reason: null,
        checkedCount,
        matchedCount,
        mismatchedCount: 0,
        mismatchedLinks: [],
    };
}

/**
 * Decodes check-in and check-out ISO dates from a Google Travel `ts=` base64 protobuf query param
 * on search result card URLs (`0a 07 08 <yrVarint> 10 <mm> 18 <dd>` + `12 07 08 <yrVarint> 10 <mm> 18 <dd>`).
 * Note: unlike `?checkin=`/`?checkout=` URL params (which can remain stale from initial navigation),
 * the `ts=` protobuf on search cards carries the actual dates used to compute the displayed price.
 *
 * @param {unknown} urlOrTs
 * @returns {{ checkInDate: string | null, checkOutDate: string | null }}
 */
export function extractDatesFromSearchTs(urlOrTs) {
    if (typeof urlOrTs !== 'string' || urlOrTs.trim() === '') {
        return { checkInDate: null, checkOutDate: null };
    }

    let tsVal = urlOrTs.trim();
    if (tsVal.includes('ts=') || /^https?:\/\//i.test(tsVal) || tsVal.startsWith('/')) {
        try {
            const parsed = new URL(tsVal, 'https://www.google.com');
            tsVal = parsed.searchParams.get('ts') || '';
        } catch {
            const m = /[?&]ts=([^&]+)/.exec(tsVal);
            tsVal = m ? decodeURIComponent(m[1]) : '';
        }
    }
    if (!tsVal) {
        return { checkInDate: null, checkOutDate: null };
    }

    try {
        const normalizedB64 = tsVal.replace(/-/g, '+').replace(/_/g, '/');
        const buf = Buffer.from(normalizedB64, 'base64');

        // Match Check-in (0x0a 0x07 0x08 lo hi 0x10 mm 0x18 dd) and Check-out (0x12 0x07 0x08 lo hi 0x10 mm 0x18 dd)
        for (let i = 0; i <= buf.length - 18; i += 1) {
            if (
                buf[i] === 0x0a
                && buf[i + 1] === 0x07
                && buf[i + 2] === 0x08
                && (buf[i + 3] & 0x80) !== 0
                && (buf[i + 4] & 0x80) === 0
                && buf[i + 5] === 0x10
                && buf[i + 7] === 0x18
                && buf[i + 9] === 0x12
                && buf[i + 10] === 0x07
                && buf[i + 11] === 0x08
                && (buf[i + 12] & 0x80) !== 0
                && (buf[i + 13] & 0x80) === 0
                && buf[i + 14] === 0x10
                && buf[i + 16] === 0x18
            ) {
                const inYear = (buf[i + 3] & 0x7f) | (buf[i + 4] << 7);
                const inMonth = buf[i + 6];
                const inDay = buf[i + 8];
                const outYear = (buf[i + 12] & 0x7f) | (buf[i + 13] << 7);
                const outMonth = buf[i + 15];
                const outDay = buf[i + 17];

                const checkInDate = toValidIsoDate(inYear, inMonth, inDay);
                const checkOutDate = toValidIsoDate(outYear, outMonth, outDay);
                if (checkInDate && checkOutDate) {
                    return { checkInDate, checkOutDate };
                }
            }
        }
    } catch {
        return { checkInDate: null, checkOutDate: null };
    }

    return { checkInDate: null, checkOutDate: null };
}

/**
 * Verifies that Google search result items carry confirmed price dates (`ts=` protobuf or explicit price dates)
 * matching the requested check-in and check-out dates, rather than trusting the input box alone.
 *
 * @param {Array<Record<string, any>>} items
 * @param {string | undefined} expectedCheckIn
 * @param {string | undefined} expectedCheckOut
 * @param {{ requirePriceDates?: boolean }} [options]
 */
export function verifySearchPriceDates(items, expectedCheckIn, expectedCheckOut, options = {}) {
    const { requirePriceDates = false } = options;
    const list = Array.isArray(items) ? items : [];

    let checkedCount = 0;
    let matchedCount = 0;
    const mismatchedItems = [];

    for (const item of list) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const fromExplicit = (item.priceCheckInDate || item.priceCheckOutDate)
            ? { checkInDate: item.priceCheckInDate ?? null, checkOutDate: item.priceCheckOutDate ?? null }
            : null;
        const extracted = fromExplicit ?? extractDatesFromSearchTs(item.url ?? item.href);
        if (!extracted.checkInDate && !extracted.checkOutDate) {
            continue;
        }

        checkedCount += 1;
        const inOk = !expectedCheckIn || extracted.checkInDate === expectedCheckIn;
        const outOk = !expectedCheckOut || !extracted.checkOutDate || extracted.checkOutDate === expectedCheckOut;

        if (inOk && outOk) {
            matchedCount += 1;
        } else {
            mismatchedItems.push({
                name: typeof item.name === 'string' ? item.name : 'unknown',
                expectedCheckIn: expectedCheckIn ?? null,
                expectedCheckOut: expectedCheckOut ?? null,
                decodedCheckIn: extracted.checkInDate ?? null,
                decodedCheckOut: extracted.checkOutDate ?? null,
            });
        }
    }

    if (mismatchedItems.length > 0) {
        return {
            verified: false,
            reason: 'search_price_date_mismatch',
            checkedCount,
            matchedCount,
            mismatchedCount: mismatchedItems.length,
            mismatchedItems,
        };
    }

    if (requirePriceDates && checkedCount === 0) {
        return {
            verified: false,
            reason: 'missing_search_price_dates',
            checkedCount,
            matchedCount,
            mismatchedCount: 0,
            mismatchedItems: [],
        };
    }

    return {
        verified: true,
        reason: null,
        checkedCount,
        matchedCount,
        mismatchedCount: 0,
        mismatchedItems: [],
    };
}

/**
 * @param {unknown} raw
 * @param {string | null} [fallbackCurrency=null]
 * @param {number} [nights=1]
 * @returns {{
 *   provider: string,
 *   pricePerNight: number | null,
 *   totalStayWithTax: number | null,
 *   totalStayBeforeTax: number | null,
 *   currency: string | null,
 *   isOfficial: boolean,
 *   otaUrl: string | null,
 * } | null}
 */
function normalizeOtaRateObject(raw, fallbackCurrency = null, nights = 1) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }

    const providerRaw = raw.provider ?? raw.partner ?? raw.vendor ?? raw.source ?? raw.otaName ?? raw.name;
    if (typeof providerRaw !== 'string' || providerRaw.trim() === '') {
        return null;
    }
    const provider = providerRaw.trim();
    if (!isValidBookingProvider(provider)) {
        return null;
    }

    const stayNights = Number.isInteger(nights) && nights >= 1 ? nights : 1;
    const otaUrl = normalizeOtaUrl(raw.otaUrl ?? raw.url ?? raw.link ?? raw.clickUrl ?? null);
    const baseCurr = raw.currency ?? fallbackCurrency;

    // 1. Parse explicit normalized fields if already provided
    const expPerNight = parsePriceValue(raw.pricePerNight, baseCurr);
    const expStayWithTax = parsePriceValue(raw.totalStayWithTax, baseCurr);
    const expStayBeforeTax = parsePriceValue(raw.totalStayBeforeTax, baseCurr);

    // 2. Parse paired DOM labels + prices from Google's .V5vyfc / .QoBrxc spans
    let domNightlyWithTax = null;
    let domNightlyBeforeTax = null;
    let domStayWithTax = null;
    let domStayBeforeTax = null;
    let detectedCurr = expPerNight?.currency ?? expStayWithTax?.currency ?? expStayBeforeTax?.currency ?? null;

    if (Array.isArray(raw.labelTexts) && Array.isArray(raw.priceTexts)) {
        const pairCount = Math.min(raw.labelTexts.length, raw.priceTexts.length);
        for (let i = 0; i < pairCount; i += 1) {
            const lbl = String(raw.labelTexts[i] || '').toLowerCase();
            const parsedP = parsePriceValue(raw.priceTexts[i], baseCurr);
            if (!parsedP) {
                continue;
            }
            detectedCurr = detectedCurr ?? parsedP.currency;
            const isBeforeTax = /\bbefore\s+tax|\bexcl/i.test(lbl);
            const isWithTax = !isBeforeTax && (/\bwith\s+tax|\btaxes?\s*(?:\+|&|and)\s*fees|\bincl/i.test(lbl) || /\btotal\s+per\s+night\b/i.test(lbl));
            const isStayTotal = /\bstay\s+total\b|\btotal\s+for\s+\d+\s+nights?\b/i.test(lbl);
            const isNightly = /\bnightly\b|\bper\s+night\b/i.test(lbl);

            if (isStayTotal) {
                if (isWithTax) {
                    domStayWithTax = domStayWithTax ?? parsedP.amount;
                } else {
                    domStayBeforeTax = domStayBeforeTax ?? parsedP.amount;
                }
            } else if (isNightly) {
                if (isWithTax) {
                    domNightlyWithTax = domNightlyWithTax ?? parsedP.amount;
                } else {
                    domNightlyBeforeTax = domNightlyBeforeTax ?? parsedP.amount;
                }
            }
        }
    }

    // 3. Fallback legacy price/price2 fields (HTML fixtures or batchexecute tuples)
    const rawPrice1 = raw.price ?? raw.nightlyPrice ?? raw.basePrice ?? raw.rate;
    const rawPrice2 = raw.price2 ?? raw.totalPrice ?? raw.taxesIncludedPrice ?? raw.afterTaxPrice ?? null;
    const p1 = parsePriceValue(rawPrice1, baseCurr);
    const p2 = parsePriceValue(rawPrice2, raw.currency ?? p1?.currency ?? fallbackCurrency);
    detectedCurr = detectedCurr ?? p1?.currency ?? p2?.currency ?? normalizeCurrencyOptional(fallbackCurrency);

    const p1Amount = p1 ? p1.amount : null;
    const p2Amount = p2 ? p2.amount : null;

    // 4. Parse partner URL total & before-tax breakdown when currency matches
    const urlPriceInfo = otaUrl ? extractPriceAndTaxFromOtaUrl(otaUrl) : { totalWithTax: null, beforeTax: null, currency: null };
    const urlCurrMatches = !detectedCurr || !urlPriceInfo.currency || detectedCurr === urlPriceInfo.currency;
    const urlStayWithTax = urlCurrMatches && urlPriceInfo.totalWithTax !== null ? Math.round(urlPriceInfo.totalWithTax) : null;
    const urlStayBeforeTax = urlCurrMatches && urlPriceInfo.beforeTax !== null ? urlPriceInfo.beforeTax : null;

    let totalStayWithTax = expStayWithTax?.amount ?? domStayWithTax ?? null;
    let pricePerNight = expPerNight?.amount ?? domNightlyWithTax ?? null;
    let totalStayBeforeTax = expStayBeforeTax?.amount ?? domStayBeforeTax ?? null;

    if (totalStayWithTax === null) {
        if (stayNights === 1) {
            totalStayWithTax = p2Amount ?? p1Amount ?? pricePerNight ?? urlStayWithTax ?? null;
        } else if (p1Amount !== null && p2Amount !== null && p2Amount >= p1Amount * (stayNights - 0.5)) {
            pricePerNight = pricePerNight ?? p1Amount;
            totalStayWithTax = p2Amount;
        } else {
            totalStayWithTax = urlStayWithTax ?? (pricePerNight !== null ? Math.round(pricePerNight * stayNights) : (p1Amount !== null ? Math.round(p1Amount * stayNights) : null));
        }
    }

    if (pricePerNight === null) {
        if (p1Amount !== null && (stayNights === 1 || totalStayWithTax === null || totalStayWithTax >= p1Amount * (stayNights - 0.5))) {
            pricePerNight = p1Amount;
        } else if (totalStayWithTax !== null) {
            pricePerNight = Math.round(totalStayWithTax / stayNights);
        } else if (domNightlyBeforeTax !== null) {
            pricePerNight = domNightlyBeforeTax;
        }
    }

    if (totalStayBeforeTax === null) {
        if (domNightlyBeforeTax !== null) {
            totalStayBeforeTax = Math.round(domNightlyBeforeTax * stayNights);
        } else if (urlStayBeforeTax !== null) {
            totalStayBeforeTax = urlStayBeforeTax;
        }
    }

    // On 1-night stays, if p1 captured the US before-tax rate while totalStayWithTax has the tax-inclusive total
    // (e.g. Official Site showing $3,100 before tax and $3,542 with tax), align pricePerNight with totalStayWithTax.
    if (stayNights === 1 && totalStayWithTax !== null && pricePerNight !== null && pricePerNight < totalStayWithTax - 2) {
        totalStayBeforeTax = totalStayBeforeTax ?? pricePerNight;
        pricePerNight = totalStayWithTax;
    }

    if (pricePerNight === null && totalStayWithTax === null && totalStayBeforeTax === null) {
        return null;
    }

    const currency = normalizeCurrencyOptional(raw.currency) ?? detectedCurr ?? normalizeCurrencyOptional(fallbackCurrency);
    const isOfficial = Boolean(
        raw.isOfficial === true
        || raw.official === true
        || /\bofficial\s*(?:site|website|hotel)\b/i.test(provider)
        || (typeof raw.badge === 'string' && /official/i.test(raw.badge)),
    );

    return {
        provider,
        pricePerNight,
        totalStayWithTax,
        totalStayBeforeTax,
        currency,
        isOfficial,
        otaUrl,
    };
}

/**
 * Parses a human or ISO date into { year, month, day } for stay-date verification.
 *
 * @param {unknown} raw
 * @returns {{ year: number | null, month: number, day: number } | null}
 */
function parseStayDateParts(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        return null;
    }

    const isoMatch = ISO_DATE_RE.exec(trimmed);
    if (isoMatch) {
        return {
            year: Number(isoMatch[1]),
            month: Number(isoMatch[2]),
            day: Number(isoMatch[3]),
        };
    }

    // Matches "Thu, Sep 10, 2026", "Sep 10", "September 10, 2026"
    const mdyMatch = /(?:[A-Za-z]{3,9},?\s+)?([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s+(\d{4}))?/i.exec(trimmed);
    if (mdyMatch) {
        const month = MONTH_MAP.get(mdyMatch[1].toLowerCase());
        const day = Number(mdyMatch[2]);
        const year = mdyMatch[3] ? Number(mdyMatch[3]) : null;
        if (month && day >= 1 && day <= 31) {
            return { year, month, day };
        }
    }

    // Matches "10 Sep 2026" or "10 Sep"
    const dmyMatch = /(\d{1,2})\s+([A-Za-z]{3,9})(?:,?\s+(\d{4}))?/i.exec(trimmed);
    if (dmyMatch) {
        const day = Number(dmyMatch[1]);
        const month = MONTH_MAP.get(dmyMatch[2].toLowerCase());
        const year = dmyMatch[3] ? Number(dmyMatch[3]) : null;
        if (month && day >= 1 && day <= 31) {
            return { year, month, day };
        }
    }

    return null;
}

/**
 * @param {string} expectedIso
 * @param {unknown} observedRaw
 * @returns {boolean}
 */
function stayDatesMatch(expectedIso, observedRaw) {
    const exp = parseStayDateParts(expectedIso);
    const obs = parseStayDateParts(observedRaw);
    if (!exp || !obs) {
        return false;
    }
    if (obs.month !== exp.month || obs.day !== exp.day) {
        return false;
    }
    if (obs.year !== null && obs.year !== exp.year) {
        return false;
    }
    return true;
}

/**
 * Decodes a Google Hotels `Ch...` entity ID from a `/travel/search?...&qs=...` URL or raw `qs` token.
 * Reads the length-delimited protobuf string directly so trailing protobuf field tags (e.g. `0x38` = `'8'`)
 * are never concatenated onto the entity ID.
 *
 * @param {unknown} qsOrUrl
 * @returns {string | null}
 */
export function decodeEntityIdFromQs(qsOrUrl) {
    if (typeof qsOrUrl !== 'string' || qsOrUrl.trim() === '') {
        return null;
    }

    let qsVal = qsOrUrl.trim();
    if (qsVal.includes('qs=')) {
        try {
            const parsed = new URL(qsVal, 'https://www.google.com');
            qsVal = parsed.searchParams.get('qs') || '';
        } catch {
            const m = /[?&]qs=([^&]+)/.exec(qsVal);
            qsVal = m ? decodeURIComponent(m[1]) : '';
        }
    }
    if (!qsVal) {
        return null;
    }

    try {
        const normalizedB64 = qsVal.replace(/-/g, '+').replace(/_/g, '/');
        const buf = Buffer.from(normalizedB64, 'base64');

        for (let i = 1; i < buf.length - 6; i += 1) {
            if (buf[i] === 0x43 && buf[i + 1] === 0x68) {
                const len = buf[i - 1];
                const tagByte = i >= 2 ? buf[i - 2] : 0;
                const isLengthDelimitedTag = i >= 2 && (tagByte & 0x07) === 2;
                if (isLengthDelimitedTag && len >= 10 && len < 128 && i + len <= buf.length) {
                    const candidate = buf.subarray(i, i + len).toString('utf8');
                    if (ENTITY_ID_RE.test(candidate) && isGoogleEntityId(candidate)) {
                        return candidate;
                    }
                }
            }
        }

        const ascii = buf.toString('latin1');
        const fallback = /(Ch[A-Za-z0-9_-]{10,})/.exec(ascii);
        if (fallback && isGoogleEntityId(fallback[1])) {
            return fallback[1];
        }
    } catch {
        return null;
    }

    return null;
}

/**
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseObservedAdults(raw) {
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
        return raw;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        const explicitMatch = /\b(\d+)\s*(?:adults?|guests?|travelers?)\b/i.exec(trimmed)
            ?? /\b(?:travelers?|adults?|guests?)\s*(?:is|:)?\s*(\d+)\b/i.exec(trimmed)
            ?? /^\s*(\d+)\s*$/.exec(trimmed);
        if (explicitMatch) {
            const n = Number(explicitMatch[1]);
            if (Number.isInteger(n) && n >= 1) {
                return n;
            }
        }
    }
    return null;
}

/**
 * Verifies that observed DOM/page stay controls match the requested check-in, check-out, and adults.
 * Fails closed (`dateVerified: false`) when observed stay controls are absent or mismatched.
 *
 * @param {{ checkInDate?: string, checkOutDate?: string, adults?: number }} expected
 * @param {{
 *   checkInDate?: unknown,
 *   checkOutDate?: unknown,
 *   displayedCheckIn?: unknown,
 *   displayedCheckOut?: unknown,
 *   adults?: unknown,
 *   displayedAdults?: unknown,
 *   dateVerified?: boolean,
 * } | null | undefined} observed
 * @returns {{ dateVerified: boolean, reason: string | null }}
 */
export function verifyStayContext(expected = {}, observed = null) {
    if (observed && typeof observed === 'object' && observed.dateVerified === false) {
        return { dateVerified: false, reason: 'explicit_date_unverified' };
    }

    if (!observed || typeof observed !== 'object') {
        return { dateVerified: false, reason: 'missing_observed_stay_context' };
    }

    if (expected.checkInDate && expected.checkOutDate) {
        validateDateRange(expected.checkInDate, expected.checkOutDate);
    }
    if (expected.adults !== undefined) {
        validateAdults(expected.adults);
    }

    const obsCheckIn = observed.displayedCheckIn ?? observed.checkInDate;
    const obsCheckOut = observed.displayedCheckOut ?? observed.checkOutDate;
    const obsAdults = parseObservedAdults(observed.displayedAdults ?? observed.adults);

    if (obsCheckIn === undefined || obsCheckIn === null || obsCheckOut === undefined || obsCheckOut === null) {
        return { dateVerified: false, reason: 'missing_observed_dates' };
    }

    if (expected.checkInDate && !stayDatesMatch(expected.checkInDate, obsCheckIn)) {
        return { dateVerified: false, reason: 'checkin_date_mismatch' };
    }
    if (expected.checkOutDate && !stayDatesMatch(expected.checkOutDate, obsCheckOut)) {
        return { dateVerified: false, reason: 'checkout_date_mismatch' };
    }

    if (expected.adults !== undefined) {
        if (obsAdults === null) {
            return { dateVerified: false, reason: 'missing_observed_adults' };
        }
        if (obsAdults !== expected.adults) {
            return { dateVerified: false, reason: 'adults_mismatch' };
        }
    }

    return { dateVerified: true, reason: null };
}

/**
 * Attempts to decode one raw batchexecute string or pre-parsed object into JSON frames.
 * Never throws on malformed or truncated payloads.
 *
 * @param {unknown} payload
 * @returns {{ frames: unknown[], malformedCount: number }}
 */
function decodeBatchexecutePayload(payload) {
    if (payload === null || payload === undefined) {
        return { frames: [], malformedCount: 0 };
    }
    if (typeof payload === 'object') {
        return { frames: unwrapWrbFrames(payload), malformedCount: 0 };
    }
    if (typeof payload !== 'string') {
        return { frames: [], malformedCount: 1 };
    }

    const stripped = payload.replace(/^\s*\)\]\}'\s*(?:\r?\n)?/, '').trim();
    if (!stripped) {
        return { frames: [], malformedCount: 0 };
    }

    // Try whole-payload JSON first (handles plain JSON strings and single-frame payloads).
    try {
        const parsed = JSON.parse(stripped);
        return { frames: unwrapWrbFrames(parsed), malformedCount: 0 };
    } catch {
        // Continue to line-framed batchexecute parsing.
    }

    const lines = stripped.split(/\r?\n/);
    const frames = [];
    let malformedCount = 0;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (!line || /^\d+$/.test(line)) {
            continue;
        }
        if (!line.startsWith('[') && !line.startsWith('{')) {
            malformedCount += 1;
            continue;
        }
        try {
            const parsedLine = JSON.parse(line);
            const unwrapped = unwrapWrbFrames(parsedLine);
            if (unwrapped.length === 0 && Array.isArray(parsedLine)) {
                malformedCount += 1;
            } else {
                frames.push(...unwrapped);
            }
        } catch {
            malformedCount += 1;
        }
    }

    return { frames, malformedCount };
}

/**
 * Unwraps Google batchexecute `["wrb.fr", rpcId, innerJsonString, ...]` envelopes.
 *
 * @param {unknown} parsed
 * @returns {unknown[]}
 */
function unwrapWrbFrames(parsed) {
    if (!Array.isArray(parsed)) {
        return [parsed];
    }

    const results = [];
    let sawEnvelope = false;

    for (const entry of parsed) {
        if (Array.isArray(entry) && entry[0] === 'wrb.fr') {
            sawEnvelope = true;
            const inner = entry[2];
            if (typeof inner === 'string') {
                try {
                    results.push(JSON.parse(inner));
                } catch {
                    // Truncated or malformed inner JSON chunk: skip safely.
                }
            } else if (inner !== null && inner !== undefined) {
                results.push(inner);
            }
        } else if (Array.isArray(entry) && typeof entry[0] === 'string' && (entry[0] === 'di' || entry[0] === 'af.httprm' || entry[0] === 'e')) {
            sawEnvelope = true;
        }
    }

    return sawEnvelope ? results : [parsed];
}

/**
 * Extracts price tuple candidates from positional Google Travel arrays.
 *
 * @param {unknown[]} arr
 * @returns {Array<{ amount: number, currency: string | null }>}
 */
function extractPositionalPrices(arr) {
    const prices = [];
    for (const el of arr) {
        if (typeof el === 'string' && hasExplicitCurrencyToken(el)) {
            const parsed = parsePriceValue(el);
            if (parsed) {
                prices.push(parsed);
            }
        } else if (Array.isArray(el) && el.length >= 2 && el.length <= 3) {
            const hasFormatted = el.some((sub) => typeof sub === 'string' && hasExplicitCurrencyToken(sub));
            if (hasFormatted) {
                const formatted = el.find((sub) => typeof sub === 'string' && hasExplicitCurrencyToken(sub));
                const num = el.find((sub) => typeof sub === 'number' && Number.isFinite(sub) && sub >= 0);
                const parsed = parsePriceValue(formatted);
                if (parsed) {
                    if (typeof num === 'number') {
                        prices.push({ amount: num, currency: parsed.currency });
                    } else {
                        prices.push(parsed);
                    }
                }
            }
        }
    }
    return prices;
}

/**
 * Checks whether a positional array looks like an OTA offer tuple.
 *
 * @param {unknown[]} arr
 * @returns {{ provider: string, pricePerNight: number | null, totalStayWithTax: number | null, totalStayBeforeTax: number | null, currency: string | null, isOfficial: boolean, otaUrl: string | null } | null}
 */
function tryParsePositionalOtaTuple(arr) {
    if (!Array.isArray(arr) || arr.length < 2 || arr.length > 16) {
        return null;
    }
    // Hotel tuples carry a Ch... entity ID; do not confuse them with OTA offer tuples.
    if (arr.some((el) => typeof el === 'string' && ENTITY_ID_RE.test(el) && isGoogleEntityId(el))) {
        return null;
    }

    let otaUrl = null;
    const labelCandidates = [];
    let hasOfficialFlag = false;

    for (const el of arr) {
        if (el === true) {
            hasOfficialFlag = true;
        } else if (typeof el === 'string') {
            const maybeUrl = normalizeOtaUrl(el);
            if (maybeUrl) {
                otaUrl = otaUrl ?? maybeUrl;
            } else if (
                el.trim() !== ''
                && !hasExplicitCurrencyToken(el)
                && !/^https?:\/\//i.test(el)
                && !ENTITY_ID_RE.test(el)
                && el.trim().length <= 80
            ) {
                labelCandidates.push(el.trim());
            }
        }
    }

    if (!otaUrl || labelCandidates.length === 0) {
        return null;
    }

    const prices = extractPositionalPrices(arr);
    if (prices.length === 0) {
        return null;
    }

    const provider = labelCandidates[0];
    const isOfficial = hasOfficialFlag || labelCandidates.some((lbl) => /\bofficial\b/i.test(lbl));

    return {
        provider,
        pricePerNight: prices[0].amount,
        totalStayWithTax: prices[1] ? prices[1].amount : null,
        totalStayBeforeTax: null,
        currency: prices[0].currency ?? prices[1]?.currency ?? null,
        isOfficial,
        otaUrl,
    };
}

/**
 * Rejects Google User Review tokens (base64 decoding to `CIHM0og...`) that also start with `Ch`.
 *
 * @param {string} id
 * @returns {boolean}
 */
function isGoogleReviewTokenId(id) {
    try {
        const decoded = Buffer.from(id.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('latin1');
        return /CIHM0og/i.test(decoded);
    } catch {
        return false;
    }
}

/**
 * Checks whether a positional array looks like a hotel candidate tuple.
 *
 * @param {unknown[]} arr
 * @returns {{ name: string, entityId: string, url: string, price: number | null, price2: number | null, currency: string | null, rating: number | null, reviewCount: number | null, otaRates: unknown[], source: string } | null}
 */
function tryParsePositionalHotelTuple(arr) {
    if (!Array.isArray(arr) || arr.length < 2 || arr.length > 30) {
        return null;
    }

    const entityId = arr.find((el) => typeof el === 'string' && ENTITY_ID_RE.test(el.trim()) && isGoogleEntityId(el.trim()));
    if (!entityId) {
        return null;
    }

    const cleanId = entityId.trim();
    if (isGoogleReviewTokenId(cleanId)) {
        return null;
    }

    const name = arr.find(
        (el) => typeof el === 'string'
            && el.trim() !== cleanId
            && el.trim().length >= 2
            && el.trim().length <= 100
            && !/[.!?]$/.test(el.trim())
            && !/^https?:\/\//i.test(el.trim())
            && !hasExplicitCurrencyToken(el),
    );
    if (!name) {
        return null;
    }

    const prices = extractPositionalPrices(arr);
    const numericScalars = arr.filter((el) => typeof el === 'number' && Number.isFinite(el));
    const ratingCandidate = numericScalars.find((n) => n >= 1 && n <= 5 && !Number.isInteger(n)) ?? null;
    const rawReviewCandidate = numericScalars.find((n) => Number.isInteger(n) && n >= 0 && n !== prices[0]?.amount && n !== prices[1]?.amount) ?? null;
    const reviewCandidate = (ratingCandidate !== null && rawReviewCandidate !== null && rawReviewCandidate >= 5)
        ? rawReviewCandidate
        : null;

    const nestedRates = [];
    collectOtaRatesRecursive(arr, nestedRates, new WeakSet(), prices[0]?.currency ?? null);

    if ((prices.length === 0 && nestedRates.length === 0) || (ratingCandidate === null && nestedRates.length === 0)) {
        return null;
    }

    return {
        name: name.trim(),
        entityId: cleanId,
        url: `https://www.google.com/travel/hotels/entity/${encodeURIComponent(cleanId)}`,
        price: prices[0]?.amount ?? null,
        price2: prices[1]?.amount ?? null,
        currency: prices[0]?.currency ?? nestedRates[0]?.currency ?? null,
        rating: ratingCandidate,
        reviewCount: reviewCandidate,
        hotelClass: null,
        address: null,
        otaRates: deduplicateOtaRates(nestedRates),
        source: 'batchexecute',
    };
}

/**
 * @param {unknown} node
 * @param {unknown[]} outRates
 * @param {WeakSet<object>} visited
 * @param {string | null} fallbackCurrency
 */
function collectOtaRatesRecursive(node, outRates, visited, fallbackCurrency = null) {
    if (!node || typeof node !== 'object') {
        return;
    }
    if (visited.has(node)) {
        return;
    }
    visited.add(node);

    if (Array.isArray(node)) {
        const tupleRate = tryParsePositionalOtaTuple(node);
        if (tupleRate) {
            outRates.push(tupleRate);
            return;
        }
        for (const item of node) {
            collectOtaRatesRecursive(item, outRates, visited, fallbackCurrency);
        }
        return;
    }

    const rateCandidate = normalizeOtaRateObject(node, fallbackCurrency);
    if (rateCandidate && !node.hotels && !node.otaRates && !node.rates && !node.offers) {
        outRates.push(rateCandidate);
    }

    for (const val of Object.values(node)) {
        collectOtaRatesRecursive(val, outRates, visited, fallbackCurrency);
    }
}

/**
 * @param {unknown} node
 * @param {unknown[]} outHotels
 * @param {WeakSet<object>} visited
 */
function collectHotelsRecursive(node, outHotels, visited) {
    if (!node || typeof node !== 'object') {
        return;
    }
    if (visited.has(node)) {
        return;
    }
    visited.add(node);

    if (Array.isArray(node)) {
        const tupleHotel = tryParsePositionalHotelTuple(node);
        if (tupleHotel) {
            outHotels.push(tupleHotel);
            return;
        }
        for (const item of node) {
            collectHotelsRecursive(item, outHotels, visited);
        }
        return;
    }

    const nameRaw = node.hotelName ?? node.name ?? node.title;
    const isLikelyOtaOffer = (
        node.provider !== undefined
        || node.partner !== undefined
        || node.vendor !== undefined
        || node.otaName !== undefined
        || node.isOfficial !== undefined
        || node.official !== undefined
        || node.otaUrl !== undefined
        || normalizeOtaUrl(node.url ?? node.link ?? node.clickUrl) !== null
    );
    const hasHotelSignals = (
        typeof nameRaw === 'string'
        && nameRaw.trim() !== ''
        && !isLikelyOtaOffer
        && (
            node.entityId !== undefined
            || node.hotelId !== undefined
            || node.otaRates !== undefined
            || node.rates !== undefined
            || node.offers !== undefined
            || node.hotelClass !== undefined
            || node.rating !== undefined
            || node.price !== undefined
        )
    );

    if (hasHotelSignals) {
        const fallbackCurr = normalizeCurrencyOptional(node.currency);
        const p1 = parsePriceValue(node.price ?? node.nightlyPrice, fallbackCurr);
        const p2 = parsePriceValue(node.price2 ?? node.totalPrice, p1?.currency ?? fallbackCurr);
        const nestedRaw = Array.isArray(node.otaRates)
            ? node.otaRates
            : Array.isArray(node.rates)
                ? node.rates
                : Array.isArray(node.offers)
                    ? node.offers
                    : [];
        const nestedRates = [];
        collectOtaRatesRecursive(nestedRaw, nestedRates, new WeakSet(), p1?.currency ?? fallbackCurr);

        const entityId = typeof (node.entityId ?? node.hotelId) === 'string'
            ? (node.entityId ?? node.hotelId).trim()
            : null;
        const url = normalizeHotelUrl(node.url)
            ?? (entityId && isGoogleEntityId(entityId)
                ? `https://www.google.com/travel/hotels/entity/${encodeURIComponent(entityId)}`
                : null);

        outHotels.push({
            name: nameRaw.trim(),
            entityId,
            url,
            price: p1?.amount ?? null,
            price2: p2?.amount ?? null,
            currency: p1?.currency ?? p2?.currency ?? fallbackCurr ?? nestedRates[0]?.currency ?? null,
            rating: typeof node.rating === 'number' ? node.rating : null,
            reviewCount: typeof node.reviewCount === 'number' ? node.reviewCount : null,
            hotelClass: node.hotelClass ?? null,
            address: typeof node.address === 'string' ? node.address.trim() : null,
            otaRates: deduplicateOtaRates(nestedRates),
            source: 'batchexecute',
        });
        return;
    }

    for (const val of Object.values(node)) {
        collectHotelsRecursive(val, outHotels, visited);
    }
}

/**
 * @param {Array<{ provider: string, price: number | null, price2: number | null, currency: string | null, isOfficial: boolean, otaUrl: string | null }>} rates
 */
function deduplicateOtaRates(rates) {
    const byKey = new Map();

    for (const rate of rates) {
        if (!rate || typeof rate.provider !== 'string') {
            continue;
        }
        const nightVal = rate.pricePerNight ?? null;
        const stayVal = rate.totalStayWithTax ?? null;
        const key = nightVal !== null
            ? `${rate.provider.toLowerCase()}|${rate.isOfficial ? '1' : '0'}|${nightVal}`
            : `${rate.provider.toLowerCase()}|${rate.isOfficial ? '1' : '0'}||${stayVal ?? ''}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, rate);
        } else {
            byKey.set(key, {
                ...existing,
                pricePerNight: existing.pricePerNight ?? rate.pricePerNight ?? null,
                totalStayWithTax: existing.totalStayWithTax ?? rate.totalStayWithTax ?? null,
                totalStayBeforeTax: existing.totalStayBeforeTax ?? rate.totalStayBeforeTax ?? null,
                currency: existing.currency ?? rate.currency ?? null,
                otaUrl: existing.otaUrl ?? rate.otaUrl ?? null,
                ...(typeof existing.dateChecked === 'boolean' || typeof rate.dateChecked === 'boolean'
                    ? { dateChecked: Boolean(existing.dateChecked || rate.dateChecked) }
                    : {}),
                ...(typeof existing.priceChecked === 'boolean' || typeof rate.priceChecked === 'boolean'
                    ? { priceChecked: Boolean(existing.priceChecked || rate.priceChecked) }
                    : {}),
            });
        }
    }

    return [...byKey.values()].sort((a, b) => {
        const pa = a.pricePerNight ?? a.totalStayWithTax ?? Number.POSITIVE_INFINITY;
        const pb = b.pricePerNight ?? b.totalStayWithTax ?? Number.POSITIVE_INFINITY;
        if (pa !== pb) {
            return pa - pb;
        }
        if (a.isOfficial !== b.isOfficial) {
            return a.isOfficial ? -1 : 1;
        }
        return a.provider.localeCompare(b.provider);
    });
}

/**
 * @param {Array<Record<string, any>>} hotels
 */
function deduplicateHotels(hotels) {
    const byKey = new Map();

    for (const hotel of hotels) {
        if (!hotel || typeof hotel.name !== 'string' || hotel.name.trim() === '') {
            continue;
        }
        const cleanName = hotel.name.trim();
        const key = hotel.entityId
            ? `id:${hotel.entityId}`
            : `name:${cleanName.toLowerCase()}`;

        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, { ...hotel, name: cleanName });
        } else {
            byKey.set(key, {
                ...existing,
                entityId: existing.entityId ?? hotel.entityId ?? null,
                url: existing.url ?? hotel.url ?? null,
                price: existing.price ?? hotel.price ?? null,
                price2: existing.price2 ?? hotel.price2 ?? null,
                currency: existing.currency ?? hotel.currency ?? null,
                rating: existing.rating ?? hotel.rating ?? null,
                reviewCount: existing.reviewCount ?? hotel.reviewCount ?? null,
                hotelClass: existing.hotelClass ?? hotel.hotelClass ?? null,
                address: existing.address ?? hotel.address ?? null,
                otaRates: deduplicateOtaRates([...(existing.otaRates ?? []), ...(hotel.otaRates ?? [])]),
            });
        }
    }

    return [...byKey.values()];
}

/**
 * Parses intercepted Google `batchexecute` / JSON payloads into normalized candidate hotels and OTA rates.
 * Safely skips malformed/truncated JSON and strips `)]}'` XSSI prefixes without throwing.
 *
 * @param {unknown[]} [payloads=[]]
 * @returns {{
 *   hotels: Array<Record<string, any>>,
 *   otaRates: Array<{ provider: string, price: number | null, price2: number | null, currency: string | null, isOfficial: boolean, otaUrl: string | null }>,
 *   stats: { payloadCount: number, parsedFrames: number, malformedFrames: number }
 * }}
 */
export function parseBatchexecutePayloads(payloads = []) {
    const list = Array.isArray(payloads) ? payloads : [];
    const rawHotels = [];
    const rawOtaRates = [];
    let parsedFrames = 0;
    let malformedFrames = 0;

    for (const payload of list) {
        const { frames, malformedCount } = decodeBatchexecutePayload(payload);
        malformedFrames += malformedCount;
        for (const frame of frames) {
            parsedFrames += 1;
            const beforeHotels = rawHotels.length;
            collectHotelsRecursive(frame, rawHotels, new WeakSet());
            const addedHotels = rawHotels.slice(beforeHotels);
            for (const hotel of addedHotels) {
                if (Array.isArray(hotel.otaRates)) {
                    rawOtaRates.push(...hotel.otaRates);
                }
            }
            // Also scan for top-level / standalone entity OTA offers outside hotel wrappers.
            collectOtaRatesRecursive(frame, rawOtaRates, new WeakSet(), null);
        }
    }

    return {
        hotels: deduplicateHotels(rawHotels),
        otaRates: deduplicateOtaRates(rawOtaRates),
        stats: {
            payloadCount: list.length,
            parsedFrames,
            malformedFrames,
        },
    };
}

/**
 * Extracts semantic stay context and candidate cards from an HTML fixture string.
 * Uses ARIA/href/data-* semantics rather than fragile obfuscated CSS classes.
 *
 * @param {string} html
 * @returns {{ items: Array<Record<string, any>>, observedContext: Record<string, unknown> }}
 */
function parseSearchHtmlFixture(html) {
    const observedContext = extractObservedStayContextFromHtml(html);
    const items = [];

    // Match semantic anchors carrying /travel/hotels/entity/Ch... or /travel/search?...&qs=...
    const anchorRe = /<a\b([^>]*href=["']([^"']*(?:\/travel\/hotels\/entity\/Ch[A-Za-z0-9_-]{4,}|\/travel\/search\?[^"']*\bqs=[^"']+)[^"']*)["'][^>]*)>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = anchorRe.exec(html)) !== null) {
        const attrs = match[1];
        const href = match[2];
        const entityMatch = ENTITY_ID_IN_URL_RE.exec(href);
        const entityId = entityMatch ? entityMatch[1] : decodeEntityIdFromQs(href);
        const innerText = stripHtmlToVisibleText(match[4]);
        const ariaMatch = /aria-label=["']([^"']+)["']/i.exec(attrs);
        const label = ariaMatch ? ariaMatch[1].trim() : innerText;
        if (/^(?:Prices starting|View prices|Photos for|\d(?:\.\d)? out of 5)/i.test(label)) {
            continue;
        }
        const priceMatch = /(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*/.exec(`${label} ${innerText}`);
        const cleanName = label
            .replace(/(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*.*/i, '')
            .replace(/\s*[,|-]\s*$/, '')
            .trim();

        if (cleanName) {
            items.push({
                name: cleanName,
                entityId,
                url: normalizeHotelUrl(href),
                priceText: priceMatch ? priceMatch[0] : null,
            });
        }
    }

    if (items.length === 0) {
        const dataCardRe = /<(?:div|li|article)\b([^>]*data-hotel-name=["']([^"']+)["'][^>]*)>([\s\S]*?)<\/(?:div|li|article)>/gi;
        while ((match = dataCardRe.exec(html)) !== null) {
            const attrs = match[1];
            const name = match[2].trim();
            const bodyText = stripHtmlToVisibleText(match[3]);
            const idMatch = /data-entity-id=["']([^"']+)["']/i.exec(attrs);
            const priceMatch = /(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*/.exec(bodyText);
            items.push({
                name,
                entityId: idMatch ? idMatch[1].trim() : null,
                priceText: priceMatch ? priceMatch[0] : null,
            });
        }
    }

    return { items, observedContext };
}

/**
 * Extracts observed check-in, check-out, and adult count from semantic HTML attributes/labels.
 *
 * @param {string} html
 * @returns {Record<string, unknown>}
 */
function extractObservedStayContextFromHtml(html) {
    const context = {};
    const checkInAttr = /data-checkin=["']([^"']+)["']|aria-label=["'][^"']*Check-?in[^"']*?:\s*([^"']+)["']/i.exec(html);
    const checkOutAttr = /data-checkout=["']([^"']+)["']|aria-label=["'][^"']*Check-?out[^"']*?:\s*([^"']+)["']/i.exec(html);
    const adultsAttr = /data-adults=["'](\d+)["']|aria-label=["'][^"']*\b(?:Current number of travelers is\s*(\d+)|(\d+)\s+adults?)\b[^"']*["']/i.exec(html);

    if (checkInAttr) {
        context.displayedCheckIn = (checkInAttr[1] ?? checkInAttr[2]).trim();
    }
    if (checkOutAttr) {
        context.displayedCheckOut = (checkOutAttr[1] ?? checkOutAttr[2]).trim();
    }
    if (adultsAttr) {
        context.displayedAdults = Number(adultsAttr[1] ?? adultsAttr[2] ?? adultsAttr[3]);
    }

    return context;
}

/**
 * Extracts deduplicated hotel search rows from DOM/ARIA records or HTML fixtures.
 * Always attaches `otaRates: []` and `dateVerified` via explicit stay verification.
 *
 * @param {Array<Record<string, any>> | Record<string, any> | string} records
 * @param {{
 *   maxHotelsPerQuery?: number,
 *   checkInDate?: string,
 *   checkOutDate?: string,
 *   adults?: number,
 *   currency?: string,
 * }} [options]
 * @returns {Array<Record<string, any>>}
 */
export function extractSearchResultsFromDom(records, options = {}) {
    const {
        maxHotelsPerQuery,
        checkInDate,
        checkOutDate,
        adults,
        currency = 'USD',
        requirePriceDates = false,
    } = options;

    const fallbackCurrency = normalizeCurrencyOptional(currency) ?? 'USD';

    let rawItems = [];
    let wrapperContext = null;

    if (typeof records === 'string') {
        const parsedHtml = parseSearchHtmlFixture(records);
        rawItems = parsedHtml.items;
        wrapperContext = parsedHtml.observedContext;
    } else if (Array.isArray(records)) {
        rawItems = records;
    } else if (records && typeof records === 'object') {
        rawItems = Array.isArray(records.items)
            ? records.items
            : Array.isArray(records.cards)
                ? records.cards
                : Array.isArray(records.hotels)
                    ? records.hotels
                    : [];
        wrapperContext = records.dateContext ?? records.pageContext ?? records.stayContext ?? {
            checkInDate: records.displayedCheckIn ?? records.checkInDate,
            checkOutDate: records.displayedCheckOut ?? records.checkOutDate,
            adults: records.displayedAdults ?? records.adults,
            dateVerified: records.dateVerified,
        };
    }

    const normalized = [];
    for (const item of rawItems) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const nameRaw = item.name ?? item.hotelName ?? item.title;
        if (typeof nameRaw !== 'string' || nameRaw.trim() === '') {
            continue;
        }

        const url = normalizeHotelUrl(item.url ?? item.href);
        let entityId = typeof item.entityId === 'string' && item.entityId.trim() !== ''
            ? item.entityId.trim()
            : null;
        if (!entityId && url) {
            const urlIdMatch = ENTITY_ID_IN_URL_RE.exec(url);
            entityId = urlIdMatch ? urlIdMatch[1] : decodeEntityIdFromQs(url);
        }

        const p1 = parsePriceValue(item.price ?? item.priceText ?? item.nightlyPrice, item.currency ?? fallbackCurrency);
        const p2 = parsePriceValue(item.price2 ?? item.totalPriceText ?? item.totalPrice, p1?.currency ?? fallbackCurrency);

        const itemContext = (item.displayedCheckIn || item.checkInDate || item.displayedCheckOut || item.checkOutDate || item.displayedAdults !== undefined || item.adults !== undefined || item.dateVerified !== undefined)
            ? {
                displayedCheckIn: item.displayedCheckIn ?? item.checkInDate,
                displayedCheckOut: item.displayedCheckOut ?? item.checkOutDate,
                displayedAdults: item.displayedAdults ?? item.adults,
                dateVerified: item.dateVerified,
            }
            : wrapperContext;

        const stayVerify = verifyStayContext(
            { checkInDate, checkOutDate, adults },
            itemContext,
        );
        const priceDateCheck = verifySearchPriceDates(
            [{ url, priceCheckInDate: item.priceCheckInDate, priceCheckOutDate: item.priceCheckOutDate }],
            checkInDate,
            checkOutDate,
            { requirePriceDates },
        );
        const dateVerified = stayVerify.dateVerified && priceDateCheck.verified;

        const ratingMatch = typeof item.rating === 'number'
            ? item.rating
            : typeof item.rating === 'string'
                ? Number((/\b([1-5](?:\.\d+)?)\b/.exec(item.rating) ?? [])[1])
                : NaN;
        let reviewMatch = NaN;
        if (typeof item.reviewCount === 'number') {
            reviewMatch = item.reviewCount;
        } else if (typeof item.reviewCount === 'string') {
            const kMatch = /^([\d,.]+)\s*k$/i.exec(item.reviewCount.trim());
            if (kMatch) {
                reviewMatch = Math.round(Number(kMatch[1].replace(/,/g, '')) * 1000);
            } else {
                const digitsOnly = item.reviewCount.replace(/[^\d]/g, '');
                reviewMatch = digitsOnly ? Number(digitsOnly) : NaN;
            }
        }

        normalized.push({
            name: nameRaw.trim(),
            entityId,
            url,
            price: p1?.amount ?? null,
            price2: p2?.amount ?? null,
            currency: p1?.currency ?? p2?.currency ?? fallbackCurrency,
            rating: Number.isFinite(ratingMatch) ? ratingMatch : null,
            reviewCount: Number.isFinite(reviewMatch) && reviewMatch > 0 ? reviewMatch : null,
            hotelClass: item.hotelClass ?? null,
            address: typeof item.address === 'string' ? item.address.trim() : null,
            amenities: Array.isArray(item.amenities) ? item.amenities.map((a) => String(a).trim()).filter(Boolean) : [],
            otaRates: [],
            dateVerified,
            source: 'dom',
        });
    }

    const deduped = deduplicateHotels(normalized).map((row) => ({ ...row, otaRates: [] }));
    if (typeof maxHotelsPerQuery === 'number' && Number.isInteger(maxHotelsPerQuery) && maxHotelsPerQuery >= 1) {
        return deduped.slice(0, maxHotelsPerQuery);
    }
    return deduped;
}

/**
 * Extracts normalized OTA rate-parity entries from an HTML entity fixture.
 *
 * @param {string} html
 * @returns {{ items: Array<Record<string, unknown>>, observedContext: Record<string, unknown> }}
 */
function parseEntityHtmlFixture(html) {
    const observedContext = extractObservedStayContextFromHtml(html);
    const items = [];

    const rowRe = /<(?:a|div|li|tr)\b([^>]*data-provider=["']([^"']+)["'][^>]*)>([\s\S]*?)<\/(?:a|div|li|tr)>/gi;
    let match;
    while ((match = rowRe.exec(html)) !== null) {
        const attrs = match[1];
        const provider = match[2].trim();
        const inner = stripHtmlToVisibleText(match[3]);
        const hrefMatch = /href=["']([^"']+)["']/i.exec(attrs) ?? /<a\b[^>]*href=["']([^"']+)["']/i.exec(match[3]);
        const href = hrefMatch ? hrefMatch[1].replace(/&amp;/gi, '&') : null;
        if (href && /^\/aclk\b/i.test(href)) {
            continue;
        }
        const prices = [...match[3].matchAll(/(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*/g)].map((m) => m[0]);
        const isOfficial = /data-official=["']true["']/i.test(attrs) || /\bofficial\s*(?:site|website)?\b/i.test(`${attrs} ${inner}`);

        items.push({
            provider,
            price: prices[0] ?? null,
            price2: prices[1] ?? null,
            isOfficial,
            otaUrl: href,
        });
    }

    if (items.length === 0) {
        const clkRe = /<a\b([^>]*href=["']([^"']*\/travel\/lodging\/clk[^"']*)["'][^>]*)>([\s\S]*?)<\/a>/gi;
        const byOfferKey = new Map();
        while ((match = clkRe.exec(html)) !== null) {
            const attrs = match[1];
            const href = match[2].replace(/&amp;/gi, '&');
            const body = match[3];
            const textParts = body
                .replace(/<[^>]+>/g, '\n')
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean);
            const provider = textParts[0] || '';
            const prices = [...stripHtmlToVisibleText(body).matchAll(/(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*/g)].map((m) => m[0]);
            const uniquePrices = [...new Set(prices)];
            const isOfficial = /data-official=["']true["']/i.test(attrs)
                || textParts.some((t) => /\bofficial\s*(?:site|website)?\b/i.test(t));

            if (isValidBookingProvider(provider) && uniquePrices.length > 0) {
                const cand = {
                    provider,
                    price: uniquePrices[0],
                    price2: uniquePrices.length > 1 ? uniquePrices[uniquePrices.length - 1] : null,
                    isOfficial,
                    otaUrl: href,
                };
                const key = `${provider.toLowerCase()}|${isOfficial ? '1' : '0'}`;
                const existing = byOfferKey.get(key);
                if (!existing || (!existing.price2 && cand.price2)) {
                    byOfferKey.set(key, cand);
                }
            }
        }
        items.push(...byOfferKey.values());
    }

    return { items, observedContext };
}

/**
 * Extracts normalized `otaRates` plus `bestPrice` and `officialPrice` for a hotel entity.
 *
 * @param {Array<Record<string, any>> | Record<string, any> | string} records
 * @param {{
 *   checkInDate?: string,
 *   checkOutDate?: string,
 *   adults?: number,
 *   currency?: string,
 *   requireRateLinkDates?: boolean,
 * }} [options]
 * @returns {{
 *   hotelName: string | null,
 *   entityId: string | null,
 *   currency: string,
 *   dateVerified: boolean,
 *   dateFailureReason: string | null,
 *   isListPage: boolean,
 *   rateLinkStats: { verified: boolean, reason: string | null, checkedCount: number, matchedCount: number, mismatchedCount: number, mismatchedLinks: unknown[] },
 *   otaRates: Array<{ provider: string, price: number | null, price2: number | null, currency: string | null, isOfficial: boolean, otaUrl: string | null }>,
 *   bestPrice: number | null,
 *   officialPrice: number | null,
 * }}
 */
export function extractEntityOtaRates(records, options = {}) {
    const {
        checkInDate,
        checkOutDate,
        adults,
        currency = 'USD',
        requireRateLinkDates = false,
    } = options;
    const fallbackCurrency = normalizeCurrencyOptional(currency) ?? 'USD';

    let rawRates = [];
    let hotelName = null;
    let entityId = null;
    let wrapperContext = null;
    let sawResultsHeading = false;
    let explicitListPage = false;
    let explicitDetailFalse = false;
    let searchCardsCount = 0;

    if (typeof records === 'string') {
        const parsed = parseEntityHtmlFixture(records);
        rawRates = parsed.items;
        wrapperContext = parsed.observedContext;
        const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(records);
        const h1Text = h1Match ? stripHtmlToVisibleText(h1Match[1]) : '';
        if (h1Text && isResultsListHeading(h1Text)) {
            sawResultsHeading = true;
        } else if (h1Text) {
            hotelName = h1Text;
        }
        const detailHrefMatch = /<a\b[^>]*aria-label=["']Open [^"']*in a new tab\.?["'][^>]*href=["']([^"']+)["']/i.exec(records)
            ?? /<a\b[^>]*href=["']([^"']+)["'][^>]*aria-label=["']Open [^"']*in a new tab\.?["']/i.exec(records);
        if (detailHrefMatch) {
            entityId = decodeEntityIdFromQs(detailHrefMatch[1]);
        }
        if (/\/travel\/search\?/i.test(records) && rawRates.length === 0) {
            searchCardsCount = (records.match(/\/travel\/search\?[^"']*\bqs=/gi) ?? []).length;
        }
    } else if (Array.isArray(records)) {
        rawRates = records;
    } else if (records && typeof records === 'object') {
        const rawHeading = typeof (records.hotelName ?? records.name) === 'string'
            ? (records.hotelName ?? records.name).trim()
            : null;
        if (rawHeading && isResultsListHeading(rawHeading)) {
            sawResultsHeading = true;
            hotelName = null;
        } else {
            hotelName = rawHeading || null;
        }

        entityId = typeof records.entityId === 'string' && records.entityId.trim() !== ''
            ? records.entityId.trim()
            : decodeEntityIdFromQs(records.detailAnchorHref) ?? decodeEntityIdFromQs(records.url) ?? null;

        explicitListPage = records.isListPage === true;
        explicitDetailFalse = records.isDetailView === false;
        searchCardsCount = typeof records.searchCardsCount === 'number' ? records.searchCardsCount : 0;

        rawRates = Array.isArray(records.otaRates)
            ? records.otaRates
            : Array.isArray(records.offers)
                ? records.offers
                : Array.isArray(records.rates)
                    ? records.rates
                    : Array.isArray(records.items)
                        ? records.items
                        : [];
        wrapperContext = records.dateContext ?? records.pageContext ?? records.stayContext ?? {
            checkInDate: records.displayedCheckIn ?? records.checkInDate,
            checkOutDate: records.displayedCheckOut ?? records.checkOutDate,
            adults: records.displayedAdults ?? records.adults,
            dateVerified: records.dateVerified,
        };
    }

    const stayNights = computeStayNights(checkInDate, checkOutDate);
    const normalizedRates = rawRates
        .map((item) => normalizeOtaRateObject(item, fallbackCurrency, stayNights))
        .filter(Boolean);

    const dedupedRates = deduplicateOtaRates(normalizedRates);
    const stayCheck = verifyStayContext({ checkInDate, checkOutDate, adults }, wrapperContext);
    const rowFilter = filterVerifiedOtaRates(dedupedRates, {
        checkInDate,
        checkOutDate,
        nights: stayNights,
        requireRateLinkDates,
    });
    const otaRates = rowFilter.verified ? rowFilter.verifiedRates : [];
    const { bestPrice, officialPrice } = computeRateSummaries(otaRates);
    const parity = computeParityMetrics(otaRates, { officialPrice, nights: stayNights });
    const dateCheckedCount = otaRates.filter((r) => r.dateChecked === true).length;
    const dateVerified = stayCheck.dateVerified && rowFilter.verified;
    const dateFailureReason = !stayCheck.dateVerified
        ? stayCheck.reason
        : (!rowFilter.verified ? rowFilter.reason : null);

    const isListPage = explicitListPage
        || (dedupedRates.length === 0 && (explicitDetailFalse || sawResultsHeading || searchCardsCount > 0));

    return {
        hotelName,
        entityId,
        currency: otaRates[0]?.currency ?? dedupedRates[0]?.currency ?? fallbackCurrency,
        dateVerified,
        dateFailureReason,
        isListPage,
        droppedRates: rowFilter.droppedRates,
        otaRates,
        providerCount: dateCheckedCount,
        lowCoverage: dateCheckedCount < 3,
        bestPrice,
        officialPrice,
        ...parity,
    };
}

/**
 * Computes `bestPrice` and `officialPrice` strictly from `dateChecked === true` rows.
 *
 * @param {Array<{ pricePerNight: number | null, totalStayWithTax: number | null, isOfficial: boolean, dateChecked?: boolean }>} otaRates
 * @returns {{ bestPrice: number | null, officialPrice: number | null }}
 */
function computeRateSummaries(otaRates) {
    let bestPrice = null;
    let officialPrice = null;

    for (const rate of otaRates) {
        if (rate.dateChecked !== true) {
            continue;
        }
        const val = rate.pricePerNight ?? rate.totalStayWithTax;
        if (typeof val !== 'number' || !Number.isFinite(val)) {
            continue;
        }
        if (bestPrice === null || val < bestPrice) {
            bestPrice = val;
        }
        if (rate.isOfficial && (officialPrice === null || val < officialPrice)) {
            officialPrice = val;
        }
    }

    return { bestPrice, officialPrice };
}

/**
 * Computes rate-parity comparison fields (`cheapestProvider`, `isUndercut`, `undercutAmount`,
 * `undercutPercent`) strictly from `dateChecked && priceChecked` rows on the same tax basis
 * (`with_tax` vs `before_tax`). Undercut fields are `null` if `officialPrice` is missing.
 *
 * @param {Array<Record<string, any>>} otaRates
 * @param {{ officialPrice?: number | null, nights?: number }} [options]
 * @returns {{ cheapestProvider: string | null, isUndercut: boolean | null, undercutAmount: number | null, undercutPercent: number | null }}
 */
export function computeParityMetrics(otaRates, options = {}) {
    const list = Array.isArray(otaRates) ? otaRates : [];
    const nights = Number.isInteger(options.nights) && options.nights >= 1 ? options.nights : 1;
    const round2 = (n) => Math.round(n * 100) / 100;

    const getRowBasis = (rate) => {
        if (typeof rate?.totalStayWithTax === 'number' && Number.isFinite(rate.totalStayWithTax)) {
            return 'with_tax';
        }
        if (typeof rate?.totalStayBeforeTax === 'number' && Number.isFinite(rate.totalStayBeforeTax)) {
            return 'before_tax';
        }
        return null;
    };

    const getNightlyValueOnBasis = (rate, basis) => {
        if (basis === 'with_tax') {
            if (typeof rate?.totalStayWithTax !== 'number' || !Number.isFinite(rate.totalStayWithTax)) {
                return null;
            }
            if (typeof rate.pricePerNight === 'number' && Number.isFinite(rate.pricePerNight)) {
                return rate.pricePerNight;
            }
            return nights === 1 ? rate.totalStayWithTax : round2(rate.totalStayWithTax / nights);
        }
        if (basis === 'before_tax') {
            if (typeof rate?.totalStayBeforeTax !== 'number' || !Number.isFinite(rate.totalStayBeforeTax)) {
                return null;
            }
            return nights === 1 ? rate.totalStayBeforeTax : round2(rate.totalStayBeforeTax / nights);
        }
        return null;
    };

    const hasOfficialPrice = typeof options.officialPrice === 'number' && Number.isFinite(options.officialPrice) && options.officialPrice > 0;

    // Identify the official row matching officialPrice to determine its tax basis cleanly.
    let officialBasis = null;
    let officialComparePrice = hasOfficialPrice ? options.officialPrice : null;
    if (hasOfficialPrice) {
        const officialRows = list
            .filter((r) => r && r.isOfficial && r.dateChecked === true)
            .sort((a, b) => (a.pricePerNight ?? a.totalStayWithTax ?? Infinity) - (b.pricePerNight ?? b.totalStayWithTax ?? Infinity));
        const officialRow = officialRows[0] ?? null;
        if (officialRow) {
            officialBasis = getRowBasis(officialRow);
            if (officialBasis === 'before_tax') {
                officialComparePrice = getNightlyValueOnBasis(officialRow, 'before_tax');
            } else if (officialBasis === 'with_tax') {
                officialComparePrice = getNightlyValueOnBasis(officialRow, 'with_tax') ?? options.officialPrice;
            }
        } else {
            officialBasis = 'with_tax';
        }
    }

    const bothChecked = list.filter((r) => r && r.dateChecked === true && r.priceChecked === true);
    const activeBasis = officialBasis ?? (bothChecked.some((r) => getRowBasis(r) === 'with_tax') ? 'with_tax' : 'before_tax');

    let cheapestProvider = null;
    let cheapestVal = null;
    for (const rate of bothChecked) {
        const val = getNightlyValueOnBasis(rate, activeBasis);
        if (val === null) {
            continue;
        }
        if (cheapestVal === null || val < cheapestVal) {
            cheapestVal = val;
            cheapestProvider = rate.provider ?? null;
        }
    }

    if (!hasOfficialPrice || officialComparePrice === null || officialComparePrice <= 0 || cheapestVal === null) {
        return {
            cheapestProvider,
            isUndercut: null,
            undercutAmount: null,
            undercutPercent: null,
        };
    }

    const rawDiff = officialComparePrice - cheapestVal;
    if (rawDiff > 0) {
        const undercutAmount = round2(rawDiff);
        const undercutPercent = round2((rawDiff / officialComparePrice) * 100);
        return {
            cheapestProvider,
            isUndercut: true,
            undercutAmount,
            undercutPercent,
        };
    }

    return {
        cheapestProvider,
        isUndercut: false,
        undercutAmount: 0,
        undercutPercent: 0,
    };
}

/**
 * Merges RPC-extracted and DOM-extracted results deterministically (RPC first, DOM fallback),
 * enforcing zero-item and unverified-date guards so empty or wrong-date runs cannot be emitted as valid.
 *
 * @param {{
 *   rpcItems?: unknown,
 *   domItems?: unknown,
 *   mode?: 'search' | 'entity',
 *   maxHotelsPerQuery?: number,
 *   dateContext?: Record<string, unknown>,
 * }} [params]
 */
export function mergeExtractionResults({
    rpcItems = [],
    domItems = [],
    mode = 'search',
    maxHotelsPerQuery,
    dateContext = null,
} = {}) {
    if (mode !== 'search' && mode !== 'entity') {
        throw new Error(`Invalid merge mode "${String(mode)}". Expected "search" or "entity".`);
    }

    const resolvedDateVerified = resolveMergedDateVerification({ rpcItems, domItems, dateContext });

    if (mode === 'search') {
        const rpcHotels = extractRpcHotelList(rpcItems);
        const domHotels = extractDomHotelList(domItems);

        const merged = mergeHotelLists(rpcHotels, domHotels);
        const capped = (typeof maxHotelsPerQuery === 'number' && Number.isInteger(maxHotelsPerQuery) && maxHotelsPerQuery >= 1)
            ? merged.slice(0, maxHotelsPerQuery)
            : merged;

        const sourceUsed = determineSourceUsed(rpcHotels.length > 0, domHotels.length > 0);

        if (capped.length === 0) {
            return {
                valid: false,
                reason: 'empty_extraction',
                mode,
                sourceUsed,
                dateVerified: resolvedDateVerified,
                items: [],
                rejectedCount: 0,
            };
        }

        const searchPriceCheck = verifySearchPriceDates(
            capped,
            dateContext?.checkInDate,
            dateContext?.checkOutDate,
            { requirePriceDates: Boolean(dateContext?.requirePriceDates) },
        );

        if (!resolvedDateVerified || !searchPriceCheck.verified) {
            const mismatchDetails = searchPriceCheck.mismatchedItems.length > 0
                ? searchPriceCheck.mismatchedItems
                : [{
                    name: 'page_stay_controls',
                    expectedCheckIn: dateContext?.checkInDate ?? null,
                    expectedCheckOut: dateContext?.checkOutDate ?? null,
                    decodedCheckIn: dateContext?.displayedCheckIn ?? null,
                    decodedCheckOut: dateContext?.displayedCheckOut ?? null,
                }];
            return {
                valid: false,
                reason: !searchPriceCheck.verified
                    ? (searchPriceCheck.reason || 'search_price_date_mismatch')
                    : 'unverified_dates',
                mode,
                sourceUsed,
                dateVerified: false,
                items: [],
                rejectedCount: capped.length,
                mismatchDetails,
            };
        }

        return {
            valid: true,
            reason: null,
            mode,
            sourceUsed,
            dateVerified: true,
            items: capped.map((item) => ({ ...item, dateVerified: true })),
            rejectedCount: 0,
        };
    }

    // Entity OTA rate-parity mode
    const stayNights = computeStayNights(dateContext?.checkInDate, dateContext?.checkOutDate);
    const rpcRates = extractRpcRateList(rpcItems, stayNights);
    const domRates = extractDomRateList(domItems, stayNights);
    const mergedRates = mergeOtaRateLists(rpcRates, domRates);
    const sourceUsed = determineSourceUsed(rpcRates.length > 0, domRates.length > 0);

    const domName = domItems && !Array.isArray(domItems) && !isResultsListHeading(domItems.hotelName)
        ? domItems.hotelName
        : null;
    const rpcName = rpcItems && !Array.isArray(rpcItems) && !isResultsListHeading(rpcItems.hotelName)
        ? rpcItems.hotelName
        : null;
    const hotelName = domName ?? rpcName ?? null;

    const domEntityId = domItems && !Array.isArray(domItems) ? domItems.entityId : null;
    const rpcEntityId = rpcItems && !Array.isArray(rpcItems) ? rpcItems.entityId : null;
    const entityId = domEntityId ?? rpcEntityId ?? null;

    const isDomListPage = Boolean(domItems && !Array.isArray(domItems) && domItems.isListPage === true);
    const domDropped = (domItems && !Array.isArray(domItems) && Array.isArray(domItems.droppedRates))
        ? domItems.droppedRates
        : [];
    const domFailReason = (domItems && !Array.isArray(domItems) && typeof domItems.dateFailureReason === 'string')
        ? domItems.dateFailureReason
        : null;
    const formatMismatch = (d) => {
        if (d.expectedPrice !== undefined || d.decodedPrice !== undefined) {
            return {
                name: d.provider,
                expectedPrice: d.expectedPrice ?? null,
                decodedPrice: d.decodedPrice ?? null,
                currency: d.currency ?? null,
            };
        }
        return {
            name: d.provider,
            expectedCheckIn: d.expectedCheckIn ?? dateContext?.checkInDate ?? null,
            expectedCheckOut: d.expectedCheckOut ?? dateContext?.checkOutDate ?? null,
            decodedCheckIn: d.decodedCheckIn ?? null,
            decodedCheckOut: d.decodedCheckOut ?? null,
        };
    };

    if (mergedRates.length === 0) {
        const reason = isDomListPage
            ? 'entity_list_page'
            : (domFailReason || (!resolvedDateVerified ? 'unverified_dates' : 'empty_extraction'));
        const mismatchDetails = domDropped.length > 0
            ? domDropped.map(formatMismatch)
            : [];
        return {
            valid: false,
            reason,
            mode,
            sourceUsed,
            dateVerified: reason === 'empty_extraction' || reason === 'entity_list_page' ? resolvedDateVerified : false,
            hotelName,
            entityId,
            otaRates: [],
            providerCount: 0,
            lowCoverage: false,
            bestPrice: null,
            officialPrice: null,
            rejectedCount: domDropped.length,
            droppedRates: domDropped,
            ...(mismatchDetails.length > 0 ? { mismatchDetails } : {}),
        };
    }

    const rowFilter = filterVerifiedOtaRates(mergedRates, {
        checkInDate: dateContext?.checkInDate,
        checkOutDate: dateContext?.checkOutDate,
        nights: stayNights,
        requireRateLinkDates: Boolean(dateContext?.requireRateLinkDates),
    });
    const combinedDropped = [...domDropped, ...rowFilter.droppedRates];

    if (!resolvedDateVerified || !rowFilter.verified) {
        const mismatchDetails = combinedDropped.length > 0
            ? combinedDropped.map(formatMismatch)
            : [{
                name: 'page_stay_controls',
                expectedCheckIn: dateContext?.checkInDate ?? null,
                expectedCheckOut: dateContext?.checkOutDate ?? null,
                decodedCheckIn: dateContext?.displayedCheckIn ?? null,
                decodedCheckOut: dateContext?.displayedCheckOut ?? null,
                expectedAdults: dateContext?.adults ?? null,
                decodedAdults: dateContext?.displayedAdults ?? null,
            }];
        return {
            valid: false,
            reason: !rowFilter.verified
                ? (rowFilter.reason || 'rate_link_date_mismatch')
                : 'unverified_dates',
            mode,
            sourceUsed,
            dateVerified: false,
            hotelName,
            entityId,
            otaRates: [],
            providerCount: 0,
            lowCoverage: false,
            bestPrice: null,
            officialPrice: null,
            cheapestProvider: null,
            isUndercut: null,
            undercutAmount: null,
            undercutPercent: null,
            rejectedCount: mergedRates.length + domDropped.length,
            droppedRates: combinedDropped,
            mismatchDetails,
        };
    }

    const verifiedRates = rowFilter.verifiedRates;
    const dateCheckedCount = verifiedRates.filter((r) => r.dateChecked === true).length;
    const { bestPrice, officialPrice } = computeRateSummaries(verifiedRates);
    const parity = computeParityMetrics(verifiedRates, { officialPrice, nights: stayNights });
    return {
        valid: true,
        reason: null,
        mode,
        sourceUsed,
        dateVerified: true,
        hotelName,
        entityId,
        otaRates: verifiedRates,
        providerCount: dateCheckedCount,
        lowCoverage: dateCheckedCount < 3,
        bestPrice,
        officialPrice,
        ...parity,
        droppedRates: combinedDropped,
        rejectedCount: combinedDropped.length,
    };
}

/**
 * @param {{ rpcItems: unknown, domItems: unknown, dateContext: Record<string, unknown> | null }} args
 * @returns {boolean}
 */
function resolveMergedDateVerification({ rpcItems, domItems, dateContext }) {
    if (dateContext && typeof dateContext === 'object') {
        if (typeof dateContext.dateVerified === 'boolean') {
            if (!dateContext.dateVerified) {
                return false;
            }
            // Also verify individual DOM items weren't flagged false.
            const domList = Array.isArray(domItems) ? domItems : domItems?.items;
            if (Array.isArray(domList) && domList.some((x) => x && x.dateVerified === false)) {
                return false;
            }
            if (domItems && !Array.isArray(domItems) && domItems.dateVerified === false) {
                return false;
            }
            return true;
        }

        if (dateContext.expected && dateContext.observed) {
            return verifyStayContext(dateContext.expected, dateContext.observed).dateVerified;
        }

        if (dateContext.checkInDate && dateContext.checkOutDate) {
            return verifyStayContext(
                {
                    checkInDate: dateContext.checkInDate,
                    checkOutDate: dateContext.checkOutDate,
                    adults: dateContext.adults,
                },
                {
                    displayedCheckIn: dateContext.displayedCheckIn ?? dateContext.observedCheckIn,
                    displayedCheckOut: dateContext.displayedCheckOut ?? dateContext.observedCheckOut,
                    displayedAdults: dateContext.displayedAdults ?? dateContext.observedAdults,
                },
            ).dateVerified;
        }
    }

    if (domItems && !Array.isArray(domItems) && typeof domItems.dateVerified === 'boolean') {
        return domItems.dateVerified;
    }

    const domList = Array.isArray(domItems) ? domItems : null;
    if (domList && domList.length > 0) {
        return domList.every((item) => item && item.dateVerified === true);
    }

    if (rpcItems && !Array.isArray(rpcItems) && typeof rpcItems.dateVerified === 'boolean') {
        return rpcItems.dateVerified;
    }

    return false;
}

/**
 * @param {unknown} rpcItems
 * @returns {Array<Record<string, any>>}
 */
function extractRpcHotelList(rpcItems) {
    if (Array.isArray(rpcItems)) {
        return deduplicateHotels(rpcItems.map((item) => ({ ...item, otaRates: [], source: item.source ?? 'rpc' })));
    }
    if (rpcItems && typeof rpcItems === 'object' && Array.isArray(rpcItems.hotels)) {
        return deduplicateHotels(rpcItems.hotels.map((item) => ({ ...item, otaRates: [], source: 'rpc' })));
    }
    return [];
}

/**
 * @param {unknown} domItems
 * @returns {Array<Record<string, any>>}
 */
function extractDomHotelList(domItems) {
    if (Array.isArray(domItems)) {
        return deduplicateHotels(domItems.map((item) => ({ ...item, otaRates: [], source: item.source ?? 'dom' })));
    }
    if (domItems && typeof domItems === 'object' && Array.isArray(domItems.items)) {
        return deduplicateHotels(domItems.items.map((item) => ({ ...item, otaRates: [], source: 'dom' })));
    }
    return [];
}

/**
 * @param {unknown} rpcItems
 */
function extractRpcRateList(rpcItems, nights = 1) {
    if (Array.isArray(rpcItems)) {
        const rates = [];
        for (const item of rpcItems) {
            if (item && Array.isArray(item.otaRates)) {
                rates.push(...item.otaRates.map((r) => normalizeOtaRateObject(r, null, nights)).filter(Boolean));
            } else {
                const normalized = normalizeOtaRateObject(item, null, nights);
                if (normalized) {
                    rates.push(normalized);
                }
            }
        }
        return deduplicateOtaRates(rates);
    }
    if (rpcItems && typeof rpcItems === 'object') {
        if (Array.isArray(rpcItems.otaRates)) {
            return deduplicateOtaRates(rpcItems.otaRates.map((r) => normalizeOtaRateObject(r, null, nights)).filter(Boolean));
        }
        if (Array.isArray(rpcItems.hotels) && rpcItems.hotels[0]?.otaRates) {
            return deduplicateOtaRates(rpcItems.hotels[0].otaRates.map((r) => normalizeOtaRateObject(r, null, nights)).filter(Boolean));
        }
    }
    return [];
}

/**
 * @param {unknown} domItems
 * @param {number} [nights=1]
 */
function extractDomRateList(domItems, nights = 1) {
    if (Array.isArray(domItems)) {
        return deduplicateOtaRates(domItems.map((r) => normalizeOtaRateObject(r, null, nights)).filter(Boolean));
    }
    if (domItems && typeof domItems === 'object' && Array.isArray(domItems.otaRates)) {
        return deduplicateOtaRates(domItems.otaRates.map((r) => normalizeOtaRateObject(r, null, nights)).filter(Boolean));
    }
    return [];
}

/**
 * Merges RPC and DOM hotel lists with RPC fields taking precedence.
 *
 * @param {Array<Record<string, any>>} rpcHotels
 * @param {Array<Record<string, any>>} domHotels
 * @returns {Array<Record<string, any>>}
 */
function mergeHotelLists(rpcHotels, domHotels) {
    const merged = new Map();

    const makeKey = (hotel) => (hotel.entityId ? `id:${hotel.entityId}` : `name:${hotel.name.toLowerCase()}`);

    for (const hotel of rpcHotels) {
        merged.set(makeKey(hotel), { ...hotel, otaRates: [], source: 'rpc' });
    }

    for (const domHotel of domHotels) {
        const keyById = domHotel.entityId ? `id:${domHotel.entityId}` : null;
        const keyByName = `name:${domHotel.name.toLowerCase()}`;
        const matchedKey = (keyById && merged.has(keyById))
            ? keyById
            : [...merged.entries()].find(([, v]) => v.name.toLowerCase() === domHotel.name.toLowerCase())?.[0];

        if (matchedKey) {
            const existing = merged.get(matchedKey);
            merged.set(matchedKey, {
                ...existing,
                entityId: existing.entityId ?? domHotel.entityId ?? null,
                url: existing.url ?? domHotel.url ?? null,
                price: existing.price ?? domHotel.price ?? null,
                price2: existing.price2 ?? domHotel.price2 ?? null,
                currency: existing.currency ?? domHotel.currency ?? null,
                rating: existing.rating ?? domHotel.rating ?? null,
                reviewCount: existing.reviewCount ?? domHotel.reviewCount ?? null,
                hotelClass: existing.hotelClass ?? domHotel.hotelClass ?? null,
                address: existing.address ?? domHotel.address ?? null,
                amenities: existing.amenities?.length ? existing.amenities : (domHotel.amenities ?? []),
                otaRates: [],
                source: 'rpc+dom',
            });
        } else {
            merged.set(keyById ?? keyByName, { ...domHotel, otaRates: [], source: 'dom' });
        }
    }

    return [...merged.values()];
}

/**
 * Merges RPC and DOM OTA rates (RPC first, DOM fills missing providers or missing otaUrl/price2).
 *
 * @param {Array<Record<string, any>>} rpcRates
 * @param {Array<Record<string, any>>} domRates
 */
function mergeOtaRateLists(rpcRates, domRates) {
    const byProvider = new Map();

    const makeKey = (r) => `${r.provider.toLowerCase()}|${r.isOfficial ? '1' : '0'}`;

    for (const rate of rpcRates) {
        byProvider.set(makeKey(rate), { ...rate });
    }

    for (const domRate of domRates) {
        const key = makeKey(domRate);
        const existing = byProvider.get(key);
        if (existing) {
            byProvider.set(key, {
                ...existing,
                pricePerNight: existing.pricePerNight ?? domRate.pricePerNight ?? null,
                totalStayWithTax: existing.totalStayWithTax ?? domRate.totalStayWithTax ?? null,
                totalStayBeforeTax: existing.totalStayBeforeTax ?? domRate.totalStayBeforeTax ?? null,
                currency: existing.currency ?? domRate.currency ?? null,
                otaUrl: existing.otaUrl ?? domRate.otaUrl ?? null,
            });
        } else {
            byProvider.set(key, { ...domRate });
        }
    }

    return deduplicateOtaRates([...byProvider.values()]);
}

/**
 * @param {boolean} hasRpc
 * @param {boolean} hasDom
 * @returns {'hybrid' | 'rpc' | 'dom' | 'none'}
 */
function determineSourceUsed(hasRpc, hasDom) {
    if (hasRpc && hasDom) {
        return 'hybrid';
    }
    if (hasRpc) {
        return 'rpc';
    }
    if (hasDom) {
        return 'dom';
    }
    return 'none';
}
