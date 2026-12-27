import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateInput } from './proxyConfig.js';
import {
    decodeEntityIdFromQs,
    detectPageBlock,
    extractEntityOtaRates,
    extractSearchResultsFromDom,
    isResultsListHeading,
    isValidBookingProvider,
    mergeExtractionResults,
    parseBatchexecutePayloads,
    verifyRateLinkDates,
    verifyStayContext,
} from './extractor.js';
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
} from './crawlerHelpers.js';

/**
 * Logs every failed attempt (including both datacenter and residential retries) consistently,
 * including expected vs decoded date mismatches and saved KVS diagnostic keys.
 *
 * @param {Record<string, any> | undefined} log
 * @param {{
 *   mode: string,
 *   target: string,
 *   proxyTier?: { useResidential?: boolean } | null,
 *   reason: string,
 *   willRetry: boolean,
 *   mismatchDetails?: Array<{ name?: string, expectedCheckIn?: string | null, expectedCheckOut?: string | null, decodedCheckIn?: string | null, decodedCheckOut?: string | null }>,
 *   screenshotKey?: string | null,
 *   htmlKey?: string | null,
 * }} details
 */
function logAttemptFailure(log, {
    mode,
    target,
    proxyTier,
    reason,
    willRetry,
    mismatchDetails = [],
    screenshotKey = null,
    htmlKey = null,
}) {
    const tierLabel = proxyTier?.useResidential ? 'RESIDENTIAL' : 'DATACENTER';
    const actionText = willRetry ? 'queuing RESIDENTIAL retry' : 'marking target FAILED (no push/charge)';
    const parts = [`[${tierLabel} FAIL] mode=${mode} target="${target}" reason=${reason}; ${actionText}.`];

    if (Array.isArray(mismatchDetails) && mismatchDetails.length > 0) {
        const formatted = mismatchDetails.slice(0, 10).map((m) => {
            if (m.expectedPrice !== undefined || m.decodedPrice !== undefined) {
                return `"${m.name || 'item'}": displayedTotal=${m.expectedPrice ?? '?'} rateLinkPrice=${m.decodedPrice ?? '?'} currency=${m.currency ?? '?'}`;
            }
            return `"${m.name || 'item'}": expected=${m.expectedCheckIn ?? '?'}..${m.expectedCheckOut ?? '?'} decoded=${m.decodedCheckIn ?? 'null'}..${m.decodedCheckOut ?? 'null'}`;
        }).join(' | ');
        parts.push(`Details (${mismatchDetails.length}): ${formatted}`);
    }

    if (screenshotKey || htmlKey) {
        parts.push(`Saved KVS artifacts: screenshot=${screenshotKey ?? 'none'} html=${htmlKey ?? 'none'}`);
    }

    const message = parts.join(' ');
    if (typeof log?.warning === 'function') {
        log.warning(message);
    } else if (typeof log?.warn === 'function') {
        log.warn(message);
    } else if (typeof log?.info === 'function') {
        log.info(message);
    } else {
        console.warn(message);
    }
}

/**
 * Captures and persists failure screenshot (PNG) and page HTML to Apify Key-Value Store.
 *
 * @param {Record<string, any>} Actor
 * @param {Record<string, any> | undefined} page
 * @param {{ proxyTier?: { useResidential?: boolean } | null, mode: string, target: string, attemptIndex: number }} meta
 * @param {Record<string, any> | undefined} log
 * @returns {Promise<{ screenshotKey: string | null, htmlKey: string | null }>}
 */
async function saveFailureArtifacts(Actor, page, meta, log) {
    if (!Actor || typeof Actor.setValue !== 'function' || !page) {
        return { screenshotKey: null, htmlKey: null };
    }

    const keys = buildFailureArtifactKeys(meta);
    let screenshotKey = null;
    let htmlKey = null;

    if (typeof page.screenshot === 'function') {
        try {
            const shot = await page.screenshot({ fullPage: true });
            if (shot) {
                await Actor.setValue(keys.screenshotKey, shot, { contentType: 'image/png' });
                screenshotKey = keys.screenshotKey;
            }
        } catch (err) {
            log?.warning?.(`Failed to save failure screenshot (${err instanceof Error ? err.message : String(err)})`);
        }
    }

    if (typeof page.content === 'function') {
        try {
            const html = await page.content();
            if (typeof html === 'string' && html.length > 0) {
                await Actor.setValue(keys.htmlKey, html, { contentType: 'text/html' });
                htmlKey = keys.htmlKey;
            }
        } catch (err) {
            log?.warning?.(`Failed to save failure HTML (${err instanceof Error ? err.message : String(err)})`);
        }
    }

    return { screenshotKey, htmlKey };
}

/**
 * Generates candidate date substrings that appear inside partner OTA booking URLs (`pcurl`)
 * so Playwright can wait for live OTA links to refresh after Date Picker changes.
 *
 * @param {string} isoDate
 * @returns {string[]}
 */
function buildExpectedDateNeedles(isoDate) {
    if (typeof isoDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
        return [];
    }
    const [yyyy, mm, dd] = isoDate.split('-');
    return [
        isoDate,
        `${yyyy}${mm}${dd}`,
        `${mm}/${dd}/${yyyy}`,
        `${dd}/${mm}/${yyyy}`,
        `${mm}${dd}${yyyy}`,
        `${dd}${mm}${yyyy}`,
        `${dd}-${mm}-${yyyy}`,
        `${dd}%2F${mm}%2F${yyyy}`,
        `${mm}%2F${dd}%2F${yyyy}`,
        `dayIn=${dd}&monthIn=${mm}&yearIn=${yyyy}`,
        `dayIn%3D${dd}%26monthIn%3D${mm}%26yearIn%3D${yyyy}`,
        `checkInYear=${yyyy}&checkInMonth=${mm}&checkInDay=${dd}`,
        `checkInYear%3D${yyyy}%26checkInMonth%3D${mm}%26checkInDay%3D${dd}`,
    ];
}

/**
 * Attempts bounded UI synchronization on live Google Hotels for Check-in, Check-out,
 * Travelers, and Currency when URL query params were ignored by Google's SPA.
 * Never throws on missing controls; downstream `verifyStayContext()` and `verifyRateLinkDates()` enforce fail-closed safety.
 *
 * @param {import('playwright').Page} page
 * @param {{ mode: 'search' | 'entity', checkInDate: string, checkOutDate: string, adults: number, currency: string }} userData
 * @param {Record<string, any>} [log]
 */
