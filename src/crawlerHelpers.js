import { createHash } from 'node:crypto';
import {
    InputValidationError,
    buildEntityUrl,
    isGoogleEntityId,
    resolveProxyTier,
} from './proxyConfig.js';

export const PRICE_HISTORY_STORE_NAME = 'google-hotels-rate-history';

function round2(value) {
    return Math.round(value * 100) / 100;
}

/**
 * Builds an Apify-KVS-safe deterministic key (`[a-zA-Z0-9._-]+`, <= 256 chars)
 * scoped to hotel identity + stay dates + currency + occupancy.
 *
 * @param {{
 *   entityId?: string | null,
 *   hotelName?: string | null,
 *   target?: string | null,
 *   checkInDate: string,
 *   checkOutDate: string,
 *   adults?: number,
 *   currency?: string,
 * }} params
 * @returns {{ primaryKey: string, fallbackNameKey: string | null }}
 */
export function buildPriceHistoryKey({
    entityId = null,
    hotelName = null,
    target = null,
    checkInDate,
    checkOutDate,
    adults = 2,
    currency = 'USD',
}) {
    const rawName = String(hotelName || target || 'hotel').trim();
    const normalizedName = rawName.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const slug = (rawName.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'hotel').toLowerCase();
    const curr = String(currency || 'USD').trim().toUpperCase();
    const occ = Number.isInteger(adults) && adults >= 1 ? adults : 2;
    const makeKey = (identity) => {
        const hash = createHash('sha256')
            .update(`${identity}|${checkInDate}|${checkOutDate}|${curr}|${occ}`)
            .digest('hex')
            .slice(0, 16);
        return `ph_${slug}_${hash}`;
    };

    const nameKey = makeKey(`name:${normalizedName}`);
    if (entityId && typeof entityId === 'string' && entityId.trim() !== '') {
        return {
            primaryKey: makeKey(`entity:${entityId.trim()}`),
            fallbackNameKey: normalizedName ? nameKey : null,
        };
    }

    return {
        primaryKey: nameKey,
        fallbackNameKey: null,
    };
}

/**
 * Computes price-history delta fields from the current bestPrice and a previous KVS snapshot.
 *
 * @param {number | null | undefined} currentBestPrice
 * @param {{ bestPrice?: unknown, currency?: string, checkedAt?: unknown } | null | undefined} previousRecord
 * @param {string} [currentCurrency]
 * @returns {{ previousBestPrice: number | null, priceChange: number | null, priceChangePercent: number | null, previousCheckedAt: string | null }}
 */
export function computePriceHistoryFields(currentBestPrice, previousRecord, currentCurrency) {
    if (
        !previousRecord
        || typeof previousRecord !== 'object'
        || typeof previousRecord.bestPrice !== 'number'
        || !Number.isFinite(previousRecord.bestPrice)
        || typeof currentBestPrice !== 'number'
        || !Number.isFinite(currentBestPrice)
        || (currentCurrency && previousRecord.currency && String(previousRecord.currency).toUpperCase() !== String(currentCurrency).toUpperCase())
    ) {
        return {
            previousBestPrice: null,
            priceChange: null,
            priceChangePercent: null,
            previousCheckedAt: null,
        };
    }

    const previousBestPrice = previousRecord.bestPrice;
    const priceChange = round2(currentBestPrice - previousBestPrice);
    const priceChangePercent = previousBestPrice > 0
        ? round2((priceChange / previousBestPrice) * 100)
        : null;
    const previousCheckedAt = typeof previousRecord.checkedAt === 'string' && previousRecord.checkedAt
        ? previousRecord.checkedAt
        : null;

    return {
        previousBestPrice,
        priceChange,
        priceChangePercent,
        previousCheckedAt,
    };
}

/**
 * Builds deterministic initial Crawlee request descriptors from validated Actor input.
 * Search mode (`queries`) is disabled; only entity OTA rate extraction (`entities`) is supported.
 *
 * @param {{
 *   queries?: string[],
 *   entities: string[],
 *   checkInDate: string,
 *   checkOutDate: string,
 *   adults: number,
 *   currency: string,
 *   maxHotelsPerQuery: number,
 *   proxyCountry: string,
 *   enableResidentialFallback: boolean,
 *   hl: string,
 * }} validatedInput
 * @returns {{
 *   initialTier: { useResidential: boolean, countryCode: string, reason: string },
 *   requests: Array<{ url: string, uniqueKey: string, userData: Record<string, any> }>,
 * }}
 */
