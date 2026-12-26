const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const HL_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const URL_LIKE_RE = /^https?:\/\//i;
const GOOGLE_HOTELS_BASE = 'https://www.google.com/travel/hotels';
const MS_PER_DAY = 86_400_000;

export class InputValidationError extends Error {
    /**
     * @param {string} message
     * @param {string} [field]
     */
    constructor(message, field) {
        super(message);
        this.name = 'InputValidationError';
        if (field !== undefined) {
            this.field = field;
        }
    }
}

/**
 * Validates an ISO-8601 calendar date string (YYYY-MM-DD).
 * Rejects malformed strings and nonexistent calendar dates (e.g., 2026-02-30).
 *
 * @param {unknown} value
 * @param {string} [fieldName='date']
 * @returns {{ dateStr: string, utcMs: number }}
 */
export function validateDateString(value, fieldName = 'date') {
    if (typeof value !== 'string') {
        throw new InputValidationError(`${fieldName} must be an ISO YYYY-MM-DD string.`, fieldName);
    }

    const match = ISO_DATE_RE.exec(value);
    if (!match) {
        throw new InputValidationError(`${fieldName} must strictly match YYYY-MM-DD (got "${value}").`, fieldName);
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    if (year < 1970) {
        throw new InputValidationError(`${fieldName} year must be >= 1970 (got "${value}").`, fieldName);
    }

    const utcDate = new Date(Date.UTC(year, month - 1, day));
    if (
        utcDate.getUTCFullYear() !== year
        || utcDate.getUTCMonth() !== month - 1
        || utcDate.getUTCDate() !== day
    ) {
        throw new InputValidationError(`${fieldName} is not a valid calendar date (got "${value}").`, fieldName);
    }

    return { dateStr: value, utcMs: utcDate.getTime() };
}

function isMissingDateInput(value) {
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/**
 * Validates checkInDate and checkOutDate and ensures checkOutDate > checkInDate.
 * If both are omitted/empty, defaults to check-in = today + 30 days and check-out = check-in + 1 day.
 * Rejects if only one of the two dates is provided.
 *
 * @param {unknown} checkInDate
 * @param {unknown} checkOutDate
 * @param {{ nowMs?: number }} [options]
 * @returns {{ checkInDate: string, checkOutDate: string, nights: number }}
 */
export function validateDateRange(checkInDate, checkOutDate, options = {}) {
    const missingIn = isMissingDateInput(checkInDate);
    const missingOut = isMissingDateInput(checkOutDate);

    if (missingIn && missingOut) {
        const baseMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
        const now = new Date(baseMs);
        const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        const checkInUtcMs = todayUtcMs + 30 * MS_PER_DAY;
        const checkOutUtcMs = checkInUtcMs + MS_PER_DAY;
        return {
            checkInDate: new Date(checkInUtcMs).toISOString().slice(0, 10),
            checkOutDate: new Date(checkOutUtcMs).toISOString().slice(0, 10),
            nights: 1,
        };
    }

    if (!missingIn && missingOut) {
        validateDateString(checkInDate, 'checkInDate');
        throw new InputValidationError(
            'checkOutDate is required when checkInDate is provided.',
            'checkOutDate',
        );
    }

    if (missingIn && !missingOut) {
        validateDateString(checkOutDate, 'checkOutDate');
        throw new InputValidationError(
            'checkInDate is required when checkOutDate is provided.',
            'checkInDate',
        );
    }

    const checkIn = validateDateString(checkInDate, 'checkInDate');
    const checkOut = validateDateString(checkOutDate, 'checkOutDate');

    if (checkOut.utcMs <= checkIn.utcMs) {
        throw new InputValidationError(
            `checkOutDate (${checkOut.dateStr}) must be strictly after checkInDate (${checkIn.dateStr}).`,
            'checkOutDate',
        );
    }

    const nights = Math.round((checkOut.utcMs - checkIn.utcMs) / MS_PER_DAY);
    return {
        checkInDate: checkIn.dateStr,
        checkOutDate: checkOut.dateStr,
        nights,
    };
}

/**
 * Validates adults count (safe integer >= 1).
 *
 * @param {unknown} adults
 * @returns {number}
 */
export function validateAdults(adults) {
    if (typeof adults !== 'number' || !Number.isInteger(adults) || adults < 1) {
        throw new InputValidationError(`adults must be an integer >= 1 (got ${String(adults)}).`, 'adults');
    }
    return adults;
}

/**
 * Validates and normalizes an ISO-4217 3-letter currency code.
 *
 * @param {unknown} currency
 * @returns {string}
 */
export function validateCurrency(currency) {
    if (typeof currency !== 'string' || !CURRENCY_RE.test(currency.trim())) {
        throw new InputValidationError(`currency must be a 3-letter ISO code (got ${String(currency)}).`, 'currency');
    }
    return currency.trim().toUpperCase();
}

/**
 * Validates and normalizes a 2-letter ISO-3166-1 alpha-2 country code.
 * Defaults empty/null/undefined values to 'US'.
 *
 * @param {unknown} proxyCountry
 * @returns {string}
 */
export function validateCountryCode(proxyCountry) {
    if (proxyCountry === undefined || proxyCountry === null) {
        return 'US';
    }
    if (typeof proxyCountry !== 'string') {
        throw new InputValidationError(`proxyCountry must be a 2-letter ISO country code.`, 'proxyCountry');
    }
    const trimmed = proxyCountry.trim();
    if (trimmed === '') {
        return 'US';
    }
    if (!COUNTRY_RE.test(trimmed)) {
        throw new InputValidationError(
            `proxyCountry must be a 2-letter ISO country code (got "${proxyCountry}").`,
            'proxyCountry',
        );
    }
    return trimmed.toUpperCase();
}

/**
 * Validates a non-empty search/entity string list.
 *
 * @param {unknown} list
 * @param {string} fieldName
 * @returns {string[]}
 */
function validateTargetList(list, fieldName) {
    if (list === undefined) {
        return [];
    }
    if (!Array.isArray(list)) {
        throw new InputValidationError(`${fieldName} must be an array of strings.`, fieldName);
    }
    return list.map((item, idx) => {
        if (typeof item !== 'string' || item.trim() === '') {
            throw new InputValidationError(`${fieldName}[${idx}] must be a non-empty string.`, fieldName);
        }
        const trimmed = item.trim();
        if (URL_LIKE_RE.test(trimmed)) {
            throw new InputValidationError(
                `${fieldName}[${idx}] must be a query or entity identifier, not a raw URL.`,
                fieldName,
            );
        }
        return trimmed;
    });
}

/**
 * Validates and normalizes Actor input parameters.
 *
 * @param {Record<string, unknown>} input
 * @param {{ requireTargets?: boolean }} [options]
 */
export function validateInput(input, options = {}) {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw new InputValidationError('Input must be a JSON object.');
    }

    const { requireTargets = false, nowMs } = options;
    const { checkInDate, checkOutDate, nights } = validateDateRange(input.checkInDate, input.checkOutDate, { nowMs });

    const adults = input.adults === undefined ? 2 : validateAdults(input.adults);
    const currency = input.currency === undefined ? 'USD' : validateCurrency(input.currency);
    const maxHotelsPerQuery = input.maxHotelsPerQuery === undefined
        ? 20
        : validatePositiveInt(input.maxHotelsPerQuery, 'maxHotelsPerQuery');

    if (input.queries !== undefined) {
        if (!Array.isArray(input.queries) || input.queries.length > 0) {
            throw new InputValidationError(
                'Search mode ("queries") is disabled because Google Hotels search results can display stale promotional prices; pass hotel entity IDs ("Ch...") or exact hotel names in "entities" instead.',
                'queries',
            );
        }
    }

    const queries = [];
    const entities = validateTargetList(input.entities, 'entities');

    if (requireTargets && entities.length === 0) {
        throw new InputValidationError(
            'At least one hotel entry in "entities" is required (search mode "queries" is disabled).',
            'entities',
        );
    }

    const proxyCountry = validateCountryCode(input.proxyCountry);
    const enableResidentialFallback = input.enableResidentialFallback === undefined
        ? true
        : validateBoolean(input.enableResidentialFallback, 'enableResidentialFallback');

    const hl = input.hl === undefined ? 'en' : validateLanguageTag(input.hl);

    return {
        queries,
        entities,
        checkInDate,
        checkOutDate,
        nights,
        adults,
        currency,
        maxHotelsPerQuery,
        proxyCountry,
        enableResidentialFallback,
        hl,
    };
}

/**
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {number}
 */
function validatePositiveInt(value, fieldName) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
        throw new InputValidationError(`${fieldName} must be an integer >= 1 (got ${String(value)}).`, fieldName);
    }
    return value;
}