async function syncGoogleHotelsUi(page, userData, log) {
    if (typeof page.locator !== 'function') {
        return { changed: false };
    }

    let changed = false;

    try {
        // Dismiss in-page consent banner if shown on datacenter/EU IPs before interacting with date controls
        const consentBtn = page.locator('button:has-text("Accept all"):visible, button:has-text("Reject all"):visible').first();
        if (await consentBtn.count() > 0) {
            await consentBtn.click({ timeout: 5000, noWaitAfter: true }).catch(() => {});
            await page.waitForTimeout?.(500);
        }

        await page.locator('input[aria-label*="Check-in" i]:visible').first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
        await page.locator('a[href^="/travel/lodging/clk"], a[href*="/travel/search?"][href*="qs="]').first().waitFor({ state: 'attached', timeout: 8000 }).catch(() => {});
        await page.waitForTimeout?.(500);

        const readCurrentStayAndLinks = async () => page.evaluate(() => {
            const checkInEl = document.querySelector('input[aria-label="Check-in"], input[aria-label*="Check-in" i]');
            const checkOutEl = document.querySelector('input[aria-label="Check-out"], input[aria-label*="Check-out" i]');
            const travEl = document.querySelector('[role="button"][aria-label*="Number of travelers" i]');
            const clkUrls = [...document.querySelectorAll('a[href^="/travel/lodging/clk"]')]
                .map((a) => a.getAttribute('href'))
                .filter(Boolean);
            return {
                displayedCheckIn: checkInEl?.value || checkInEl?.getAttribute('aria-label') || undefined,
                displayedCheckOut: checkOutEl?.value || checkOutEl?.getAttribute('aria-label') || undefined,
                displayedAdults: travEl?.getAttribute('aria-label') || undefined,
                clkUrls,
            };
        });

        const isEntitySynced = (state) => {
            const stayOk = verifyStayContext(
                { checkInDate: userData.checkInDate, checkOutDate: userData.checkOutDate },
                state,
            ).dateVerified;
            if (!stayOk) {
                return false;
            }
            if (userData.mode === 'entity' && Array.isArray(state.clkUrls) && state.clkUrls.length > 0) {
                const rateLinks = state.clkUrls.map((otaUrl) => ({ otaUrl }));
                return verifyRateLinkDates(rateLinks, userData.checkInDate, userData.checkOutDate, { requireRateLinkDates: true }).verified;
            }
            return true;
        };

        const runDatePickerOnce = async (clickReset) => {
            const openDateDialog = async () => {
                for (let openAttempt = 0; openAttempt < 2; openAttempt += 1) {
                    const checkInInput = page.locator('input[aria-label="Check-in"]:visible, input[aria-label*="Check-in" i]:visible').first();
                    if (await checkInInput.count() === 0) {
                        return false;
                    }
                    await checkInInput.scrollIntoViewIfNeeded?.().catch(() => {});
                    await checkInInput.click({ timeout: 8000, noWaitAfter: true });
                    try {
                        await page.waitForFunction(() => {
                            return [...document.querySelectorAll('[role="dialog"]')].some((d) => {
                                const dr = d.getBoundingClientRect();
                                if (dr.width <= 100 || dr.height <= 100) {
                                    return false;
                                }
                                return [...d.querySelectorAll('[data-iso]')].some((el) => {
                                    const r = el.getBoundingClientRect();
                                    return r.width > 0 && r.height > 0 && r.left >= dr.left - 2 && r.right <= dr.right + 2;
                                });
                            });
                        }, { timeout: 5000 });
                        return true;
                    } catch {
                        await page.waitForTimeout?.(400);
                    }
                }
                return false;
            };

            const calendarOpened = await openDateDialog();
            if (!calendarOpened) {
                log?.warning?.(`Date picker calendar dialog did not open for ${userData.checkInDate}..${userData.checkOutDate}.`);
                return false;
            }

            if (clickReset) {
                const resetBtn = page.locator('[role="dialog"]:visible button:has-text("Reset"):visible').first();
                if (await resetBtn.count() > 0) {
                    const resetDisabled = await resetBtn.isDisabled?.().catch(() => false);
                    if (!resetDisabled) {
                        await resetBtn.click({ timeout: 3000, noWaitAfter: true }).catch(() => {});
                        await page.waitForTimeout?.(500);
                    }
                }
            }

            const selectIsoDate = async (isoDate) => {
                for (let step = 0; step < 14; step += 1) {
                    const targetCell = await page.evaluate((targetIso) => {
                        const dialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => {
                            const r = d.getBoundingClientRect();
                            return r.width > 100 && r.height > 100;
                        });
                        if (!dialog) {
                            return { found: false, minIso: null };
                        }
                        const dr = dialog.getBoundingClientRect();
                        const inBoundsDays = [...dialog.querySelectorAll('[data-iso]')].filter((el) => {
                            const r = el.getBoundingClientRect();
                            return r.width > 0 && r.height > 0 && r.left >= dr.left - 2 && r.right <= dr.right + 2;
                        });
                        const targetEl = inBoundsDays.find((el) => el.getAttribute('data-iso') === targetIso);
                        if (targetEl) {
                            const clickable = targetEl.querySelector('[role="button"], button') || targetEl;
                            const cr = clickable.getBoundingClientRect();
                            if (cr.width > 0 && cr.height > 0) {
                                return {
                                    found: true,
                                    x: cr.left + (cr.width / 2),
                                    y: cr.top + (cr.height / 2),
                                };
                            }
                            clickable.click();
                            return { found: true, x: null, y: null };
                        }
                        const sortedIsos = inBoundsDays
                            .map((el) => el.getAttribute('data-iso'))
                            .filter(Boolean)
                            .sort();
                        return { found: false, minIso: sortedIsos[0] || null };
                    }, isoDate).catch(() => ({ found: false, minIso: null }));

                    if (targetCell.found) {
                        if (targetCell.x !== null && targetCell.y !== null && typeof page.mouse?.click === 'function') {
                            await page.mouse.click(targetCell.x, targetCell.y);
                        } else {
                            await page.evaluate((targetIso) => {
                                const dialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => d.getBoundingClientRect().width > 100);
                                const el = dialog?.querySelector(`[data-iso="${targetIso}"]`);
                                (el?.querySelector('[role="button"], button') || el)?.click();
                            }, isoDate).catch(() => {});
                        }
                        return true;
                    }

                    const needPrev = Boolean(targetCell.minIso && isoDate < targetCell.minIso);
                    const navBtn = needPrev
                        ? page.locator('[role="dialog"]:visible button[aria-label="Previous"]:visible, [role="dialog"]:visible button[aria-label*="Previous month" i]:visible').first()
                        : page.locator('[role="dialog"]:visible button[aria-label="Next"]:visible, [role="dialog"]:visible button[aria-label*="Next month" i]:visible').last();

                    if (await navBtn.count() === 0) {
                        break;
                    }
                    await navBtn.click({ timeout: 3000, noWaitAfter: true });
                    await page.waitForTimeout?.(450);
                }
                return false;
            };

            const pickedIn = await selectIsoDate(userData.checkInDate);
            await page.waitForTimeout?.(350);
            let pickedOut = pickedIn ? await selectIsoDate(userData.checkOutDate) : false;
            await page.waitForTimeout?.(300);

            const doneBtn = page.locator('[role="dialog"]:visible button:has-text("Done"):visible, button:has-text("Done"):visible').first();
            if (pickedIn && pickedOut && await doneBtn.count() > 0 && typeof doneBtn.isDisabled === 'function') {
                const isStillDisabled = await doneBtn.isDisabled().catch(() => false);
                if (isStillDisabled) {
                    await page.waitForTimeout?.(300);
                    pickedOut = await selectIsoDate(userData.checkOutDate);
                    await page.waitForTimeout?.(300);
                }
            }

            const canClickDone = pickedIn && pickedOut && (
                await doneBtn.count() === 0
                || typeof doneBtn.isDisabled !== 'function'
                || !(await doneBtn.isDisabled().catch(() => false))
            );

            if (!canClickDone) {
                log?.warning?.(`Date picker failed to select ${userData.checkInDate}..${userData.checkOutDate} (pickedIn=${pickedIn}, pickedOut=${pickedOut}).`);
                await page.keyboard?.press?.('Escape').catch(() => {});
                return false;
            }

            changed = true;
            if (await doneBtn.count() > 0) {
                await doneBtn.click({ timeout: 5000, noWaitAfter: true });
            }
            await page.waitForLoadState?.('networkidle', { timeout: 8000 }).catch(() => {});
            await page.waitForTimeout?.(1200);

            if (userData.mode === 'entity') {
                const inNeedles = buildExpectedDateNeedles(userData.checkInDate);
                const outNeedles = buildExpectedDateNeedles(userData.checkOutDate);
                const [inY, inM, inD] = userData.checkInDate.split('-');
                const [outY, outM, outD] = userData.checkOutDate.split('-');
                const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
                const expInHuman = `${shortMonths[Number(inM) - 1]} ${Number(inD)}`;
                const expOutHuman = `${shortMonths[Number(outM) - 1]} ${Number(outD)}`;

                await page.waitForFunction?.(
                    ({ expectedIn, expectedOut, expectedInHuman, expectedOutHuman, inYear, inMonth, inDay, outYear, outMonth, outDay }) => {
                        const ciVal = document.querySelector('input[aria-label="Check-in"], input[aria-label*="Check-in" i]')?.value || '';
                        const coVal = document.querySelector('input[aria-label="Check-out"], input[aria-label*="Check-out" i]')?.value || '';
                        if (!ciVal.includes(expectedInHuman) || !coVal.includes(expectedOutHuman)) {
                            return false;
                        }
                        const links = [...document.querySelectorAll('a[href^="/travel/lodging/clk"]')];
                        if (links.length === 0) {
                            return false;
                        }
                        let matchedCount = 0;
                        for (const a of links) {
                            const rawHref = a.getAttribute('href') || '';
                            let decoded = rawHref;
                            try {
                                decoded = decodeURIComponent(rawHref);
                                decoded = decodeURIComponent(decoded);
                            } catch {
                                // keep best decoded
                            }
                            const hasIn = expectedIn.some((n) => rawHref.includes(n) || decoded.includes(n));
                            const hasOut = expectedOut.some((n) => rawHref.includes(n) || decoded.includes(n))
                                || decoded.includes(`yearIn=${inYear}`) && decoded.includes(`monthIn=${inMonth}`) && decoded.includes(`dayIn=${inDay}`);
                            if (hasIn && hasOut) {
                                matchedCount += 1;
                                continue;
                            }
                            // Fail wait early if any link explicitly displays a conflicting YYYY-MM-DD checkin date
                            const explicitIso = /(?:check_?in|startDate|begin|arrival|ci)=?(20\d{2}-\d{2}-\d{2})/i.exec(decoded);
                            if (explicitIso && explicitIso[1] !== `${inYear}-${inMonth}-${inDay}`) {
                                return false;
                            }
                            const explicitOutIso = /(?:check_?out|endDate|end|co)=?(20\d{2}-\d{2}-\d{2})/i.exec(decoded);
                            if (explicitOutIso && explicitOutIso[1] !== `${outYear}-${outMonth}-${outDay}`) {
                                return false;
                            }
                        }
                        return matchedCount >= 1;
                    },
                    {
                        expectedIn: inNeedles,
                        expectedOut: outNeedles,
                        expectedInHuman: expInHuman,
                        expectedOutHuman: expOutHuman,
                        inYear: inY,
                        inMonth: inM,
                        inDay: inD,
                        outYear: outY,
                        outMonth: outM,
                        outDay: outD,
                    },
                    { timeout: 15000 },
                ).catch(() => {});
            }
            return true;
        };

        // 1. Sync Check-in & Check-out dates if Google SPA defaulted them or rate links have stale dates
        const initialStayState = await readCurrentStayAndLinks();
        if (!isEntitySynced(initialStayState)) {
            await runDatePickerOnce(false);
            const afterFirstPass = await readCurrentStayAndLinks();
            if (!isEntitySynced(afterFirstPass)) {
                log?.warning?.(`Rates still showed stale dates after first date picker pass (${afterFirstPass.displayedCheckIn} -> ${afterFirstPass.displayedCheckOut}); retrying date picker once.`);
                await runDatePickerOnce(true);
            }
        }

        // 2. Sync adult count if different from requested adults
        const travLabel = await page.evaluate(() => {
            return document.querySelector('[role="button"][aria-label*="Number of travelers" i]')?.getAttribute('aria-label') || '';
        });
        const travMatch = /Current number of travelers is\s*(\d+)/i.exec(travLabel);
        const currentAdults = travMatch ? Number(travMatch[1]) : null;
        if (currentAdults !== null && currentAdults !== userData.adults && Math.abs(userData.adults - currentAdults) <= 15) {
            const travBtn = page.locator('[role="button"][aria-label*="Number of travelers" i]:visible').first();
            if (await travBtn.count() > 0) {
                await travBtn.click({ timeout: 5000, noWaitAfter: true });
                await page.waitForTimeout?.(300);
                const delta = userData.adults - currentAdults;
                const btnSel = delta > 0 ? 'button[aria-label="Add adult"]:visible' : 'button[aria-label="Remove adult"]:visible';
                const stepper = page.locator(btnSel).first();
                for (let i = 0; i < Math.abs(delta); i += 1) {
                    if (await stepper.count() === 0) {
                        break;
                    }
                    await stepper.click({ timeout: 3000, noWaitAfter: true });
                    await page.waitForTimeout?.(150);
                }
                const doneBtn = page.locator('button:has-text("Done"):visible').first();
                if (await doneBtn.count() > 0) {
                    await doneBtn.click({ timeout: 3000, noWaitAfter: true });
                } else {
                    await page.keyboard?.press?.('Escape').catch(() => {});
                }
                changed = true;
                await page.waitForLoadState?.('networkidle', { timeout: 5000 }).catch(() => {});
                await page.waitForTimeout?.(800);
            }
        }

        // 3. Sync Currency via footer Currency button or Main menu -> Change currency
        if (userData.currency) {
            const currentCurr = await page.evaluate(() => {
                const btns = [...document.querySelectorAll('button')];
                const currButton = btns.find((b) => /Currency/i.test(b.innerText || ''));
                const match = /([A-Z]{3})\s*$/.exec((currButton?.innerText || '').trim());
                return match ? match[1] : null;
            });

            if (!currentCurr || currentCurr !== userData.currency) {
                let openedCurrDialog = false;
                const currBtn = page.locator('button:has-text("Currency"):visible').first();
                if (await currBtn.count() > 0) {
                    await currBtn.scrollIntoViewIfNeeded?.().catch(() => {});
                    await currBtn.click({ timeout: 5000, noWaitAfter: true });
                    openedCurrDialog = true;
                } else {
                    const menuBtn = page.locator('[role="button"][aria-label="Main menu"]').first();
                    if (await menuBtn.count() > 0) {
                        await menuBtn.click({ timeout: 5000, noWaitAfter: true });
                        const menuCurr = page.locator('[role="link"][aria-label="Change currency"]:visible').first();
                        await menuCurr.waitFor?.({ state: 'visible', timeout: 3000 }).catch(() => {});
                        if (await menuCurr.count() > 0) {
                            await menuCurr.click({ timeout: 5000, noWaitAfter: true });
                            openedCurrDialog = true;
                        }
                    }
                }

                if (openedCurrDialog) {
                    const option = page
                        .locator('[role="dialog"]:visible label, [role="dialog"]:visible [role="radio"]')
                        .filter({ hasText: new RegExp(`${userData.currency}$`) })
                        .first();
                    await option.waitFor?.({ state: 'visible', timeout: 3000 }).catch(() => {});
                    if (await option.count() > 0) {
                        await option.click({ timeout: 5000, noWaitAfter: true });
                        await page.waitForTimeout?.(200);
                        const doneBtn = page.locator('[role="dialog"]:visible button:has-text("Done"):visible').first();
                        if (await doneBtn.count() > 0) {
                            await doneBtn.click({ timeout: 5000, noWaitAfter: true });
                        }
                        changed = true;
                        await page.waitForTimeout?.(800);
                        await page.waitForFunction?.(
                            (targetCurr) => {
                                const b = [...document.querySelectorAll('button')].find((x) => /Currency/i.test(x.innerText || ''));
                                return Boolean(b && b.innerText.trim().endsWith(targetCurr));
                            },
                            userData.currency,
                            { timeout: 6000 },
                        ).catch(() => {});
                        await page.waitForLoadState?.('networkidle', { timeout: 6000 }).catch(() => {});
                        await page.waitForTimeout?.(2000);
                        if (!isEntitySynced(await readCurrentStayAndLinks())) {
                            log?.warning?.('Currency change reset stay dates; re-syncing date picker.');
                            await runDatePickerOnce(false);
                        }
                        if (userData.mode === 'search') {
                            await page.locator('a[href*="/travel/search?"][href*="qs="][aria-label]').first().waitFor({ state: 'attached', timeout: 6000 }).catch(() => {});
                        }
                    } else {
                        await page.keyboard?.press?.('Escape').catch(() => {});
                    }
                }
            }
        }
    } catch (err) {
        const msg = `UI sync error for ${userData.mode} (${err instanceof Error ? err.message : String(err)})`;
        if (typeof log?.warning === 'function') {
            log.warning(msg);
        } else {
            console.warn(msg);
        }
    }

    return { changed };
}

