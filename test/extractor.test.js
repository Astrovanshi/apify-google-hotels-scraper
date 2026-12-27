import test from 'node:test';
import assert from 'node:assert/strict';
import {
    computeParityMetrics,
    decodeEntityIdFromQs,
    detectPageBlock,
    extractDatesFromOtaUrl,
    extractDatesFromSearchTs,
    extractEntityOtaRates,
    extractPriceAndTaxFromOtaUrl,
    extractSearchResultsFromDom,
    isResultsListHeading,
    isValidBookingProvider,
    mergeExtractionResults,
    parseBatchexecutePayloads,
    parsePriceValue,
    verifyRateLinkDates,
    verifyRateLinkPrices,
    verifySearchPriceDates,
    verifyStayContext,
} from '../src/extractor.js';

test('detectPageBlock catches HTTP 429/403, Sorry/CAPTCHA, consent walls, and empty/unhydrated shells', () => {
    assert.deepEqual(detectPageBlock({ status: 429, html: '<html>Too Many Requests</html>' }), {
        blocked: true,
        reason: 'http_429_rate_limited',
    });

    assert.deepEqual(detectPageBlock({ status: 403 }), {
        blocked: true,
        reason: 'http_403_forbidden',
    });

    assert.deepEqual(
        detectPageBlock({ url: 'https://www.google.com/sorry/index?continue=https://www.google.com/travel/hotels' }),
        { blocked: true, reason: 'google_sorry_url' },
    );

    assert.deepEqual(
        detectPageBlock({
            html: '<html><body><form id="captcha-form" action="/sorry/index"><div class="g-recaptcha"></div>Our systems have detected unusual traffic from your computer network.</form></body></html>',
        }),
        { blocked: true, reason: 'google_unusual_traffic_captcha' },
    );

    assert.deepEqual(
        detectPageBlock({ url: 'https://consent.google.com/m?continue=https://www.google.com/travel/hotels' }),
        { blocked: true, reason: 'google_consent_wall_url' },
    );

    assert.deepEqual(
        detectPageBlock({
            html: '<html><title>Before you continue to Google</title><body><form action="https://consent.google.com/save"><button>Accept all</button></form></body></html>',
        }),
        { blocked: true, reason: 'google_consent_wall' },
    );

    assert.deepEqual(detectPageBlock({ html: '', text: '' }), {
        blocked: true,
        reason: 'empty_response',
    });

    assert.deepEqual(
        detectPageBlock({ html: '<html><body><div id="yDmH0d"></div><script>window.wiz=1;</script></body></html>' }),
        { blocked: true, reason: 'unhydrated_empty_shell' },
    );

    assert.deepEqual(
        detectPageBlock({
            status: 200,
            url: 'https://www.google.com/travel/hotels?q=Paris',
            html: '<html><body><div role="listitem">The Plaza Hotel $450 Booking.com Free Wi-Fi</div></body></html>',
        }),
        { blocked: false, reason: null },
    );
});

test('parseBatchexecutePayloads handles XSSI prefix, nested wrb.fr frames, and malformed/truncated chunks safely', () => {
    const innerHotelTuple = JSON.stringify([
        'hotels',
        [
            [
                'ChIJN1t_tDeuEmsRUsoyG83frY4',
                'The Plaza Hotel',
                [450, '$450'],
                [532, '$532'],
                4.7,
                3210,
                [
                    ['Booking.com', 'https://www.booking.com/hotel/us/the-plaza.html', [450, '$450'], [532, '$532'], false],
                    ['Fairmont Official', 'https://www.theplazany.com/', [475, '$475'], null, true],
                ],
            ],
        ],
    ]);

    const payload1 = [
        ")]}'",
        '',
        '512',
        JSON.stringify([['wrb.fr', 'A1b2C3', innerHotelTuple, null, null, null, 'generic']]),
        '20',
        JSON.stringify([['di', 12]]),
    ].join('\n');

    const malformedPayload = [
        ")]}'",
        '999',
        '[["wrb.fr","bad","{\\"broken\\":[1,2',
        'not-json-at-all',
    ].join('\n');

    const parsed = parseBatchexecutePayloads([payload1, malformedPayload, null, '{truncated']);

    assert.equal(parsed.hotels.length, 1);
    assert.equal(parsed.hotels[0].name, 'The Plaza Hotel');
    assert.equal(parsed.hotels[0].entityId, 'ChIJN1t_tDeuEmsRUsoyG83frY4');
    assert.equal(parsed.hotels[0].price, 450);
    assert.equal(parsed.hotels[0].price2, 532);
    assert.equal(parsed.hotels[0].rating, 4.7);
    assert.equal(parsed.hotels[0].reviewCount, 3210);

    assert.deepEqual(parsed.otaRates, [
        {
            provider: 'Booking.com',
            pricePerNight: 450,
            totalStayWithTax: 532,
            totalStayBeforeTax: null,
            currency: 'USD',
            isOfficial: false,
            otaUrl: 'https://www.booking.com/hotel/us/the-plaza.html',
        },
        {
            provider: 'Fairmont Official',
            pricePerNight: 475,
            totalStayWithTax: null,
            totalStayBeforeTax: null,
            currency: 'USD',
            isOfficial: true,
            otaUrl: 'https://www.theplazany.com/',
        },
    ]);
    assert.equal(parsed.stats.parsedFrames, 1);
    assert.ok(parsed.stats.malformedFrames >= 2);

    // Object-shaped offer using name + external url must classify as otaRate, not hotel
    const objOfferParsed = parseBatchexecutePayloads([
        JSON.stringify({ offers: [{ name: 'Agoda', price: '$199', url: 'https://www.agoda.com/h1' }] }),
    ]);
    assert.equal(objOfferParsed.hotels.length, 0);
    assert.equal(objOfferParsed.otaRates.length, 1);
    assert.equal(objOfferParsed.otaRates[0].provider, 'Agoda');
    assert.equal(objOfferParsed.otaRates[0].pricePerNight, 199);
});

test('extractSearchResultsFromDom deduplicates rows, enforces maxHotelsPerQuery, sets otaRates: [], and guards dates', () => {
    const records = {
        pageContext: {
            displayedCheckIn: 'Thu, Sep 10, 2026',
            displayedCheckOut: 'Mon, Sep 14, 2026',
            displayedAdults: '2 adults',
        },
        items: [
            {
                name: 'Hotel Alpha',
                href: '/travel/hotels/entity/ChIJAlpha123456789?hl=en',
                priceText: '$210',
                totalPriceText: '$250 total',
                rating: '4.5',
                reviewCount: '1,200',
            },
            {
                // Duplicate by entityId; should merge missing hotelClass without duplicating row
                name: 'Hotel Alpha',
                entityId: 'ChIJAlpha123456789',
                hotelClass: '4-star hotel',
            },
            {
                name: 'Hotel Beta',
                entityId: 'ChIJBeta1234567890',
                priceText: '$305',
            },
            {
                name: 'Hotel Gamma',
                entityId: 'ChIJGamma123456789',
                priceText: '$180',
            },
        ],
    };

    const verifiedRows = extractSearchResultsFromDom(records, {
        maxHotelsPerQuery: 2,
        checkInDate: '2026-09-10',
        checkOutDate: '2026-09-14',
        adults: 2,
        currency: 'USD',
    });

    assert.equal(verifiedRows.length, 2);
    assert.equal(verifiedRows[0].name, 'Hotel Alpha');
    assert.equal(verifiedRows[0].entityId, 'ChIJAlpha123456789');
    assert.equal(verifiedRows[0].price, 210);
    assert.equal(verifiedRows[0].price2, 250);
    assert.equal(verifiedRows[0].hotelClass, '4-star hotel');
    assert.deepEqual(verifiedRows[0].otaRates, []);
    assert.equal(verifiedRows[0].dateVerified, true);

    // Date mismatch must flag dateVerified: false
    const mismatchedRows = extractSearchResultsFromDom(records, {
        maxHotelsPerQuery: 5,
        checkInDate: '2026-09-11',
        checkOutDate: '2026-09-14',
        adults: 2,
        currency: 'USD',
    });
    assert.equal(mismatchedRows[0].dateVerified, false);

    // HTML fixture extraction also works without CSS class selectors
    const htmlFixture = `
        <div data-checkin="2026-09-10" data-checkout="2026-09-14" data-adults="2">
            <a href="/travel/hotels/entity/ChIJDelta123456789?curr=USD" aria-label="Hotel Delta, $275">Hotel Delta $275</a>
        </div>
    `;
    const htmlRows = extractSearchResultsFromDom(htmlFixture, {
        checkInDate: '2026-09-10',
        checkOutDate: '2026-09-14',
        adults: 2,
        currency: 'USD',
    });
    assert.equal(htmlRows.length, 1);
    assert.equal(htmlRows[0].name, 'Hotel Delta');
    assert.equal(htmlRows[0].price, 275);
    assert.equal(htmlRows[0].dateVerified, true);
});