export function buildInitialRequests(validatedInput) {
    if (Array.isArray(validatedInput?.queries) && validatedInput.queries.length > 0) {
        throw new InputValidationError(
            'Search mode ("queries") is disabled; pass hotel entity IDs ("Ch...") or exact hotel names in "entities" instead.',
            'queries',
        );
    }

    const initialTier = resolveProxyTier({
        proxyCountry: validatedInput.proxyCountry,
        enableResidentialFallback: validatedInput.enableResidentialFallback,
        isBlockedRetry: false,
    });

    const tierTag = initialTier.useResidential ? 'res' : 'dc';
    const requests = [];

    for (const entity of validatedInput.entities) {
        const url = buildEntityUrl({
            entity,
            checkInDate: validatedInput.checkInDate,
            checkOutDate: validatedInput.checkOutDate,
            adults: validatedInput.adults,
            currency: validatedInput.currency,
            hl: validatedInput.hl,
        });
        requests.push({
            url,
            uniqueKey: `entity:${entity}:${tierTag}`,
            userData: {
                mode: 'entity',
                target: entity,
                isEntityId: isGoogleEntityId(entity),
                url,
                checkInDate: validatedInput.checkInDate,
                checkOutDate: validatedInput.checkOutDate,
                adults: validatedInput.adults,
                currency: validatedInput.currency,
                maxHotelsPerQuery: validatedInput.maxHotelsPerQuery,
                proxyCountry: validatedInput.proxyCountry,
                enableResidentialFallback: validatedInput.enableResidentialFallback,
                isBlockedRetry: false,
                proxyTier: initialTier,
            },
        });
    }

    return { initialTier, requests };
}

/**
 * Translates a `resolveProxyTier()` decision into `Actor.createProxyConfiguration()` options.
 *
 * @param {{ useResidential: boolean, countryCode: string }} tier
 * @returns {{ groups?: string[], countryCode: string }}
 */
export function buildProxyConfigurationOptions(tier) {
    if (!tier || typeof tier !== 'object') {
        throw new Error('buildProxyConfigurationOptions requires a resolved proxy tier.');
    }
    if (tier.useResidential) {
        return {
            groups: ['RESIDENTIAL'],
            countryCode: tier.countryCode,
        };
    }
    return {
        countryCode: tier.countryCode,
    };
}

/**
 * Determines whether a blocked, unverified, or failed Pass 1 request should retry via RESIDENTIAL proxy.
 *
 * @param {{ userData?: Record<string, any> }} [params]
 * @returns {{ retry: boolean, nextTier: { useResidential: boolean, countryCode: string, reason: string } | null }}
 */
export function shouldFallbackToResidential({ userData = {} } = {}) {
    if (!userData || typeof userData !== 'object') {
        return { retry: false, nextTier: null };
    }
    if (userData.isBlockedRetry === true || userData.proxyTier?.useResidential === true) {
        return { retry: false, nextTier: null };
    }

    const nextTier = resolveProxyTier({
        proxyCountry: userData.proxyCountry,
        enableResidentialFallback: userData.enableResidentialFallback,
        isBlockedRetry: true,
    });

    if (!nextTier.useResidential) {
        return { retry: false, nextTier: null };
    }
    return { retry: true, nextTier };
}

/**
 * Builds the Phase 2 RESIDENTIAL retry request from a Pass 1 request.
 *
 * @param {{ url: string, uniqueKey?: string, userData: Record<string, any> }} request
 * @param {{ useResidential: boolean, countryCode: string, reason: string }} nextTier
 * @returns {{ url: string, uniqueKey: string, userData: Record<string, any> }}
 */
export function buildResidentialRetryRequest(request, nextTier) {
    const baseKey = request.uniqueKey || `${request.userData?.mode || 'req'}:${request.userData?.target || request.url}`;
    return {
        url: request.url,
        uniqueKey: `${baseKey}:res-retry`,
        userData: {
            ...request.userData,
            isBlockedRetry: true,
            proxyTier: nextTier,
        },
    };
}

