import test from 'node:test';
import assert from 'node:assert/strict';
import {
    InputValidationError,
    buildEntityUrl,
    buildSearchUrl,
    isGoogleEntityId,
    resolveProxyTier,
    validateAdults,
    validateCountryCode,
    validateCurrency,
    validateDateRange,
    validateDateString,
    validateInput,
} from '../src/proxyConfig.js';

test('validateDateString accepts valid ISO dates and rejects invalid calendar dates/formats', () => {
    assert.deepEqual(validateDateString('2026-07-01', 'checkInDate'), {
        dateStr: '2026-07-01',
        utcMs: Date.UTC(2026, 6, 1),
    });
    assert.equal(validateDateString('2028-02-29', 'checkInDate').dateStr, '2028-02-29');

    for (const bad of ['2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-7-1', '07/01/2026', '2026-07-01T00:00:00Z', '', null, 20260701]) {
        assert.throws(
            () => validateDateString(bad, 'checkInDate'),
            (err) => err instanceof InputValidationError && err.field === 'checkInDate',
            `Expected rejection for ${String(bad)}`,
        );
    }
});

test('validateDateRange enforces checkOutDate > checkInDate and computes nights', () => {
    assert.deepEqual(validateDateRange('2026-12-31', '2027-01-03'), {
        checkInDate: '2026-12-31',
        checkOutDate: '2027-01-03',
        nights: 3,
    });

    assert.throws(
        () => validateDateRange('2026-07-10', '2026-07-10'),
        (err) => err instanceof InputValidationError && err.field === 'checkOutDate',
    );
    assert.throws(
        () => validateDateRange('2026-07-10', '2026-07-09'),
        (err) => err instanceof InputValidationError && err.field === 'checkOutDate',
    );

    // Optional dates: both missing -> today + 30 days and +1 day; only one given -> rejected
    const defaultRange = validateDateRange(undefined, undefined, { nowMs: Date.UTC(2026, 11, 26, 15, 30) });
    assert.deepEqual(defaultRange, {
        checkInDate: '2027-01-25',
        checkOutDate: '2027-01-26',
        nights: 1,
    });
    assert.deepEqual(validateDateRange('', '', { nowMs: Date.UTC(2026, 11, 1, 0, 0) }), {
        checkInDate: '2026-12-31',
        checkOutDate: '2027-01-01',
        nights: 1,
    });
    assert.throws(
        () => validateDateRange('2027-02-10', undefined),
        (err) => err instanceof InputValidationError && err.field === 'checkOutDate',
    );
    assert.throws(
        () => validateDateRange(undefined, '2027-02-14'),
        (err) => err instanceof InputValidationError && err.field === 'checkInDate',
    );
    assert.throws(
        () => validateDateRange('2027-02-10', ''),
        (err) => err instanceof InputValidationError && err.field === 'checkOutDate',
    );
    assert.throws(
        () => validateDateRange('', '2027-02-14'),
        (err) => err instanceof InputValidationError && err.field === 'checkInDate',
    );
});

test('validateAdults enforces integer >= 1', () => {
    assert.equal(validateAdults(1), 1);
    assert.equal(validateAdults(4), 4);

    for (const bad of [0, -1, 1.5, NaN, Infinity, '2', null, undefined]) {
        assert.throws(
            () => validateAdults(bad),
            (err) => err instanceof InputValidationError && err.field === 'adults',
            `Expected rejection for adults=${String(bad)}`,
        );
    }
});

test('validateInput normalizes valid defaults and rejects disabled search queries', () => {
    const normalized = validateInput({
        entities: ['ChIJN1t_tDeuEmsRUsoyG83frY4', '  The Plaza Hotel  '],
        checkInDate: '2026-08-10',
        checkOutDate: '2026-08-15',
        currency: 'eur',
        proxyCountry: 'gb',
    });

    assert.deepEqual(normalized, {
        queries: [],
        entities: ['ChIJN1t_tDeuEmsRUsoyG83frY4', 'The Plaza Hotel'],
        checkInDate: '2026-08-10',
        checkOutDate: '2026-08-15',
        nights: 5,
        adults: 2,
        currency: 'EUR',
        maxHotelsPerQuery: 20,
        proxyCountry: 'GB',
        enableResidentialFallback: true,
        hl: 'en',
    });

    assert.throws(
        () => validateInput({ checkInDate: '2026-08-10', checkOutDate: '2026-08-15' }, { requireTargets: true }),
        (err) => err instanceof InputValidationError && err.field === 'entities',
    );

    assert.throws(
        () => validateInput({ queries: ['New York hotels'], checkInDate: '2026-08-10', checkOutDate: '2026-08-15' }),
        (err) => err instanceof InputValidationError && err.field === 'queries' && /disabled/i.test(err.message),
    );

    const defaulted = validateInput(
        { entities: ['Hilton Garden Inn Queens/JFK Airport'] },
        { requireTargets: true, nowMs: Date.UTC(2026, 11, 26) },
    );
    assert.equal(defaulted.checkInDate, '2027-01-25');
    assert.equal(defaulted.checkOutDate, '2027-01-26');
    assert.equal(defaulted.nights, 1);

    assert.throws(
        () => validateInput({ entities: ['Hilton Garden Inn Queens/JFK Airport'], checkInDate: '2027-02-10' }),
        (err) => err instanceof InputValidationError && err.field === 'checkOutDate',
    );
    assert.throws(
        () => validateInput({ entities: ['Hilton Garden Inn Queens/JFK Airport'], checkOutDate: '2027-02-14' }),
        (err) => err instanceof InputValidationError && err.field === 'checkInDate',
    );
});

