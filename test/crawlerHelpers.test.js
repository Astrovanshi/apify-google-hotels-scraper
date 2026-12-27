import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PRICE_HISTORY_STORE_NAME,
    buildFailureArtifactKeys,
    buildInitialRequests,
    buildPriceHistoryKey,
    buildProxyConfigurationOptions,
    buildResidentialRetryRequest,
    computeChargeDecision,
    computePriceHistoryFields,
    createRunInfoTracker,
    prepareDatasetItems,
    shouldFallbackToResidential,
} from '../src/crawlerHelpers.js';
import { InputValidationError, validateInput } from '../src/proxyConfig.js';
import { runActor } from '../src/main.js';

test('buildInitialRequests and buildProxyConfigurationOptions apply US datacenter-first vs non-US residential', () => {
    const usInput = validateInput({
        entities: ['ChIJN1t_tDeuEmsRUsoyG83frY4', 'The Plaza Hotel'],
        checkInDate: '2026-10-01',
        checkOutDate: '2026-10-04',
        adults: 2,
        currency: 'USD',
        proxyCountry: 'US',
        enableResidentialFallback: true,
    });

    const usPlan = buildInitialRequests(usInput);
    assert.equal(usPlan.initialTier.useResidential, false);
    assert.deepEqual(buildProxyConfigurationOptions(usPlan.initialTier), { countryCode: 'US' });
    assert.equal(usPlan.requests.length, 2);
    assert.equal(usPlan.requests[0].userData.mode, 'entity');
    assert.equal(usPlan.requests[0].userData.isEntityId, true);
    assert.equal(usPlan.requests[1].userData.isEntityId, false);

    const gbInput = validateInput({
        entities: ['The Ritz London'],
        checkInDate: '2026-10-01',
        checkOutDate: '2026-10-04',
        proxyCountry: 'GB',
        enableResidentialFallback: true,
    });
    const gbPlan = buildInitialRequests(gbInput);
    assert.equal(gbPlan.initialTier.useResidential, true);
    assert.deepEqual(buildProxyConfigurationOptions(gbPlan.initialTier), {
        groups: ['RESIDENTIAL'],
        countryCode: 'GB',
    });

    assert.throws(
        () => buildInitialRequests({ queries: ['New York hotels'], entities: [], checkInDate: '2026-10-01', checkOutDate: '2026-10-04', adults: 2, currency: 'USD', maxHotelsPerQuery: 20, proxyCountry: 'US', enableResidentialFallback: true, hl: 'en' }),
        (err) => err instanceof InputValidationError && err.field === 'queries',
    );
});

test('prepareDatasetItems and computeChargeDecision attach proxyFallback and guarantee zero charge on invalid runs', () => {
    const validSearch = {
        valid: true,
        reason: null,
        mode: 'search',
        sourceUsed: 'hybrid',
        dateVerified: true,
        items: [
            { name: 'Hotel Alpha', entityId: 'ChIJAlpha123456789', price: 210, currency: 'USD', otaRates: [], dateVerified: true },
            { name: 'Hotel Beta', entityId: 'ChIJBeta1234567890', price: 320, currency: 'USD', otaRates: [], dateVerified: true },
        ],
    };

    const userDataDc = {
        mode: 'search',
        target: 'New York hotels',
        checkInDate: '2026-10-01',
        checkOutDate: '2026-10-04',
        adults: 2,
        currency: 'USD',
        proxyTier: { useResidential: false, countryCode: 'US', reason: 'datacenter_default_us' },
    };

    const dcItems = prepareDatasetItems({
        merged: validSearch,
        userData: userDataDc,
        scrapedAt: '2026-10-01T00:00:00.000Z',
    });
    assert.equal(dcItems.length, 2);
    assert.equal(dcItems[0].proxyFallback, false);
    assert.deepEqual(computeChargeDecision({ blocked: false, merged: validSearch, itemsToPush: dcItems }), {
        shouldCharge: true,
        eventName: 'hotel-result',
        count: 2,
        reason: null,
    });

    const userDataRes = {
        ...userDataDc,
        proxyTier: { useResidential: true, countryCode: 'US', reason: 'residential_fallback_after_block' },
    };
    const resItems = prepareDatasetItems({
        merged: validSearch,
        userData: userDataRes,
        scrapedAt: '2026-10-01T00:00:00.000Z',
    });
    assert.equal(resItems[0].proxyFallback, true);

    // Blocked, empty, and unverified runs must push 0 items and trigger 0 charges
    for (const invalidMerged of [
        null,
        { valid: false, reason: 'empty_extraction', mode: 'search', items: [] },
        { valid: false, reason: 'unverified_dates', mode: 'entity', otaRates: [] },
    ]) {
        const suppressed = prepareDatasetItems({ merged: invalidMerged, userData: userDataDc });
        assert.deepEqual(suppressed, []);
        const charge = computeChargeDecision({ blocked: false, merged: invalidMerged, itemsToPush: suppressed });
        assert.equal(charge.shouldCharge, false);
        assert.equal(charge.count, 0);
    }

    const blockedCharge = computeChargeDecision({ blocked: true, merged: validSearch, itemsToPush: dcItems });
    assert.equal(blockedCharge.shouldCharge, false);
    assert.equal(blockedCharge.count, 0);
    assert.equal(blockedCharge.reason, 'blocked_page');
});