/**
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {boolean}
 */
function validateBoolean(value, fieldName) {
    if (typeof value !== 'boolean') {
        throw new InputValidationError(`${fieldName} must be a boolean (got ${typeof value}).`, fieldName);
    }
    return value;
}

/**
 * @param {unknown} hl
 * @returns {string}
 */
function validateLanguageTag(hl) {
    if (typeof hl !== 'string' || !HL_RE.test(hl.trim())) {
        throw new InputValidationError(`hl must be a valid BCP-47 language tag (got ${String(hl)}).`, 'hl');
    }
    return hl.trim().toLowerCase();
}

/**
 * Distinguishes encoded Google Hotels entity IDs (e.g., ChIJ..., ChkI..., ChgI...)
 * from human hotel names that happen to start with "Ch" (e.g., "Chateau Marmont").
 *
 * @param {string} entity
 * @returns {boolean}
 */
export function isGoogleEntityId(entity) {
    if (typeof entity !== 'string') {
        return false;
    }
    const trimmed = entity.trim();
    if (!/^Ch[A-Za-z0-9_-]{4,}$/.test(trimmed)) {
        return false;
    }
    const tail = trimmed.slice(2);
    return trimmed.length >= 16 || /[A-Z0-9_]/.test(tail);
}

/**
 * Builds a deterministic Google Hotels city/query search URL.
 *
 * @param {{
 *   query: string,
 *   checkInDate: string,
 *   checkOutDate: string,
 *   adults?: number,
 *   currency?: string,
 *   hl?: string,
 *   gl?: string,
 * }} params
 * @returns {string}
 */