test('extractEntityOtaRates normalizes rates and computes bestPrice and officialPrice', () => {
    const entityFixture = {
        hotelName: 'The Plaza Hotel',
        entityId: 'ChIJN1t_tDeuEmsRUsoyG83frY4',
        pageContext: {
            displayedCheckIn: '2026-09-10',
            displayedCheckOut: '2026-09-14',
            displayedAdults: 2,
        },
        otaRates: [
            {
                provider: 'Expedia',
                price: '$440',
                price2: '$515',
                isOfficial: false,
                otaUrl: 'https://www.expedia.com/h1?checkin=2026-09-10&checkout=2026-09-14',
            },
            {
                provider: 'Fairmont Hotels',
                price: '$465',
                price2: '$540',
                isOfficial: true,
                otaUrl: 'https://www.fairmont.com/plaza?checkin=2026-09-10&checkout=2026-09-14',
            },
            {
                provider: 'Sold Out Partner',
                price: null,
                price2: null,
                otaUrl: 'https://www.example.com',
            },
        ],
    };

    const result = extractEntityOtaRates(entityFixture, {
        checkInDate: '2026-09-10',
        checkOutDate: '2026-09-14',
        adults: 2,
        currency: 'USD',
    });

    assert.equal(result.dateVerified, true);
    assert.equal(result.bestPrice, 440);
    assert.equal(result.officialPrice, 465);
    assert.equal(result.otaRates.length, 2);
    assert.equal(result.otaRates[0].provider, 'Expedia');
    assert.equal(result.otaRates[1].isOfficial, true);

    // HTML entity fixture verification
    const entityHtml = `
        <section data-checkin="2026-09-10" data-checkout="2026-09-14" data-adults="2">
            <a data-provider="Booking.com" href="https://www.booking.com/hotel/us/plaza.html?checkin=2026-09-10&amp;checkout=2026-09-14">$445 <span>$520</span></a>
            <a data-provider="Plaza Official" data-official="true" href="https://www.theplazany.com/?checkin=2026-09-10&amp;checkout=2026-09-14">$460 Official site</a>
        </section>
    `;
    const htmlRates = extractEntityOtaRates(entityHtml, {
        checkInDate: '2026-09-10',
        checkOutDate: '2026-09-14',
        adults: 2,
        currency: 'USD',
    });
    assert.equal(htmlRates.dateVerified, true);
    assert.equal(htmlRates.bestPrice, 445);
    assert.equal(htmlRates.officialPrice, 460);
    assert.equal(htmlRates.otaRates.length, 2);
});

test('mergeExtractionResults prioritizes RPC, falls back to DOM, and blocks empty or unverified-date emissions', () => {
    // Search hybrid merge (RPC first, DOM fills gaps and appends missing hotels)
    const searchMerged = mergeExtractionResults({
        mode: 'search',
        maxHotelsPerQuery: 3,
        dateContext: { dateVerified: true },
        rpcItems: [
            { name: 'Hotel Alpha', entityId: 'ChIJAlpha123456789', price: 210, currency: 'USD' },
        ],
        domItems: [
            { name: 'Hotel Alpha', entityId: 'ChIJAlpha123456789', price: 215, rating: 4.5, dateVerified: true },
            { name: 'Hotel Beta', entityId: 'ChIJBeta1234567890', price: 300, dateVerified: true },
        ],
    });

    assert.equal(searchMerged.valid, true);
    assert.equal(searchMerged.sourceUsed, 'hybrid');
    assert.equal(searchMerged.items.length, 2);
    assert.equal(searchMerged.items[0].price, 210); // RPC kept
    assert.equal(searchMerged.items[0].rating, 4.5); // DOM backfilled
    assert.equal(searchMerged.items[0].source, 'rpc+dom');
    assert.equal(searchMerged.items[1].source, 'dom');

    // Entity hybrid merge
    const entityMerged = mergeExtractionResults({
        mode: 'entity',
        dateContext: {
            checkInDate: '2026-09-10',
            checkOutDate: '2026-09-14',
            adults: 2,
            displayedCheckIn: '2026-09-10',
            displayedCheckOut: '2026-09-14',
            displayedAdults: 2,
        },
        rpcItems: {
            hotelName: 'Hotel Alpha',
            entityId: 'ChIJAlpha123456789',
            otaRates: [
                { provider: 'Booking.com', price: 205, price2: 245, currency: 'USD', isOfficial: false, otaUrl: null },
            ],
        },
        domItems: {
            dateVerified: true,
            otaRates: [
                { provider: 'Booking.com', price: 210, price2: 245, currency: 'USD', isOfficial: false, otaUrl: 'https://www.booking.com/alpha?checkin=2026-09-10&checkout=2026-09-14' },
                { provider: 'Hotel Alpha Official', price: 220, price2: 260, currency: 'USD', isOfficial: true, otaUrl: 'https://alpha.example.com?checkin=2026-09-10&checkout=2026-09-14' },
            ],
        },
    });

    assert.equal(entityMerged.valid, true);
    assert.equal(entityMerged.bestPrice, 205);
    assert.equal(entityMerged.officialPrice, 220);
    assert.equal(entityMerged.otaRates[0].pricePerNight, 205);
    assert.equal(entityMerged.otaRates[0].totalStayWithTax, 820);
    assert.equal(entityMerged.otaRates[0].otaUrl, 'https://www.booking.com/alpha?checkin=2026-09-10&checkout=2026-09-14');

    // Unverified-date guard suppresses items so wrong-date rates are never emitted as valid
    const unverifiedBlocked = mergeExtractionResults({
        mode: 'search',
        dateContext: {
            checkInDate: '2026-09-10',
            checkOutDate: '2026-09-14',
            adults: 3,
            displayedCheckIn: '2026-09-10',
            displayedCheckOut: '2026-09-14',
            displayedAdults: 2,
        },
        rpcItems: [{ name: 'Hotel Alpha', entityId: 'ChIJAlpha123456789', price: 210 }],
    });
    assert.equal(unverifiedBlocked.valid, false);
    assert.equal(unverifiedBlocked.reason, 'unverified_dates');
    assert.deepEqual(unverifiedBlocked.items, []);
    assert.equal(unverifiedBlocked.rejectedCount, 1);

    // Zero-item guard
    const emptyBlocked = mergeExtractionResults({
        mode: 'entity',
        dateContext: { dateVerified: true },
        rpcItems: [],
        domItems: [],
    });
    assert.equal(emptyBlocked.valid, false);
    assert.equal(emptyBlocked.reason, 'empty_extraction');
    assert.deepEqual(emptyBlocked.otaRates, []);
});