test('createRunInfoTracker produces accurate RUN_INFO across SUCCEEDED, PARTIAL_SUCCESS, and FAILED states', () => {
    const input = validateInput({
        entities: ['ChIJN1t_tDeuEmsRUsoyG83frY4', 'The Plaza Hotel'],
        checkInDate: '2026-10-01',
        checkOutDate: '2026-10-04',
    });

    const tracker = createRunInfoTracker(input, '2026-10-01T10:00:00.000Z');
    tracker.recordAttempt({ useResidential: false, reason: 'datacenter_default_us' });
    tracker.recordBlock({ willRetryResidential: true });
    tracker.recordAttempt({ useResidential: true, reason: 'residential_fallback_after_block' });
    tracker.recordSuccess({ itemsCount: 5, chargedCount: 5 });
    tracker.recordAttempt({ useResidential: false, reason: 'datacenter_default_us' });
    tracker.recordFailure({
        mode: 'entity',
        target: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
        reason: 'unverified_dates',
        proxyTier: { useResidential: true, reason: 'residential_fallback_after_block' },
        retriedWithResidential: true,
        unverifiedDates: true,
    });

    const runInfo = tracker.finalize('2026-10-01T10:00:05.500Z');
    assert.equal(runInfo.status, 'PARTIAL_SUCCESS');
    assert.equal(runInfo.durationMs, 5500);
    assert.deepEqual(runInfo.stats, {
        totalTargets: 2,
        succeededTargets: 1,
        failedTargets: 1,
        datasetItemsPushed: 5,
        chargedEvents: 5,
        datacenterAttempts: 2,
        residentialAttempts: 1,
        blockedCount: 1,
        residentialFallbackCount: 1,
        unverifiedDateRejections: 1,
    });
    assert.deepEqual(runInfo.proxyTiersUsed, ['datacenter_default_us', 'residential_fallback_after_block']);
    assert.equal(runInfo.failures.length, 1);

    const retryReq = buildResidentialRetryRequest(
        { url: 'https://www.google.com/travel/hotels?q=NYC', uniqueKey: 'search:NYC:dc', userData: { mode: 'search', target: 'NYC' } },
        { useResidential: true, countryCode: 'US', reason: 'residential_fallback_after_block' },
    );
    assert.equal(retryReq.userData.isBlockedRetry, true);
    assert.deepEqual(shouldFallbackToResidential({ userData: retryReq.userData }), { retry: false, nextTier: null });
});