export function buildSearchUrl(params) {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        throw new InputValidationError('buildSearchUrl requires a parameter object.');
    }
    if (typeof params.query !== 'string' || params.query.trim() === '') {
        throw new InputValidationError('query must be a non-empty string.', 'query');
    }
    const query = params.query.trim();
    if (URL_LIKE_RE.test(query)) {
        throw new InputValidationError('query must be a search phrase, not a raw URL.', 'query');
    }

    const { checkInDate, checkOutDate } = validateDateRange(params.checkInDate, params.checkOutDate);
    const adults = params.adults === undefined ? 2 : validateAdults(params.adults);
    const currency = params.currency === undefined ? 'USD' : validateCurrency(params.currency);
    const hl = params.hl === undefined ? 'en' : validateLanguageTag(params.hl);
    const gl = params.gl === undefined ? undefined : validateCountryCode(params.gl).toLowerCase();

    const url = new URL(GOOGLE_HOTELS_BASE);
    url.searchParams.set('q', query);
    url.searchParams.set('checkin', checkInDate);
    url.searchParams.set('checkout', checkOutDate);
    url.searchParams.set('adults', String(adults));
    url.searchParams.set('curr', currency);
    url.searchParams.set('hl', hl);
    if (gl !== undefined) {
        url.searchParams.set('gl', gl);
    }

    return url.toString();
}

