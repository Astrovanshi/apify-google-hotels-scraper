# Google Hotels Rate Parity Scraper - OTA Prices

Extract live, stay-date-verified OTA and official website rates for any specific hotel on Google Hotels.
Compare nightly and total stay prices across Booking.com, Expedia, Hotels.com, direct brand sites, and dozens of OTAs with built-in undercut detection and price-change history.

## Use Cases

- **Rate Parity Checks**: Automatically detect when third-party OTAs undercut your official direct rate (`isUndercut`, `undercutAmount`, `undercutPercent`, `cheapestProvider`).
- **Revenue Management**: Track competitor pricing, tax-inclusive vs. pre-tax stay totals, and provider coverage across check-in dates.
- **Price Monitoring**: Schedule recurring daily parity checks with built-in price history (`previousBestPrice`, `priceChange`, `priceChangePercent`) and webhook alerts without paying for stale or unverified dates.

## Sample Output

Each hotel produces one structured JSON record in the default Dataset (with an Overview table view in Apify Console):

```json
{
  "mode": "entity",
  "target": "Hilton Garden Inn Queens/JFK Airport",
  "hotelName": "Hilton Garden Inn Queens/JFK Airport",
  "entityId": "ChYI...",
  "url": "https://www.google.com/travel/hotels?q=Hilton+Garden+Inn+Queens%2FJFK+Airport&checkin=2027-01-25&checkout=2027-01-26&adults=2&curr=USD&hl=en",
  "checkInDate": "2027-01-25",
  "checkOutDate": "2027-01-26",
  "adults": 2,
  "currency": "USD",
  "bestPrice": 143,
  "officialPrice": 168,
  "cheapestProvider": "Super.com",
  "isUndercut": true,
  "undercutAmount": 25,
  "undercutPercent": 14.88,
  "previousBestPrice": 152,
  "priceChange": -9,
  "priceChangePercent": -5.92,
  "previousCheckedAt": "2026-12-26T10:15:30.000Z",
  "providerCount": 27,
  "lowCoverage": false,
  "otaRates": [
    {
      "provider": "Super.com",
      "pricePerNight": 143,
      "totalStayWithTax": 143,
      "totalStayBeforeTax": 122,
      "currency": "USD",
      "isOfficial": false,
      "otaUrl": "https://www.google.com/travel/lodging/clk?...",
      "dateChecked": true,
      "priceChecked": true
    },
    {
      "provider": "Hilton Garden Inn Queens/JFK Airport",
      "pricePerNight": 168,
      "totalStayWithTax": 168,
      "totalStayBeforeTax": 144,
      "currency": "USD",
      "isOfficial": true,
      "otaUrl": "https://www.google.com/travel/lodging/clk?...",
      "dateChecked": true,
      "priceChecked": true
    }
  ],
  "sourceUsed": "dom",
  "dateVerified": true,
  "proxyFallback": false,
  "proxyTierReason": "datacenter_default_us",
  "scrapedAt": "2026-12-27T10:15:30.000Z"
}
```

### Output Fields

- `hotelName`, `entityId`, `url` — Matched hotel property name, Google `Ch...` entity ID (when available), and target URL.
- `checkInDate`, `checkOutDate`, `adults`, `currency` — Verified stay dates, adult guest count, and 3-letter currency code.
- `bestPrice`, `officialPrice` — Lowest `pricePerNight` and official hotel website `pricePerNight` computed strictly from `dateChecked: true` offers (`null` if unavailable).
- `cheapestProvider`, `isUndercut`, `undercutAmount`, `undercutPercent` — Parity summary computed strictly from `dateChecked: true` and `priceChecked: true` offers on the same tax basis (`with_tax` vs. `before_tax`); undercut fields are `null` if `officialPrice` is missing.
- `previousBestPrice`, `priceChange`, `priceChangePercent`, `previousCheckedAt` — Historical comparison for the same hotel, stay dates, currency, and occupancy stored in the named Key-Value Store (`google-hotels-rate-history`); `null` on the first run.
- `providerCount`, `lowCoverage` — Count of `dateChecked: true` OTA offers; `lowCoverage` is `true` when `providerCount < 3`.
- `otaRates` — All extracted offers with `{ provider, pricePerNight, totalStayWithTax, totalStayBeforeTax, currency, isOfficial, otaUrl, dateChecked, priceChecked }`.
- `dateVerified`, `sourceUsed`, `proxyFallback`, `proxyTierReason`, `scrapedAt` — Verification, extraction source, proxy routing metadata, and scrape timestamp.