test('runActor wires datacenter->residential fallback, zero-charge on block/unverified, and RUN_INFO KVS output', async () => {
    const createMockHarness = (rawInput, scenario) => {
        const pushedItems = [];
        const charges = [];
        const kvs = new Map();
        const kvsMeta = new Map();
        const proxyConfigsCreated = [];
        let exited = false;
        let failed = false;

        const mockActor = {
            init: async () => {},
            getInput: async () => rawInput,
            createProxyConfiguration: async (opts) => {
                proxyConfigsCreated.push(opts);
                return { opts };
            },
            openDataset: async () => ({
                pushData: async (items) => {
                    pushedItems.push(...items);
                },
            }),
            charge: async (payload) => {
                charges.push(payload);
                return { eventChargeLimitReached: false };
            },
            setValue: async (key, val, opts) => {
                kvs.set(key, val);
                if (opts) {
                    kvsMeta.set(key, opts);
                }
            },
            exit: async () => {
                exited = true;
            },
            fail: async () => {
                failed = true;
            },
        };

        class MockPlaywrightCrawler {
            constructor(opts) {
                this.opts = opts;
            }

            async run(reqs) {
                for (const req of reqs) {
                    const tier = this.opts.proxyConfiguration.opts;
                    const isResidential = Array.isArray(tier.groups) && tier.groups.includes('RESIDENTIAL');
                    const listeners = new Map();

                    const page = {
                        on: (evt, fn) => listeners.set(evt, fn),
                        off: (evt) => listeners.delete(evt),
                        url: () => scenario.getPageState(req, isResidential).url,
                        content: async () => scenario.getPageState(req, isResidential).html,
                        screenshot: async () => Buffer.from('fake-png-bytes'),
                        evaluate: async (fn, arg) => {
                            const state = scenario.getPageState(req, isResidential);
                            if (arg === undefined) {
                                return state.bodyText;
                            }
                            return state.domSnapshot;
                        },
                    };

                    for (const hook of this.opts.preNavigationHooks ?? []) {
                        await hook({ page, request: req });
                    }

                    const onRes = listeners.get('response');
                    const state = scenario.getPageState(req, isResidential);
                    if (onRes && Array.isArray(state.rpcResponses)) {
                        for (const body of state.rpcResponses) {
                            await onRes({
                                url: () => 'https://www.google.com/_/TravelFrontendUi/data/batchexecute',
                                text: async () => body,
                            });
                        }
                    }

                    await this.opts.requestHandler({
                        page,
                        request: req,
                        response: { status: () => state.status ?? 200 },
                        log: { info: () => {} },
                    });
                }
            }
        }

        return {
            mockActor,
            MockPlaywrightCrawler,
            getState: () => ({ pushedItems, charges, kvs, kvsMeta, proxyConfigsCreated, exited, failed }),
        };
    };

    // Scenario 1: US entity gets CAPTCHA on datacenter Pass 1 -> retries RESIDENTIAL Pass 2 -> succeeds & charges 1
    const h1 = createMockHarness(
        {
            entities: ['ChIJEdgewater12345'],
            checkInDate: '2026-11-10',
            checkOutDate: '2026-11-12',
            adults: 2,
            currency: 'USD',
            proxyCountry: 'US',
            enableResidentialFallback: true,
        },
        {
            getPageState: (req, isResidential) => {
                if (!isResidential) {
                    return {
                        status: 200,
                        url: 'https://www.google.com/sorry/index',
                        html: '<html>Our systems have detected unusual traffic</html>',
                        bodyText: 'Our systems have detected unusual traffic',
                    };
                }
                return {
                    status: 200,
                    url: req.url,
                    html: '<html><body>Edgewater Hotel $250</body></html>',
                    bodyText: 'Edgewater Hotel $250',
                    rpcResponses: [],
                    domSnapshot: {
                        hotelName: 'Edgewater Hotel',
                        entityId: 'ChIJEdgewater12345',
                        pageContext: {
                            displayedCheckIn: '2026-11-10',
                            displayedCheckOut: '2026-11-12',
                            displayedAdults: 2,
                        },
                        otaRates: [
                            {
                                provider: 'Booking.com',
                                price: '$250',
                                otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-11-10%26checkout%3D2026-11-12',
                            },
                        ],
                    },
                };
            },
        },
    );

    await runActor({ Actor: h1.mockActor, PlaywrightCrawler: h1.MockPlaywrightCrawler });
    const s1 = h1.getState();

    assert.equal(s1.exited, true);
    assert.deepEqual(s1.proxyConfigsCreated, [
        { countryCode: 'US' },
        { groups: ['RESIDENTIAL'], countryCode: 'US' },
    ]);
    assert.equal(s1.pushedItems.length, 1);
    assert.equal(s1.pushedItems[0].hotelName, 'Edgewater Hotel');
    assert.equal(s1.pushedItems[0].proxyFallback, true);
    assert.deepEqual(s1.charges, [{ eventName: 'hotel-result', count: 1 }]);

    const runInfo1 = s1.kvs.get('RUN_INFO');
    assert.equal(runInfo1.status, 'SUCCEEDED');
    assert.equal(runInfo1.stats.blockedCount, 1);
    assert.equal(runInfo1.stats.residentialFallbackCount, 1);
    assert.equal(runInfo1.stats.chargedEvents, 1);

    // Scenario 2: Blocked/unverified-date entity with enableResidentialFallback=false -> 0 items, 0 charges, status FAILED
    const h2 = createMockHarness(
        {
            entities: ['ChIJN1t_tDeuEmsRUsoyG83frY4'],
            checkInDate: '2026-11-10',
            checkOutDate: '2026-11-12',
            adults: 3,
            proxyCountry: 'US',
            enableResidentialFallback: false,
        },
        {
            getPageState: (req) => ({
                status: 200,
                url: req.url,
                html: '<html><body>The Plaza Hotel $450</body></html>',
                bodyText: 'The Plaza Hotel $450',
                domSnapshot: {
                    hotelName: 'The Plaza Hotel',
                    entityId: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
                    pageContext: {
                        displayedCheckIn: '2026-11-10',
                        displayedCheckOut: '2026-11-12',
                        displayedAdults: 2, // mismatch vs requested 3!
                    },
                    otaRates: [
                        { provider: 'Booking.com', price: '$450', otaUrl: 'https://www.booking.com/plaza' },
                    ],
                },
            }),
        },
    );

    await runActor({ Actor: h2.mockActor, PlaywrightCrawler: h2.MockPlaywrightCrawler });
    const s2 = h2.getState();

    assert.equal(s2.pushedItems.length, 0);
    assert.equal(s2.charges.length, 0);
    assert.equal(s2.proxyConfigsCreated.length, 1); // never escalated to RESIDENTIAL
    const runInfo2 = s2.kvs.get('RUN_INFO');
    assert.equal(runInfo2.status, 'FAILED');
    assert.equal(runInfo2.stats.unverifiedDateRejections, 1);
    assert.equal(runInfo2.stats.chargedEvents, 0);

    // Scenario 3: Invalid input calls Actor.fail (not Actor.exit), writes RUN_INFO with fatalError, 0 charges
    const h3 = createMockHarness(
        {
            entities: ['The Plaza Hotel'],
            checkInDate: '2026-11-12',
            checkOutDate: '2026-11-10',
        },
        { getPageState: () => ({}) },
    );
    await assert.rejects(() => runActor({ Actor: h3.mockActor, PlaywrightCrawler: h3.MockPlaywrightCrawler }));
    const s3 = h3.getState();
    assert.equal(s3.failed, true);
    assert.equal(s3.exited, false);
    assert.equal(s3.charges.length, 0);
    assert.equal(s3.kvs.get('RUN_INFO').status, 'FAILED');
    assert.match(s3.kvs.get('RUN_INFO').fatalError, /checkOutDate/);

    // Scenario 4: Entity landing on list page ("hilton") retries on RESIDENTIAL, logs BOTH failure attempts, pushes/charges 0
    const loggedWarnings = [];
    const h4 = createMockHarness(
        {
            entities: ['hilton'],
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            proxyCountry: 'US',
            enableResidentialFallback: true,
        },
        {
            getPageState: (req) => ({
                status: 200,
                url: req.url,
                html: '<html><body>New York · 14,323 results Hilton Garden Inn</body></html>',
                bodyText: 'New York · 14,323 results Hilton Garden Inn',
                domSnapshot: {
                    hotelName: 'New York · 14,323 results',
                    isListPage: true,
                    searchCardsCount: 10,
                    pageContext: {
                        displayedCheckIn: 'Thu, Dec 31',
                        displayedCheckOut: 'Fri, Jan 1',
                        displayedAdults: '2',
                    },
                    otaRates: [],
                },
            }),
        },
    );

    const origWarn = MockPlaywrightCrawlerWithLog(h4, loggedWarnings);
    await runActor({ Actor: h4.mockActor, PlaywrightCrawler: origWarn });
    const s4 = h4.getState();
    assert.equal(s4.pushedItems.length, 0);
    assert.equal(s4.charges.length, 0);
    const runInfo4 = s4.kvs.get('RUN_INFO');
    assert.equal(runInfo4.status, 'FAILED');
    assert.equal(runInfo4.attemptLogs.length, 2);
    assert.equal(runInfo4.attemptLogs[0].tier, 'DATACENTER');
    assert.equal(runInfo4.attemptLogs[0].reason, 'entity_list_page');
    assert.equal(runInfo4.attemptLogs[1].tier, 'RESIDENTIAL');
    assert.equal(runInfo4.attemptLogs[1].reason, 'entity_list_page');
    assert.equal(loggedWarnings.length, 2);
    assert.match(loggedWarnings[0], /DATACENTER FAIL.*entity_list_page/);
    assert.match(loggedWarnings[1], /RESIDENTIAL FAIL.*entity_list_page/);

    // Failure artifact KVS keys and Scenario 5: forced rate_link_date_mismatch logs expected vs decoded dates & saves PNG + HTML to KVS
    const keys = buildFailureArtifactKeys({
        proxyTier: { useResidential: true },
        mode: 'entity',
        target: 'The Plaza',
        attemptIndex: 2,
    });
    assert.equal(keys.screenshotKey, 'FAIL_RESIDENTIAL_entity_The_Plaza_2.png');
    assert.equal(keys.htmlKey, 'FAIL_RESIDENTIAL_entity_The_Plaza_2.html');

    const staleRateUrl = '/travel/lodging/clk?pc=1&pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2027-01-06%26checkout%3D2027-01-07';
    const mismatchLogs = [];
    const h5 = createMockHarness(
        {
            entities: ['The Plaza'],
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            proxyCountry: 'US',
            enableResidentialFallback: true,
        },
        {
            getPageState: (req) => ({
                status: 200,
                url: req.url,
                html: '<html><body>The Plaza stale rate links</body></html>',
                bodyText: 'The Plaza stale rate links',
                domSnapshot: {
                    hotelName: 'The Plaza',
                    entityId: 'ChUIneeg3YDGqvthGgkvbS8wNDJ5N2oQAQ',
                    pageContext: {
                        displayedCheckIn: 'Thu, Dec 31',
                        displayedCheckOut: 'Fri, Jan 1',
                        displayedAdults: '2',
                    },
                    otaRates: [{ provider: 'Booking.com', price: '$3542', otaUrl: staleRateUrl }],
                },
            }),
        },
    );

    const Base5 = h5.MockPlaywrightCrawler;
    class MismatchCrawler extends Base5 {
        async run(reqs) {
            const origHandler = this.opts.requestHandler;
            this.opts.requestHandler = async (ctx) => origHandler({
                ...ctx,
                page: {
                    ...ctx.page,
                    locator: () => ({
                        first: () => ({
                            count: async () => 0,
                            waitFor: async () => {},
                        }),
                    }),
                },
                log: {
                    info: () => {},
                    warning: (msg) => mismatchLogs.push(msg),
                },
            });
            return super.run(reqs);
        }
    }

    await runActor({ Actor: h5.mockActor, PlaywrightCrawler: MismatchCrawler });
    const s5 = h5.getState();
    assert.equal(s5.pushedItems.length, 0);
    assert.equal(s5.charges.length, 0);
    const failLogs = mismatchLogs.filter((m) => /FAIL/.test(m));
    assert.equal(failLogs.length, 2);
    assert.match(failLogs[0], /expected=2026-12-31\.\.2027-01-01 decoded=2027-01-06\.\.2027-01-07/);
    assert.match(failLogs[1], /expected=2026-12-31\.\.2027-01-01 decoded=2027-01-06\.\.2027-01-07/);

    const runInfo5 = s5.kvs.get('RUN_INFO');
    assert.equal(runInfo5.status, 'FAILED');
    assert.equal(runInfo5.attemptLogs.length, 2);
    assert.equal(runInfo5.attemptLogs[0].mismatchDetails[0].decodedCheckIn, '2027-01-06');
    assert.ok(s5.kvs.has(runInfo5.attemptLogs[0].screenshotKey));
    assert.ok(s5.kvs.has(runInfo5.attemptLogs[0].htmlKey));
    assert.equal(s5.kvsMeta.get(runInfo5.attemptLogs[0].screenshotKey).contentType, 'image/png');
    assert.equal(s5.kvsMeta.get(runInfo5.attemptLogs[0].htmlKey).contentType, 'text/html');
    assert.ok(s5.kvs.has(runInfo5.attemptLogs[1].screenshotKey));
    assert.ok(s5.kvs.has(runInfo5.attemptLogs[1].htmlKey));

    // Scenario 6: Submitting disabled search mode ("queries") rejects cleanly via Actor.fail with zero charges and zero items
    const h6 = createMockHarness(
        {
            queries: ['New York hotels'],
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
        },
        { getPageState: () => ({}) },
    );
    await assert.rejects(
        () => runActor({ Actor: h6.mockActor, PlaywrightCrawler: h6.MockPlaywrightCrawler }),
        (err) => err instanceof InputValidationError && err.field === 'queries' && /disabled/i.test(err.message),
    );
    const s6 = h6.getState();
    assert.equal(s6.failed, true);
    assert.equal(s6.exited, false);
    assert.equal(s6.pushedItems.length, 0);
    assert.equal(s6.charges.length, 0);
    assert.equal(s6.kvs.get('RUN_INFO').status, 'FAILED');
    assert.match(s6.kvs.get('RUN_INFO').fatalError, /Search mode \("queries"\) is disabled/);

    // Scenario 7: rate_link_price_mismatch (displayed $3428 vs link $250) retries RESIDENTIAL, logs mismatch, saves KVS artifacts, 0 push/charge
    const priceMismatchUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2027-02-10%26checkout%3D2027-02-14%26selected_currency%3DUSD%26ext_price_total%3D250.00';
    const priceMismatchLogs = [];
    const h7 = createMockHarness(
        {
            entities: ['The Savoy London'],
            checkInDate: '2027-02-10',
            checkOutDate: '2027-02-14',
            adults: 2,
            proxyCountry: 'US',
            enableResidentialFallback: true,
        },
        {
            getPageState: (req) => ({
                status: 200,
                url: req.url,
                html: '<html><body>The Savoy mismatched link price</body></html>',
                bodyText: 'The Savoy mismatched link price',
                domSnapshot: {
                    hotelName: 'The Savoy',
                    entityId: 'ChUIqbjvp9r_u_oVGgkvbS8wMjIyMGQQAQ',
                    pageContext: {
                        displayedCheckIn: 'Wed, Feb 10',
                        displayedCheckOut: 'Sun, Feb 14',
                        displayedAdults: '2',
                    },
                    otaRates: [
                        {
                            provider: 'Booking.com',
                            labelTexts: ['Total per night', 'Nightly price with taxes + fees', 'Nightly price with taxes + fees', 'Stay total with taxes + fees'],
                            priceTexts: ['$857', '$857', '$857', '$3,428'],
                            otaUrl: priceMismatchUrl,
                        },
                    ],
                },
            }),
        },
    );

    const Base7 = h7.MockPlaywrightCrawler;
    class PriceMismatchCrawler extends Base7 {
        async run(reqs) {
            const origHandler = this.opts.requestHandler;
            this.opts.requestHandler = async (ctx) => origHandler({
                ...ctx,
                page: {
                    ...ctx.page,
                    locator: () => ({
                        first: () => ({
                            count: async () => 0,
                            waitFor: async () => {},
                        }),
                    }),
                },
                log: {
                    info: () => {},
                    warning: (msg) => priceMismatchLogs.push(msg),
                },
            });
            return super.run(reqs);
        }
    }

    await runActor({ Actor: h7.mockActor, PlaywrightCrawler: PriceMismatchCrawler });
    const s7 = h7.getState();
    assert.equal(s7.pushedItems.length, 0);
    assert.equal(s7.charges.length, 0);
    const failLogs7 = priceMismatchLogs.filter((m) => /FAIL/.test(m));
    assert.equal(failLogs7.length, 2);
    assert.match(failLogs7[0], /rate_link_price_mismatch.*displayedTotal=3428 rateLinkPrice=250 currency=USD/);
    assert.match(failLogs7[1], /rate_link_price_mismatch.*displayedTotal=3428 rateLinkPrice=250 currency=USD/);
    const runInfo7 = s7.kvs.get('RUN_INFO');
    assert.equal(runInfo7.status, 'FAILED');
    assert.equal(runInfo7.attemptLogs[0].mismatchDetails[0].expectedPrice, 3428);
    assert.equal(runInfo7.attemptLogs[0].mismatchDetails[0].decodedPrice, 250);
    assert.ok(s7.kvs.has(runInfo7.attemptLogs[0].screenshotKey));
    assert.ok(s7.kvs.has(runInfo7.attemptLogs[1].htmlKey));

    // Scenario 8: One provider ("Evendo") fails price check while "Booking.com" passes -> drops Evendo, logs it, emits Savoy with lowCoverage=true
    const goodSavoyBooking = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01%26selected_currency%3DUSD%26ext_price_total%3D8737.00';
    const badEvendo = '/travel/lodging/clk?pcurl=https%3A%2F%2Fevendo.com%2F%3Fcheck_in%3D2026-12-31%26check_out%3D2027-01-01%26currency%3DUSD%26pdtotal%3D423.04';
    const partialDropLogs = [];
    const h8 = createMockHarness(
        {
            entities: ['The Savoy London'],
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            proxyCountry: 'US',
            enableResidentialFallback: true,
        },
        {
            getPageState: (req) => ({
                status: 200,
                url: req.url,
                html: '<html><body>The Savoy partial provider drop</body></html>',
                bodyText: 'The Savoy partial provider drop',
                domSnapshot: {
                    hotelName: 'The Savoy',
                    entityId: 'ChUIqbjvp9r_u_oVGgkvbS8wMjIyMGQQAQ',
                    pageContext: {
                        displayedCheckIn: 'Thu, Dec 31',
                        displayedCheckOut: 'Fri, Jan 1',
                        displayedAdults: '2',
                    },
                    otaRates: [
                        {
                            provider: 'Evendo',
                            labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                            priceTexts: ['$8,700', '$8,700'],
                            otaUrl: badEvendo,
                        },
                        {
                            provider: 'Booking.com',
                            labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                            priceTexts: ['$8,737', '$8,737'],
                            otaUrl: goodSavoyBooking,
                        },
                    ],
                },
            }),
        },
    );

    const Base8 = h8.MockPlaywrightCrawler;
    class PartialDropCrawler extends Base8 {
        async run(reqs) {
            const origHandler = this.opts.requestHandler;
            this.opts.requestHandler = async (ctx) => origHandler({
                ...ctx,
                page: {
                    ...ctx.page,
                    locator: () => ({
                        count: async () => 2,
                        first: () => ({
                            count: async () => 0,
                            waitFor: async () => {},
                        }),
                    }),
                },
                log: {
                    info: () => {},
                    warning: (msg) => partialDropLogs.push(msg),
                },
            });
            return super.run(reqs);
        }
    }

    await runActor({ Actor: h8.mockActor, PlaywrightCrawler: PartialDropCrawler });
    const s8 = h8.getState();
    assert.equal(s8.pushedItems.length, 1);
    assert.equal(s8.charges.length, 1);
    assert.equal(s8.pushedItems[0].providerCount, 1);
    assert.equal(s8.pushedItems[0].lowCoverage, true);
    assert.equal(s8.pushedItems[0].otaRates.length, 1);
    assert.equal(s8.pushedItems[0].otaRates[0].provider, 'Booking.com');
    assert.ok(partialDropLogs.some((m) => /DROPPED PROVIDERS.*Evendo.*rate_link_price_mismatch/.test(m)));
    const runInfo8 = s8.kvs.get('RUN_INFO');
    assert.equal(runInfo8.status, 'SUCCEEDED');
    assert.equal(runInfo8.droppedProviderLogs.length, 1);
    assert.equal(runInfo8.droppedProviderLogs[0].droppedRates[0].provider, 'Evendo');
});