test('parsePriceValue and verifyStayContext handle European numbers and missing observed adults', () => {
    assert.deepEqual(parsePriceValue('€1.249,50'), { amount: 1249.5, currency: 'EUR' });
    assert.deepEqual(parsePriceValue('$1,299'), { amount: 1299, currency: 'USD' });
    assert.deepEqual(parsePriceValue('₹3.28L'), { amount: 328000, currency: 'INR' });
    assert.deepEqual(parsePriceValue('₹1.5 Cr'), { amount: 15000000, currency: 'INR' });
    assert.deepEqual(parsePriceValue('$1.2K'), { amount: 1200, currency: 'USD' });

    assert.deepEqual(
        verifyStayContext(
            { checkInDate: '2026-09-10', checkOutDate: '2026-09-14', adults: 2 },
            { displayedCheckIn: '2026-09-10', displayedCheckOut: '2026-09-14' },
        ),
        { dateVerified: false, reason: 'missing_observed_adults' },
    );
});

test('Slice 4 regression: decodeEntityIdFromQs, Number of travelers matching, and /travel/lodging/clk vs /aclk filtering', () => {
    const sampleUrl = '/travel/search?q=Seattle%20hotels&qs=MidDaGtJMktiTXVvbUR0NU03R2cwdlp5OHhNV3hrZUhSMk5HZHNFQUU4AA&hl=en';
    assert.equal(decodeEntityIdFromQs(sampleUrl), 'ChkI2KbMuomDt5M7Gg0vZy8xMWxkeHR2NGdsEAE');
    assert.equal(decodeEntityIdFromQs(''), null);
    assert.equal(decodeEntityIdFromQs('not-base64-entity'), null);

    // Verify "Number of travelers. Current number of travelers is 2." vs broken stepper text
    assert.deepEqual(
        verifyStayContext(
            { checkInDate: '2027-02-10', checkOutDate: '2027-02-12', adults: 2 },
            {
                displayedCheckIn: 'Wed, Feb 10',
                displayedCheckOut: 'Fri, Feb 12',
                displayedAdults: 'Number of travelers. Current number of travelers is 2.',
            },
        ),
        { dateVerified: true, reason: null },
    );
    assert.deepEqual(
        verifyStayContext(
            { checkInDate: '2027-02-10', checkOutDate: '2027-02-12', adults: 2 },
            {
                displayedCheckIn: 'Wed, Feb 10',
                displayedCheckOut: 'Fri, Feb 12',
                displayedAdults: 'Remove adult22Add adult',
            },
        ),
        { dateVerified: false, reason: 'missing_observed_adults' },
    );

    // Search DOM decoding from /travel/search?...&qs=...
    const searchFromQs = extractSearchResultsFromDom(
        {
            pageContext: {
                displayedCheckIn: 'Wed, Feb 10',
                displayedCheckOut: 'Fri, Feb 12',
                displayedAdults: 'Number of travelers. Current number of travelers is 2.',
            },
            items: [
                {
                    name: 'Coast Seattle Downtown Hotel by APA',
                    href: sampleUrl,
                    priceText: '$112',
                    rating: '4.0',
                    reviewCount: '2.2K',
                },
            ],
        },
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-12', adults: 2, currency: 'USD' },
    );
    assert.equal(searchFromQs.length, 1);
    assert.equal(searchFromQs[0].entityId, 'ChkI2KbMuomDt5M7Gg0vZy8xMWxkeHR2NGdsEAE');
    assert.equal(searchFromQs[0].reviewCount, 2200);
    assert.equal(searchFromQs[0].dateVerified, true);

    // Reject Google Review CIHM0og... and unrated vacation-rental positional tuples
    const reviewFiltered = parseBatchexecutePayloads([
        [
            'reviews',
            [
                ['ChdDSUhNMG9nS0VJQ0FnSUM3cEppRXNBRRAB', 'Room with refrigerator, microwave, stove and cooking tools.', 5],
                ['ChdDSUhNMG9nS0VJbmZuTGUwcm83R2xBRRAB', 'a month ago', 5],
                ['ChoQIM-x-YTYtf27ARoNL2cvMTF6eHRoaDZrMhAC', 'Charming and Relaxing Private Apartment', '$121', 2],
            ],
        ],
    ]);
    assert.equal(reviewFiltered.hotels.length, 0);

    // Entity HTML fixture: /travel/lodging/clk kept and deduplicated; /aclk sponsored nearby hotel ignored
    const liveLikeEntityHtml = `
        <div data-checkin="2027-02-10" data-checkout="2027-02-12" aria-label="Number of travelers. Current number of travelers is 2.">
            <a href="/travel/lodging/clk?pc=abc123&amp;pcurl=https%3A%2F%2Fhotel.example.com%2F%3Fcheckin%3D2027-02-10%26checkout%3D2027-02-12"><span>Coast Seattle Downtown Hotel by APA</span><span>Official Site</span><span>$120</span><span>$245</span></a>
            <a href="/travel/lodging/clk?pc=def456&amp;pcurl=https%3A%2F%2Fwww.traveluro.com%2F%3FcheckIn%3D2027-02-10%26checkOut%3D2027-02-12"><span>Traveluro</span><span>$105</span></a>
            <a href="/travel/lodging/clk?pc=def456&amp;pcurl=https%3A%2F%2Fwww.traveluro.com%2F%3FcheckIn%3D2027-02-10%26checkOut%3D2027-02-12"><span>Traveluro</span><span>Total per night</span><span>$105</span><span>$218</span></a>
            <a data-provider="Sponsored Nearby Hotel" href="/aclk?sa=l&ad=1">$299</a>
        </div>
    `;
    const parsedEntity = extractEntityOtaRates(liveLikeEntityHtml, {
        checkInDate: '2027-02-10',
        checkOutDate: '2027-02-12',
        adults: 2,
        currency: 'USD',
    });
    assert.equal(parsedEntity.dateVerified, true);
    assert.equal(parsedEntity.otaRates.length, 2);
    assert.equal(parsedEntity.bestPrice, 105);
    assert.equal(parsedEntity.officialPrice, 120);
    assert.equal(parsedEntity.otaRates[0].provider, 'Traveluro');
    assert.equal(parsedEntity.otaRates[0].pricePerNight, 105);
    assert.equal(parsedEntity.otaRates[0].totalStayWithTax, 218);
    assert.equal(parsedEntity.otaRates[0].otaUrl, 'https://www.google.com/travel/lodging/clk?pc=def456&pcurl=https%3A%2F%2Fwww.traveluro.com%2F%3FcheckIn%3D2027-02-10%26checkOut%3D2027-02-12');
    assert.equal(parsedEntity.otaRates[1].isOfficial, true);
});