/**
 * Formats valid merged results into Dataset records with `proxyFallback` metadata.
 * Returns `[]` whenever `merged.valid !== true` so empty/blocked/unverified records are never emitted.
 *
 * @param {{
 *   merged: Record<string, any> | null,
 *   userData: Record<string, any>,
 *   scrapedAt?: string,
 *   priceHistory?: {
 *     previousBestPrice?: number | null,
 *     priceChange?: number | null,
 *     priceChangePercent?: number | null,
 *     previousCheckedAt?: string | null,
 *   } | null,
 * }} params
 * @returns {Array<Record<string, any>>}
 */
export function prepareDatasetItems({ merged, userData, scrapedAt = new Date().toISOString(), priceHistory = null }) {
    if (!merged || merged.valid !== true) {
        return [];
    }

    const proxyFallback = Boolean(userData?.proxyTier?.useResidential);
    const proxyTierReason = userData?.proxyTier?.reason ?? null;

    if (merged.mode === 'search') {
        if (!Array.isArray(merged.items) || merged.items.length === 0) {
            return [];
        }
        return merged.items.map((item) => ({
            ...item,
            mode: 'search',
            query: userData.target,
            checkInDate: userData.checkInDate,
            checkOutDate: userData.checkOutDate,
            adults: userData.adults,
            currency: item.currency ?? userData.currency,
            proxyFallback,
            proxyTierReason,
            scrapedAt,
        }));
    }

    if (merged.mode === 'entity') {
        if (!Array.isArray(merged.otaRates) || merged.otaRates.length === 0) {
            return [];
        }
        const entityId = merged.entityId ?? (isGoogleEntityId(userData.target) ? userData.target : null);
        const dateCheckedCount = merged.otaRates.filter((r) => r?.dateChecked === true).length;
        return [
            {
                mode: 'entity',
                target: userData.target,
                hotelName: merged.hotelName ?? userData.target,
                entityId,
                url: userData.url ?? null,
                checkInDate: userData.checkInDate,
                checkOutDate: userData.checkOutDate,
                adults: userData.adults,
                currency: merged.otaRates[0]?.currency ?? userData.currency,
                bestPrice: merged.bestPrice,
                officialPrice: merged.officialPrice,
                cheapestProvider: merged.cheapestProvider ?? null,
                isUndercut: merged.isUndercut ?? null,
                undercutAmount: merged.undercutAmount ?? null,
                undercutPercent: merged.undercutPercent ?? null,
                previousBestPrice: priceHistory?.previousBestPrice ?? null,
                priceChange: priceHistory?.priceChange ?? null,
                priceChangePercent: priceHistory?.priceChangePercent ?? null,
                previousCheckedAt: priceHistory?.previousCheckedAt ?? null,
                providerCount: dateCheckedCount,
                lowCoverage: dateCheckedCount < 3,
                otaRates: merged.otaRates,
                sourceUsed: merged.sourceUsed,
                dateVerified: merged.dateVerified,
                proxyFallback,
                proxyTierReason,
                scrapedAt,
            },
        ];
    }

    return [];
}

/**
 * Decides whether `Actor.charge()` should be invoked for the current page outcome.
 * Never charges when blocked, empty, or date-unverified.
 *
 * @param {{
 *   blocked?: boolean,
 *   merged?: Record<string, any> | null,
 *   itemsToPush?: unknown[],
 * }} [params]
 * @returns {{ shouldCharge: boolean, eventName: string, count: number, reason: string | null }}
 */
export function computeChargeDecision({ blocked = false, merged = null, itemsToPush = [] } = {}) {
    if (blocked) {
        return {
            shouldCharge: false,
            eventName: 'hotel-result',
            count: 0,
            reason: 'blocked_page',
        };
    }

    if (!merged || merged.valid !== true) {
        return {
            shouldCharge: false,
            eventName: 'hotel-result',
            count: 0,
            reason: merged?.reason ?? 'invalid_extraction',
        };
    }

    if (!Array.isArray(itemsToPush) || itemsToPush.length === 0) {
        return {
            shouldCharge: false,
            eventName: 'hotel-result',
            count: 0,
            reason: 'empty_dataset_items',
        };
    }

    return {
        shouldCharge: true,
        eventName: 'hotel-result',
        count: itemsToPush.length,
        reason: null,
    };
}

