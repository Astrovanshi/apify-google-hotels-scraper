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

/**
 * @param {unknown} raw
 * @param {string | null} [fallbackCurrency=null]
 * @returns {{ provider: string, price: number | null, price2: number | null, currency: string | null, isOfficial: boolean, otaUrl: string | null } | null}
 */
function normalizeOtaRateObject(raw, fallbackCurrency = null) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }

    const providerRaw = raw.provider ?? raw.partner ?? raw.vendor ?? raw.source ?? raw.otaName ?? raw.name;
    if (typeof providerRaw !== 'string' || providerRaw.trim() === '') {
        return null;
    }
    const provider = providerRaw.trim();

    const rawPrice1 = raw.price ?? raw.nightlyPrice ?? raw.basePrice ?? raw.rate;
    const rawPrice2 = raw.price2 ?? raw.totalPrice ?? raw.taxesIncludedPrice ?? raw.afterTaxPrice ?? null;

    const p1 = parsePriceValue(rawPrice1, raw.currency ?? fallbackCurrency);
    const p2 = parsePriceValue(rawPrice2, raw.currency ?? p1?.currency ?? fallbackCurrency);

    const price = p1 ? p1.amount : null;
    const price2 = p2 ? p2.amount : null;
    const otaUrl = normalizeOtaUrl(raw.otaUrl ?? raw.url ?? raw.link ?? raw.clickUrl ?? null);

    if (price === null && price2 === null) {
        return null;
    }

    const currency = normalizeCurrencyOptional(raw.currency) ?? p1?.currency ?? p2?.currency ?? normalizeCurrencyOptional(fallbackCurrency);
    const isOfficial = Boolean(
        raw.isOfficial === true
        || raw.official === true
        || /\bofficial\s*(?:site|website|hotel)\b/i.test(provider)
        || (typeof raw.badge === 'string' && /official/i.test(raw.badge)),
    );

    return {
        provider,
        price,
        price2,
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
 * @returns {{ provider: string, price: number | null, price2: number | null, currency: string | null, isOfficial: boolean, otaUrl: string | null } | null}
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
        price: prices[0].amount,
        price2: prices[1] ? prices[1].amount : null,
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
        const key = rate.price !== null
            ? `${rate.provider.toLowerCase()}|${rate.isOfficial ? '1' : '0'}|${rate.price}`
            : `${rate.provider.toLowerCase()}|${rate.isOfficial ? '1' : '0'}||${rate.price2 ?? ''}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, rate);
        } else {
            byKey.set(key, {
                ...existing,
                price2: existing.price2 ?? rate.price2 ?? null,
                currency: existing.currency ?? rate.currency ?? null,
                otaUrl: existing.otaUrl ?? rate.otaUrl ?? null,
            });
        }
    }

    return [...byKey.values()].sort((a, b) => {
        const pa = a.price ?? a.price2 ?? Number.POSITIVE_INFINITY;
        const pb = b.price ?? b.price2 ?? Number.POSITIVE_INFINITY;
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

        const { dateVerified } = verifyStayContext(
            { checkInDate, checkOutDate, adults },
            itemContext,
        );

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
        const href = hrefMatch ? hrefMatch[1] : null;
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
        while ((match = clkRe.exec(html)) !== null) {
            const attrs = match[1];
            const href = match[2];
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

            if (provider && uniquePrices.length > 0) {
                items.push({
                    provider,
                    price: uniquePrices[0],
                    price2: uniquePrices.length > 1 ? uniquePrices[uniquePrices.length - 1] : null,
                    isOfficial,
                    otaUrl: href,
                });
            }
        }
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
 * }} [options]
 * @returns {{
 *   hotelName: string | null,
 *   entityId: string | null,
 *   currency: string,
 *   dateVerified: boolean,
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
    } = options;
    const fallbackCurrency = normalizeCurrencyOptional(currency) ?? 'USD';

    let rawRates = [];
    let hotelName = null;
    let entityId = null;
    let wrapperContext = null;

    if (typeof records === 'string') {
        const parsed = parseEntityHtmlFixture(records);
        rawRates = parsed.items;
        wrapperContext = parsed.observedContext;
    } else if (Array.isArray(records)) {
        rawRates = records;
    } else if (records && typeof records === 'object') {
        hotelName = typeof (records.hotelName ?? records.name) === 'string'
            ? (records.hotelName ?? records.name).trim()
            : null;
        entityId = typeof records.entityId === 'string' && records.entityId.trim() !== ''
            ? records.entityId.trim()
            : null;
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

    const normalizedRates = rawRates
        .map((item) => normalizeOtaRateObject(item, fallbackCurrency))
        .filter(Boolean);

    const otaRates = deduplicateOtaRates(normalizedRates);
    const { bestPrice, officialPrice } = computeRateSummaries(otaRates);
    const { dateVerified } = verifyStayContext({ checkInDate, checkOutDate, adults }, wrapperContext);

    return {
        hotelName,
        entityId,
        currency: otaRates[0]?.currency ?? fallbackCurrency,
        dateVerified,
        otaRates,
        bestPrice,
        officialPrice,
    };
}

/**
 * @param {Array<{ price: number | null, price2: number | null, isOfficial: boolean }>} otaRates
 * @returns {{ bestPrice: number | null, officialPrice: number | null }}
 */
function computeRateSummaries(otaRates) {
    let bestPrice = null;
    let officialPrice = null;

    for (const rate of otaRates) {
        const val = rate.price ?? rate.price2;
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

        if (!resolvedDateVerified) {
            return {
                valid: false,
                reason: 'unverified_dates',
                mode,
                sourceUsed,
                dateVerified: false,
                items: [],
                rejectedCount: capped.length,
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
    const rpcRates = extractRpcRateList(rpcItems);
    const domRates = extractDomRateList(domItems);
    const mergedRates = mergeOtaRateLists(rpcRates, domRates);
    const sourceUsed = determineSourceUsed(rpcRates.length > 0, domRates.length > 0);

    const hotelName = (rpcItems && !Array.isArray(rpcItems) ? (rpcItems.hotelName ?? rpcItems.hotels?.[0]?.name) : null)
        ?? (domItems && !Array.isArray(domItems) ? domItems.hotelName : null)
        ?? null;
    const entityId = (rpcItems && !Array.isArray(rpcItems) ? (rpcItems.entityId ?? rpcItems.hotels?.[0]?.entityId) : null)
        ?? (domItems && !Array.isArray(domItems) ? domItems.entityId : null)
        ?? null;

    if (mergedRates.length === 0) {
        return {
            valid: false,
            reason: 'empty_extraction',
            mode,
            sourceUsed,
            dateVerified: resolvedDateVerified,
            hotelName,
            entityId,
            otaRates: [],
            bestPrice: null,
            officialPrice: null,
            rejectedCount: 0,
        };
    }

    if (!resolvedDateVerified) {
        return {
            valid: false,
            reason: 'unverified_dates',
            mode,
            sourceUsed,
            dateVerified: false,
            hotelName,
            entityId,
            otaRates: [],
            bestPrice: null,
            officialPrice: null,
            rejectedCount: mergedRates.length,
        };
    }

    const { bestPrice, officialPrice } = computeRateSummaries(mergedRates);
    return {
        valid: true,
        reason: null,
        mode,
        sourceUsed,
        dateVerified: true,
        hotelName,
        entityId,
        otaRates: mergedRates,
        bestPrice,
        officialPrice,
        rejectedCount: 0,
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
function extractRpcRateList(rpcItems) {
    if (Array.isArray(rpcItems)) {
        const rates = [];
        for (const item of rpcItems) {
            if (item && Array.isArray(item.otaRates)) {
                rates.push(...item.otaRates);
            } else {
                const normalized = normalizeOtaRateObject(item);
                if (normalized) {
                    rates.push(normalized);
                }
            }
        }
        return deduplicateOtaRates(rates);
    }
    if (rpcItems && typeof rpcItems === 'object') {
        if (Array.isArray(rpcItems.otaRates)) {
            return deduplicateOtaRates(rpcItems.otaRates.map((r) => normalizeOtaRateObject(r)).filter(Boolean));
        }
        if (Array.isArray(rpcItems.hotels) && rpcItems.hotels[0]?.otaRates) {
            return deduplicateOtaRates(rpcItems.hotels[0].otaRates.map((r) => normalizeOtaRateObject(r)).filter(Boolean));
        }
    }
    return [];
}

/**
 * @param {unknown} domItems
 */
function extractDomRateList(domItems) {
    if (Array.isArray(domItems)) {
        return deduplicateOtaRates(domItems.map((r) => normalizeOtaRateObject(r)).filter(Boolean));
    }
    if (domItems && typeof domItems === 'object' && Array.isArray(domItems.otaRates)) {
        return deduplicateOtaRates(domItems.otaRates.map((r) => normalizeOtaRateObject(r)).filter(Boolean));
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
                price: existing.price ?? domRate.price ?? null,
                price2: existing.price2 ?? domRate.price2 ?? null,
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