test('Date mismatch in OTA rate links, list-page detection, and room-type provider filtering', () => {
    // 1. Partner OTA URL date extraction across formats
    assert.deepEqual(
        extractDatesFromOtaUrl('/travel/lodging/clk?pc=x&pcurl=https%3A%2F%2Fwww.booking.com%2Fsearchresults.en.html%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01'),
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01' },
    );
    assert.deepEqual(
        extractDatesFromOtaUrl('https://www.google.com/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.goibibo.com%2F%3Fcheckin%3D20270127%26checkout%3D20270128'),
        { checkInDate: '2027-01-27', checkOutDate: '2027-01-28' },
    );
    assert.deepEqual(
        extractDatesFromOtaUrl('https://www.google.com/travel/lodging/clk?pcurl=https%3A%2F%2Freservations.travelclick.com%2F987%3Fdatein%3D12%2F31%2F2026%26nights%3D1'),
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01' },
    );
    assert.deepEqual(
        extractDatesFromOtaUrl('https://www.google.com/travel/lodging/clk?pcurl=https%3A%2F%2Fh-en.reserving.com%2F%3Ffecha_entrada%3D31%2F12%2F2026%26fecha_salida%3D01%2F01%2F2027'),
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01' },
    );

    // 2. Rate link date mismatch must set dateVerified=false and block merge emission even if UI header dates match
    const mismatchedSnapshot = {
        hotelName: 'Hilton Garden Inn Queens/JFK Airport',
        detailAnchorHref: '/travel/search?q=Hilton&qs=MiZDaGdJcHUyRHo1LVY5c0N',
        entityId: 'ChgIpu2Dz5-V9sCEARoLL2cvMXJrYjYwZ2IQAQ',
        pageContext: {
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: 'Number of travelers. Current number of travelers is 2.',
        },
        otaRates: [
            {
                provider: 'Booking.com',
                price: '$250',
                otaUrl: '/travel/lodging/clk?pc=1&pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2027-01-27%26checkout%3D2027-01-28',
            },
        ],
    };
    const domMismatch = extractEntityOtaRates(mismatchedSnapshot, {
        checkInDate: '2026-12-31',
        checkOutDate: '2027-01-01',
        adults: 2,
        currency: 'USD',
        requireRateLinkDates: true,
    });
    assert.equal(domMismatch.dateVerified, false);
    assert.equal(domMismatch.dateFailureReason, 'rate_link_date_mismatch');

    const mergedMismatch = mergeExtractionResults({
        mode: 'entity',
        domItems: domMismatch,
        dateContext: {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            requireRateLinkDates: true,
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: '2',
        },
    });
    assert.equal(mergedMismatch.valid, false);
    assert.equal(mergedMismatch.reason, 'rate_link_date_mismatch');
    assert.equal(mergedMismatch.dateVerified, false);
    assert.deepEqual(mergedMismatch.otaRates, []);

    // Verify verifyRateLinkDates detects missing dates when requireRateLinkDates=true
    assert.equal(
        verifyRateLinkDates(
            [{ provider: 'Booking.com', otaUrl: 'https://www.booking.com/hotel' }],
            '2026-12-31',
            '2027-01-01',
            { requireRateLinkDates: true },
        ).verified,
        false,
    );

    // 3. List-page detection rejects results pages ("New York · 14,323 results") in entity mode
    assert.equal(isResultsListHeading('New York · 14,323 results'), true);
    assert.equal(isResultsListHeading('Hilton Garden Inn Queens/JFK Airport'), false);
    const listDom = extractEntityOtaRates(
        {
            hotelName: 'New York · 14,323 results',
            isListPage: true,
            searchCardsCount: 15,
            pageContext: {
                displayedCheckIn: 'Thu, Dec 31',
                displayedCheckOut: 'Fri, Jan 1',
                displayedAdults: '2',
            },
            otaRates: [],
        },
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01', adults: 2, currency: 'USD' },
    );
    assert.equal(listDom.hotelName, null);
    assert.equal(listDom.isListPage, true);
    const mergedList = mergeExtractionResults({
        mode: 'entity',
        domItems: listDom,
        dateContext: {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: '2',
        },
    });
    assert.equal(mergedList.valid, false);
    assert.equal(mergedList.reason, 'entity_list_page');

    // 4. Provider filtering rejects room types and recomputes bestPrice strictly from real providers
    assert.equal(isValidBookingProvider('1 queen bed'), false);
    assert.equal(isValidBookingProvider('1 king bed'), false);
    assert.equal(isValidBookingProvider('2 double beds'), false);
    assert.equal(isValidBookingProvider('Deluxe King Room'), false);
    assert.equal(isValidBookingProvider('Booking.com'), true);
    assert.equal(isValidBookingProvider('Hilton Garden Inn Queens/JFK Airport'), true);

    const filteredEntity = extractEntityOtaRates(
        {
            hotelName: 'Hilton Garden Inn Queens/JFK Airport',
            detailAnchorHref: '/travel/search?q=Hilton%20Garden%20Inn&qs=MiZDaGdJcHUyRHo1LVY5c0N',
            pageContext: {
                displayedCheckIn: 'Thu, Dec 31',
                displayedCheckOut: 'Fri, Jan 1',
                displayedAdults: '2',
            },
            otaRates: [
                {
                    provider: '1 queen bed',
                    price: '$180',
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01',
                },
                {
                    provider: '1 king bed',
                    price: '$190',
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01',
                },
                {
                    provider: '2 double beds',
                    price: '$195',
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01',
                },
                {
                    provider: 'Traveluro',
                    price: '$240',
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.traveluro.com%2F%3FcheckIn%3D2026-12-31%26checkOut%3D2027-01-01',
                },
                {
                    provider: 'Booking.com',
                    price: '$265',
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01',
                },
            ],
        },
        {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            currency: 'USD',
            requireRateLinkDates: true,
        },
    );
    assert.equal(filteredEntity.dateVerified, true);
    assert.equal(filteredEntity.otaRates.length, 2);
    assert.deepEqual(filteredEntity.otaRates.map((r) => r.provider), ['Traveluro', 'Booking.com']);
    assert.equal(filteredEntity.bestPrice, 240);
});