test('price history helpers and named KVS storage work across runs under LIMITED_PERMISSIONS', async () => {
    const k1 = buildPriceHistoryKey({
        entityId: 'ChYI_hilton_jfk_123',
        hotelName: 'Hilton Garden Inn Queens/JFK Airport',
        checkInDate: '2027-01-25',
        checkOutDate: '2027-01-26',
        adults: 2,
        currency: 'usd',
    });
    const k2 = buildPriceHistoryKey({
        entityId: 'ChYI_hilton_jfk_123',
        hotelName: 'Hilton Garden Inn Queens/JFK Airport',
        checkInDate: '2027-01-25',
        checkOutDate: '2027-01-26',
        adults: 2,
        currency: 'USD',
    });
    assert.equal(k1.primaryKey, k2.primaryKey);
    assert.match(k1.primaryKey, /^[a-zA-Z0-9._-]+$/);
    assert.ok(k1.primaryKey.length <= 256);
    assert.ok(k1.fallbackNameKey && /^[a-zA-Z0-9._-]+$/.test(k1.fallbackNameKey));

    assert.deepEqual(computePriceHistoryFields(143, null, 'USD'), {
        previousBestPrice: null,
        priceChange: null,
        priceChangePercent: null,
        previousCheckedAt: null,
    });
    assert.deepEqual(
        computePriceHistoryFields(143, { bestPrice: 152, currency: 'USD', checkedAt: '2026-12-26T10:00:00.000Z' }, 'USD'),
        {
            previousBestPrice: 152,
            priceChange: -9,
            priceChangePercent: -5.92,
            previousCheckedAt: '2026-12-26T10:00:00.000Z',
        },
    );
    // Currency mismatch does not compare apples to oranges
    assert.equal(
        computePriceHistoryFields(130, { bestPrice: 152, currency: 'USD', checkedAt: '2026-12-26T10:00:00.000Z' }, 'EUR').previousBestPrice,
        null,
    );

    // Simulated Apify LIMITED_PERMISSIONS environment:
    // - Only the named store created by this Actor (PRICE_HISTORY_STORE_NAME) is accessible across runs.
    // - Arbitrary pre-existing stores or account-level list() calls throw 403 insufficient-permissions.
    // - KVS keys must strictly match Apify's allowed character set.
    const cloudNamedStores = new Map();
    const actorOwnedStores = new Set();
    const preExistingOtherStore = 'pre-existing-full-perm-store';
    cloudNamedStores.set(preExistingOtherStore, new Map());

    const makeLimitedActor = (rawInput, onPush) => {
        const defaultKvs = new Map();
        const charges = [];
        return {
            getState: () => ({ defaultKvs, charges }),
            actor: {
                init: async () => {},
                getInput: async () => rawInput,
                apifyClient: {
                    keyValueStores: () => ({
                        list: async () => {
                            throw new Error('403 insufficient-permissions: list stores forbidden under LIMITED_PERMISSIONS');
                        },
                    }),
                },
                openKeyValueStore: async (storeName) => {
                    if (!storeName) {
                        return {
                            getValue: async (k) => defaultKvs.get(k) ?? null,
                            setValue: async (k, v) => defaultKvs.set(k, v),
                        };
                    }
                    if (cloudNamedStores.has(storeName) && !actorOwnedStores.has(storeName)) {
                        throw new Error(`403 insufficient-permissions for pre-existing store "${storeName}"`);
                    }
                    if (!cloudNamedStores.has(storeName)) {
                        cloudNamedStores.set(storeName, new Map());
                        actorOwnedStores.add(storeName);
                    }
                    const backing = cloudNamedStores.get(storeName);
                    return {
                        getValue: async (k) => {
                            if (!/^[a-zA-Z0-9!-_.'()]+$/.test(k) || k.length > 256) {
                                throw new Error(`400 Invalid KVS key "${k}"`);
                            }
                            return backing.get(k) ?? null;
                        },
                        setValue: async (k, v) => {
                            if (!/^[a-zA-Z0-9!-_.'()]+$/.test(k) || k.length > 256) {
                                throw new Error(`400 Invalid KVS key "${k}"`);
                            }
                            backing.set(k, v);
                        },
                    };
                },
                createProxyConfiguration: async (opts) => ({ opts }),
                openDataset: async () => ({
                    pushData: async (items) => onPush(items),
                }),
                charge: async (payload) => {
                    charges.push(payload);
                    return { eventChargeLimitReached: false };
                },
                setValue: async (k, v) => defaultKvs.set(k, v),
                exit: async () => {},
                fail: async () => {},
            },
        };
    };

    const makeCrawler = (snapFactory) => class {
        constructor(opts) {
            this.opts = opts;
        }

        async run(reqs) {
            for (const req of reqs) {
                const snap = snapFactory();
                const page = {
                    on: () => {},
                    off: () => {},
                    url: () => req.url,
                    content: async () => '<html><body>Hotel</body></html>',
                    screenshot: async () => Buffer.from('png'),
                    locator: () => ({
                        count: async () => 2,
                        first: () => ({ count: async () => 0, waitFor: async () => {} }),
                    }),
                    evaluate: async (fn, arg) => {
                        if (arg === undefined) {
                            return 'Hilton Garden Inn Queens/JFK Airport';
                        }
                        return snap;
                    },
                };
                await this.opts.requestHandler({
                    page,
                    request: req,
                    response: { status: 200 },
                    log: { info: () => {}, warning: () => {} },
                });
            }
        }
    };

    const runInput = {
        entities: ['Hilton Garden Inn Queens/JFK Airport'],
        checkInDate: '2027-01-25',
        checkOutDate: '2027-01-26',
        adults: 2,
        currency: 'USD',
    };

    // Run 1 under LIMITED_PERMISSIONS: bestPrice=152, officialPrice=168 -> previousBestPrice=null
    const run1Items = [];
    const env1 = makeLimitedActor(runInput, (items) => run1Items.push(...items));
    await runActor({
        Actor: env1.actor,
        PlaywrightCrawler: makeCrawler(() => ({
            hotelName: 'Hilton Garden Inn Queens/JFK Airport',
            entityId: 'ChYI_hilton_jfk_123',
            pageContext: { displayedCheckIn: 'Mon, Jan 25', displayedCheckOut: 'Tue, Jan 26', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Super.com',
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$152', '$152'],
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.super.com%2Ftravel%2Ftransition%2F%3Fdisplay_currency%3DUSD%26display_all_inclusive_price%3D152.00%26checkin_at%3D2027-01-25%26checkout_at%3D2027-01-26',
                },
                {
                    provider: 'Hilton Garden Inn Queens/JFK Airport',
                    isOfficial: true,
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$168', '$168'],
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Flinkcenterus.derbysoftca.com%2Fbooking.htm%3FcheckInDate%3D2027-01-25%26checkOutDate%3D2027-01-26%26currency%3DUSD%26price%3D168.00',
                },
            ],
        })),
    });

    assert.equal(run1Items.length, 1);
    assert.equal(run1Items[0].bestPrice, 152);
    assert.equal(run1Items[0].previousBestPrice, null);
    assert.equal(run1Items[0].priceChange, null);
    assert.equal(run1Items[0].priceChangePercent, null);
    assert.equal(run1Items[0].previousCheckedAt, null);
    assert.equal(run1Items[0].cheapestProvider, 'Super.com');
    assert.equal(run1Items[0].isUndercut, true);
    assert.equal(run1Items[0].undercutAmount, 16);
    assert.ok(actorOwnedStores.has(PRICE_HISTORY_STORE_NAME));
    const storedMap = cloudNamedStores.get(PRICE_HISTORY_STORE_NAME);
    assert.equal(storedMap.size, 1);

    // Run 2 under LIMITED_PERMISSIONS (same Actor retains access to its created named store):
    // bestPrice drops 152 -> 143 while officialPrice stays 168.
    const run2Items = [];
    const env2 = makeLimitedActor(runInput, (items) => run2Items.push(...items));
    await runActor({
        Actor: env2.actor,
        PlaywrightCrawler: makeCrawler(() => ({
            hotelName: 'Hilton Garden Inn Queens/JFK Airport',
            entityId: 'ChYI_hilton_jfk_123',
            pageContext: { displayedCheckIn: 'Mon, Jan 25', displayedCheckOut: 'Tue, Jan 26', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Super.com',
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$143', '$143'],
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.super.com%2Ftravel%2Ftransition%2F%3Fdisplay_currency%3DUSD%26display_all_inclusive_price%3D143.00%26checkin_at%3D2027-01-25%26checkout_at%3D2027-01-26',
                },
                {
                    provider: 'Hilton Garden Inn Queens/JFK Airport',
                    isOfficial: true,
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$168', '$168'],
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Flinkcenterus.derbysoftca.com%2Fbooking.htm%3FcheckInDate%3D2027-01-25%26checkOutDate%3D2027-01-26%26currency%3DUSD%26price%3D168.00',
                },
            ],
        })),
    });

    assert.equal(run2Items.length, 1);
    assert.equal(run2Items[0].bestPrice, 143);
    assert.equal(run2Items[0].previousBestPrice, 152);
    assert.equal(run2Items[0].priceChange, -9);
    assert.equal(run2Items[0].priceChangePercent, -5.92);
    assert.equal(run2Items[0].previousCheckedAt, run1Items[0].scrapedAt);
    assert.equal(run2Items[0].cheapestProvider, 'Super.com');
    assert.equal(run2Items[0].isUndercut, true);
    assert.equal(run2Items[0].undercutAmount, 25);
    assert.equal(run2Items[0].undercutPercent, 14.88);
    assert.equal(storedMap.get(k1.primaryKey).bestPrice, 143);

    // Run 3: failed/unverified run must NOT push, charge, or overwrite stored price history (143)
    const run3Items = [];
    const env3 = makeLimitedActor(runInput, (items) => run3Items.push(...items));
    await runActor({
        Actor: env3.actor,
        PlaywrightCrawler: makeCrawler(() => ({
            hotelName: 'Hilton Garden Inn Queens/JFK Airport',
            entityId: 'ChYI_hilton_jfk_123',
            pageContext: { displayedCheckIn: 'Tue, Mar 2', displayedCheckOut: 'Wed, Mar 3', displayedAdults: '2' },
            otaRates: [],
        })),
    });
    assert.equal(run3Items.length, 0);
    assert.equal(env3.getState().charges.length, 0);
    assert.equal(storedMap.get(k1.primaryKey).bestPrice, 143);

    // Run 4: if openKeyValueStore throws 403 insufficient-permissions (e.g. legacy full-perm store collision),
    // the scrape still succeeds cleanly with null history fields instead of crashing.
    const run4Items = [];
    const env4 = makeLimitedActor(runInput, (items) => run4Items.push(...items));
    env4.actor.openKeyValueStore = async () => {
        throw new Error('403 insufficient-permissions');
    };
    await runActor({
        Actor: env4.actor,
        PlaywrightCrawler: makeCrawler(() => ({
            hotelName: 'Hilton Garden Inn Queens/JFK Airport',
            entityId: 'ChYI_hilton_jfk_123',
            pageContext: { displayedCheckIn: 'Mon, Jan 25', displayedCheckOut: 'Tue, Jan 26', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Super.com',
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$143', '$143'],
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.super.com%2Ftravel%2Ftransition%2F%3Fdisplay_currency%3DUSD%26display_all_inclusive_price%3D143.00%26checkin_at%3D2027-01-25%26checkout_at%3D2027-01-26',
                },
            ],
        })),
    });
    assert.equal(run4Items.length, 1);
    assert.equal(run4Items[0].bestPrice, 143);
    assert.equal(run4Items[0].previousBestPrice, null);
    assert.equal(run4Items[0].isUndercut, null);
});

function MockPlaywrightCrawlerWithLog(harness, loggedWarnings) {
    const Base = harness.MockPlaywrightCrawler;
    return class extends Base {
        async run(reqs) {
            const origHandler = this.opts.requestHandler;
            this.opts.requestHandler = async (ctx) => origHandler({
                ...ctx,
                log: {
                    info: () => {},
                    warning: (msg) => loggedWarnings.push(msg),
                },
            });
            return super.run(reqs);
        }
    };
}