## Input

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `entities` | `string[]` | Yes | — | Google Hotels entity IDs starting with `Ch...` or exact hotel names (e.g. `Hilton Garden Inn Queens/JFK Airport`). |
| `checkInDate` | `string` | No | Today + 30 days | Optional ISO-8601 check-in date (`YYYY-MM-DD`). Both dates default when omitted; providing only one date is rejected. |
| `checkOutDate` | `string` | No | `checkInDate` + 1 day | Optional ISO-8601 check-out date (`YYYY-MM-DD`), strictly after `checkInDate`. |
| `adults` | `integer` | No | `2` | Number of adult guests (`>= 1`). |
| `currency` | `string` | No | `"USD"` | 3-letter ISO-4217 currency code (`USD`, `EUR`, `GBP`, etc.). |
| `proxyCountry` | `string` | No | `"US"` | 2-letter ISO-3166-1 alpha-2 country code. |
| `enableResidentialFallback` | `boolean` | No | `true` | Automatically retry with residential proxies if blocked or if `proxyCountry` is non-US. |
| `hl` | `string` | No | `"en"` | Google Hotels interface language tag. |

### Example Input

```json
{
  "entities": [
    "Hilton Garden Inn Queens/JFK Airport"
  ],
  "checkInDate": "2027-01-25",
  "checkOutDate": "2027-01-26",
  "adults": 2,
  "currency": "USD"
}
```

## Daily Schedule & Webhook Price Alerts

### 1. Set Up a Daily Apify Schedule
1. Open the Actor in Apify Console and save a **Task** with your hotel list (`entities`).
   - **To track price changes for fixed event/peak dates** (so `previousBestPrice`, `priceChange`, and `priceChangePercent` accumulate run-over-run), set `checkInDate` and `checkOutDate`.
   - **To track rolling 30-day parity**, omit both `checkInDate` and `checkOutDate` so every daily run automatically checks `today + 30 days`.
2. In **Schedules → Create new schedule**, attach that Task and set cron `0 9 * * *` (daily at 09:00 in your timezone).

### 2. Connect a Webhook for Slack, Email, Make, or n8n Alerts
1. Open your Task or Actor → **Integrations → Webhooks → Add webhook**.
2. Set **Event type** to `Run succeeded` (`ACTOR.RUN.SUCCEEDED`) and paste your webhook URL (Make, n8n, Zapier, Slack workflow, or your own backend).
3. In your webhook receiver, fetch the run's dataset items:
   ```
   GET https://api.apify.com/v2/datasets/{{resource.defaultDatasetId}}/items?clean=true
   ```
4. Filter each item to trigger alerts when:
   - `item.isUndercut === true` (an OTA undercut your direct rate by `item.undercutAmount` / `item.undercutPercent`% via `item.cheapestProvider`), or
   - `item.priceChange !== null && item.priceChange < 0` (the lowest market rate dropped compared to `item.previousBestPrice`).

## Limitations

- **Specific hotels only (no city search):** You must provide exact hotel names or Google `Ch...` entity IDs. Broad queries or ambiguous brand names that open a multi-hotel list are rejected rather than guessing a property.
- **Failed runs are not charged:** Some requests may fail due to anti-bot challenges, minimum-stay restrictions, sold-out dates, or unverified link dates. Hotels that fail verification are never pushed to the Dataset or billed.
- **Official rate availability:** `officialPrice` is `null` whenever the hotel does not publish a direct booking feed on Google Hotels for the requested dates or point of sale; official rates are never guessed.

## FAQ

**How do I check rates without specifying dates?**
Leave both `checkInDate` and `checkOutDate` empty. The Actor automatically checks a 1-night stay 30 days from today.

**Why are some rows flagged `dateChecked: false` or `priceChecked: false`?**
A few OTAs use encrypted redirect tokens without readable date or price query parameters. Those offers remain listed in `otaRates` with `false` flags for transparency, while `bestPrice`, `officialPrice`, `providerCount`, and `lowCoverage` are calculated from `dateChecked: true` rows, and undercut parity fields use `dateChecked: true && priceChecked: true` rows on the same tax basis.

**Why is `officialPrice` (and `isUndercut`) sometimes `null`?**
Not every property or stay date has a direct official website rate participating in Google Hotels (for example, minimum-stay restrictions or regional feed gaps). When `officialPrice` is `null`, `isUndercut`, `undercutAmount`, and `undercutPercent` remain `null`.

**What happens if a hotel cannot be verified?**
It is excluded from the Dataset, triggers zero event charges, and does not overwrite price history. Details are logged in `RUN_INFO`.

**Are you affiliated with Google?**
Not affiliated with Google.

## Proxy & Diagnostics

- **Proxy Routing:** Runs start on US datacenter proxies by default for lower latency and cost, automatically falling back to `RESIDENTIAL` proxies on CAPTCHAs, blocks, or unverified dates when `enableResidentialFallback` is enabled (non-US `proxyCountry` runs route directly to `RESIDENTIAL` when enabled).
- **Price History Storage (`google-hotels-rate-history`):** Stores the latest verified `bestPrice` and `checkedAt` per hotel, stay dates, currency, and adult count in an Actor-owned named Key-Value Store compatible with Apify `LIMITED_PERMISSIONS`.
- **Run Diagnostics (`RUN_INFO`):** Every run writes a `RUN_INFO` JSON record to the default Key-Value Store containing `status`, `stats`, `proxyTiersUsed`, `attemptLogs`, `droppedProviderLogs`, and `failures` (with failure `.png` screenshots and `.html` snapshots saved for debugging).
