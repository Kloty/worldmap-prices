# worldmap-prices

Public price data for the World Map Android app (`com.worldglobe.map`). This repository holds
prices only: no app source, no credentials.

## What is here

- `fares.json` — the file the app reads. Written only by the workflow below, never by hand.
- `publish.mjs` — the publisher. Pulls the numbers from the official statistics source, checks
  them, and writes `fares.json`.
- `.github/workflows/prices.yml` — runs the publisher daily at 05:17 UTC, and on demand.

## Sources

| Field | Source |
| --- | --- |
| household electricity price (EUR per kWh) | Eurostat `nrg_pc_204`, band 2,500–4,999 kWh, excluding taxes, half-yearly |

Every row carries its own `src` (name and link) and `eff` (the period the number is for), so a
number can always be traced back to the table it came from.

## Rules the publisher keeps

- No row is written without a source and an effective period.
- If a source fails or returns nothing usable, the run writes nothing and exits non-zero, so the
  last good `fares.json` stays in place. An empty file would wipe every price on the next refresh.
- The publisher refuses to write inside an app source tree.

## Licence and attribution

The numbers come from Eurostat, which allows reuse with acknowledgment of the source; the
acknowledgment travels in each row's `src` field and is shown in the app.
