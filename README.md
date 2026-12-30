# Mesonet Station Status

A map of every Montana Mesonet station, colored by how recently it reported.

https://mesonet.climate.umt.edu/status/

## Run it

No build step. Serve the folder and open http://localhost:8000.

```sh
python -m http.server 8000
```

## Deploy

Pushing `main` deploys through `.github/workflows/pages.yml`. The production host proxies `/status/` to Pages.
The same workflow refreshes the social card (`assets/og-card.jpg`) every 6 hours. It reads `#refresh-stamp` and the `mco-status-seen-intro` key.

## URL parameters

Values are case-insensitive. Lists take `+`, spaces or commas.

| Parameter | Values | What it does |
|---|---|---|
| `station` | station id, e.g. `aceabsar` | Opens that station's details |
| `mode` | `status`, `timesince`, `health`, `power` | Map mode |
| `net` | `hydromet`, `agrimet` (list) | Networks shown |
| `scat` | `fresh`, `stale`, `null` (list) | Status categories shown |
| `tcat` | `0` to `4`, `null` (list) | Time-since bins shown, `0` is under 2 h |
| `hcat` | `operational`, `known`, `partial`, `outage` (list) | Health categories shown |
| `pcat` | `ok`, `low`, `silent`, `critical`, `null` (list) | Power categories shown, `null` is no power feed |
| `view` | `power` | With `station`, opens its Power data dialog. Ignored for a station with no power feed |
| `range` | `7d`, `30d`, `all` | With `view=power`, the dialog's range. Default `7d` |
| `chart` | `voltage`, `current`, `temp` | With `view=power`, what the chart shows. Default `voltage`; a voltage-only station has only `voltage` |
| `from`, `to` | UTC times, e.g. `20261112T1700Z` | With `view=power`, the chart's zoom window. Left out when the chart is not zoomed |
| `lng`, `lat`, `zoom` | numbers | Map view |
| `labels` | `on`, `off` | Station id labels |
| `legend` | `open`, `collapsed` | Legend panel |
| `theme` | `dark`, `light`, `high-contrast` | Theme |
| `kbd` | `off` | Turns off the `/` shortcut |

## Data

- Stations: https://mesonet.climate.umt.edu/api/stations/?type=json
- Latest record, polled every 5 minutes: https://mesonet.climate.umt.edu/api/latest/?type=json
- Expected sensors and flagged outages: https://mesonet.climate.umt.edu/api/elements/?all=true&type=json
- Cameras (Health mode), every 30 minutes: the 48-hour photo manifest https://data2.climate.umt.edu/mesonet/photos/manifest/latest.csv, the stations with cameras https://mesonet.climate.umt.edu/api/photos/?type=json, and their AirTable outage flags https://mesonet.climate.umt.edu/api/photos/outages/?type=json. A camera with no photo in 24 hours is an outage, known if flagged. If the manifest's newest photo is itself 24 hours old, no camera is judged. The last photo of a camera missing from that manifest comes from its monthly manifests, `https://data2.climate.umt.edu/mesonet/photos/manifest/<station>/<station>_<YYYY-MM>.csv`.
- Per-station fallback when `all=true` is not served: `https://mesonet.climate.umt.edu/api/elements/<station>/?type=json`
- State, reservation and county outlines in `data/`, built by `data.R`.
- Station power (HydroMet), every 2 hours: https://data2.climate.umt.edu/mesonet/power/
  - `latest.json` and `stations.json` drive Power mode.
  - `stations/<station>.parquet` loads when its Power data dialog opens.

Each poll is merged into the stored records, because the latest endpoint sometimes drops a station.
Known outages are listed per flagged sensor, by SDI-12 address (`sdi12_address`) and serial number. A flag on one chain of a dual soil depth counts even while the twin reports.
Sensor lists are cached in `localStorage` as `mco-status-elements-v3`. Clear it to force a refetch.
Station details link to the dashboard at `https://mesonet.climate.umt.edu/dash/?s=<id>`.
Cutover: change `MESONET_ORIGIN` in `app.js` and the CSP `connect-src`.

Power classes use the newest power record and its 24-hour minimum (`POWER_RULES` in `app.js`).
Voltages under 5 V count as missing.

| Class | 24 V controller (`emc`) | Voltage only (`battery_only`) |
|---|---|---|
| Critical | Minimum under 23.5 V, or load state not Load On; stays Critical when silent | — |
| Low | Minimum under 24.5 V | Minimum under 11.5 V |
| Silent | No record in 6 hours, unless Critical | No record in 6 hours |
| OK | Otherwise | Otherwise |

The Parquet reader `vendor/parquet.min.js` is pinned in `scripts/vendor.sh`. Rebuild it with:

```sh
bash scripts/vendor.sh
```

## Tests

From an `mco-web-style` checkout beside this repo:

```sh
node tools/verify/head.mjs       --root ../mesonet-status
node tools/verify/axe-matrix.mjs --config ../mesonet-status/verify.config.mjs
node tools/verify/keyboard.mjs   --config ../mesonet-status/verify.config.mjs
node tools/conformance.mjs ../mesonet-status
```

## Kit

`mco-web-style` 1.1.1.
Design rules: mco-web-style/HOUSE-STYLE.md