test('buildSearchUrl produces deterministic, canonical URLs with proper encoding', () => {
    const urlA = buildSearchUrl({
        query: '  New York City & Times Square  ',
        checkInDate: '2026-09-01',
        checkOutDate: '2026-09-04',
        adults: 3,
        currency: 'usd',
        hl: 'EN',
        gl: 'US',
    });
    const urlB = buildSearchUrl({
        query: 'New York City & Times Square',
        checkInDate: '2026-09-01',
        checkOutDate: '2026-09-04',
        adults: 3,
        currency: 'USD',
        hl: 'en',
        gl: 'us',
    });

    assert.equal(urlA, urlB);
    assert.equal(
        urlA,
        'https://www.google.com/travel/hotels?q=New+York+City+%26+Times+Square&checkin=2026-09-01&checkout=2026-09-04&adults=3&curr=USD&hl=en&gl=us',
    );
});

test('buildEntityUrl routes Ch... IDs to /entity/<id> and exact hotel names to search q=', () => {
    assert.equal(isGoogleEntityId('ChIJN1t_tDeuEmsRUsoyG83frY4'), true);
    assert.equal(isGoogleEntityId('ChkI67a9k8X19900'), true);
    assert.equal(isGoogleEntityId('Chateau Marmont'), false);
    assert.equal(isGoogleEntityId('Chateau'), false);

    const entityIdUrl = buildEntityUrl({
        entity: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
        checkInDate: '2026-10-01',
        checkOutDate: '2026-10-03',
        adults: 2,
        currency: 'USD',
    });
    assert.equal(
        entityIdUrl,
        'https://www.google.com/travel/hotels/entity/ChIJN1t_tDeuEmsRUsoyG83frY4?checkin=2026-10-01&checkout=2026-10-03&adults=2&curr=USD&hl=en',
    );

    const hotelNameUrl = buildEntityUrl({
        entity: 'Chateau Marmont',
        checkInDate: '2026-10-01',
        checkOutDate: '2026-10-03',
        adults: 1,
        currency: 'GBP',
    });
    assert.equal(
        hotelNameUrl,
        'https://www.google.com/travel/hotels?q=Chateau+Marmont&checkin=2026-10-01&checkout=2026-10-03&adults=1&curr=GBP&hl=en',
    );
});

test('resolveProxyTier routes US datacenter-first and applies residential fallback rules', () => {
    assert.deepEqual(resolveProxyTier(), {
        useResidential: false,
        countryCode: 'US',
        reason: 'datacenter_default_us',
    });

    assert.deepEqual(
        resolveProxyTier({ proxyCountry: 'us', enableResidentialFallback: true, isBlockedRetry: false }),
        { useResidential: false, countryCode: 'US', reason: 'datacenter_default_us' },
    );

    assert.deepEqual(
        resolveProxyTier({ proxyCountry: 'US', enableResidentialFallback: true, isBlockedRetry: true }),
        { useResidential: true, countryCode: 'US', reason: 'residential_fallback_after_block' },
    );

    assert.deepEqual(
        resolveProxyTier({ proxyCountry: 'US', enableResidentialFallback: false, isBlockedRetry: true }),
        { useResidential: false, countryCode: 'US', reason: 'datacenter_fallback_disabled_on_block' },
    );

    assert.deepEqual(
        resolveProxyTier({ proxyCountry: 'gb', enableResidentialFallback: true, isBlockedRetry: false }),
        { useResidential: true, countryCode: 'GB', reason: 'residential_non_us_country' },
    );

    assert.deepEqual(
        resolveProxyTier({ proxyCountry: 'GB', enableResidentialFallback: false, isBlockedRetry: false }),
        { useResidential: false, countryCode: 'GB', reason: 'datacenter_non_us_fallback_disabled' },
    );

    assert.deepEqual(
        resolveProxyTier({ proxyCountry: 'DE', enableResidentialFallback: true, isBlockedRetry: true }),
        { useResidential: true, countryCode: 'DE', reason: 'residential_fallback_after_block' },
    );

    assert.deepEqual(
        resolveProxyTier({ proxyCountry: 'DE', enableResidentialFallback: false, isBlockedRetry: true }),
        { useResidential: false, countryCode: 'DE', reason: 'datacenter_fallback_disabled_on_block' },
    );

    assert.throws(
        () => resolveProxyTier({ proxyCountry: 'USA' }),
        (err) => err instanceof InputValidationError && err.field === 'proxyCountry',
    );
    assert.throws(
        () => resolveProxyTier({ enableResidentialFallback: 'false' }),
        (err) => err instanceof InputValidationError && err.field === 'enableResidentialFallback',
    );
    assert.throws(
        () => resolveProxyTier({ isBlockedRetry: 'true' }),
        (err) => err instanceof InputValidationError && err.field === 'isBlockedRetry',
    );
    assert.equal(validateCountryCode(''), 'US');
    assert.equal(validateCurrency('jpy'), 'JPY');
});
