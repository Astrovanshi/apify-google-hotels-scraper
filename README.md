# Google Hotels Scraper (OTA Rates)

Extract live, stay-date-verified OTA rate-parity offers (Booking.com, Expedia, Hotels.com, Official Site, and more) for specific Google Hotels properties using either Google Hotels entity IDs (`Ch...`) or exact hotel names.

## Features

- **Entity OTA Rate-Parity Extraction**: Collects normalized `otaRates` (`provider`, `price`, `price2`, `currency`, `isOfficial`, `otaUrl`), `bestPrice`, and `officialPrice` from organic Google Hotels partner links (`/travel/lodging/clk`), excluding paid `/aclk` ads and room/bed labels.
- **Strict Stay-Date Verification**: Synchronizes the Google Hotels date picker, travelers control, and currency, and verifies that the dates embedded inside each partner `otaUrl` (`pcurl`) match the requested `checkInDate` and `checkOutDate`. Mismatched or unverified results are never pushed to the Dataset or charged.
- **Proxy-Tier Routing**: Uses US datacenter proxies first by default, with automatic `RESIDENTIAL` proxy retry on blocks, CAPTCHAs, or unverified dates when `enableResidentialFallback` is enabled (and routes non-US `proxyCountry` runs directly to `RESIDENTIAL` when enabled).
- **Run Diagnostics**: Always writes a `RUN_INFO` summary to the Key-Value Store, and saves failure screenshots (`.png`) and HTML snapshots (`.html`) for any failed attempt.

## Input

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `entities` | `string[]` | Yes | — | Google Hotels entity IDs starting with `Ch...` (e.g. `ChUIneeg3YDGqvthGgkvbS8wNDJ5N2oQAQ`) or exact hotel names (e.g. `Hilton Garden Inn Queens/JFK Airport`). Ambiguous brand terms that open a results list instead of a hotel detail page are rejected. |
| `checkInDate` | `string` | Yes | — | ISO-8601 check-in date (`YYYY-MM-DD`). |
| `checkOutDate` | `string` | Yes | — | ISO-8601 check-out date (`YYYY-MM-DD`), strictly after `checkInDate`. |
| `adults` | `integer` | No | `2` | Number of adult guests (`>= 1`). |
| `currency` | `string` | No | `"USD"` | 3-letter ISO-4217 currency code (`USD`, `EUR`, `GBP`, etc.). |
| `proxyCountry` | `string` | No | `"US"` | 2-letter ISO-3166-1 alpha-2 country code. |
| `enableResidentialFallback` | `boolean` | No | `true` | Automatically fall back to Apify `RESIDENTIAL` proxies on blocks or non-US `proxyCountry`. |
| `hl` | `string` | No | `"en"` | Interface language tag (default `"en"`). |

### Example Input

```json
{
  "entities": [
    "Hilton Garden Inn Queens/JFK Airport",
    "ChUIneeg3YDGqvthGgkvbS8wNDJ5N2oQAQ"
  ],
  "checkInDate": "2026-12-31",
  "checkOutDate": "2027-01-01",
  "adults": 2,
  "currency": "USD",
  "proxyCountry": "US",
  "enableResidentialFallback": true
}
```

## Output

Each valid hotel record pushed to the default Dataset includes:

- `hotelName`, `entityId`, `url`
- `checkInDate`, `checkOutDate`, `adults`, `currency`
- `bestPrice`, `officialPrice` (computed strictly from `dateChecked: true` offers)
- `providerCount` (count of `dateChecked: true` offers), `lowCoverage` (`true` when `providerCount < 3`)
- `otaRates`: array of `{ provider, pricePerNight, totalStayWithTax, totalStayBeforeTax, currency, isOfficial, otaUrl, dateChecked, priceChecked }`
- `dateVerified`, `sourceUsed`, `proxyFallback`, `proxyTierReason`, `scrapedAt`

A `RUN_INFO` JSON record in the default Key-Value Store summarizes run `status`, `stats`, `proxyTiersUsed`, `attemptLogs`, and `failures` (plus `screenshotKey` / `htmlKey` on any failed attempt).