test('Search mode verifies price dates from ts= protobuf and rejects input-box-only verification', () => {
    // Real ts= encoding 2027-01-06 -> 2027-01-07 (even if ?checkin= query param claims 2026-12-31)
    const staleTsUrl = 'https://www.google.com/travel/search?q=New%20York%20hotels&qs=CAEyIkNoVUluZWVnM1lER3F2dGhHZ2t2YlM4d05ESjVOMm9RQVE4AEgA&checkin=2026-12-31&checkout=2027-01-01&ts=CAEaNRoXEhUKCS9tLzAyXzI4NjoITmV3IFlvcmsaGhIaEhQKBwjrDxABGAYSBwjrDxABGAcYATICEAAqBwoFOgNJTlI';
    // Real ts= encoding 2026-12-31 -> 2027-01-01
    const matchedTsUrl = 'https://www.google.com/travel/search?q=New%20York%20hotels&qs=CAEyIkNoVUluZWVnM1lER3F2dGhHZ2t2YlM4d05ESjVOMm9RQVE4AEgA&checkin=2026-12-31&checkout=2027-01-01&ts=CAESCgoCCAMKAggDEAAaNwoZEhUKCS9tLzAyXzI4NjoITmV3IFlvcmsaABIaEhQKBwjqDxAMGB8SBwjrDxABGAEYATICCAEqCQoFOgNVU0QaAA';

    assert.deepEqual(extractDatesFromSearchTs(staleTsUrl), {
        checkInDate: '2027-01-06',
        checkOutDate: '2027-01-07',
    });
    assert.deepEqual(extractDatesFromSearchTs(matchedTsUrl), {
        checkInDate: '2026-12-31',
        checkOutDate: '2027-01-01',
    });

    // Stale ts= fails even if input boxes say Thu, Dec 31 / Fri, Jan 1
    const staleRows = extractSearchResultsFromDom(
        {
            pageContext: {
                displayedCheckIn: 'Thu, Dec 31',
                displayedCheckOut: 'Fri, Jan 1',
                displayedAdults: '2',
            },
            items: [{ name: 'The Plaza', url: staleTsUrl, priceText: '$3542' }],
        },
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01', adults: 2, requirePriceDates: true },
    );
    assert.equal(staleRows[0].dateVerified, false);

    const rejectedMismatch = mergeExtractionResults({
        mode: 'search',
        domItems: staleRows,
        dateContext: {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            requirePriceDates: true,
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: '2',
        },
    });
    assert.equal(rejectedMismatch.valid, false);
    assert.equal(rejectedMismatch.reason, 'search_price_date_mismatch');
    assert.deepEqual(rejectedMismatch.items, []);
    assert.deepEqual(rejectedMismatch.mismatchDetails, [
        {
            name: 'The Plaza',
            expectedCheckIn: '2026-12-31',
            expectedCheckOut: '2027-01-01',
            decodedCheckIn: '2027-01-06',
            decodedCheckOut: '2027-01-07',
        },
    ]);

    // Input box matching alone without ts= price dates fails when requirePriceDates=true
    assert.equal(
        verifySearchPriceDates([{ name: 'The Plaza', url: 'https://www.google.com/travel/hotels/entity/ChUI1234567890' }], '2026-12-31', '2027-01-01', { requirePriceDates: true }).reason,
        'missing_search_price_dates',
    );

    // Matching ts= succeeds
    const validRows = extractSearchResultsFromDom(
        {
            pageContext: {
                displayedCheckIn: 'Thu, Dec 31',
                displayedCheckOut: 'Fri, Jan 1',
                displayedAdults: '2',
            },
            items: [{ name: 'The Plaza', url: matchedTsUrl, priceText: '$3542' }],
        },
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01', adults: 2, requirePriceDates: true },
    );
    assert.equal(validRows[0].dateVerified, true);
});