/**
 * Extracts semantic DOM records and observed date/guest controls inside the Playwright page context.
 * Avoids brittle obfuscated CSS classes by reading ARIA attributes, hrefs, and data-* semantics.
 *
 * @param {import('playwright').Page} page
 * @param {'search' | 'entity'} mode
 */
async function collectDomSnapshot(page, mode) {
    return page.evaluate((targetMode) => {
        const cleanText = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
        const isVisible = (el) => Boolean(el && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0));
        const queryPrioritized = (selectors) => {
            for (const sel of selectors) {
                const matches = [...document.querySelectorAll(sel)];
                const visible = matches.find(isVisible);
                if (visible) {
                    return visible;
                }
                if (matches[0]) {
                    return matches[0];
                }
            }
            return null;
        };

        const checkInInput = queryPrioritized([
            'input[aria-label="Check-in"]',
            'input[aria-label*="Check-in" i]',
            'input[placeholder*="Check-in" i]',
            '[role="button"][aria-label*="Check-in" i]',
            '[data-checkin]',
        ]);
        const checkOutInput = queryPrioritized([
            'input[aria-label="Check-out"]',
            'input[aria-label*="Check-out" i]',
            'input[placeholder*="Check-out" i]',
            '[role="button"][aria-label*="Check-out" i]',
            '[data-checkout]',
        ]);
        const guestsControl = queryPrioritized([
            '[role="button"][aria-label*="Number of travelers" i]',
            '[aria-label*="Number of travelers" i]',
            '[data-adults]',
            'button[aria-label*="adult" i]',
            '[role="button"][aria-label*="adult" i]',
            'button[aria-label*="guest" i]',
            '[role="button"][aria-label*="guest" i]',
        ]);

        const pageContext = {
            displayedCheckIn: checkInInput?.getAttribute('data-checkin')
                || checkInInput?.value
                || checkInInput?.getAttribute('aria-label')
                || cleanText(checkInInput)
                || undefined,
            displayedCheckOut: checkOutInput?.getAttribute('data-checkout')
                || checkOutInput?.value
                || checkOutInput?.getAttribute('aria-label')
                || cleanText(checkOutInput)
                || undefined,
            displayedAdults: guestsControl?.getAttribute('data-adults')
                || guestsControl?.getAttribute('aria-label')
                || cleanText(guestsControl)
                || undefined,
        };

        if (targetMode === 'search') {
            const byGroupKey = new Map();
            const anchors = document.querySelectorAll('a[href*="/travel/hotels/entity/"], a[href*="/travel/search?"][href*="qs="]');

            for (const anchor of anchors) {
                const href = anchor.getAttribute('href') || '';
                if (!href) {
                    continue;
                }
                let groupKey = href;
                const entityPathMatch = /\/travel\/hotels\/entity\/(Ch[A-Za-z0-9_-]{4,})/.exec(href);
                if (entityPathMatch) {
                    groupKey = `entity:${entityPathMatch[1]}`;
                } else {
                    const qsMatch = /[?&]qs=([^&]+)/.exec(href);
                    if (qsMatch) {
                        groupKey = `qs:${qsMatch[1]}`;
                    }
                }

                const rawAria = (anchor.getAttribute('aria-label') || '').trim();
                const isSecondaryAnchor = !rawAria
                    || /^(?:Prices starting|View prices|Photos for|\d(?:\.\d)? out of 5|Amenities)/i.test(rawAria);

                const card = anchor.closest('c-wiz, [role="listitem"], article, li') || anchor.parentElement || anchor;
                const cardText = cleanText(card);
                const priceMatch = cardText.match(/(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*(?:\s*(?:Cr|L|K))?\b/i);
                const ariaReviewMatch = rawAria.match(/([1-5](?:\.\d)?)\s+out of 5 stars from\s+([\d,]+)\s+reviews/i);
                const ratingReviewsMatch = cardText.match(/\b([1-5]\.\d)\s*\(([\d,.]+K?)\)/i);
                const ratingVal = ariaReviewMatch?.[1] ?? ratingReviewsMatch?.[1] ?? cardText.match(/\b([1-5]\.\d)\b/)?.[1] ?? null;
                const reviewVal = ariaReviewMatch?.[2] ?? ratingReviewsMatch?.[2] ?? null;
                const classMatch = cardText.match(/\b([1-5]-star hotel)\b/i);

                const existing = byGroupKey.get(groupKey);
                if (existing) {
                    // Enrich missing metadata from sibling anchors without overwriting the clean title.
                    byGroupKey.set(groupKey, {
                        ...existing,
                        priceText: existing.priceText ?? (priceMatch ? priceMatch[0] : null),
                        rating: existing.rating ?? ratingVal,
                        reviewCount: existing.reviewCount ?? reviewVal,
                        hotelClass: existing.hotelClass ?? (classMatch ? classMatch[1] : null),
                    });
                    if (isSecondaryAnchor) {
                        continue;
                    }
                }

                if (isSecondaryAnchor) {
                    continue;
                }

                const name = rawAria
                    .replace(/(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*.*/i, '')
                    .replace(/\s*[,|-]\s*$/, '')
                    .trim();

                if (name) {
                    byGroupKey.set(groupKey, {
                        name,
                        href,
                        priceText: priceMatch ? priceMatch[0] : existing?.priceText ?? null,
                        rating: ratingVal ?? existing?.rating ?? null,
                        reviewCount: reviewVal ?? existing?.reviewCount ?? null,
                        hotelClass: classMatch ? classMatch[1] : existing?.hotelClass ?? null,
                    });
                }
            }

            return { pageContext, items: [...byGroupKey.values()] };
        }

        // Entity mode: collect outbound OTA offer rows from /travel/lodging/clk (excluding /aclk nearby hotel ads).
        const allHeadings = [...document.querySelectorAll('h1, [role="heading"][aria-level="1"]')].map(cleanText).filter(Boolean);
        const sawResultsHeading = allHeadings.some((t) => /\b\d[\d,]*\s+results?\b/i.test(t));
        const hotelName = allHeadings.find((t) => !/\b\d[\d,]*\s+results?\b/i.test(t) && !/^(?:Where to stay|Search for accommodations)\b/i.test(t)) || null;
        const entityMatch = window.location.pathname.match(/\/travel\/hotels\/entity\/(Ch[A-Za-z0-9_-]{4,})/);
        const entityId = entityMatch ? entityMatch[1] : null;
        const detailAnchorHref = document.querySelector('a[aria-label^="Open "][aria-label*="in a new tab" i][href*="qs="]')?.getAttribute('href') || null;

        const searchCandidates = [];
        const seenCand = new Set();
        for (const candAnchor of document.querySelectorAll('a[href*="/travel/search?"][href*="qs="][aria-label]')) {
            const aria = (candAnchor.getAttribute('aria-label') || '').trim();
            if (!aria || /^(?:Prices starting|View prices|Photos for|Open |\d(?:\.\d)? out of 5|Amenities)/i.test(aria)) {
                continue;
            }
            const candHref = candAnchor.getAttribute('href') || '';
            if (!candHref || seenCand.has(aria.toLowerCase())) {
                continue;
            }
            seenCand.add(aria.toLowerCase());
            searchCandidates.push({ name: aria, href: candHref });
            if (searchCandidates.length >= 10) {
                break;
            }
        }

        const byOfferKey = new Map();
        const offerNodes = document.querySelectorAll(
            'a[href^="/travel/lodging/clk"], a[href^="/travel/clk"], [data-provider]',
        );

        const getLeafTexts = (root) => {
            const out = [];
            const walk = (el) => {
                if (!el.children || el.children.length === 0) {
                    const t = cleanText(el);
                    if (t) {
                        out.push(t);
                    }
                } else {
                    for (const child of el.children) {
                        walk(child);
                    }
                }
            };
            walk(root);
            return out;
        };

        const nonProviderRe = /^(?:Official Site|Official Website|Total per night|Nightly price.*|Stay total.*|Visit site|Get price|Book now|View prices?|More options|Free cancellation|Breakfast included|Non-?refundable|Refundable|,|·)$|\b\d+\s+(?:king|queen|double|twin|full|single|sofa|bunk)\s+beds?\b|^(?:(?:standard|deluxe|classic|superior|executive|luxury|accessible|junior|presidential|compact|economy|comfort|family|studio|business)\s+){0,2}(?:king|queen|double|twin|single|studio|guest|deluxe|standard)?\s*(?:room|suite|bed|beds|villa|apartment|loft)s?(?:\s*[-–—,(].*)?$/i;

        for (const node of offerNodes) {
            const href = node.getAttribute('href') || node.querySelector('a')?.getAttribute('href') || null;
            if (href && /^\/aclk\b/i.test(href)) {
                continue;
            }

            const row = node.closest('[role="listitem"], li, tr, div') || node;
            const rowText = cleanText(row);
            const leafTexts = getLeafTexts(node);

            const firstNonPriceLeaf = leafTexts.find(
                (t) => !nonProviderRe.test(t)
                    && !/(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d/.test(t)
                    && !/^[\d\s.,$€£₹¥+-]+$/.test(t),
            );

            const provider = (
                node.getAttribute('data-provider')
                || firstNonPriceLeaf
                || ''
            ).trim();

            if (!provider || nonProviderRe.test(provider)) {
                continue;
            }

            const priceLabelGroup = node.querySelector('.V5vyfc[data-click-type^="271"], .V5vyfc.hfbLlc')
                || [...node.querySelectorAll('.V5vyfc')].find((el) => /\b(?:nightly|per night|stay total)\b/i.test(el.textContent || ''));
            const labelTexts = priceLabelGroup
                ? [...priceLabelGroup.querySelectorAll('span')].map(cleanText).filter(Boolean)
                : [];
            const priceTexts = [...node.querySelectorAll('.QoBrxc span')].map(cleanText).filter(Boolean);
            const priceSourceText = leafTexts.length > 0 ? leafTexts.join(' ') : rowText;
            const allPrices = [...priceSourceText.matchAll(/(?:US\$|CA\$|AU\$|C\$|A\$|[$€£₹¥])\s*\d[\d,.]*(?:\s*(?:Cr|L|K))?\b/gi)].map((m) => m[0]);
            const uniquePrices = [...new Set(allPrices)];
            const badgeText = cleanText(node.querySelector('[data-click-type="269"]'));
            const isOfficial = node.getAttribute('data-official') === 'true'
                || /\bofficial\s*(?:site|website|hotel)?\b/i.test(badgeText)
                || leafTexts.some((t) => /\bofficial\s*(?:site|website)?\b/i.test(t))
                || /\bofficial\s*(?:site|website)?\b/i.test(rowText);

            if (uniquePrices.length > 0 || priceTexts.length > 0) {
                const candidate = {
                    provider,
                    labelTexts,
                    priceTexts,
                    price: uniquePrices[0] ?? priceTexts[0] ?? null,
                    price2: uniquePrices.length > 1 ? uniquePrices[uniquePrices.length - 1] : null,
                    isOfficial,
                    otaUrl: href,
                };
                const key = `${provider.toLowerCase()}|${isOfficial ? '1' : '0'}`;
                const existing = byOfferKey.get(key);
                if (!existing || (!existing.price2 && candidate.price2) || (existing.labelTexts.length === 0 && candidate.labelTexts.length > 0)) {
                    byOfferKey.set(key, candidate);
                }
            }
        }

        const otaRates = [...byOfferKey.values()];
        const isListPage = otaRates.length === 0 && !hotelName && !detailAnchorHref && !entityId && (searchCandidates.length > 0 || sawResultsHeading);

        return {
            url: window.location.href,
            hotelName,
            entityId,
            detailAnchorHref,
            isListPage,
            searchCardsCount: searchCandidates.length,
            searchCandidates,
            pageContext,
            otaRates,
        };
    }, mode);
}

/**
 * Executes the hybrid Google Hotels scraper Actor.
 * Accepts optional dependency overrides (`Actor`, `PlaywrightCrawler`) for deterministic testing.
 *
 * @param {{
 *   Actor?: Record<string, any>,
 *   PlaywrightCrawler?: new (opts: Record<string, any>) => { run: (reqs: any[]) => Promise<void> },
 * }} [deps]
 */
export async function runActor(deps = {}) {
    const Actor = deps.Actor ?? (await import('apify')).Actor;
    const PlaywrightCrawler = deps.PlaywrightCrawler ?? (await import('crawlee')).PlaywrightCrawler;

    let validatedInput = null;
    let runTracker = createRunInfoTracker(null);
    let actorInitialized = false;

    await Actor.init();
    actorInitialized = true;

    try {
        const rawInput = await Actor.getInput();
        validatedInput = validateInput(rawInput, { requireTargets: true });
        runTracker = createRunInfoTracker(validatedInput);

        const { initialTier, requests } = buildInitialRequests(validatedInput);
        const residentialRetryQueue = [];
        const dataset = typeof Actor.openDataset === 'function' ? await Actor.openDataset() : Actor;
        let historyStore = null;
        if (typeof Actor.openKeyValueStore === 'function') {
            try {
                historyStore = await Actor.openKeyValueStore(PRICE_HISTORY_STORE_NAME);
            } catch (err) {
                console.warn(`Unable to open named price-history store "${PRICE_HISTORY_STORE_NAME}": ${err instanceof Error ? err.message : String(err)}`);
            }
        }
        let attemptCounter = 0;

        /**
         * Runs one PlaywrightCrawler pass for a specific proxy tier.
         *
         * @param {{ useResidential: boolean, countryCode: string, reason: string }} tier
         * @param {Array<{ url: string, uniqueKey: string, userData: Record<string, any> }>} passRequests
         */
        const executePass = async (tier, passRequests) => {
            if (!passRequests || passRequests.length === 0) {
                return;
            }

            const proxyConfiguration = await Actor.createProxyConfiguration(
                buildProxyConfigurationOptions(tier),
            );

            const payloadsByKey = new Map();
            const listenersByKey = new Map();

            const crawler = new PlaywrightCrawler({
                proxyConfiguration,
                maxConcurrency: 1,
                maxRequestRetries: 1,
                navigationTimeoutSecs: 45,
                requestHandlerTimeoutSecs: 90,
                preNavigationHooks: [
                    async ({ page, request }, gotoOptions) => {
                        if (gotoOptions && typeof gotoOptions === 'object') {
                            gotoOptions.waitUntil = 'domcontentloaded';
                        }
                        const captured = [];
                        payloadsByKey.set(request.uniqueKey, captured);

                        const onResponse = async (res) => {
                            try {
                                const resUrl = res.url();
                                if (/\/batchexecute\b/i.test(resUrl)) {
                                    const body = await res.text();
                                    captured.push(body);
                                }
                            } catch {
                                // Response body may be unavailable on redirects/aborts; ignore safely.
                            }
                        };

                        listenersByKey.set(request.uniqueKey, onResponse);
                        if (typeof page.on === 'function') {
                            page.on('response', onResponse);
                        }
                    },
                ],
                requestHandler: async ({ page, request, response, log }) => {
                    const { userData } = request;
                    if (userData.mode !== 'entity') {
                        throw new Error(`Search mode is disabled; unsupported request mode "${String(userData.mode)}".`);
                    }
                    runTracker.recordAttempt(userData.proxyTier);

                    try {
                        if (typeof page.waitForLoadState === 'function') {
                            await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
                        }

                        const status = typeof response?.status === 'function' ? response.status() : (response?.status ?? 200);
                        const currentUrl = typeof page.url === 'function' ? page.url() : request.url;
                        const html = typeof page.content === 'function' ? await page.content() : '';
                        const bodyText = typeof page.evaluate === 'function'
                            ? await page.evaluate(() => document.body?.innerText || '')
                            : '';

                        const blockCheck = detectPageBlock({
                            html,
                            text: bodyText,
                            url: currentUrl,
                            status,
                        });

                        if (blockCheck.blocked) {
                            attemptCounter += 1;
                            const fallback = shouldFallbackToResidential({ userData });
                            const artifacts = await saveFailureArtifacts(
                                Actor,
                                page,
                                { mode: userData.mode, target: userData.target, proxyTier: userData.proxyTier, attemptIndex: attemptCounter },
                                log,
                            );
                            runTracker.recordBlock({ willRetryResidential: fallback.retry });
                            runTracker.recordAttemptFailure({
                                mode: userData.mode,
                                target: userData.target,
                                reason: blockCheck.reason || 'blocked',
                                proxyTier: userData.proxyTier,
                                willRetryResidential: fallback.retry,
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });
                            logAttemptFailure(log, {
                                mode: userData.mode,
                                target: userData.target,
                                proxyTier: userData.proxyTier,
                                reason: blockCheck.reason || 'blocked',
                                willRetry: fallback.retry,
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });

                            if (fallback.retry) {
                                residentialRetryQueue.push(buildResidentialRetryRequest(request, fallback.nextTier));
                                return;
                            }

                            runTracker.recordFailure({
                                mode: userData.mode,
                                target: userData.target,
                                reason: blockCheck.reason || 'blocked',
                                proxyTier: userData.proxyTier,
                                retriedWithResidential: Boolean(userData.isBlockedRetry),
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });
                            return;
                        }

                        const capturedPayloads = payloadsByKey.get(request.uniqueKey) ?? [];
                        const preSyncCount = capturedPayloads.length;
                        const syncResult = await syncGoogleHotelsUi(page, userData, log);
                        if (syncResult?.changed && preSyncCount > 0) {
                            capturedPayloads.splice(0, preSyncCount);
                        }

                        if (typeof page.locator === 'function') {
                            const resultSelector = userData.mode === 'search'
                                ? 'a[href*="/travel/search?"][href*="qs="][aria-label], a[href*="/travel/hotels/entity/"]'
                                : 'a[href^="/travel/lodging/clk"], a[href^="/travel/clk"]';
                            await page.locator(resultSelector).first().waitFor({ state: 'attached', timeout: 8000 }).catch(() => {});

                            if (userData.mode === 'entity') {
                                const expandMoreIfVisible = async () => {
                                    const viewMoreBtn = page.locator('button:has-text("View more options"):visible, [role="button"]:has-text("View more options"):visible, button:has-text("More options"):visible').first();
                                    if (await viewMoreBtn.count() > 0) {
                                        await viewMoreBtn.scrollIntoViewIfNeeded?.().catch(() => {});
                                        await viewMoreBtn.click({ timeout: 4000, noWaitAfter: true }).catch(() => {});
                                        await page.waitForTimeout?.(1500);
                                        return true;
                                    }
                                    return false;
                                };

                                await expandMoreIfVisible();
                                const clkLocator = page.locator('a[href^="/travel/lodging/clk"]');
                                const clkCountBeforeTab = typeof clkLocator?.count === 'function'
                                    ? await clkLocator.count().catch(() => 0)
                                    : 0;
                                if (clkCountBeforeTab < 3) {
                                    const pricesTab = page.locator('[role="tab"]:has-text("Prices"):visible').first();
                                    if (typeof pricesTab?.count === 'function' && await pricesTab.count() > 0) {
                                        const isSelected = await pricesTab.getAttribute?.('aria-selected')?.catch?.(() => null) ?? null;
                                        if (isSelected !== 'true') {
                                            await pricesTab.click?.({ timeout: 4000, noWaitAfter: true }).catch(() => {});
                                            await page.waitForTimeout?.(1500);
                                            await expandMoreIfVisible();
                                        }
                                    }
                                }
                            }
                        }

                        let domSnapshot = await collectDomSnapshot(page, userData.mode);

                        // In entity mode, if Google returned a search results list and we have an exact hotel name match
                        // (multi-word specific hotel name, NOT an ambiguous brand like "hilton"), navigate to its detail view.
                        if (
                            userData.mode === 'entity'
                            && domSnapshot?.isListPage
                            && typeof page.goto === 'function'
                            && Array.isArray(domSnapshot.searchCandidates)
                        ) {
                            const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
                            const targetNorm = norm(userData.target);
                            const targetTokens = targetNorm.split(' ').filter(Boolean);
                            const isSpecificName = targetTokens.length >= 2;
                            let exactCand = isSpecificName
                                ? domSnapshot.searchCandidates.find((c) => norm(c.name) === targetNorm)
                                : null;
                            if (!exactCand && isSpecificName) {
                                const uniqueSubMatches = domSnapshot.searchCandidates.filter((c) => {
                                    const cTokens = norm(c.name).split(' ').filter(Boolean);
                                    return cTokens.length >= 2 && cTokens.every((t) => targetTokens.includes(t));
                                });
                                if (uniqueSubMatches.length === 1) {
                                    [exactCand] = uniqueSubMatches;
                                }
                            }
                            const resolvedId = exactCand ? decodeEntityIdFromQs(exactCand.href) : null;
                            if (resolvedId) {
                                capturedPayloads.length = 0;
                                const detailUrl = `https://www.google.com/travel/hotels/entity/${encodeURIComponent(resolvedId)}?checkin=${userData.checkInDate}&checkout=${userData.checkOutDate}&adults=${userData.adults}&curr=${userData.currency}&hl=en`;
                                await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                                await page.waitForLoadState?.('networkidle', { timeout: 6000 }).catch(() => {});
                                const preDetailSyncCount = capturedPayloads.length;
                                const detailSync = await syncGoogleHotelsUi(page, userData, log);
                                if (detailSync?.changed && preDetailSyncCount > 0) {
                                    capturedPayloads.splice(0, preDetailSyncCount);
                                }
                                await page.locator?.('a[href^="/travel/lodging/clk"], a[href^="/travel/clk"]').first().waitFor({ state: 'attached', timeout: 8000 }).catch(() => {});
                                domSnapshot = await collectDomSnapshot(page, 'entity');
                                if (domSnapshot && !domSnapshot.entityId) {
                                    domSnapshot.entityId = resolvedId;
                                }
                            }
                        }

                        const rpcParsed = parseBatchexecutePayloads(capturedPayloads);
                        const requireBrowserPriceDates = typeof page.locator === 'function';

                        const domParsed = userData.mode === 'search'
                            ? extractSearchResultsFromDom(domSnapshot, {
                                maxHotelsPerQuery: userData.maxHotelsPerQuery,
                                checkInDate: userData.checkInDate,
                                checkOutDate: userData.checkOutDate,
                                adults: userData.adults,
                                currency: userData.currency,
                                requirePriceDates: requireBrowserPriceDates,
                            })
                            : extractEntityOtaRates(domSnapshot, {
                                checkInDate: userData.checkInDate,
                                checkOutDate: userData.checkOutDate,
                                adults: userData.adults,
                                currency: userData.currency,
                                requireRateLinkDates: requireBrowserPriceDates,
                            });

                        const merged = mergeExtractionResults({
                            mode: userData.mode,
                            maxHotelsPerQuery: userData.maxHotelsPerQuery,
                            rpcItems: rpcParsed,
                            domItems: domParsed,
                            dateContext: {
                                checkInDate: userData.checkInDate,
                                checkOutDate: userData.checkOutDate,
                                adults: userData.adults,
                                requireRateLinkDates: requireBrowserPriceDates,
                                requirePriceDates: requireBrowserPriceDates,
                                displayedCheckIn: domSnapshot?.pageContext?.displayedCheckIn,
                                displayedCheckOut: domSnapshot?.pageContext?.displayedCheckOut,
                                displayedAdults: domSnapshot?.pageContext?.displayedAdults,
                            },
                        });

                        if (!merged.valid) {
                            attemptCounter += 1;
                            const isDateFailure = merged.reason === 'unverified_dates'
                                || merged.reason === 'rate_link_date_mismatch'
                                || merged.reason === 'missing_rate_link_dates'
                                || merged.reason === 'rate_link_price_mismatch'
                                || merged.reason === 'search_price_date_mismatch'
                                || merged.reason === 'missing_search_price_dates';
                            const fallback = shouldFallbackToResidential({ userData });
                            const artifacts = await saveFailureArtifacts(
                                Actor,
                                page,
                                { mode: userData.mode, target: userData.target, proxyTier: userData.proxyTier, attemptIndex: attemptCounter },
                                log,
                            );
                            const mismatchDetails = Array.isArray(merged.mismatchDetails) ? merged.mismatchDetails : [];

                            runTracker.recordAttemptFailure({
                                mode: userData.mode,
                                target: userData.target,
                                reason: merged.reason || 'invalid_extraction',
                                proxyTier: userData.proxyTier,
                                willRetryResidential: fallback.retry,
                                mismatchDetails,
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });
                            logAttemptFailure(log, {
                                mode: userData.mode,
                                target: userData.target,
                                proxyTier: userData.proxyTier,
                                reason: merged.reason || 'invalid_extraction',
                                willRetry: fallback.retry,
                                mismatchDetails,
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });

                            if (fallback.retry) {
                                runTracker.recordBlock({
                                    isBlock: false,
                                    willRetryResidential: true,
                                    unverifiedDates: isDateFailure,
                                });
                                residentialRetryQueue.push(buildResidentialRetryRequest(request, fallback.nextTier));
                                return;
                            }

                            runTracker.recordFailure({
                                mode: userData.mode,
                                target: userData.target,
                                reason: merged.reason || 'invalid_extraction',
                                proxyTier: userData.proxyTier,
                                retriedWithResidential: Boolean(userData.isBlockedRetry),
                                unverifiedDates: isDateFailure,
                                mismatchDetails,
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });
                            return;
                        }

                        if (Array.isArray(merged.droppedRates) && merged.droppedRates.length > 0) {
                            runTracker.recordDroppedProviders({
                                target: userData.target,
                                proxyTier: userData.proxyTier,
                                droppedRates: merged.droppedRates,
                            });
                            const droppedSummary = merged.droppedRates.slice(0, 10).map((d) => {
                                if (d.expectedPrice !== undefined || d.decodedPrice !== undefined) {
                                    return `"${d.provider}": ${d.reason} (displayed=${d.expectedPrice ?? '?'} link=${d.decodedPrice ?? '?'} ${d.currency ?? ''})`;
                                }
                                return `"${d.provider}": ${d.reason} (expected=${d.expectedCheckIn ?? '?'}..${d.expectedCheckOut ?? '?'} decoded=${d.decodedCheckIn ?? 'null'}..${d.decodedCheckOut ?? 'null'})`;
                            }).join(' | ');
                            const dropMsg = `[DROPPED PROVIDERS] target="${userData.target}" dropped=${merged.droppedRates.length} kept=${merged.otaRates.length}: ${droppedSummary}`;
                            if (typeof log?.warning === 'function') {
                                log.warning(dropMsg);
                            } else {
                                console.warn(dropMsg);
                            }
                        }

                        const scrapedAt = new Date().toISOString();
                        const entityCurrency = merged.otaRates?.[0]?.currency ?? userData.currency;
                        const resolvedHotelName = merged.hotelName ?? userData.target;
                        const resolvedEntityId = merged.entityId ?? null;
                        const { primaryKey: historyPrimaryKey, fallbackNameKey: historyFallbackKey } = buildPriceHistoryKey({
                            entityId: resolvedEntityId,
                            hotelName: resolvedHotelName,
                            target: userData.target,
                            checkInDate: userData.checkInDate,
                            checkOutDate: userData.checkOutDate,
                            adults: userData.adults,
                            currency: entityCurrency,
                        });

                        let previousHistory = null;
                        if (historyStore && typeof historyStore.getValue === 'function') {
                            try {
                                previousHistory = await historyStore.getValue(historyPrimaryKey);
                                if (!previousHistory && historyFallbackKey) {
                                    previousHistory = await historyStore.getValue(historyFallbackKey);
                                }
                            } catch (err) {
                                const msg = `Price history read failed (${historyPrimaryKey}): ${err instanceof Error ? err.message : String(err)}`;
                                if (typeof log?.warning === 'function') {
                                    log.warning(msg);
                                } else {
                                    console.warn(msg);
                                }
                            }
                        }

                        const priceHistory = computePriceHistoryFields(merged.bestPrice, previousHistory, entityCurrency);
                        const itemsToPush = prepareDatasetItems({ merged, userData, scrapedAt, priceHistory });
                        const chargeDecision = computeChargeDecision({
                            blocked: false,
                            merged,
                            itemsToPush,
                        });

                        if (!chargeDecision.shouldCharge) {
                            attemptCounter += 1;
                            const artifacts = await saveFailureArtifacts(
                                Actor,
                                page,
                                { mode: userData.mode, target: userData.target, proxyTier: userData.proxyTier, attemptIndex: attemptCounter },
                                log,
                            );
                            runTracker.recordAttemptFailure({
                                mode: userData.mode,
                                target: userData.target,
                                reason: chargeDecision.reason || 'no_items_to_push',
                                proxyTier: userData.proxyTier,
                                willRetryResidential: false,
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });
                            logAttemptFailure(log, {
                                mode: userData.mode,
                                target: userData.target,
                                proxyTier: userData.proxyTier,
                                reason: chargeDecision.reason || 'no_items_to_push',
                                willRetry: false,
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });
                            runTracker.recordFailure({
                                mode: userData.mode,
                                target: userData.target,
                                reason: chargeDecision.reason || 'no_items_to_push',
                                proxyTier: userData.proxyTier,
                                retriedWithResidential: Boolean(userData.isBlockedRetry),
                                screenshotKey: artifacts.screenshotKey,
                                htmlKey: artifacts.htmlKey,
                            });
                            return;
                        }

                        await dataset.pushData(itemsToPush);

                        if (
                            historyStore
                            && typeof historyStore.setValue === 'function'
                            && typeof itemsToPush[0]?.bestPrice === 'number'
                            && Number.isFinite(itemsToPush[0].bestPrice)
                        ) {
                            const historyPayload = {
                                bestPrice: itemsToPush[0].bestPrice,
                                currency: itemsToPush[0].currency,
                                hotelName: itemsToPush[0].hotelName,
                                entityId: itemsToPush[0].entityId,
                                checkInDate: itemsToPush[0].checkInDate,
                                checkOutDate: itemsToPush[0].checkOutDate,
                                adults: itemsToPush[0].adults,
                                checkedAt: itemsToPush[0].scrapedAt,
                            };
                            try {
                                await historyStore.setValue(historyPrimaryKey, historyPayload);
                            } catch (err) {
                                const msg = `Price history write failed (${historyPrimaryKey}): ${err instanceof Error ? err.message : String(err)}`;
                                if (typeof log?.warning === 'function') {
                                    log.warning(msg);
                                } else {
                                    console.warn(msg);
                                }
                            }
                        }

                        let chargeLimitReached = false;
                        if (typeof Actor.charge === 'function') {
                            const chargeRes = await Actor.charge({
                                eventName: chargeDecision.eventName,
                                count: chargeDecision.count,
                            });
                            chargeLimitReached = Boolean(chargeRes?.eventChargeLimitReached);
                        }

                        runTracker.recordSuccess({
                            itemsCount: itemsToPush.length,
                            chargedCount: chargeDecision.count,
                            chargeLimitReached,
                        });
                    } finally {
                        const onResponse = listenersByKey.get(request.uniqueKey);
                        if (onResponse && typeof page.off === 'function') {
                            page.off('response', onResponse);
                        }
                        listenersByKey.delete(request.uniqueKey);
                        payloadsByKey.delete(request.uniqueKey);
                    }
                },
                failedRequestHandler: async ({ page, request, error, log }) => {
                    attemptCounter += 1;
                    const { userData } = request;
                    const errReason = error?.message || 'navigation_failed';
                    const fallback = shouldFallbackToResidential({ userData });
                    const artifacts = await saveFailureArtifacts(
                        Actor,
                        page,
                        { mode: userData.mode, target: userData.target, proxyTier: userData.proxyTier, attemptIndex: attemptCounter },
                        log,
                    );
                    runTracker.recordAttemptFailure({
                        mode: userData.mode,
                        target: userData.target,
                        reason: errReason,
                        proxyTier: userData.proxyTier,
                        willRetryResidential: fallback.retry,
                        screenshotKey: artifacts.screenshotKey,
                        htmlKey: artifacts.htmlKey,
                    });
                    logAttemptFailure(log, {
                        mode: userData.mode,
                        target: userData.target,
                        proxyTier: userData.proxyTier,
                        reason: errReason,
                        willRetry: fallback.retry,
                        screenshotKey: artifacts.screenshotKey,
                        htmlKey: artifacts.htmlKey,
                    });
                    if (fallback.retry) {
                        runTracker.recordBlock({ willRetryResidential: true });
                        residentialRetryQueue.push(buildResidentialRetryRequest(request, fallback.nextTier));
                        return;
                    }
                    runTracker.recordFailure({
                        mode: userData.mode,
                        target: userData.target,
                        reason: errReason,
                        proxyTier: userData.proxyTier,
                        retriedWithResidential: Boolean(userData.isBlockedRetry),
                        screenshotKey: artifacts.screenshotKey,
                        htmlKey: artifacts.htmlKey,
                    });
                },
            });

            await crawler.run(passRequests);
        };

        await executePass(initialTier, requests);

        if (residentialRetryQueue.length > 0) {
            const retryTier = residentialRetryQueue[0].userData.proxyTier;
            await executePass(retryTier, residentialRetryQueue);
        }

        const runInfo = runTracker.finalize();
        await Actor.setValue('RUN_INFO', runInfo);
        await Actor.exit({
            statusMessage: `Status: ${runInfo.status} | Items: ${runInfo.stats.datasetItemsPushed} | Charged: ${runInfo.stats.chargedEvents}`,
        });
    } catch (err) {
        runTracker.recordFatalError(err);
        if (actorInitialized) {
            const runInfo = runTracker.finalize();
            await Actor.setValue('RUN_INFO', runInfo);
            if (typeof Actor.fail === 'function') {
                await Actor.fail(err instanceof Error ? err.message : String(err));
            } else {
                await Actor.exit({ exitCode: 1, statusMessage: err instanceof Error ? err.message : String(err) });
            }
        }
        throw err;
    }
}

const isEntrypoint = Boolean(process.argv[1])
    && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
    runActor().catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
}