/**
 * Builds deterministic, Apify KVS-safe keys for failure screenshots and HTML snapshots.
 *
 * @param {{
 *   proxyTier?: { useResidential?: boolean } | null,
 *   mode?: string,
 *   target?: string,
 *   attemptIndex?: number,
 * }} params
 * @returns {{ screenshotKey: string, htmlKey: string }}
 */
export function buildFailureArtifactKeys({
    proxyTier = null,
    mode = 'unknown',
    target = 'target',
    attemptIndex = 1,
} = {}) {
    const tierTag = proxyTier?.useResidential ? 'RESIDENTIAL' : 'DATACENTER';
    const modeTag = String(mode || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
    const slug = String(target || 'target')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || 'target';
    const base = `FAIL_${tierTag}_${modeTag}_${slug}_${attemptIndex}`;
    return {
        screenshotKey: `${base}.png`,
        htmlKey: `${base}.html`,
    };
}

/**
 * Tracks execution telemetry across datacenter and residential passes to build `RUN_INFO`.
 *
 * @param {Record<string, any> | null} validatedInput
 * @param {string} [startedAt]
 */
export function createRunInfoTracker(validatedInput, startedAt = new Date().toISOString()) {
    const startMs = Date.parse(startedAt) || Date.now();
    const proxyTiersUsed = new Set();
    const failures = [];
    const attemptLogs = [];
    const droppedProviderLogs = [];

    const stats = {
        totalTargets: validatedInput
            ? (validatedInput.queries?.length ?? 0) + (validatedInput.entities?.length ?? 0)
            : 0,
        succeededTargets: 0,
        failedTargets: 0,
        datasetItemsPushed: 0,
        chargedEvents: 0,
        datacenterAttempts: 0,
        residentialAttempts: 0,
        blockedCount: 0,
        residentialFallbackCount: 0,
        unverifiedDateRejections: 0,
    };

    let fatalError = null;
    let eventChargeLimitReached = false;

    return {
        /**
         * @param {{ useResidential?: boolean, reason?: string } | null} proxyTier
         */
        recordAttempt(proxyTier) {
            if (!proxyTier) {
                return;
            }
            if (proxyTier.useResidential) {
                stats.residentialAttempts += 1;
            } else {
                stats.datacenterAttempts += 1;
            }
            if (proxyTier.reason) {
                proxyTiersUsed.add(proxyTier.reason);
            }
        },

        /**
         * @param {{ isBlock?: boolean, willRetryResidential?: boolean, unverifiedDates?: boolean }} [opts]
         */
        recordBlock({ isBlock = true, willRetryResidential = false, unverifiedDates = false } = {}) {
            if (isBlock) {
                stats.blockedCount += 1;
            }
            if (unverifiedDates) {
                stats.unverifiedDateRejections += 1;
            }
            if (willRetryResidential) {
                stats.residentialFallbackCount += 1;
            }
        },

        /**
         * @param {{ itemsCount: number, chargedCount?: number, chargeLimitReached?: boolean }} params
         */
        recordSuccess({ itemsCount, chargedCount = 0, chargeLimitReached = false }) {
            stats.succeededTargets += 1;
            stats.datasetItemsPushed += itemsCount;
            stats.chargedEvents += chargedCount;
            if (chargeLimitReached) {
                eventChargeLimitReached = true;
            }
        },

        /**
         * @param {{
         *   mode: string,
         *   target: string,
         *   reason: string,
         *   proxyTier?: { useResidential?: boolean, reason?: string } | null,
         *   retriedWithResidential?: boolean,
         *   unverifiedDates?: boolean,
         * }} params
         */
        recordFailure({
            mode,
            target,
            reason,
            proxyTier = null,
            retriedWithResidential = false,
            unverifiedDates = false,
            mismatchDetails = undefined,
            screenshotKey = undefined,
            htmlKey = undefined,
        }) {
            stats.failedTargets += 1;
            if (unverifiedDates) {
                stats.unverifiedDateRejections += 1;
            }
            const entry = {
                mode,
                target,
                reason,
                attemptTier: proxyTier?.useResidential ? 'RESIDENTIAL' : 'DATACENTER',
                retriedWithResidential,
            };
            if (Array.isArray(mismatchDetails) && mismatchDetails.length > 0) {
                entry.mismatchDetails = mismatchDetails;
            }
            if (screenshotKey) {
                entry.screenshotKey = screenshotKey;
            }
            if (htmlKey) {
                entry.htmlKey = htmlKey;
            }
            failures.push(entry);
        },

        /**
         * Logs any failed attempt (datacenter or residential) for diagnostics in RUN_INFO.
         *
         * @param {{
         *   mode: string,
         *   target: string,
         *   reason: string,
         *   proxyTier?: { useResidential?: boolean, reason?: string } | null,
         *   willRetryResidential?: boolean,
         *   mismatchDetails?: unknown[],
         *   screenshotKey?: string,
         *   htmlKey?: string,
         * }} params
         */
        recordAttemptFailure({
            mode,
            target,
            reason,
            proxyTier = null,
            willRetryResidential = false,
            mismatchDetails = undefined,
            screenshotKey = undefined,
            htmlKey = undefined,
        }) {
            const entry = {
                mode,
                target,
                tier: proxyTier?.useResidential ? 'RESIDENTIAL' : 'DATACENTER',
                reason,
                willRetryResidential,
                timestamp: new Date().toISOString(),
            };
            if (Array.isArray(mismatchDetails) && mismatchDetails.length > 0) {
                entry.mismatchDetails = mismatchDetails;
            }
            if (screenshotKey) {
                entry.screenshotKey = screenshotKey;
            }
            if (htmlKey) {
                entry.htmlKey = htmlKey;
            }
            attemptLogs.push(entry);
        },

        /**
         * Logs dropped individual provider rows when a hotel succeeds on remaining verified rows.
         *
         * @param {{ target: string, proxyTier?: { useResidential?: boolean } | null, droppedRates?: unknown[] }} params
         */
        recordDroppedProviders({ target, proxyTier = null, droppedRates = [] }) {
            if (!Array.isArray(droppedRates) || droppedRates.length === 0) {
                return;
            }
            droppedProviderLogs.push({
                target,
                tier: proxyTier?.useResidential ? 'RESIDENTIAL' : 'DATACENTER',
                droppedCount: droppedRates.length,
                droppedRates,
                timestamp: new Date().toISOString(),
            });
        },

        /**
         * @param {unknown} err
         */
        recordFatalError(err) {
            fatalError = err instanceof Error ? err.message : String(err);
        },

        /**
         * @param {string} [finishedAt]
         */
        finalize(finishedAt = new Date().toISOString()) {
            const endMs = Date.parse(finishedAt) || Date.now();
            let status = 'FAILED';
            if (stats.datasetItemsPushed > 0 && stats.failedTargets === 0 && !fatalError) {
                status = 'SUCCEEDED';
            } else if (stats.datasetItemsPushed > 0) {
                status = 'PARTIAL_SUCCESS';
            }

            return {
                actorName: 'google-hotels-scraper',
                status,
                startedAt,
                finishedAt,
                durationMs: Math.max(0, endMs - startMs),
                inputSummary: validatedInput
                    ? {
                        queriesCount: validatedInput.queries.length,
                        entitiesCount: validatedInput.entities.length,
                        checkInDate: validatedInput.checkInDate,
                        checkOutDate: validatedInput.checkOutDate,
                        nights: validatedInput.nights,
                        adults: validatedInput.adults,
                        currency: validatedInput.currency,
                        maxHotelsPerQuery: validatedInput.maxHotelsPerQuery,
                        proxyCountry: validatedInput.proxyCountry,
                        enableResidentialFallback: validatedInput.enableResidentialFallback,
                    }
                    : null,
                stats,
                proxyTiersUsed: [...proxyTiersUsed],
                eventChargeLimitReached,
                fatalError,
                attemptLogs,
                ...(droppedProviderLogs.length > 0 ? { droppedProviderLogs } : {}),
                failures,
            };
        },
    };
}