test('pricePerNight, totalStayWithTax, totalStayBeforeTax (1 and 4 nights), nested redirect URL dates, and rate_link_price_mismatch', () => {
    // 1. Nested redirect date extraction (Koddi/Accor destinationURL, Vio/Etrip turl, Traveloka spec, ixigo DDMMYYYY, Catchit path)
    assert.deepEqual(
        extractDatesFromOtaUrl('/travel/lodging/clk?pcurl=https%3A%2F%2Ftravel-productads.koddi.com%2FPropertyAdvocateAPI%2FClickRedirect%3FdestinationURL%3Dhttps%253A%252F%252Fall.accor.com%252Flien_externe.svlt%253FdayIn%253D10%2526monthIn%253D02%2526yearIn%253D2027%2526nightNb%253D4'),
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-14' },
    );
    assert.deepEqual(
        extractDatesFromOtaUrl('/travel/lodging/clk?pcurl=https%3A%2F%2Fdeals.vio.com%2F%3Fturl%3Dhttps%253A%252F%252Fwww.vio.com%252FHotel%252FSearch%253FcheckIn%253D2027-02-10%2526checkOut%253D2027-02-14'),
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-14' },
    );
    assert.deepEqual(
        extractDatesFromOtaUrl('/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.traveloka.com%2Fen-en%2Fhotel%2Fsearch%3Fspec%3D10-02-2027.14-02-2027.4.1.HOTEL_GEO'),
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-14' },
    );
    assert.deepEqual(
        extractDatesFromOtaUrl('/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.ixigo.com%2Fhotels%2F64981%2Fdetails%3FcheckinDate%3D10022027%26checkoutDate%3D14022027'),
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-14' },
    );
    assert.deepEqual(
        extractDatesFromOtaUrl('/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.catchit.com%2Ftracking%2FA6-6524-HO-7362_1002202714022027_303600_1500_payclick%2Fhoteles%2F7362-0_x'),
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-14' },
    );

    // 2. 4-night extraction computes pricePerNight, totalStayWithTax, and totalStayBeforeTax cleanly
    const booking4NUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2Fsearchresults.en.html%3Fcheckin%3D2027-02-10%26checkout%3D2027-02-14%26selected_currency%3DUSD%26ext_price_total%3D806.00%26ext_price_tax%3D115.78';
    const expedia4NUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.expedia.co.in%2FHotel-Search%3FstartDate%3D2027-02-10%26endDate%3D2027-02-14%26mpg%3DUSD%26mpf%3D806.64%26mpj%3D115.87%26mpr%3D0.00';

    assert.deepEqual(extractPriceAndTaxFromOtaUrl(booking4NUrl), {
        totalWithTax: 806,
        tax: 115.78,
        fees: 0,
        beforeTax: 690,
        currency: 'USD',
    });

    const fourNightEntity = extractEntityOtaRates(
        {
            hotelName: 'Hilton Garden Inn Queens/JFK Airport',
            entityId: 'ChgIpu2Dz5-V9sCEARoLL2cvMXRrYjYwZ2IQAQ',
            pageContext: { displayedCheckIn: 'Wed, Feb 10', displayedCheckOut: 'Sun, Feb 14', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Booking.com',
                    labelTexts: ['Total per night', 'Nightly price with taxes + fees', 'Nightly price with taxes + fees', 'Stay total with taxes + fees'],
                    priceTexts: ['$202', '$202', '$202', '$806'],
                    otaUrl: booking4NUrl,
                },
                {
                    provider: 'Expedia.co.in',
                    labelTexts: ['Total per night', 'Nightly price with taxes + fees', 'Nightly price with taxes + fees', 'Stay total with taxes + fees'],
                    priceTexts: ['$202', '$202', '$202', '$807'],
                    otaUrl: expedia4NUrl,
                },
            ],
        },
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-14', adults: 2, currency: 'USD', requireRateLinkDates: true },
    );
    assert.equal(fourNightEntity.dateVerified, true);
    assert.equal(fourNightEntity.otaRates[0].pricePerNight, 202);
    assert.equal(fourNightEntity.otaRates[0].totalStayWithTax, 806);
    assert.equal(fourNightEntity.otaRates[0].totalStayBeforeTax, 690);
    assert.equal('price' in fourNightEntity.otaRates[0], false);
    assert.equal('price2' in fourNightEntity.otaRates[0], false);
    assert.equal(fourNightEntity.otaRates[1].totalStayWithTax, 807);
    assert.equal(fourNightEntity.otaRates[1].totalStayBeforeTax, 691);

    // 3. 1-night extraction computes pricePerNight == totalStayWithTax and totalStayBeforeTax from tax breakdown
    const booking1NUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2Fsearchresults.en.html%3Fcheckin%3D2027-02-10%26checkout%3D2027-02-11%26selected_currency%3DUSD%26ext_price_total%3D973.10%26ext_price_tax%3D162.21';
    const oneNightEntity = extractEntityOtaRates(
        {
            hotelName: 'The Savoy',
            entityId: 'ChUIqbjvp9r_u_oVGgkvbS8wMjIyMGQQAQ',
            pageContext: { displayedCheckIn: 'Wed, Feb 10', displayedCheckOut: 'Thu, Feb 11', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Booking.com',
                    labelTexts: ['Total per night', 'Nightly price with taxes + fees', 'Nightly price with taxes + fees', 'Stay total with taxes + fees'],
                    priceTexts: ['$973', '$973', '$973', '$973'],
                    otaUrl: booking1NUrl,
                },
            ],
        },
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-11', adults: 2, currency: 'USD', requireRateLinkDates: true },
    );
    assert.equal(oneNightEntity.dateVerified, true);
    assert.equal(oneNightEntity.otaRates[0].pricePerNight, 973);
    assert.equal(oneNightEntity.otaRates[0].totalStayWithTax, 973);
    assert.equal(oneNightEntity.otaRates[0].totalStayBeforeTax, 811);

    // 4. Rate-link price mismatch fails closed even when dates match!
    const priceMismatchUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2Fsearchresults.en.html%3Fcheckin%3D2027-02-10%26checkout%3D2027-02-14%26selected_currency%3DUSD%26ext_price_total%3D250.00%26ext_price_tax%3D35.00';
    const mismatchDom = extractEntityOtaRates(
        {
            hotelName: 'The Savoy',
            entityId: 'ChUIqbjvp9r_u_oVGgkvbS8wMjIyMGQQAQ',
            pageContext: { displayedCheckIn: 'Wed, Feb 10', displayedCheckOut: 'Sun, Feb 14', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Booking.com',
                    labelTexts: ['Total per night', 'Nightly price with taxes + fees', 'Nightly price with taxes + fees', 'Stay total with taxes + fees'],
                    priceTexts: ['$857', '$857', '$857', '$3,428'],
                    otaUrl: priceMismatchUrl,
                },
            ],
        },
        { checkInDate: '2027-02-10', checkOutDate: '2027-02-14', adults: 2, currency: 'USD', requireRateLinkDates: true },
    );
    assert.equal(mismatchDom.dateVerified, false);
    assert.equal(mismatchDom.dateFailureReason, 'rate_link_price_mismatch');

    const mergedPriceMismatch = mergeExtractionResults({
        mode: 'entity',
        domItems: mismatchDom,
        dateContext: {
            checkInDate: '2027-02-10',
            checkOutDate: '2027-02-14',
            adults: 2,
            requireRateLinkDates: true,
            displayedCheckIn: 'Wed, Feb 10',
            displayedCheckOut: 'Sun, Feb 14',
            displayedAdults: '2',
        },
    });
    assert.equal(mergedPriceMismatch.valid, false);
    assert.equal(mergedPriceMismatch.reason, 'rate_link_price_mismatch');
    assert.deepEqual(mergedPriceMismatch.otaRates, []);
    assert.deepEqual(mergedPriceMismatch.mismatchDetails, [
        { name: 'Booking.com', expectedPrice: 3428, decodedPrice: 250, currency: 'USD' },
    ]);

    // Direct verifyRateLinkPrices cross-currency safety: skips when URL currency differs from displayed currency
    assert.equal(
        verifyRateLinkPrices([{
            provider: 'Booking.com',
            totalStayWithTax: 973,
            currency: 'USD',
            otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fselected_currency%3DINR%26ext_price_total%3D90362',
        }], { nights: 1 }).verified,
        true,
    );

    // 5. US before-tax + with-tax label pairing (The Plaza $3,210 / $3,687 and Evendo $369 / $423)
    const usPlazaEntity = extractEntityOtaRates(
        {
            hotelName: 'The Plaza',
            entityId: 'ChUIneeg3YDGqvthGgkvbS8wNDJ5N2oQAQ',
            pageContext: { displayedCheckIn: 'Thu, Dec 31', displayedCheckOut: 'Fri, Jan 1', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Booking.com',
                    labelTexts: ['Nightly price', 'Nightly price with taxes + fees', 'Stay total', 'Stay total with taxes + fees'],
                    priceTexts: ['$3,210', '$3,687', '$3,210', '$3,687'],
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01%26selected_currency%3DUSD%26ext_price_total%3D3686.98%26ext_price_tax%3D476.98',
                },
                {
                    provider: 'Evendo',
                    labelTexts: ['Nightly price', 'Nightly price with taxes + fees', 'Stay total', 'Stay total with taxes + fees'],
                    priceTexts: ['$369', '$423', '$369', '$423'],
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Fevendo.com%2Fstays%2Fpod-51%3Fcheck_in%3D2026-12-31%26check_out%3D2027-01-01%26currency%3DUSD%26pdtotal%3D423.04%26pdtax%3D54.04',
                },
            ],
        },
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01', adults: 2, currency: 'USD', requireRateLinkDates: true },
    );
    assert.equal(usPlazaEntity.dateVerified, true);
    assert.equal(usPlazaEntity.otaRates[0].provider, 'Evendo');
    assert.equal(usPlazaEntity.otaRates[0].pricePerNight, 423);
    assert.equal(usPlazaEntity.otaRates[0].totalStayWithTax, 423);
    assert.equal(usPlazaEntity.otaRates[0].totalStayBeforeTax, 369);
    assert.equal(usPlazaEntity.otaRates[1].provider, 'Booking.com');
    assert.equal(usPlazaEntity.otaRates[1].pricePerNight, 3687);
    assert.equal(usPlazaEntity.otaRates[1].totalStayWithTax, 3687);
    assert.equal(usPlazaEntity.otaRates[1].totalStayBeforeTax, 3210);

    // 1-night legacy [beforeTax, withTax] pair (e.g. Official Site $3,100 / $3,542) aligns pricePerNight & totalStayBeforeTax
    const official1N = extractEntityOtaRates(
        {
            hotelName: 'The Plaza',
            entityId: 'ChUIneeg3YDGqvthGgkvbS8wNDJ5N2oQAQ',
            pageContext: { displayedCheckIn: 'Thu, Dec 31', displayedCheckOut: 'Fri, Jan 1', displayedAdults: '2' },
            otaRates: [{ provider: 'The Plaza', price: '$3,100', price2: '$3,542', isOfficial: true, otaUrl: null }],
        },
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01', adults: 2, currency: 'USD' },
    );
    assert.equal(official1N.otaRates[0].pricePerNight, 3542);
    assert.equal(official1N.otaRates[0].totalStayWithTax, 3542);
    assert.equal(official1N.otaRates[0].totalStayBeforeTax, 3100);
});