/**
 * Builds a deterministic Google Hotels URL for either an encoded entity ID ("Ch...")
 * or an exact hotel name query.
 *
 * @param {{
 *   entity: string,
 *   checkInDate: string,
 *   checkOutDate: string,
 *   adults?: number,
 *   currency?: string,
 *   hl?: string,
 *   gl?: string,
 * }} params
 * @returns {string}
 */
export function buildEntityUrl(params) {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        throw new InputValidationError('buildEntityUrl requires a parameter object.');
    }
    if (typeof params.entity !== 'string' || params.entity.trim() === '') {
        throw new InputValidationError('entity must be a non-empty string.', 'entity');
    }
    const entity = params.entity.trim();
    if (URL_LIKE_RE.test(entity)) {
        throw new InputValidationError('entity must be an entity ID or hotel name, not a raw URL.', 'entity');
    }

    const { checkInDate, checkOutDate } = validateDateRange(params.checkInDate, params.checkOutDate);
    const adults = params.adults === undefined ? 2 : validateAdults(params.adults);
    const currency = params.currency === undefined ? 'USD' : validateCurrency(params.currency);
    const hl = params.hl === undefined ? 'en' : validateLanguageTag(params.hl);
    const gl = params.gl === undefined ? undefined : validateCountryCode(params.gl).toLowerCase();

    const isId = isGoogleEntityId(entity);
    const url = new URL(
        isId ? `${GOOGLE_HOTELS_BASE}/entity/${encodeURIComponent(entity)}` : GOOGLE_HOTELS_BASE,
    );

    if (!isId) {
        url.searchParams.set('q', entity);
    }
    url.searchParams.set('checkin', checkInDate);
    url.searchParams.set('checkout', checkOutDate);
    url.searchParams.set('adults', String(adults));
    url.searchParams.set('curr', currency);
    url.searchParams.set('hl', hl);
    if (gl !== undefined) {
        url.searchParams.set('gl', gl);
    }

    return url.toString();
}

/**
 * Resolves the proxy tier using datacenter-first routing for US/default runs and
 * automatic RESIDENTIAL fallback when blocked/CAPTCHA or when proxyCountry is non-US
 * (if enableResidentialFallback is true).
 *
 * @param {{
 *   proxyCountry?: string | null,
 *   enableResidentialFallback?: boolean,
 *   isBlockedRetry?: boolean,
 * }} [params]
 * @returns {{ useResidential: boolean, countryCode: string, reason: string }}
 */
export function resolveProxyTier(params = {}) {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        throw new InputValidationError('resolveProxyTier requires an options object.');
    }

    const countryCode = validateCountryCode(params.proxyCountry);
    const enableResidentialFallback = params.enableResidentialFallback === undefined
        ? true
        : validateBoolean(params.enableResidentialFallback, 'enableResidentialFallback');
    const isBlockedRetry = params.isBlockedRetry === undefined
        ? false
        : validateBoolean(params.isBlockedRetry, 'isBlockedRetry');

    if (isBlockedRetry) {
        if (enableResidentialFallback) {
            return {
                useResidential: true,
                countryCode,
                reason: 'residential_fallback_after_block',
            };
        }
        return {
            useResidential: false,
            countryCode,
            reason: 'datacenter_fallback_disabled_on_block',
        };
    }

    if (countryCode !== 'US') {
        if (enableResidentialFallback) {
            return {
                useResidential: true,
                countryCode,
                reason: 'residential_non_us_country',
            };
        }
        return {
            useResidential: false,
            countryCode,
            reason: 'datacenter_non_us_fallback_disabled',
        };
    }

    return {
        useResidential: false,
        countryCode: 'US',
        reason: 'datacenter_default_us',
    };
}