test('Per-row verification drops only failing providers, logs them, computes providerCount & lowCoverage, and fails only when no verified rows remain', () => {
    const goodBookingUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.booking.com%2F%3Fcheckin%3D2026-12-31%26checkout%3D2027-01-01%26selected_currency%3DUSD%26ext_price_total%3D3686.98%26ext_price_tax%3D476.98';
    const goodExpediaUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.expedia.com%2F%3FstartDate%3D2026-12-31%26endDate%3D2027-01-01%26mpg%3DUSD%26mpf%3D3690.00%26mpj%3D480.00';
    const badPriceEvendoUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fevendo.com%2F%3Fcheck_in%3D2026-12-31%26check_out%3D2027-01-01%26currency%3DUSD%26pdtotal%3D423.04%26pdtax%3D54.04';
    const badDateAgodaUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.agoda.com%2F%3FCkInYear%3D2027%26CkInMonth%3D02%26CkInDay%3D08%26CkOutYear%3D2027%26CkOutMonth%3D02%26CkOutDay%3D09';

    // 1. Two valid providers + two bad providers (1 price mismatch, 1 date mismatch) -> hotel SUCCEEDS with 2 verified rows, lowCoverage=true
    const partialDrop = extractEntityOtaRates(
        {
            hotelName: 'The Savoy',
            entityId: 'ChUIqbjvp9r_u_oVGgkvbS8wMjIyMGQQAQ',
            pageContext: { displayedCheckIn: 'Thu, Dec 31', displayedCheckOut: 'Fri, Jan 1', displayedAdults: '2' },
            otaRates: [
                {
                    provider: 'Evendo',
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$3,700', '$3,700'],
                    otaUrl: badPriceEvendoUrl,
                },
                {
                    provider: 'Agoda',
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$3,650', '$3,650'],
                    otaUrl: badDateAgodaUrl,
                },
                {
                    provider: 'Booking.com',
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$3,687', '$3,687'],
                    otaUrl: goodBookingUrl,
                },
                {
                    provider: 'Expedia.com',
                    labelTexts: ['Total per night', 'Stay total with taxes + fees'],
                    priceTexts: ['$3,690', '$3,690'],
                    otaUrl: goodExpediaUrl,
                },
            ],
        },
        { checkInDate: '2026-12-31', checkOutDate: '2027-01-01', adults: 2, currency: 'USD', requireRateLinkDates: true },
    );

    assert.equal(partialDrop.dateVerified, true);
    assert.equal(partialDrop.providerCount, 2);
    assert.equal(partialDrop.lowCoverage, true);
    assert.deepEqual(partialDrop.otaRates.map((r) => r.provider), ['Booking.com', 'Expedia.com']);
    assert.equal(partialDrop.bestPrice, 3687);
    assert.equal(partialDrop.droppedRates.length, 2);
    assert.equal(partialDrop.droppedRates[0].provider, 'Agoda');
    assert.equal(partialDrop.droppedRates[0].reason, 'rate_link_date_mismatch');
    assert.equal(partialDrop.droppedRates[1].provider, 'Evendo');
    assert.equal(partialDrop.droppedRates[1].reason, 'rate_link_price_mismatch');

    const mergedPartial = mergeExtractionResults({
        mode: 'entity',
        domItems: partialDrop,
        dateContext: {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            requireRateLinkDates: true,
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: '2',
        },
    });
    assert.equal(mergedPartial.valid, true);
    assert.equal(mergedPartial.providerCount, 2);
    assert.equal(mergedPartial.lowCoverage, true);
    assert.equal(mergedPartial.droppedRates.length, 2);

    // 2. Rows without readable date/price are kept with dateChecked=false/priceChecked=false, excluded from bestPrice/officialPrice/providerCount/lowCoverage
    const goodTraveluroUrl = '/travel/lodging/clk?pcurl=https%3A%2F%2Fwww.traveluro.com%2F%3FcheckIn%3D2026-12-31%26checkOut%3D2027-01-01';
    const mixedChecked = mergeExtractionResults({
        mode: 'entity',
        domItems: {
            hotelName: 'Pod 51',
            entityId: 'ChgI7amOooeH09krGgwvZy8xMnFmeHdsMWsQAQ',
            otaRates: [
                { provider: 'Clicktrip.com', pricePerNight: 310, totalStayWithTax: 310, otaUrl: 'https://clicktrip.com/hotels/details/abc' },
                { provider: 'Pod 51 Official', pricePerNight: 330, totalStayWithTax: 330, isOfficial: true, otaUrl: 'https://pod51.example.com/book' },
                { provider: 'Booking.com', pricePerNight: 379, totalStayWithTax: 379, otaUrl: goodBookingUrl.replace('3686.98', '379.00') },
                { provider: 'Expedia.com', pricePerNight: 380, totalStayWithTax: 380, otaUrl: goodExpediaUrl.replace('3690.00', '380.00') },
            ],
        },
        dateContext: {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            requireRateLinkDates: true,
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: '2',
        },
    });
    assert.equal(mixedChecked.valid, true);
    assert.equal(mixedChecked.otaRates.length, 4); // Clicktrip & undated Official kept and clearly flagged
    assert.equal(mixedChecked.providerCount, 2); // Only dateChecked=true rows counted!
    assert.equal(mixedChecked.lowCoverage, true); // 2 < 3 even though 4 total rows!
    assert.equal(mixedChecked.bestPrice, 379); // Ignores unverified Clicktrip $310!
    assert.equal(mixedChecked.officialPrice, null); // Ignores undated Official Site $330!
    assert.equal(mixedChecked.otaRates.find((r) => r.provider === 'Clicktrip.com').dateChecked, false);
    assert.equal(mixedChecked.otaRates.find((r) => r.provider === 'Clicktrip.com').priceChecked, false);
    assert.equal(mixedChecked.otaRates.find((r) => r.provider === 'Booking.com').dateChecked, true);
    assert.equal(mixedChecked.otaRates.find((r) => r.provider === 'Booking.com').priceChecked, true);

    // 3. When >= 3 dateChecked=true providers remain (even if one lacks URL price), lowCoverage is false
    const highCov = mergeExtractionResults({
        mode: 'entity',
        domItems: {
            hotelName: 'Pod 51',
            entityId: 'ChgI7amOooeH09krGgwvZy8xMnFmeHdsMWsQAQ',
            otaRates: [
                { provider: 'Booking.com', pricePerNight: 379, totalStayWithTax: 379, otaUrl: goodBookingUrl.replace('3686.98', '379.00') },
                { provider: 'Expedia.com', pricePerNight: 380, totalStayWithTax: 380, otaUrl: goodExpediaUrl.replace('3690.00', '380.00') },
                { provider: 'Traveluro', pricePerNight: 385, totalStayWithTax: 385, otaUrl: goodTraveluroUrl },
            ],
        },
        dateContext: {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            requireRateLinkDates: true,
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: '2',
        },
    });
    assert.equal(highCov.valid, true);
    assert.equal(highCov.providerCount, 3);
    assert.equal(highCov.lowCoverage, false);
    assert.equal(highCov.otaRates.find((r) => r.provider === 'Traveluro').dateChecked, true);
    assert.equal(highCov.otaRates.find((r) => r.provider === 'Traveluro').priceChecked, false);

    // 4. When dated rows all fail and only undated Clicktrip remains under requireRateLinkDates=true, hotel MUST fail
    const undatedOnlyLeft = mergeExtractionResults({
        mode: 'entity',
        domItems: {
            hotelName: 'The Savoy',
            entityId: 'ChUIqbjvp9r_u_oVGgkvbS8wMjIyMGQQAQ',
            otaRates: [
                { provider: 'Agoda', pricePerNight: 8737, totalStayWithTax: 8737, otaUrl: badDateAgodaUrl },
                { provider: 'Clicktrip.com', pricePerNight: 8800, totalStayWithTax: 8800, otaUrl: 'https://clicktrip.com/hotels/details/abc' },
            ],
        },
        dateContext: {
            checkInDate: '2026-12-31',
            checkOutDate: '2027-01-01',
            adults: 2,
            requireRateLinkDates: true,
            displayedCheckIn: 'Thu, Dec 31',
            displayedCheckOut: 'Fri, Jan 1',
            displayedAdults: '2',
        },
    });
    assert.equal(undatedOnlyLeft.valid, false);
    assert.equal(undatedOnlyLeft.reason, 'rate_link_date_mismatch');
    assert.deepEqual(undatedOnlyLeft.otaRates, []);
});

test('extractDatesFromOtaUrl reads partner formats seen in cloud run', () => {
    const wrap = (u) => `https://www.google.com/travel/lodging/clk?pc=x&pcurl=${encodeURIComponent(u)}&s=y`;
    const expected = { checkInDate: '2027-02-10', checkOutDate: '2027-02-14' };
    for (const u of [
        'https://www.super.com/travel/transition/?data=price%3D596&checkin_at=2027-02-10&checkout_at=2027-02-14',
        'https://linkcenterus.derbysoftca.com/booking.htm?checkInDate=2027-02-10&checkOutDate=2027-02-14',
        'https://www.travelup.com/h?CI=2027-02-10&CO=2027-02-14',
        'https://besthoteldealsglobal.com/property/1?startDate=10-02-2027&endDate=14-02-2027',
        'https://www.businesshotels.com/gha_landing.php?checkin-date=2027-02-10&checkout-date=2027-02-14',
        'https://closesthotel.com/googleRedirMainSearch.php?checkInYear=2027&checkInMonth=02&checkInDay=10&checkOutYear=2027&checkOutMonth=02&checkOutDay=14',
        'https://www.travelmyth.com/entertravelmyth?checkin_day=10&checkin_month=02&checkin_year=2027&checkout_day=14&checkout_month=02&checkout_year=2027',
        'https://www.prestigia.com/en/produit.php?arrivee=2027-02-10&depart=2027-02-14',
        'https://www.hostelworld.com/pwa/hosteldetails.php/331436?from=2027-02-10&to=2027-02-14',
    ]) {
        assert.deepStrictEqual(extractDatesFromOtaUrl(wrap(u)), expected, u);
    }

    // Super.com and Tripening Hotels price params parse cleanly
    assert.deepStrictEqual(
        extractPriceAndTaxFromOtaUrl(wrap('https://www.super.com/travel/transition/?display_currency=USD&display_all_inclusive_price=684.50&checkin_at=2027-02-10&checkout_at=2027-02-14')),
        { totalWithTax: 684.5, tax: null, fees: 0, beforeTax: null, currency: 'USD' },
    );
    assert.deepStrictEqual(
        extractPriceAndTaxFromOtaUrl(wrap('https://deals.tripening.com/en-us/searches/?checkin=2027-02-10&checkout=2027-02-14&quoted_price=806.61&quoted_currency=USD')),
        { totalWithTax: 806.61, tax: null, fees: 0, beforeTax: null, currency: 'USD' },
    );
});

test('computeParityMetrics uses date+price checked rows on same tax basis and nulls undercut when officialPrice missing', () => {
    // 1. Standard with_tax undercut: ignores cheaper dateChecked-only or priceChecked=false row (Clicktrip/Kayak)
    const parityUndercut = computeParityMetrics(
        [
            { provider: 'Clicktrip.com', pricePerNight: 120, totalStayWithTax: 120, totalStayBeforeTax: null, isOfficial: false, dateChecked: false, priceChecked: false },
            { provider: 'KAYAK.com', pricePerNight: 135, totalStayWithTax: 135, totalStayBeforeTax: null, isOfficial: false, dateChecked: true, priceChecked: false },
            { provider: 'BeforeTaxOnlyOTA', pricePerNight: null, totalStayWithTax: null, totalStayBeforeTax: 125, isOfficial: false, dateChecked: true, priceChecked: true },
            { provider: 'Super.com', pricePerNight: 143, totalStayWithTax: 143, totalStayBeforeTax: 122, isOfficial: false, dateChecked: true, priceChecked: true },
            { provider: 'Hilton Garden Inn Queens/JFK Airport', pricePerNight: 168, totalStayWithTax: 168, totalStayBeforeTax: 144, isOfficial: true, dateChecked: true, priceChecked: true },
        ],
        { officialPrice: 168, nights: 1 },
    );
    assert.deepStrictEqual(parityUndercut, {
        cheapestProvider: 'Super.com',
        isUndercut: true,
        undercutAmount: 25,
        undercutPercent: 14.88,
    });

    // 2. Same tax basis protection: before-tax official ignores with-tax-only OTA lacking totalStayBeforeTax
    const beforeTaxBasis = computeParityMetrics(
        [
            { provider: 'WithTaxOnlyOTA', pricePerNight: 130, totalStayWithTax: 130, totalStayBeforeTax: null, isOfficial: false, dateChecked: true, priceChecked: true },
            { provider: 'BeforeTaxOTA', pricePerNight: 145, totalStayWithTax: 145, totalStayBeforeTax: 122, isOfficial: false, dateChecked: true, priceChecked: true },
            { provider: 'Official Direct', pricePerNight: 144, totalStayWithTax: null, totalStayBeforeTax: 144, isOfficial: true, dateChecked: true, priceChecked: true },
        ],
        { officialPrice: 144, nights: 1 },
    );
    assert.deepStrictEqual(beforeTaxBasis, {
        cheapestProvider: 'BeforeTaxOTA',
        isUndercut: true,
        undercutAmount: 22,
        undercutPercent: 15.28,
    });

    // 3. Not undercut when official is cheapest among date+price checked rows
    const notUndercut = computeParityMetrics(
        [
            { provider: 'Official Direct', pricePerNight: 168, totalStayWithTax: 168, totalStayBeforeTax: 144, isOfficial: true, dateChecked: true, priceChecked: true },
            { provider: 'Expedia.com', pricePerNight: 175, totalStayWithTax: 175, totalStayBeforeTax: 150, isOfficial: false, dateChecked: true, priceChecked: true },
        ],
        { officialPrice: 168, nights: 1 },
    );
    assert.deepStrictEqual(notUndercut, {
        cheapestProvider: 'Official Direct',
        isUndercut: false,
        undercutAmount: 0,
        undercutPercent: 0,
    });

    // 4. Official price missing -> cheapestProvider still resolved from date+price checked rows, undercut fields are null
    const noOfficial = computeParityMetrics(
        [
            { provider: 'müv AI', pricePerNight: 440, totalStayWithTax: 440, isOfficial: false, dateChecked: true, priceChecked: false },
            { provider: 'Traveluro', pricePerNight: 455, totalStayWithTax: 455, isOfficial: false, dateChecked: true, priceChecked: true },
        ],
        { officialPrice: null, nights: 1 },
    );
    assert.deepStrictEqual(noOfficial, {
        cheapestProvider: 'Traveluro',
        isUndercut: null,
        undercutAmount: null,
        undercutPercent: null,
    });

    // 5. Integration via mergeExtractionResults preserves parity fields
    const mergedParity = mergeExtractionResults({
        mode: 'entity',
        domItems: {
            hotelName: 'Hilton Garden Inn Queens/JFK Airport',
            entityId: 'ChYI1234567890abcdef',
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
                    otaUrl: '/travel/lodging/clk?pcurl=https%3A%2F%2Flinkcenterus.derbysoftca.com%2Fdplatform-linkcenter%2Fbooking.htm%3FcheckInDate%3D2027-01-25%26checkOutDate%3D2027-01-26%26currency%3DUSD%26price%3D168.00',
                },
            ],
        },
        dateContext: {
            checkInDate: '2027-01-25',
            checkOutDate: '2027-01-26',
            adults: 2,
            requireRateLinkDates: true,
            displayedCheckIn: 'Mon, Jan 25',
            displayedCheckOut: 'Tue, Jan 26',
            displayedAdults: '2',
        },
    });
    assert.equal(mergedParity.valid, true);
    assert.equal(mergedParity.cheapestProvider, 'Super.com');
    assert.equal(mergedParity.isUndercut, true);
    assert.equal(mergedParity.undercutAmount, 25);
    assert.equal(mergedParity.undercutPercent, 14.88);
});
