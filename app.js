/* ============================================================================
   Mesonet Station Status · app.js
   Built on mco-web-style (window.MCO / MCO.map — pinned + SRI in index.html).
   External classic script so the page CSP can pin script-src 'self'.
   House conventions: HOUSE-STYLE.md in mt-climate-office/mco-web-style.
   ========================================================================== */
(function () {
  'use strict';

  // ── Constants ────────────────────────────────────────────────────────────
  // The Mesonet host for the dashboard and the API. At the cutover this becomes
  // 'https://mesonet.climate.umt.edu'. Change it here, and in the CSP and README.
  const MESONET_ORIGIN  = 'https://mesonet.climate.umt.edu';
  // The unversioned routes this app has always called (the CSP connect-src
  // in index.html must allow MESONET_ORIGIN).
  const API_BASE        = `${MESONET_ORIGIN}/api`;
  const API_DOCS_URL    = `${MESONET_ORIGIN}/api/v2/docs`;
  const STATIONS_URL    = `${API_BASE}/stations/?type=json`;
  const LATEST_URL      = `${API_BASE}/latest/?type=json`;
  const DASH_URL        = (s) => `${MESONET_ORIGIN}/dash/?s=${encodeURIComponent(s)}`;
  const LATEST_FOR_URL  = (s) => `${API_BASE}/latest/?stations=${encodeURIComponent(s)}`;
  // Expected elements (sensors) per station. Returns HTML without type=json.
  // The bulk form (?all=true, mesonet-db-rds PR #175) answers for every
  // station in one response with a leading `station` column; an API that
  // predates it ignores the flag and returns the bare catalog, which has no
  // `station` column — that absence is the signal to fall back per station.
  const ELEMENTS_ALL_URL = `${API_BASE}/elements/?all=true&type=json`;
  const ELEMENTS_URL     = (s) => `${API_BASE}/elements/${encodeURIComponent(s)}/?type=json`;

  // Station power (mesonet-power): the HydroMet loggers' ChargeData tables,
  // published every 2 hours as JSON and Parquet on data2 (CORS *; the CSP
  // connect-src in index.html must allow it). AgriMet stations have no feed.
  const POWER_BASE         = 'https://data2.climate.umt.edu/mesonet/power';
  const POWER_LATEST_URL   = `${POWER_BASE}/latest.json`;
  const POWER_STATIONS_URL = `${POWER_BASE}/stations.json`;
  const POWER_PARQUET_URL  = (s) => `${POWER_BASE}/stations/${encodeURIComponent(s)}.parquet`;
  const POWER_README_URL   = `${POWER_BASE}/README.md`;
  // Thresholds (Kyle, 2026-11-17). `emc` stations have a 24 V Morningstar
  // controller; `battery_only` stations log only the 12 V logger voltage.
  // A power record older than silentHours is its own class: the feed, not
  // the battery, is the news. The logger writes 0.0 V to batt_volt_min_v on
  // a restart, so any voltage under minValidV is treated as missing.
  const POWER_RULES = {
    emc:          { low: 24.5, critical: 23.5 },
    battery_only: { low: 11.5 },
    silentHours:  6,
    minValidV:    5,
  };
  const POWER_TIMEOUT_MS = 15 * 1000;

  // Auto-refresh latest records every 5 min; refresh "minutes since" colors every 30 s
  const LATEST_REFRESH_MS = 5 * 60 * 1000;
  const REPAINT_TICK_MS   =     30 * 1000;
  // A station is "fresh" (Status mode) / eligible for Operational or Partial
  // (Health mode) when its latest record is younger than this.
  const FRESH_MINUTES     = 120;

  // Element lists change only when a station is re-instrumented, so they're
  // cached in localStorage per station. A list from the bulk listing carries
  // the AirTable outage windows, which staff edit any day, so it expires
  // after 1 h (one request, ~29 KB gzipped, ~0.2–0.3 s). A per-station list
  // (older API: no windows) keeps the 24 h TTL: 245 stations at concurrency
  // 8 loads in ~10 s cold. The kit's default 60 s fetch timeout would let one
  // hung request stall a worker for a minute, hence 15 s.
  const ELEMENTS_CACHE_KEY        = 'mco-status-elements-v3';
  const ELEMENTS_TTL_MS           = 24 * 60 * 60 * 1000;
  const OUTAGES_TTL_MS            = 60 * 60 * 1000;
  const ELEMENTS_CONCURRENCY      = 8;
  const ELEMENTS_TIMEOUT_MS       = 15 * 1000;
  const ELEMENTS_PERSIST_EVERY    = 40;      // completions between cache writes
  const HEALTH_REFRESH_DEBOUNCE_MS = 500;    // coalesce rebuilds while lists stream in

  // Cameras (Health mode). A HydroMet camera is out when no photo of any view
  // has landed for 24 h. What landed: the fleet's 48-hour manifest on data2
  // (mesonet-cameras docs/photo-pipeline.md §2; ~1.8 MB, rewritten every
  // sweep; only its `jpg` column is trusted on read-back). Which stations
  // have a camera: the API's /photos/ list (the published schedule). Flags:
  // /photos/outages/ (AirTable Outages against the camera's serial). The
  // schedule shoots three times a day at most, so the check runs every 30
  // minutes, not every 5. A manifest whose own newest photo is 24 h old means
  // the ingest is down, not every camera: then no camera is judged. A camera
  // absent from that manifest gets its last photo from its own monthly
  // manifests, one per local month, 404 for a month with no photos.
  const PHOTOS_MANIFEST_URL  = 'https://data2.climate.umt.edu/mesonet/photos/manifest/latest.csv';
  const PHOTOS_MONTH_URL     = (id, ym) => `https://data2.climate.umt.edu/mesonet/photos/manifest/${id}/${id}_${ym}.csv`;
  const PHOTO_STATIONS_URL   = `${API_BASE}/photos/?type=json`;
  const CAMERA_OUTAGES_URL   = `${API_BASE}/photos/outages/?type=json`;
  const CAMERA_SILENT_MS     = 24 * 60 * 60 * 1000;
  const CAMERAS_REFRESH_MS   = 30 * 60 * 1000;
  const CAMERAS_TIMEOUT_MS   = 30 * 1000;

  const SEARCH_FLY_ZOOM         = 11;     // zoom when search/deep-link flies to a station
  const SEARCH_FLY_SPEED        = 1.4;
  // Label collision detection switches on at this zoom
  const LABEL_MINZOOM           = 6;
  // Reservation name labels switch on at this zoom (less cluttered at MT extent)
  const TRIBAL_LABEL_MINZOOM    = 7;

  // ── Role registry: the app's category colors (HOUSE-STYLE §6) ──────────
  // Status ramp = kit roma, option B (Kyle, 2026-10-10; kept 2026-11-04
  // over the kit 0.21.0 category sets, which 0.21.1 deprecates). Crameri roma
  // (MCO.palette, diverging, midpoint 0.5) sampled at five evenly spaced
  // points from 0.1 to 0.9, reversed so fresh = the blue end and stale = the
  // brown end: MCO.palette.sample('roma', 5, {from: .1, to: .9, reverse:
  // true}). The 0.1 and 0.9 ends keep the extremes vivid, and their lightness
  // differs enough to survive grayscale. Health reuses bins 0, 2 and 4 so the
  // modes agree on "good" and "bad", and puts "known outage" on bin 1, next
  // to operational: accounted for, not news. Bin 1 against the other Health
  // colors, OKLab ΔE×100 under none/protan/deutan/tritan (Machado 2009, full
  // severity): operational ≥ 22.0, partial ≥ 18.9, outage ≥ 25.6; grayscale
  // ΔL ≥ 18.1 to all three (operational vs outage is 1.0). Its fill is 2.35:1
  // on Positron, so like partial's pale fill it leans on the --dot-stroke
  // edge for ≥ 3:1; the pill takes dark text (6.95:1). One value per theme
  // (the same in all three today); verify.config.mjs checks the registry against the sample
  // and the --status-* literals in index.html. Data-encoding (§6).
  // Power reuses bins 0, 2 and 4 for OK, Low and Critical, and puts a silent
  // power feed on bin 3, between low and critical: it may be either. Bin 3
  // against the other Power colors, OKLab ΔE×100 under none/protan/deutan/
  // tritan (Machado 2009, full severity): OK ≥ 27.8, Low ≥ 18.3, Critical
  // ≥ 22.4; grayscale ΔL 24.1 / 16.8 / 22.3. Its fill is 2.30:1 on Positron
  // land, so it leans on the --dot-stroke edge for ≥ 3:1 as bins 1 and 2 do;
  // the pill takes dark text (7.10:1; #fff would be 2.40:1).
  const ROMA_BINS = ['#1e5fac', '#4bb2ce', '#c0eac3', '#c1a545', '#984e14'];
  const ROLE_SETS = {
    'status-reporting': [
      { key: 'fresh', label: 'Reported < 2 h ago', color: ROMA_BINS[0] },
      { key: 'stale', label: 'Stale (≥ 2 h)',      color: ROMA_BINS[4] },
    ],
    'status-age': ['< 2 h', '2–3 h', '3–6 h', '6–24 h', '> 24 h']
      .map((label, i) => ({ key: String(i), label, color: ROMA_BINS[i] })),
    'status-health': [
      { key: 'operational', label: 'Operational',                  color: ROMA_BINS[0] },
      { key: 'known',       label: 'Partial — known outage',       color: ROMA_BINS[1] },
      { key: 'partial',     label: 'Partial — new sensor outage',  color: ROMA_BINS[2] },
      { key: 'outage',      label: 'Total outage',                 color: ROMA_BINS[4] },
    ],
    'status-power': [
      { key: 'ok',       label: 'Power OK',                  color: ROMA_BINS[0] },
      { key: 'low',      label: 'Low battery',               color: ROMA_BINS[2] },
      { key: 'silent',   label: 'Power feed silent (≥ 6 h)', color: ROMA_BINS[3] },
      { key: 'critical', label: 'Critical',                  color: ROMA_BINS[4] },
    ],
  };
  const ROLES = { dark: ROLE_SETS, light: ROLE_SETS, 'high-contrast': ROLE_SETS };
  const SET_FOR_MODE = { status: 'status-reporting', timesince: 'status-age', health: 'status-health', power: 'status-power' };
  // A fresh copy of a set's rows for the current theme, in legend order.
  const catSet = (name) => (ROLES[MCO.getTheme()] || ROLES.dark)[name].map((r) => ({ ...r }));
  // The sheet's pills read these (index.html .pop-pill.*).
  {
    const root = document.documentElement.style;
    root.setProperty('--status-fresh', ROMA_BINS[0]);
    root.setProperty('--status-known', ROMA_BINS[1]);
    root.setProperty('--status-partial', ROMA_BINS[2]);
    root.setProperty('--status-silent', ROMA_BINS[3]);
    root.setProperty('--status-stale', ROMA_BINS[4]);
  }
  // Time-since bins: the upper bound in minutes of status-age's keys '0'..'4'
  // (its labels run '< 2 h' … '> 24 h'). Bin 0 is the Status/Health cutoff,
  // so stale means ≥ 2 h in every mode.
  const TIME_BIN_MAX = [FRESH_MINUTES, 180, 360, 1440, Infinity];
  function cssVar(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  }

  // Health mode classes, in status-health's order (operational, known,
  // partial, outage); the colors come from the role registry. `partial` keeps
  // its key, so an old ?hcat=partial link still means "needs a look".
  const HEALTH_CLASSES = [
    { key: 'operational', label: 'Operational',                 short: 'operational'           },
    { key: 'known',       label: 'Partial — known outage',      short: 'partial, known outage' },
    { key: 'partial',     label: 'Partial — new sensor outage', short: 'partial, new outage'   },
    { key: 'outage',      label: 'Total outage',                short: 'total outage'          },
  ];
  const healthClass = (key) => HEALTH_CLASSES.find(c => c.key === key)
    || HEALTH_CLASSES.find(c => c.key === 'outage');

  // Power mode classes, in status-power's order; 'null' (no power feed) is
  // drawn hollow, as "No record" is in Status and Time since.
  const POWER_CLASSES = [
    { key: 'ok',       label: 'Power OK',          short: 'power OK'          },
    { key: 'low',      label: 'Low battery',       short: 'low battery'       },
    { key: 'silent',   label: 'Power feed silent', short: 'power feed silent' },
    { key: 'critical', label: 'Critical',          short: 'power critical'    },
    { key: 'null',     label: 'No power data',     short: 'no power data'     },
  ];
  const powerClass = (key) => POWER_CLASSES.find(c => c.key === key)
    || POWER_CLASSES.find(c => c.key === 'null');

  // ── DOM refs ─────────────────────────────────────────────────────────────
  const refreshStampEl  = document.getElementById('refresh-stamp');
  const subnetFiltersEl = document.getElementById('subnet-filters');
  const legendRowsEl    = document.getElementById('legend-rows');
  const legendTitleEl   = document.getElementById('legend-title');
  const searchInput     = document.getElementById('search-input');
  const searchDropdown  = document.getElementById('search-dropdown');
  const infoModal       = document.getElementById('info-modal');
  const powerModal      = document.getElementById('power-modal');

  // Screen-reader users hear "Station X opened" when a popup is shown via
  // click, search, or deep-link — through MCO.announce, the page's one
  // announcer (kit 0.8.0: clears then sets, so a repeat is re-read).
  function announcePopup(stationId) {
    const s = stationById.get(stationId);
    if (!s) return;
    if (isPartner(s)) {
      MCO.announce(`${MCO.stationName(s)}, not a Mesonet station. Its data is on the ${s.partner.network} website.`);
      return;
    }
    const ts = latestById.get(stationId) ?? null;
    const when = ts == null ? 'no record' : `last reported ${relativeStamp(ts)}`;
    const { emergent, known } = splitMissing(stationId);
    const health = [
      emergent.length ? `${emergent.length} sensor${emergent.length === 1 ? '' : 's'} not reporting` : '',
      known.length ? `${known.length} flagged outage${known.length === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(', ');
    // Power mode only: the class and voltages, as the tooltip shows them.
    const power = activeMode === 'power' ? `, ${powerSummary(stationId)}` : '';
    MCO.announce(`${s.name} (${s.station}), ${s.sub_network || 'station'}, ${when}${health ? ', ' + health : ''}${power}.`);
  }
  // One line for the tooltip and the announcement: "Low battery · 24.31 V,
  // 24-hour minimum 24.10 V", or "No power data".
  function powerSummary(stationId) {
    const row = powerById.get(stationId);
    if (!row) return _powerLoaded ? powerClass('null').label
      : _powerFailed ? 'Power data unavailable' : 'Power data loading';
    const v = validV(row.batt_volt_v), m = powerMinV(row);
    const volts = [v == null ? '' : fmtV(v), m == null ? '' : `24-hour minimum ${fmtV(m)}`].filter(Boolean).join(', ');
    return `${powerClass(powerKey(stationId)).label}${volts ? ' · ' + volts : ''}`;
  }

  // ── Info modal ───────────────────────────────────────────────────────────
  // The first-visit intro is the kit's (initInfoModal intro, 0.21.0): once
  // per key, never over a deep link (someone following a shared ?station=
  // URL shouldn't land behind a help dialog), never once focus has left
  // <body>, the seen flag written as it opens. Deferred to after the first
  // data load (loadAll), so it never lands mid-boot. The key predates the
  // kit option and is kept, so returning visitors don't see it again.
  const btnInfo = document.getElementById('btn-info');
  const urlParams = MCO.urlParams();
  const DEEP_LINK_PARAMS = ['station', 'mode', 'net', 'scat', 'tcat', 'hcat', 'pcat', 'view', 'lng'];
  const hasDeepLink = DEEP_LINK_PARAMS.some((k) => urlParams.has(k));
  const infoDialog = MCO.initInfoModal({
    dialog: infoModal, trigger: btnInfo,
    intro: { key: 'mco-status-seen-intro', skip: hasDeepLink, defer: true },
    affiliation: true,   // the UM mark and statement close the help (HOUSE-STYLE §1)
  });
  document.getElementById('info-credit').textContent = MCO.credit({ source: 'Montana Mesonet' });
  // The API docs link in the help is built from MESONET_ORIGIN, not typed.
  Object.assign(document.getElementById('api-docs-link'), { href: API_DOCS_URL, target: '_blank', rel: 'noopener noreferrer' });
  // Likewise the power data's README, from POWER_README_URL.
  Object.assign(document.getElementById('power-readme-link'), { href: POWER_README_URL, target: '_blank', rel: 'noopener noreferrer' });

  // ── Time helpers ─────────────────────────────────────────────────────────
  // Absolute stamps are Mountain Time (house convention: every MCO product
  // reports in the network's timezone) — MCO.formatStampMT / formatDateMT.
  function minutesSince(ts) {
    if (ts == null) return null;
    return Math.max(0, (Date.now() - ts) / 60000);
  }
  function relativeStamp(ms) {
    if (ms == null) return 'no record';
    const m = (Date.now() - ms) / 60000;
    if (m < 1)   return 'just now';
    if (m < 60)  return `${Math.round(m)} min ago`;
    if (m < 60*24) {
      const h = m / 60;
      return `${h < 10 ? h.toFixed(1) : Math.round(h)} h ago`;
    }
    const d = m / 60 / 24;
    return `${d < 10 ? d.toFixed(1) : Math.round(d)} days ago`;
  }
  function statusBucket(minSince) {
    if (minSince == null) return 'null';
    return minSince < FRESH_MINUTES ? 'fresh' : 'stale';
  }
  // Expected elements whose value is null in the station's latest record.
  // [] when either the element list or the record is unknown — callers that
  // need to tell "unknown" from "all present" check elementsById.has(id).
  const _warnedLabels = new Set();
  function missingElements(stationId) {
    const rec = latestRecordById.get(stationId);
    const els = elementsById.get(stationId);
    if (!rec || !els) return [];
    return els.filter((el) => {
      const k = _wideKeyByLabel.get(el.label);
      if (k == null) {
        // Verified never to happen for the current API; if it does, the
        // element can't be checked, so it reads as missing — say so once.
        if (!_warnedLabels.has(el.label)) {
          _warnedLabels.add(el.label);
          console.warn(`No /latest/ column for element "${el.label}" (${el.code})`);
        }
        return true;
      }
      return rec[k] == null;
    });
  }
  // ── Known (flagged) outages ──────────────────────────────────────────
  // An element's `outages` (from /elements/?all=true) lists every open
  // registration behind it as {sn, ranges}; each range is an AirTable window
  // of whole America/Denver days, [start] (ongoing) or [start, end],
  // inclusive. `outages` is null when the API didn't say (per-station
  // fallback, or an API without the column): unknown, so the sensor counts
  // as a new outage, as before outage flags existed.
  //
  // Active today (MT): ISO date strings compare in date order.
  function windowActive(range, today) {
    const [start, end] = range;
    return typeof start === 'string' && start <= today && (end == null || end >= today);
  }
  // One flagged sensor as text, for the popup and the table:
  // "Soil probe C @ -20 cm, SN 17010512: flagged since December 17, 2026 (twin reporting)".
  const knownText = (e) => `${e.label}${e.sn ? `, SN ${e.sn}` : ''}: flagged since ${MCO.formatDateStr(e.since)}${e.twin ? ' (twin reporting)' : ''}`;

  // The date an element became a known outage, or null if it isn't one.
  // EVERY registration must be inside an active window: at a dual-chain depth
  // with one chain flagged, the other chain still reports into the combined
  // element, so a null there is news. Since = the latest of the chains'
  // window starts (the day the last chain was flagged).
  function knownOutageSince(el, today = MCO.todayMT()) {
    if (!Array.isArray(el.outages) || !el.outages.length) return null;
    let since = null;
    for (const d of el.outages) {
      const active = (d.ranges || []).filter((r) => windowActive(r, today));
      if (!active.length) return null;
      const start = active.map((r) => r[0]).sort()[0];
      if (since == null || start > since) since = start;
    }
    return since;
  }
  // The earliest start among a registration's active windows, or null.
  function activeSince(ranges, today) {
    const active = (ranges || []).filter((r) => windowActive(r, today));
    return active.length ? active.map((r) => r[0]).sort()[0] : null;
  }
  // Every sensor (registration) at the station with an active AirTable
  // window, whether or not its element is silent: one chain of a dual soil
  // depth can be out while its twin keeps the combined value reporting.
  // Grouped by serial number, so one soil probe's temperature, VWC and EC
  // read as one sensor. Each: {label, sn, addr, since, twin}; `twin` = a
  // partner registration at the same element isn't flagged. Element order.
  function flaggedSensors(stationId, today = MCO.todayMT()) {
    const els = elementsById.get(stationId);
    if (!els) return [];
    const bySensor = new Map();
    for (const el of els) {
      if (!Array.isArray(el.outages)) continue;
      for (const d of el.outages) {
        const since = activeSince(d.ranges, today);
        if (!since) continue;
        const key = d.sn ?? `${el.code}`;
        let g = bySensor.get(key);
        if (!g) { g = { sn: d.sn, addr: d.addr ?? null, since, els: [], twin: false }; bySensor.set(key, g); }
        if (since < g.since) g.since = since;
        if (g.addr == null && d.addr != null) g.addr = d.addr;
        g.els.push(el);
        if (el.outages.some((o) => o !== d && !activeSince(o.ranges, today))) g.twin = true;
      }
    }
    return [...bySensor.values()].map((g) => ({
      label: sensorLabel(g), sn: g.sn, addr: g.addr, since: g.since, twin: g.twin,
    }));
  }
  // "Soil probe C @ -20 cm" for a soil probe (every element soil_*, one
  // depth: the labels share their "@ …" part); otherwise the element labels,
  // with " (address X)" when AirTable records one. No address → no letter.
  function sensorLabel(g) {
    const depths = new Set(g.els.map((e) => (e.label.split(' @ ')[1] || '')));
    if (g.els.every((e) => e.code.startsWith('soil_')) && depths.size === 1) {
      const [depth] = depths;
      return `Soil probe${g.addr ? ' ' + g.addr : ''}${depth ? ' @ ' + depth : ''}`;
    }
    return g.els.map((e) => e.label).join(', ') + (g.addr ? ` (address ${g.addr})` : '');
  }
  // The station's camera: null when it has none, or none can be judged (the
  // check hasn't loaded, failed, or the manifest itself is stale, or the
  // camera's first photo is under a day old). Otherwise {silent, last, flag}:
  // `last` is the newest photo's ms (null: none in 48 hours, and the older
  // one not found, or not yet: findOlderPhotos);
  // `flag` is {sn, since} for an active AirTable window, else null.
  function cameraStatus(stationId, today = MCO.todayMT(), now = Date.now()) {
    if (!cameraState.loaded || cameraState.stale || !cameraStart.has(stationId)) return null;
    const start = cameraStart.get(stationId);
    if (start && start >= MCO.shiftDate(today, -1)) return null;
    const last = cameraLast.get(stationId) ?? null;
    let flag = null;
    for (const d of (cameraFlags && cameraFlags.get(stationId)) || []) {
      const since = activeSince(d.ranges, today);
      if (since && (!flag || since < flag.since)) flag = { sn: d.sn, since };
    }
    return { silent: last == null || now - last >= CAMERA_SILENT_MS, last, flag };
  }
  // The year shows only when it isn't this one: a camera can be out for months.
  function cameraSilentText(last) {
    if (last == null) return 'Camera, no photo in 48 hours';
    const year = new Date(last).toLocaleDateString('en-CA', { timeZone: MCO.TZ }).slice(0, 4);
    const stamp = year === MCO.todayMT().slice(0, 4) ? MCO.formatStampMT(last)
      : new Date(last).toLocaleString('en-US', {
        timeZone: MCO.TZ, year: 'numeric', month: 'short', day: 'numeric',
        hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
      });
    return `Camera, no photo since ${stamp}`;
  }
  // The station's health detail: `emergent`, silent sensors with no flag
  // (news); `known`, every flagged sensor (see flaggedSensors). A silent
  // element counts as known only when EVERY chain behind it is flagged
  // (knownOutageSince): with one chain unflagged, the silence is news. The
  // camera joins either list as one more sensor (cameraStatus).
  function splitMissing(stationId) {
    const today = MCO.todayMT();
    const emergent = missingElements(stationId).filter((el) => !knownOutageSince(el, today));
    const known = flaggedSensors(stationId, today);
    const cam = cameraStatus(stationId, today);
    if (cam && cam.flag) {
      known.push({ label: cam.silent ? cameraSilentText(cam.last) : 'Camera', sn: cam.flag.sn, addr: null, since: cam.flag.since, twin: false });
    } else if (cam && cam.silent) {
      emergent.push({ code: 'camera', label: cameraSilentText(cam.last) });
    }
    return { emergent, known };
  }
  // Health class: outage when there's no fresh record; otherwise partial if
  // any silent sensor is unflagged, known if any sensor is flagged (silent
  // or covered by a reporting twin chain). A station whose element list hasn't loaded (or failed) reads as
  // operational — the legend note keeps that visible.
  function healthKey(stationId, minSince) {
    if (minSince == null || minSince >= FRESH_MINUTES) return 'outage';
    if (!elementsById.has(stationId)) return 'operational';
    const { emergent, known } = splitMissing(stationId);
    return emergent.length ? 'partial' : known.length ? 'known' : 'operational';
  }
  // Discrete bin index for time-since mode: '0'..'4' (status-age's keys), or
  // 'null'. Strings, so the same value type covers both modes in URL params +
  // filters.
  function timeBinKey(minSince) {
    if (minSince == null) return 'null';
    let i = 0;
    while (i < TIME_BIN_MAX.length - 1 && minSince >= TIME_BIN_MAX[i]) i++;
    return String(i);
  }

  // ── Station power (Power mode + the sheet's power block) ────────────────
  // A voltage, or null when it is missing or below minValidV (the logger's
  // 0.0 V restart value is not a reading).
  function validV(x) {
    return typeof x === 'number' && Number.isFinite(x) && x >= POWER_RULES.minValidV ? x : null;
  }
  // The 24-hour minimum, falling back to the 2-hour minimum and then the
  // sample when the one before it is missing.
  function powerMinV(row) {
    if (!row) return null;
    return validV(row.batt_volt_min_24h_v) ?? validV(row.batt_volt_min_v) ?? validV(row.batt_volt_v);
  }
  const powerTimeMs = (row) => {
    const t = row ? Date.parse(row.timestamp) : NaN;
    return Number.isFinite(t) ? t : null;
  };
  // 'emc' or 'battery_only', from stations.json. A station in latest.json
  // but not (yet) in stations.json is judged by its own row: a load state
  // means a controller.
  function powerTable(stationId) {
    const meta = powerMetaById.get(stationId);
    if (meta && (meta.table === 'emc' || meta.table === 'battery_only')) return meta.table;
    const row = powerById.get(stationId);
    return row && row.load_state != null ? 'emc' : 'battery_only';
  }
  // ok | low | critical | silent, or 'null' (a string, like the other
  // modes' keys, so it can sit in a URL param and a layer filter) when the
  // station has no power feed. A row with no valid voltage at all and a
  // normal load state is OK: powerReasons says the voltage is missing.
  function powerKey(stationId) {
    const row = powerById.get(stationId);
    if (!row) return 'null';
    // What the newest record says, then whether that record is still news.
    // A station that went silent while critical stays critical (Kyle,
    // 2026-11-17): the likeliest reason it stopped is that it ran out of
    // power. Any other silent station is 'silent': its state is unknown.
    const last = powerRecordKey(stationId, row);
    const t = powerTimeMs(row);
    const stale = t == null || Date.now() - t > POWER_RULES.silentHours * 3600000;
    return stale && last !== 'critical' ? 'silent' : last;
  }
  // The class the record itself earns, whatever its age.
  function powerRecordKey(stationId, row) {
    const minV = powerMinV(row);
    if (powerTable(stationId) === 'emc') {
      const r = POWER_RULES.emc;
      if (row.load_state != null && row.load_state !== 1) return 'critical';
      if (minV != null && minV < r.critical) return 'critical';
      if (minV != null && minV < r.low) return 'low';
      return 'ok';
    }
    if (minV != null && minV < POWER_RULES.battery_only.low) return 'low';
    return 'ok';
  }
  const fmtV = (v) => `${v.toFixed(2)} V`;
  // The plain-language reasons behind the class, worst first, then notes
  // (qc bits 4 and 8). [] for a station with no power feed.
  function powerReasons(stationId) {
    const row = powerById.get(stationId);
    if (!row) return [];
    const table = powerTable(stationId);
    const minV = powerMinV(row);
    const out = [];
    // Said whenever the record is old, whatever the class: a station that
    // went silent while critical is critical AND silent.
    const t = powerTimeMs(row);
    if (t == null || Date.now() - t > POWER_RULES.silentHours * 3600000) {
      out.push(t == null ? 'No power record time'
        : `No power record since ${MCO.formatStampMT(t)} (${relativeStamp(t)})`);
    }
    if (table === 'emc') {
      const r = POWER_RULES.emc;
      if (row.load_state != null && row.load_state !== 1) {
        out.push(`Load state ${row.load_state_label || row.load_state}, not Load On`);
      }
      if (minV != null && minV < r.critical) out.push(`24-hour minimum ${fmtV(minV)}, under ${r.critical} V`);
      else if (minV != null && minV < r.low) out.push(`24-hour minimum ${fmtV(minV)}, under ${r.low} V`);
    } else {
      const r = POWER_RULES.battery_only;
      if (minV != null && minV < r.low) out.push(`24-hour minimum ${fmtV(minV)}, under ${r.low} V`);
      out.push('Voltage only (no charge controller)');
    }
    if (minV == null) out.push('No valid battery voltage in the latest record');
    const qc = Number(row.qc_flags) || 0;
    if (qc & 4) out.push('Note: the charge controller read failed in the latest record');
    if (qc & 8) out.push('Note: the logger station or program does not match this station');
    return out;
  }

  // ── State ────────────────────────────────────────────────────────────────
  let stations    = [];                       // raw /api/stations response + PARTNERS
  // The four NDAWN stations that fill HydroMet cells (kit 1.5.0). The Mesonet
  // has no data for them: they are hollow dots in their own legend row, out
  // of every other count, and nothing is requested by their IDs.
  const PARTNERS = MCO.partnerStations();
  const isPartner = (s) => MCO.isPartnerStation(s);
  let latestById  = new Map();                // station id → datetime ms
  let latestRecordById = new Map();           // station id → full wide /latest/ record
  let stationById = new Map();                // station id → meta object
  // Health-mode inputs. elementsById holds the expected sensors per station
  // (deduped, sorted by sort_order); a station absent from it is "not loaded
  // yet" — elementsFailed tells that apart from "fetch failed this session".
  let elementsById   = new Map();             // station id → [{code, label, outages}]
  // Cameras: see PHOTOS_MANIFEST_URL. cameraStart: station → 'YYYY-MM-DD'
  // (first photo); cameraLast: station → ms of its newest photo (absent: not
  // known); cameraFlags: station → [{sn, ranges}], or null when the flags
  // didn't load (then a silent camera reads as new, as sensors do).
  let cameraStart = new Map(), cameraLast = new Map(), cameraFlags = null;
  const cameraState = { loaded: false, failed: false, stale: false, flagsFailed: false, at: 0, loading: false };
  let elementsFetchedAt = new Map();          // station id → ms the list was fetched
  let elementsFailed = new Set();
  let _elementsProgress = { done: 0, total: 0, loading: false };
  // Power-mode inputs, replaced whole on each successful loadPower() and kept
  // as they were when a refresh fails. A station absent from powerById has
  // no power feed (every AgriMet station).
  let powerById     = new Map();              // station id → latest.json row
  let powerMetaById = new Map();              // station id → stations.json row
  let _powerLoaded  = false;                  // one load has succeeded
  let _powerFailed  = false;                  // the most recent load failed
  let _powerLoading = false;
  let _powerNotice  = null;
  // The Power data dialog: its station, the station's records (newest
  // first), the range and chart picks, how many table rows are drawn, and a
  // sequence number so a slow read for an earlier open is dropped.
  // zoom: the chart's zoom window { from, to } (ms), null when unzoomed.
  const pd = { station: null, rows: null, range: '7d', metric: 'voltage', zoom: null, seq: 0, notice: null };
  // description_short → wide-record key ("Soil VWC @ -91 cm" → "Soil VWC @ -91 cm [%]").
  // Wide keys are the union across stations, so one record's keys suffice;
  // rebuilt per /latest/ payload so the 30 s tick never scans strings.
  let _wideKeyByLabel = new Map();
  // Colocated sites: one marker with a count badge and a spider
  // (MCO.map.colocation, kit 0.21.0), created with the map in initMap.
  let coloc = null;
  let _mapReady = false;
  // Until the first full load succeeds, every refresh retries it.
  let _loaded = false;
  let _loading = false;
  let _loadNotice = null;
  // Cached static overlay FeatureCollections — fetched once, reused across
  // every setStyle() (the source is re-added but data stays in memory).
  let _tribalFC   = null;
  let _stateFC    = null;
  let _countiesFC = null;
  async function preloadOverlay(sourceId, url, save) {
    try {
      const fc = await MCO.fetchJSON(url);
      save(fc);
      // If the source still has the URL data (initial load), swap to the
      // in-memory copy so subsequent re-adds don't refetch.
      const src = map.getSource(sourceId);
      if (src) src.setData(fc);
    } catch { /* overlays are decorative — silent failure is fine */ }
  }

  // ── URL state ────────────────────────────────────────────────────────────
  // URL params take precedence over localStorage take precedence over defaults.
  // All values are validated (never trust persisted state either — another MCO
  // app, or an old version of this one, shares the origin).
  const getLower = (key) => MCO.getParamLower(key, urlParams);

  // Single-character shortcuts can misfire for speech-input users — WCAG 2.1.4
  // wants an off switch. Re-emitted on writeUrl so the preference sticks
  // across navigation, but deliberately a URL param (not localStorage): it's
  // the sharer's input preference, not part of the view.
  const kbdShortcuts = getLower('kbd') !== 'off';

  // Lowercase → canonical lookup for the two known sub-networks. (The API uses
  // mixed-case strings; URL params are lowercase.)
  const KNOWN_NETWORKS = ['HydroMet', 'AgriMet'];
  const networkByLowerName = new Map(KNOWN_NETWORKS.map(n => [n.toLowerCase(), n]));

  // Mode ids double as URL/localStorage values; MODES (below) is the whitelist.
  const MODE_IDS = ['status', 'timesince', 'health', 'power'];
  let activeMode = (() => {
    const u = getLower('mode');
    if (MODE_IDS.includes(u)) return u;
    const saved = MCO.lsGet('mco-status-mode');
    return MODE_IDS.includes(saved) ? saved : 'status';
  })();

  let activeNetworks = (() => {
    const tokens = MCO.splitTokens(urlParams.get('net'));
    if (tokens !== null) {
      return new Set(tokens.map(t => networkByLowerName.get(t)).filter(Boolean));
    }
    try {
      const saved = JSON.parse(MCO.lsGet('mco-status-networks') || 'null');
      if (Array.isArray(saved)) {
        // Re-validate persisted values exactly like URL params.
        return new Set(saved.map(t => networkByLowerName.get(String(t).toLowerCase())).filter(Boolean));
      }
    } catch {}
    return new Set();
  })();

  const _initLng    = parseFloat(urlParams.get('lng'));
  const _initLat    = parseFloat(urlParams.get('lat'));
  const _initZoom   = parseFloat(urlParams.get('zoom'));
  const _hasInitPos = Number.isFinite(_initLng) && Number.isFinite(_initLat) && Number.isFinite(_initZoom);
  // Station IDs in the API are already lowercase; normalize the URL param too.
  const _initStation = getLower('station');
  // ?station=<id>&view=power: the Power data dialog opens once that station's
  // sheet is open and the power files have loaded (maybeOpenPowerView);
  // ignored for a station with no power feed. Back/Forward set it too.
  // &range=<7d|30d|all>&chart=<voltage|current|temp> go with view=power: the
  // dialog's range and chart pick, each left out at its default (7d,
  // voltage). An unknown value is the default. &from=&to= are the chart's
  // zoom window when it is zoomed in, as UTC minutes (20261112T1700Z).
  let _pendingPowerView = _initStation && getLower('view') === 'power' ? _initStation : null;
  const powerViewParams = (params) => ({
    range: MCO.getParamLower('range', params), metric: MCO.getParamLower('chart', params),
    zoom: parseZoomParams(MCO.getParamLower('from', params), MCO.getParamLower('to', params)),
  });
  // "20261112t1700z" (lowercased by getParamLower) → ms; null if malformed.
  function parseZoomStamp(v) {
    const m = /^(\d{4})(\d{2})(\d{2})t(\d{2})(\d{2})z$/.exec(v || '');
    if (!m) return null;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    return Number.isFinite(t) ? t : null;
  }
  // Both ends or nothing: { from, to } in ms, or null.
  function parseZoomParams(a, b) {
    const from = parseZoomStamp(a), to = parseZoomStamp(b);
    return from != null && to != null && from < to ? { from, to } : null;
  }
  const zoomStamp = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-:]/g, '') + 'Z';
  let _pendingPowerPicks = powerViewParams(urlParams);

  // ── Legend category visibility (Plotly-style toggles) ────────────────────
  // Each mode has its own visible-category set. Missing URL param = all visible.
  // 'partner' (kit 1.5.0): the NDAWN stations, a row of their own in every mode.
  const ALL_STATUS_CATS = ['fresh', 'stale', 'null', 'partner'];
  const ALL_TIME_CATS   = ['0', '1', '2', '3', '4', 'null', 'partner'];
  // No 'null' in health: a station with no record IS a total outage.
  const ALL_HEALTH_CATS = [...HEALTH_CLASSES.map(c => c.key), 'partner'];
  // Power keeps a 'null': no power feed is not a power fault.
  const ALL_POWER_CATS  = [...POWER_CLASSES.map(c => c.key), 'partner'];
  function parseCatSet(urlKey, allKeys) {
    const tokens = MCO.splitTokens(urlParams.get(urlKey));
    if (tokens === null) return new Set(allKeys);
    const set = new Set(tokens.filter(k => allKeys.includes(k)));
    return set.size ? set : new Set();   // an explicit empty list = nothing visible
  }
  // One row per mode: its category universe, the live visible set, the
  // feature property the layer filter reads, and the URL param that mirrors
  // the set. Adding a mode is adding a row.
  const MODES = {
    status:    { all: ALL_STATUS_CATS, cats: parseCatSet('scat', ALL_STATUS_CATS), prop: 'staleStatus', param: 'scat', title: 'Reporting status' },
    timesince: { all: ALL_TIME_CATS,   cats: parseCatSet('tcat', ALL_TIME_CATS),   prop: 'timeBinKey',  param: 'tcat', title: 'Time since last record' },
    health:    { all: ALL_HEALTH_CATS, cats: parseCatSet('hcat', ALL_HEALTH_CATS), prop: 'healthKey',   param: 'hcat', title: 'Station health' },
    power:     { all: ALL_POWER_CATS,  cats: parseCatSet('pcat', ALL_POWER_CATS),  prop: 'powerKey',    param: 'pcat', title: 'Station power' },
  };
  function currentCats()    { return MODES[activeMode].cats; }
  function currentAllCats() { return MODES[activeMode].all; }
  function currentCatKey()  { return MODES[activeMode].prop; }

  let _selectedStation = _initStation;

  // ── Map init ─────────────────────────────────────────────────────────────
  // MapLibre 6 is an ES module that mco-map.js imports on demand, so the map
  // is created in initMap() once MCO.map.loadMapLibre() resolves (Boot, at the
  // bottom). Everything else is wired first and never waits on the map; code
  // that can run before it exists checks `map` (null until then).
  let map = null;
  let zoomFloor = null;
  function initMap(maplibregl) {
    try {
      map = new maplibregl.Map({
        container: 'map',
        style: MCO.map.cartoStyleUrl(),
        ...MCO.map.initialCamera(urlParams),
      });
    } catch (err) {
      // MapLibre 6 requires WebGL2 (GPUInitializationError otherwise).
      onMapFail(err);
      return;
    }
    MCO.map.addNavigation(map);                                     // top-left (kit 1.0.0), no compass
    MCO.map.addFitControl(map, { onBeforeFit: () => coloc && coloc.close() });
    zoomFloor = MCO.map.installZoomFloor(map);                      // snapback + resize refit
    // The legend clears the attribution (index.html #legend): publish the
    // bottom-right control box's height, re-measured whenever it wraps,
    // expands or collapses to its ⓘ.
    MCO.metrics.observe('--attrib-h', map.getContainer().querySelector('.maplibregl-ctrl-bottom-right'));
    // A basemap style that 404s or hangs used to leave 'load' unfired and the
    // app empty. The kit retries it, then falls back to a blank style (which
    // does load, so the overlays and dots still draw on style.load) with a
    // Retry notice (kit 0.8.0). styleUrl is read at retry time (theme).
    MCO.map.watchBasemap(map, { styleUrl: MCO.map.cartoStyleUrl });
    // Colocated sites (kit 0.21.0): stations whose lat/lon agree to 4
    // decimals are one marker, the best-ranked visible member (HydroMet
    // first), with a count badge; hover (or a first tap) fans the rest out
    // around it, with a 250 ms grace to reach a foot. The kit owns the
    // grouping, the spider sources and the hover / click / Esc behavior;
    // this app keeps its source, properties, paints and sheet. Hidden
    // networks are left out of the source, so hiding one turns a pair into
    // a plain dot.
    coloc = MCO.map.colocation(map, {
      source: 'stations',
      rank: (s) => netRank(s.sub_network),
      visible: isShown,
      properties: stationProps,
      anchorLayers: ['stations-hit', 'stations-layer', 'stations-badge', 'stations-badge-disc', 'stations-id-label'],
      spiderLayers: ['spider-hit', 'spider-layer', 'spider-id-label'],
      onSelect: (id) => openStation(id, { push: true, opener: map.getCanvas() }),
      onEmpty: () => closeDetail(),
    });
    wireMapEvents();
    wireMapHover();
  }
  function onMapFail(err) {
    console.error(err);
    const msg = err && err.name === 'GPUInitializationError'
      ? 'The map needs WebGL2, which this browser does not provide.'
      : 'The map library failed to load.';
    MCO.notice({ tone: 'danger', text: `${msg} Reload the page to try again.` });
    MCO.ready();
  }

  // ── Theme ────────────────────────────────────────────────────────────────
  MCO.initThemeToggle({
    button: document.getElementById('btn-theme'),
    iconSun: document.getElementById('icon-sun'),
    iconMoon: document.getElementById('icon-moon'),
    // Kit 0.10.0: dark → light → high contrast, so high contrast is reachable
    // from the page (it was ?theme= / storage only). The label names the next.
    cycle: true,
    iconContrast: document.getElementById('icon-contrast'),
  });
  // Any theme change (this toggle or anything else calling MCO.setTheme) —
  // kit 0.9.0's mco:themechange. Our layers come back on style.load
  // (wireMapEvents), every time.
  document.addEventListener('mco:themechange', () => {
    if (map) map.setStyle(MCO.map.cartoStyleUrl());
    writeUrl();
  });

  function addCustomLayers() {
    // The CARTO basemaps draw their own dashed county boundaries from z9
    // (layer 'boundary_county') — hide them so our kit-styled counties are
    // the single treatment at every zoom (HOUSE-STYLE §7).
    if (map.getLayer('boundary_county')) {
      map.setLayoutProperty('boundary_county', 'visibility', 'none');
    }

    // Topography first: themed igor hillshade, inserted beneath the basemap's
    // place labels by the kit (HOUSE-STYLE §7 layer order).
    MCO.map.addHillshade(map);

    if (!map.getSource('stations')) {
      map.addSource('stations', { type: 'geojson', data: emptyFC() });
    }
    coloc.addSources();   // the kit's spider feet + connector lines
    // Static overlay data (counties + reservations + state outline): fetched
    // once on first load, then reused across setStyle() so theme toggle
    // doesn't refetch.
    if (!map.getSource('counties')) {
      map.addSource('counties', {
        type: 'geojson',
        data: _countiesFC || 'data/mt_counties_simple.geojson',
      });
    }
    if (!map.getSource('tribal')) {
      map.addSource('tribal', {
        type: 'geojson',
        data: _tribalFC || 'data/mt_reservations_simple.geojson',
      });
    }
    if (!map.getSource('state')) {
      map.addSource('state', {
        type: 'geojson',
        data: _stateFC || 'data/mt_state_simple.geojson',
      });
    }
    if (!_countiesFC) preloadOverlay('counties', 'data/mt_counties_simple.geojson', fc => _countiesFC = fc);
    if (!_tribalFC)   preloadOverlay('tribal',   'data/mt_reservations_simple.geojson', fc => _tribalFC = fc);
    if (!_stateFC)    preloadOverlay('state',    'data/mt_state_simple.geojson',        fc => _stateFC  = fc);

    const paints = MCO.map.overlayPaints();

    // Faint county lines under everything else; tribal fill + outline below
    // all station layers so the dots always read as primary. The matching
    // tribal label layer is added last (on top).
    if (!map.getLayer('counties-line')) {
      map.addLayer({
        id: 'counties-line', type: 'line', source: 'counties',
        paint: paints.countiesLine,
      });
    }
    if (!map.getLayer('tribal-fill')) {
      map.addLayer({
        id: 'tribal-fill', type: 'fill', source: 'tribal',
        paint: paints.tribalFill,
      });
    }
    if (!map.getLayer('tribal-line')) {
      map.addLayer({
        id: 'tribal-line', type: 'line', source: 'tribal',
        paint: paints.tribalLine,
      });
    }
    // Montana state boundary — heavier line so the state shape reads as the
    // dominant frame. No fill (the basemap already provides context). Sits
    // above tribal so it's the strongest boundary, below stations so dots win.
    if (!map.getLayer('state-line')) {
      map.addLayer({
        id: 'state-line', type: 'line', source: 'state',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: paints.stateLine,
      });
    }

    // Station layers. Every station is one MCO.map.stationPaint circle
    // (kit 0.21.0: no network encoding); the fill is the mode's category.
    // Anchors only on the main source (colocation.ANCHOR_ONLY, folded into
    // the category filter by applyAllFilters); the spider source carries
    // the fanned-out feet. The *-hit layers are the invisible ≥ 22px tap
    // targets, the *-selected layers the open station's ring.
    const A = MCO.map.colocation.ANCHOR_ONLY;
    const NONE = ['==', ['get', 'station'], ''];
    const stationLayers = [
      { id: 'spider-lines-layer', type: 'line', source: coloc.spiderLinesSource,
        paint: MCO.map.colocation.spiderLinePaint() },
      { id: 'stations-hit', type: 'circle', source: 'stations', filter: A, paint: MCO.map.hitPaint() },
      { id: 'stations-layer', type: 'circle', source: 'stations', filter: A, paint: stationPaint() },
      { id: 'stations-selected', type: 'circle', source: 'stations', filter: NONE, paint: MCO.map.selectionPaint() },
      ...MCO.map.colocation.badgeLayers({ id: 'stations-badge', source: 'stations' }),
      { id: 'stations-id-label', type: 'symbol', source: 'stations', filter: A, minzoom: LABEL_MINZOOM,
        layout: stationLabelLayout(), paint: stationLabelPaint() },
      { id: 'spider-hit', type: 'circle', source: coloc.spiderSource, paint: MCO.map.hitPaint() },
      { id: 'spider-layer', type: 'circle', source: coloc.spiderSource, paint: stationPaint() },
      { id: 'spider-selected', type: 'circle', source: coloc.spiderSource, filter: NONE, paint: MCO.map.selectionPaint() },
      { id: 'spider-id-label', type: 'symbol', source: coloc.spiderSource,
        layout: stationLabelLayout(), paint: stationLabelPaint() },
    ];
    for (const l of stationLayers) if (!map.getLayer(l.id)) map.addLayer(l);

    // Reservation name labels — drawn last so they sit above station dots.
    // Minzoom keeps the map uncluttered at state-extent zoom.
    if (!map.getLayer('tribal-label')) {
      map.addLayer({
        id: 'tribal-label', type: 'symbol', source: 'tribal',
        minzoom: TRIBAL_LABEL_MINZOOM,
        layout: MCO.map.TRIBAL_LABEL_LAYOUT,
        paint: paints.tribalLabelPaint,
      });
    }

    applyAllFilters();
    refreshDotColors();
    applyLabelsVisibility();
  }

  function emptyFC() { return { type: 'FeatureCollection', features: [] }; }

  // ── Paint expression generators ──────────────────────────────────────────
  // The mode's category color, from the role registry (read now: per theme).
  // "No record" is not in the sets: it is drawn hollow (stationPaint).
  const CLEAR = 'rgba(0,0,0,0)';
  function paintColorForMode(mode) {
    const set = catSet(SET_FOR_MODE[mode]);
    if (mode === 'health') {
      // Categorical: healthKey is computed in JS at emit time (it needs the
      // element lists), so no time math in the expression.
      return ['match', ['get', 'healthKey'], ...set.flatMap(c => [c.key, c.color]), set[set.length - 1].color];
    }
    if (mode === 'power') {
      // Categorical, computed in JS (powerKey); 'null' (no power feed) falls
      // through to no fill and is drawn hollow (stationPaint).
      return ['match', ['get', 'powerKey'], ...set.flatMap(c => [c.key, c.color]), CLEAR];
    }
    if (mode === 'status') {
      return ['case',
        ['==', ['get', 'minutesSince'], null], CLEAR,
        ['<',  ['get', 'minutesSince'], FRESH_MINUTES], set[0].color,
        set[1].color,
      ];
    }
    // time-since 5-bin step
    return ['case',
      ['==', ['get', 'minutesSince'], null], CLEAR,
      ['step', ['get', 'minutesSince'],
        set[0].color,                     // < FRESH_MINUTES
        TIME_BIN_MAX[0], set[1].color,    // FRESH_MINUTES+
        TIME_BIN_MAX[1], set[2].color,    // 180+
        TIME_BIN_MAX[2], set[3].color,    // 360+
        TIME_BIN_MAX[3], set[4].color,    // 1440+
      ],
    ];
  }

  // Station markers (HOUSE-STYLE §7, kit 0.21.0): no network encoding.
  // Every station is the kit's one circle, MCO.map.stationPaint, with a
  // --dot-stroke edge and the mode's category as the fill; HydroMet and
  // AgriMet draw the same (the network is the chips and the detail text).
  // No record = no fill: a 2px --dot-stroke ring (the same edge contrast
  // every dot has, so ≥ 3:1 on both basemaps), as the legend's hollow
  // swatch shows. Health mode has no "no record": a station that never
  // reported is an outage. In Power mode the hollow ring is "No power data"
  // (no power feed, whatever the station's own reporting), so each mode
  // names its own null test.
  const noRecordFor = (mode) => mode === 'power'
    ? ['==', ['get', 'powerKey'], 'null']
    : ['==', ['get', 'minutesSince'], null];
  const hasNoRecordMode = (mode) => mode !== 'health';
  // A partner station (NDAWN) is the same hollow ring in every mode; its
  // legend row, tooltip and detail say whose it is.
  const isPartnerFeature = ['==', ['get', 'partner'], true];
  function stationPaint() {
    const hollow = hasNoRecordMode(activeMode);
    return MCO.map.stationPaint({
      fill: ['case', isPartnerFeature, CLEAR, paintColorForMode(activeMode)],
      strokeWidth: ['case', isPartnerFeature, 2, hollow ? ['case', noRecordFor(activeMode), 2, 1.2] : 1.2],
    });
  }

  function stationLabelLayout() {
    return {
      'text-field': ['get', 'station'],
      'text-font':  ['Open Sans Regular', 'Arial Unicode MS Regular'],
      'text-size':  [
        'interpolate', ['linear'], ['zoom'],
        6,  9,
        10, 11,
        14, 12,
      ],
      // Try anchor positions in order until one fits without colliding.
      'text-variable-anchor': ['left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right'],
      'text-radial-offset': 0.9,
      'text-justify': 'auto',
      'text-padding': 2,
      'text-allow-overlap': false,
      'text-ignore-placement': false,
      'text-optional': true,    // hide rather than show colliding labels
    };
  }
  function stationLabelPaint() {
    // Text over halo mirrors the theme's primary-on-deep pair (≥10:1 both
    // themes); on high-contrast the dark values apply and clear easily.
    const dark = document.documentElement.dataset.theme !== 'light';
    return {
      'text-color':      dark ? '#e8ecf0' : '#1a1a2e',
      'text-halo-color': dark ? '#161b22' : '#ffffff',
      'text-halo-width': 1.4,
      'text-halo-blur':  0.4,
    };
  }

  // Re-apply theme-derived paints in place (mode switch / repaint tick —
  // theme switches go through addCustomLayers instead, since setStyle wipes
  // every layer anyway).
  function refreshOverlayPaints() {
    const paints = MCO.map.overlayPaints();
    if (map.getLayer('counties-line')) {
      map.setPaintProperty('counties-line', 'line-color', paints.countiesLine['line-color']);
    }
    if (map.getLayer('tribal-fill')) {
      map.setPaintProperty('tribal-fill', 'fill-color',   paints.tribalFill['fill-color']);
      map.setPaintProperty('tribal-fill', 'fill-opacity', paints.tribalFill['fill-opacity']);
      map.setPaintProperty('tribal-line', 'line-color',   paints.tribalLine['line-color']);
      map.setPaintProperty('tribal-line', 'line-opacity', paints.tribalLine['line-opacity']);
    }
    if (map.getLayer('tribal-label')) {
      map.setPaintProperty('tribal-label', 'text-color',      paints.tribalLabelPaint['text-color']);
      map.setPaintProperty('tribal-label', 'text-halo-color', paints.tribalLabelPaint['text-halo-color']);
    }
    if (map.getLayer('state-line')) {
      map.setPaintProperty('state-line', 'line-color',   paints.stateLine['line-color']);
      map.setPaintProperty('state-line', 'line-opacity', paints.stateLine['line-opacity']);
    }
  }
  function refreshLabelPaint() {
    const p = stationLabelPaint();
    for (const lid of ['stations-id-label', 'spider-id-label']) {
      if (!map.getLayer(lid)) continue;
      map.setPaintProperty(lid, 'text-color',      p['text-color']);
      map.setPaintProperty(lid, 'text-halo-color', p['text-halo-color']);
    }
  }

  function refreshDotColors() {
    if (!map || !map.getLayer('stations-layer')) return;
    // Mode and theme both feed the marker paint (the category set is per
    // theme, the edge is --dot-stroke).
    const paint = stationPaint();
    for (const lid of ['stations-layer', 'spider-layer']) {
      for (const k of ['circle-color', 'circle-stroke-color', 'circle-stroke-width']) {
        map.setPaintProperty(lid, k, paint[k]);
      }
    }
    refreshLabelPaint();
    refreshOverlayPaints();
    renderLegend();
  }

  // ── Data fetch ───────────────────────────────────────────────────────────
  // MCO.fetchJSON: 60 s AbortSignal timeout; cache:'no-store' because this is
  // a polling app — a cached /latest/ defeats the whole point.
  async function loadAll() {
    if (_loading) return;
    _loading = true;
    try {
      const [st, latest] = await Promise.all([
        MCO.fetchJSON(STATIONS_URL, { cache: 'no-store' }),
        MCO.fetchJSON(LATEST_URL,   { cache: 'no-store' }),
      ]);
      stations = st.concat(PARTNERS);
      ingestLatest(latest);
      indexStations();
      // Seed element lists from the localStorage cache BEFORE the first
      // rebuild so a warm cache paints health on the first frame; the
      // network fill for missing/expired stations streams in afterwards.
      loadElements();
      buildFilterUI();
      searchBox.refresh();
      rebuildSource();
      applyAllFilters();   // re-apply now that activeNetworks is populated
      refreshStamp();
      // Deep-link from ?station=… in URL. loadAll() runs only after the
      // map's first style.load, so _mapReady is always true here. It always
      // opens the sheet (MCO.map.flyToAndOpen), replacing this entry: the
      // page's own entry is never history.back()'d off the site.
      if (_initStation && stationById.has(_initStation)) {
        goTo(_initStation, { keepCamera: _hasInitPos });
      } else {
        if (_initStation) {
          _selectedStation = null;
          MCO.showToast(`No station "${_initStation}"`);
        }
        // Push initial URL so it's clean even if the user hasn't interacted yet
        writeUrl();
      }
      // First meaningful state: stations drawn, URL state applied. Releases the
      // anti-flash snippet's mco-booting hold (kit 0.9.0; it times out at 3 s
      // regardless).
      MCO.ready();
      _loaded = true;
      if (_loadNotice) _loadNotice.close();
      // Power and cameras after the stations, never awaited: they can't
      // delay or fail them.
      loadPower();
      loadCameras();
    } catch (err) {
      console.error(err);
      // One notice while the failure lasts, so a retry every interval is not
      // announced again.
      if (!_loadNotice) {
        _loadNotice = MCO.notice({
          tone: 'danger',
          text: `Station data failed to load. Trying again every ${LATEST_REFRESH_MS / 60000} minutes.`,
          container: map.getContainer(), place: 'over',
          action: { label: 'Retry', onClick: () => { _loadNotice.close(); loadAll(); } },
          onClose: () => { _loadNotice = null; },
        });
      }
      MCO.ready();
    } finally {
      _loading = false;
    }
    // The first-visit intro, once the page has settled (kit rules: never
    // over a deep link, never once the visitor has moved focus).
    infoDialog.intro();
  }

  async function refreshLatest() {
    if (!_loaded) return loadAll();
    // Its own request and its own failure handling, alongside /latest/.
    loadPower();
    loadCameras();   // self-throttled to CAMERAS_REFRESH_MS
    try {
      const latest = await MCO.fetchJSON(LATEST_URL, { cache: 'no-store' });
      ingestLatest(latest);
      // Retry any element lists that failed earlier (no-op when all loaded).
      loadElements();
      rebuildSource();
      refreshStamp();
    } catch (err) {
      console.error(err);
      MCO.showToast(`Refresh failed: ${err.message}`);
    }
  }

  // Merge rather than replace: the Mesonet /api/latest/ endpoint drops a
  // (different) station from each call ~once per poll. Without a merge,
  // those stations would flicker to "no record" until the next poll
  // happened to include them. With a merge, a station's last-known
  // record persists; if it's truly gone silent, the timestamp just ages
  // into the very-stale bin (and Health's outage class) on its own.
  function ingestLatest(latest) {
    for (const r of latest) {
      latestById.set(r.station, r.datetime);
      latestRecordById.set(r.station, r);
    }
    // Wide keys are the union of every station's columns, so any one record
    // carries them all. Map each element label to its "<label> [unit]" key.
    if (latest.length) {
      const keys = Object.keys(latest[0]);
      const byLabel = new Map();
      for (const k of keys) {
        const i = k.lastIndexOf(' [');
        if (i > 0 && !byLabel.has(k.slice(0, i))) byLabel.set(k.slice(0, i), k);
      }
      _wideKeyByLabel = byLabel;
    }
  }

  // ── Station power (Power mode) ───────────────────────────────────────────
  // Both files with the default HTTP cache (not no-store): they change every
  // 2 hours and the CDN says max-age=300, so the 5-minute poll costs a
  // revalidation at most. Never awaited by the station load, and never
  // throws: on failure the last good data stays, the legend note says so,
  // one notice shows while Power mode is up, and the next tick retries.
  async function loadPower() {
    if (_powerLoading) return;
    _powerLoading = true;
    const openRow = _sheetFor ? powerById.get(_sheetFor) : null;
    const wasLoaded = _powerLoaded;
    try {
      const [latest, meta] = await Promise.all([
        MCO.fetchJSON(POWER_LATEST_URL,   { timeoutMs: POWER_TIMEOUT_MS }),
        MCO.fetchJSON(POWER_STATIONS_URL, { timeoutMs: POWER_TIMEOUT_MS }),
      ]);
      // An empty or malformed file is a failure, not "no station has power".
      if (!Array.isArray(latest) || !latest.length || !Array.isArray(meta) || !meta.length) {
        throw new Error('power data empty or malformed');
      }
      const ok = (r) => r && typeof r.station === 'string';
      powerById = new Map(latest.filter(ok).map((r) => [r.station, r]));
      powerMetaById = new Map(meta.filter(ok).map((r) => [r.station, r]));
      _powerLoaded = true;
      _powerFailed = false;
      if (_powerNotice) _powerNotice.close();
      if (!wasLoaded) logPowerSummary();
    } catch (err) {
      console.warn('Power data unavailable:', err.message);
      _powerFailed = true;
      showPowerNotice();
    } finally {
      _powerLoading = false;
    }
    rebuildSource();
    // Refill an open sheet only when its station's power record changed:
    // a refill every 5 minutes would drop focus from the sheet's buttons.
    if (_sheetFor) {
      const row = powerById.get(_sheetFor) || null;
      if ((openRow && openRow.timestamp) !== (row && row.timestamp)) fillSheet(_sheetFor);
    }
    maybeOpenPowerView();
  }
  // ── Cameras (Health mode) ────────────────────────────────────────────────
  // At most every CAMERAS_REFRESH_MS. Never awaited and never throws: a
  // failure keeps the last good check (or none), and the legend note says so.
  async function loadCameras() {
    const now = Date.now();
    if (cameraState.loading || (cameraState.at && now - cameraState.at < CAMERAS_REFRESH_MS)) return;
    cameraState.loading = true;
    try {
      const [manifest, list, flags] = await Promise.allSettled([
        fetch(PHOTOS_MANIFEST_URL, { signal: AbortSignal.timeout(CAMERAS_TIMEOUT_MS) }).then((r) => {
          if (!r.ok) throw new Error(`photo manifest HTTP ${r.status}`);
          return r.text();
        }),
        MCO.fetchJSON(PHOTO_STATIONS_URL, { timeoutMs: CAMERAS_TIMEOUT_MS }),
        MCO.fetchJSON(CAMERA_OUTAGES_URL, { timeoutMs: CAMERAS_TIMEOUT_MS }),
      ]);
      if (manifest.status !== 'fulfilled') throw manifest.reason;
      if (list.status !== 'fulfilled') throw list.reason;
      const last = newestPhotos(manifest.value);
      if (!Array.isArray(list.value) || !list.value.length) throw new Error('photo station list empty or malformed');
      const starts = new Map();
      for (const r of list.value) {
        if (r && typeof r['Station ID'] === 'string') starts.set(r['Station ID'], typeof r['Photo Start Date'] === 'string' ? r['Photo Start Date'] : null);
      }
      // Keep a last photo already found for a camera that is still absent.
      for (const id of starts.keys()) {
        if (!last.byStation.has(id) && cameraLast.has(id)) last.byStation.set(id, cameraLast.get(id));
      }
      cameraStart = starts;
      cameraLast = last.byStation;
      cameraState.stale = last.newest == null || now - last.newest >= CAMERA_SILENT_MS;
      if (flags.status === 'fulfilled' && Array.isArray(flags.value)) {
        const byStation = new Map();
        for (const r of flags.value) {
          if (!r || typeof r.station !== 'string') continue;
          const ranges = Array.isArray(r.ranges) ? r.ranges.filter((x) => Array.isArray(x) && typeof x[0] === 'string') : [];
          if (!byStation.has(r.station)) byStation.set(r.station, []);
          byStation.get(r.station).push({ sn: r.serial_number != null ? String(r.serial_number) : null, ranges });
        }
        cameraFlags = byStation;
        cameraState.flagsFailed = false;
      } else {
        console.warn('Camera outage flags unavailable:', flags.reason ? flags.reason.message : 'malformed');
        cameraFlags = null;
        cameraState.flagsFailed = true;
      }
      cameraState.loaded = true;
      cameraState.failed = false;
      cameraState.at = now;
      const silent = [...cameraStart.keys()].filter((id) => { const c = cameraStatus(id); return c && c.silent; });
      console.info(`Cameras: ${cameraStart.size} scheduled, ${silent.length} with no photo in 24 h`, silent,
        cameraState.stale ? '(manifest stale: not judged)' : '');
    } catch (err) {
      console.warn('Camera check unavailable:', err.message);
      cameraState.failed = true;
    } finally {
      cameraState.loading = false;
    }
    scheduleHealthRefresh();
    renderLegendNote();
    findOlderPhotos();
  }
  // The last photo of each camera with none in the 48-hour manifest: its
  // monthly manifests, newest first, back to its first photo. Never awaited
  // and never throws: until one is found the text says "in 48 hours".
  async function findOlderPhotos() {
    if (!cameraState.loaded || cameraState.stale) return;
    const into = cameraLast;
    const ids = [...cameraStart.keys()].filter((id) => cameraStart.get(id) && !into.has(id));
    await mapLimit(ids, ELEMENTS_CONCURRENCY, async (id) => {
      try {
        const first = cameraStart.get(id).slice(0, 7);
        for (let ym = MCO.todayMT().slice(0, 7); ym >= first; ym = MCO.shiftDate(`${ym}-01`, -1).slice(0, 7)) {
          const r = await fetch(PHOTOS_MONTH_URL(id, ym), { signal: AbortSignal.timeout(CAMERAS_TIMEOUT_MS) });
          if (r.status === 404) continue;
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const t = newestPhotos(await r.text()).byStation.get(id);
          if (t == null) continue;
          into.set(id, t);
          scheduleHealthRefresh();
          return;
        }
      } catch (err) {
        console.warn(`Last photo lookup for ${id} failed:`, err.message);
      }
    });
  }
  // A photo manifest, 48-hour or monthly → {byStation: Map<station, newest capture ms>,
  // newest}. Columns found by header name; a row counts only with a `jpg`
  // (the one trusted column) and a parseable `captured_utc`. Fields carry no
  // commas (kit photos/mco-photos.js, parseManifest).
  function newestPhotos(csv) {
    const lines = String(csv || '').replace(/\r/g, '').trim().split('\n');
    const header = (lines[0] || '').split(',').map((h) => h.trim());
    const iSt = header.indexOf('station'), iAt = header.indexOf('captured_utc'), iJpg = header.indexOf('jpg');
    if (iSt < 0 || iAt < 0 || iJpg < 0 || lines.length < 2) throw new Error('photo manifest empty or malformed');
    const byStation = new Map();
    let newest = null;
    for (let i = 1; i < lines.length; i++) {
      const f = lines[i].split(',');
      const st = (f[iSt] || '').trim(), jpg = (f[iJpg] || '').trim();
      const t = Date.parse((f[iAt] || '').trim());
      if (!st || !jpg || !Number.isFinite(t)) continue;
      if (!(byStation.get(st) >= t)) byStation.set(st, t);
      if (newest == null || t > newest) newest = t;
    }
    return { byStation, newest };
  }

  // One notice while the failure lasts, and only in Power mode: the other
  // modes don't use the data.
  function showPowerNotice() {
    if (activeMode !== 'power' || !_powerFailed || _powerNotice || !map) return;
    _powerNotice = MCO.notice({
      tone: 'warning',
      text: `Station power data failed to load. Trying again every ${LATEST_REFRESH_MS / 60000} minutes.`,
      container: map.getContainer(), place: 'over',
      action: { label: 'Retry', onClick: () => { _powerNotice.close(); loadPower(); } },
      onClose: () => { _powerNotice = null; },
    });
  }
  // The first load's class counts, for checking against the source files.
  function logPowerSummary() {
    const counts = {};
    const notOk = {};
    for (const id of powerById.keys()) {
      const k = powerKey(id);
      counts[k] = (counts[k] || 0) + 1;
      if (k !== 'ok') (notOk[k] = notOk[k] || []).push(id);
    }
    console.info(`Power: ${powerById.size} stations with power data`, counts, notOk);
  }

  // ── Expected element lists (Health mode) ─────────────────────────────────
  // Cache shape: { v: 3, byStation: { [id]: { t: fetchedMs, els: [[code, label, outages], …] } } }
  // — arrays, not objects, keep ~245 stations small on the github.io origin
  // this app shares with other MCO apps. `outages` is [[sn, ranges, addr], …], or
  // null when the source didn't carry the windows (see knownOutageSince).
  // Per-station timestamps so a re-instrumented station expires alone.
  function readElementsCache() {
    try {
      const raw = MCO.lsGet(ELEMENTS_CACHE_KEY);
      const obj = raw ? JSON.parse(raw) : null;
      if (!obj || obj.v !== 3 || typeof obj.byStation !== 'object') return {};
      return obj.byStation;
    } catch { return {}; }
  }
  function writeElementsCache(byStation) {
    MCO.lsSet(ELEMENTS_CACHE_KEY, JSON.stringify({ v: 3, byStation }));
  }
  const packEls = (els) => els.map((e) => [e.code, e.label,
    Array.isArray(e.outages) ? e.outages.map((d) => [d.sn, d.ranges, d.addr]) : null]);
  const unpackEls = (rows) => rows.map(([code, label, o]) => ({ code, label,
    outages: Array.isArray(o) ? o.map(([sn, ranges, addr]) => ({ sn, ranges, addr: addr ?? null })) : null }));
  // A list that carries outage windows goes stale with AirTable; one that
  // doesn't only with re-instrumentation.
  const hasOutageInfo = (els) => els.length > 0 && els.every((e) => Array.isArray(e.outages));
  const elementsTtl = (els) => hasOutageInfo(els) ? OUTAGES_TTL_MS : ELEMENTS_TTL_MS;
  function elementsExpired(id, now) {
    const t = elementsFetchedAt.get(id);
    return t == null || now - t > elementsTtl(elementsById.get(id) || []);
  }
  function setElements(stationId, els, t = Date.now()) {
    elementsById.set(stationId, els);
    elementsFetchedAt.set(stationId, t);
    elementsFailed.delete(stationId);
  }
  // Dedupe (the endpoint repeats rows), sort by the API's display order. A
  // row's `outages` ([{serial_number, sdi12_address, ranges}], bulk listing
  // only) is kept as [{sn, addr, ranges}]; without it, null (unknown). An
  // API without `sdi12_address` gives addr null: sensors read by serial.
  function normalizeElements(rows) {
    const byCode = new Map();
    for (const r of rows) {
      if (!r || typeof r.element !== 'string' || typeof r.description_short !== 'string') continue;
      if (byCode.has(r.element)) continue;
      const outages = Array.isArray(r.outages)
        ? r.outages.map((d) => ({
          sn: d && d.serial_number != null ? String(d.serial_number) : null,
          addr: d && typeof d.sdi12_address === 'string' && d.sdi12_address.trim() ? d.sdi12_address.trim() : null,
          ranges: Array.isArray(d && d.ranges) ? d.ranges.filter((x) => Array.isArray(x) && typeof x[0] === 'string') : [],
        }))
        : null;
      byCode.set(r.element, { code: r.element, label: r.description_short, order: r.sort_order ?? 0, outages });
    }
    return [...byCode.values()]
      .sort((a, b) => a.order - b.order || a.code.localeCompare(b.code))
      .map(({ code, label, outages }) => ({ code, label, outages }));
  }

  // Run `fn` over `items` with at most `limit` in flight. No library: a shared
  // cursor and Math.min(limit, n) async workers.
  async function mapLimit(items, limit, fn) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const item = items[cursor++];
        await fn(item);
      }
    });
    await Promise.all(workers);
  }

  let _elementsInFlight = false;
  let _elementsAnnounced = false;
  async function loadElements() {
    if (_elementsInFlight) return;
    const cache = readElementsCache();
    const now = Date.now();
    // 1. Seed from cache synchronously (fresh entries only).
    for (const s of stations) {
      const entry = cache[s.station];
      if (!entry || !Array.isArray(entry.els) || elementsById.has(s.station)) continue;
      const els = unpackEls(entry.els);
      if (now - (entry.t || 0) > elementsTtl(els)) continue;
      setElements(s.station, els, entry.t);
    }
    // 2. Fetch whatever is missing or expired. An expired list stays on the
    // map until its replacement lands (refreshLatest calls this every 5 min).
    const firstLoad = !_elementsAnnounced;
    let needed = stations.filter(s => !isPartner(s)).map(s => s.station).filter(id => elementsExpired(id, now));
    _elementsProgress = { done: 0, total: needed.length, loading: needed.length > 0 };
    // Only the first load shows progress: an hourly refresh is one request.
    if (!firstLoad) _elementsProgress.loading = false;
    renderLegendNote();
    if (!needed.length) return;

    _elementsInFlight = true;
    const failedBefore = elementsFailed.size;
    let sinceWrite = 0;
    try {
      // 2a. One bulk request for the whole network. Every station the bulk
      // listing knows about is filled from it (a station absent from the
      // listing carries no open deployments → empty list, not a failure).
      // Anything that isn't a bulk payload falls through to per-station.
      const bulk = await loadElementsBulk();
      if (bulk) {
        const t = Date.now();
        for (const id of needed) {
          const els = bulk.get(id) || [];
          setElements(id, els, t);
          cache[id] = { t, els: packEls(els) };
        }
        _elementsProgress.done = needed.length;
        needed = [];
        renderLegendNote();
        scheduleHealthRefresh();
      }

      // 2b. Per-station fallback (older API, or the bulk request failed).
      await mapLimit(needed, ELEMENTS_CONCURRENCY, async (id) => {
        try {
          const rows = await MCO.fetchJSON(ELEMENTS_URL(id), { timeoutMs: ELEMENTS_TIMEOUT_MS });
          const els = normalizeElements(Array.isArray(rows) ? rows : []);
          const t = Date.now();
          setElements(id, els, t);
          cache[id] = { t, els: packEls(els) };
          if (++sinceWrite >= ELEMENTS_PERSIST_EVERY) { sinceWrite = 0; writeElementsCache(cache); }
        } catch (err) {
          elementsFailed.add(id);
          console.warn(`elements/${id} failed:`, err.message);
        }
        _elementsProgress.done++;
        if (firstLoad) renderLegendNote();   // cheap text update per completion
        scheduleHealthRefresh();      // coalesced dot/count rebuild
      });
    } finally {
      _elementsInFlight = false;
      _elementsProgress.loading = false;
      writeElementsCache(cache);
      scheduleHealthRefresh();
      const failed = elementsFailed.size;
      if (failed && failed !== failedBefore) {
        MCO.showToast(`Sensor lists unavailable for ${failed} station${failed === 1 ? '' : 's'}`, 6000);
      }
      renderLegendNote();
      // Once per page: the hourly refresh would otherwise chatter.
      if (firstLoad) {
        _elementsAnnounced = true;
        const c = countHealth();
        const n = (k) => `${c[k]} station${c[k] === 1 ? '' : 's'}`;
        MCO.announce(`Sensor check complete: ${n('partial')} with new sensor outages, ${n('known')} with only known outages.`);
      }
    }
  }

  // GET /elements/?all=true → Map<station, [{code,label,outages}]>, or null when the
  // response isn't the bulk shape (older API ignores the flag and returns the
  // catalog without a `station` column) or the request fails.
  async function loadElementsBulk() {
    try {
      const rows = await MCO.fetchJSON(ELEMENTS_ALL_URL, { timeoutMs: ELEMENTS_TIMEOUT_MS });
      if (!Array.isArray(rows) || !rows.length || typeof rows[0].station !== 'string') return null;
      const byStation = new Map();
      for (const r of rows) {
        let arr = byStation.get(r.station);
        if (!arr) { arr = []; byStation.set(r.station, arr); }
        arr.push(r);
      }
      for (const [id, arr] of byStation) byStation.set(id, normalizeElements(arr));
      return byStation;
    } catch (err) {
      console.warn('elements?all=true unavailable, falling back per station:', err.message);
      return null;
    }
  }

  // Batches of element lists land many times a second while loading; rebuild
  // the source (dots, counts, SR table) at most every 500 ms, and refresh an
  // open popup so its sensor list isn't stale.
  let _healthRefreshTimer = null;
  function scheduleHealthRefresh() {
    if (_healthRefreshTimer) return;
    _healthRefreshTimer = setTimeout(() => {
      _healthRefreshTimer = null;
      rebuildSource();
      if (_sheetFor) fillSheet(_sheetFor);
    }, HEALTH_REFRESH_DEBOUNCE_MS);
  }

  // The freshness stamp (kit 0.21.0, HOUSE-STYLE §4): "Updated 9:40 PM MST",
  // with the date when it isn't today in Mountain Time, built by
  // MCO.formatUpdatedMT into the text span (the kit hides the word visually
  // at ≤ 1400px; AT still reads it). The time is the DATA's: the newest
  // record in the store. A record stamped more than 10 min ahead of this
  // clock is a logger fault, not news, so it doesn't count. No record at all
  // falls back to the fetch time.
  function refreshStamp() {
    const limit = Date.now() + 10 * 60000;
    let newest = null;
    for (const ts of latestById.values()) {
      if (Number.isFinite(ts) && ts <= limit && (newest == null || ts > newest)) newest = ts;
    }
    MCO.formatUpdatedMT(newest ?? Date.now(), { into: refreshStampEl });
  }

  // Network priority for choosing a colocated site's anchor (the kit breaks
  // ties by station id).
  const netRank = (s) => s === 'HydroMet' ? 0 : s === 'AgriMet' ? 1 : 99;

  // Metadata lookup (stations with a location only). Colocation (count,
  // anchor, index) is the kit's, regrouped on every rebuildSource() over the
  // visible networks, so disabling a network resolves a pair to a plain dot.
  function indexStations() {
    stationById.clear();
    for (const s of stations) {
      if (typeof s.latitude !== 'number' || typeof s.longitude !== 'number') continue;
      stationById.set(s.station, s);
    }
    // Initialize sub-network filter set if empty (no URL or localStorage value)
    const allNetworks = new Set(stations.map(s => s.sub_network).filter(Boolean));
    if (activeNetworks.size === 0) {
      activeNetworks = new Set(allNetworks);
    } else {
      for (const n of [...activeNetworks]) if (!allNetworks.has(n)) activeNetworks.delete(n);
      if (activeNetworks.size === 0) activeNetworks = new Set(allNetworks);
    }
  }

  // A station is on the map when its network is shown (one with no network
  // always is). The kit's colocation reads this as `visible`.
  function isShown(s) { return !s.sub_network || activeNetworks.has(s.sub_network); }
  // The shown stations: the map's, the table's and the counts' one list.
  function shownStations() { return stations.filter((s) => stationById.has(s.station) && isShown(s)); }
  // Feature properties for the stations source and the spider feet (the kit
  // adds colocationCount / colocationIndex / bucket / colocationId).
  function stationProps(s) {
    if (isPartner(s)) {
      return {
        station: s.station, name: s.name, sub_network: s.sub_network, partner: true,
        datetime: null, minutesSince: null, missingCount: 0,
        staleStatus: 'partner', timeBinKey: 'partner', healthKey: 'partner', powerKey: 'partner',
      };
    }
    const ts   = latestById.get(s.station) ?? null;
    const mins = minutesSince(ts);
    return {
      station:      s.station,
      name:         s.name,
      sub_network:  s.sub_network,
      datetime:     ts,
      minutesSince: mins,
      staleStatus:  statusBucket(mins),
      timeBinKey:   timeBinKey(mins),
      healthKey:    healthKey(s.station, mins),
      powerKey:     powerKey(s.station),
      missingCount: missingElements(s.station).length,
    };
  }

  // Re-emit the source: the kit regroups the sites over the visible
  // networks, writes the features and refreshes an open spider (its anchor
  // or membership may have just changed).
  function rebuildSource() {
    if (!map || !coloc || !map.getSource('stations')) return;
    coloc.setData(stations.filter((s) => stationById.has(s.station)));
    renderSRTable();
    refreshLegendCounts();
  }

  // Screen-reader table twin of the WebGL station layer (HOUSE-STYLE §5.2):
  // everything the dots encode, as text, rebuilt whenever the source is.
  // MCO.srTable (kit 0.8.0) owns the markup: caption with the row count, row
  // headers, the .sr-only wrapper, and a rebuild only when the content changed
  // (the 30 s repaint tick no longer replaces 245 identical rows).
  const srTwin = MCO.srTable({
    container: document.getElementById('sr-twin'),
    caption: 'Montana Mesonet stations currently shown on the map',
    rowKey: (r) => r.station,
    columns: [
      { key: 'label', label: 'Station', rowHeader: true },
      { key: 'net', label: 'Network' },
      { key: 'status', label: 'Status' },
      { key: 'when', label: 'Last report (Mountain Time)' },
      { key: 'health', label: 'Health' },
      { key: 'missing', label: 'Sensors not reporting (new)' },
      { key: 'known', label: 'Known outages (flagged)' },
      { key: 'power', label: 'Power' },
      { key: 'volt', label: 'Battery voltage' },
      { key: 'vmin', label: '24-hour minimum voltage' },
      { key: 'site', label: 'Site' },
      { key: 'county', label: 'County' },
    ],
  });
  // The id is this app's hook (verify.config.mjs render evidence).
  srTwin.element.querySelector('table').id = 'sr-station-table';
  function renderSRTable() {
    const visible = shownStations().sort((a, b) => a.name.localeCompare(b.name));
    srTwin.render(visible.map((s) => {
      if (isPartner(s)) {
        const net = s.partner.network;
        return {
          station: s.station,
          label: `${MCO.stationName(s)}, ${net} station ${s.partner.id}`,
          net: s.sub_network,
          status: `not a Mesonet station; data at ${net}`,
          when: null, health: null, missing: null, known: null,
          power: null, volt: null, vmin: null, site: null,
          county: s.county,
        };
      }
      const ts = latestById.get(s.station) ?? null;
      const mins = minutesSince(ts);
      const bucket = statusBucket(mins);
      const { emergent, known } = splitMissing(s.station);
      return {
        station: s.station,
        label: `${s.name} (${s.station})`,
        net: s.sub_network,
        status: bucket === 'null' ? 'no record' : bucket === 'fresh' ? 'reporting' : 'stale',
        when: ts == null ? 'no record' : `${MCO.formatStampMT(ts)} (${relativeStamp(ts)})`,
        health: healthClass(healthKey(s.station, mins)).short,
        missing: emergent.length ? emergent.map(e => e.label).join(', ')
          : elementsById.has(s.station) ? null
          : elementsFailed.has(s.station) ? 'sensor list unavailable' : 'sensor list loading',
        known: known.length ? known.map(knownText).join('; ') : null,
        // Power: the class and its reasons, as the sheet shows them.
        ...(() => {
          const prow = powerById.get(s.station);
          if (!prow) {
            const why = _powerLoaded ? powerClass('null').short
              : _powerFailed ? 'power data unavailable' : 'power data loading';
            return { power: why, volt: null, vmin: null };
          }
          const reasons = powerReasons(s.station);
          const v = validV(prow.batt_volt_v), m = powerMinV(prow);
          return {
            power: powerClass(powerKey(s.station)).short + (reasons.length ? ` (${reasons.join('; ')})` : ''),
            volt: v == null ? null : fmtV(v),
            vmin: m == null ? null : fmtV(m),
          };
        })(),
        // The count badge, as text: the canvas spider is pointer-only.
        site: (() => {
          const n = (coloc && coloc.info(s.station) || { count: 1 }).count;
          return n > 1 ? `${n} stations at this site` : null;
        })(),
        county: s.county,
      };
    }), { selected: _selectedStation });
  }

  // ── Health bookkeeping ───────────────────────────────────────────────────
  // Counts run over the visible-network stations (shownStations), never
  // filtered by the legend toggles.
  function countHealth() {
    const counts = { operational: 0, known: 0, partial: 0, outage: 0, total: 0, unknown: 0, noFlags: 0 };
    for (const s of shownStations()) {
      if (isPartner(s)) continue;
      const mins = minutesSince(latestById.get(s.station) ?? null);
      const key = healthKey(s.station, mins);
      counts[key]++;
      counts.total++;
      if (key === 'outage') continue;
      const els = elementsById.get(s.station);
      if (!els) counts.unknown++;
      else if (els.length && !hasOutageInfo(els)) counts.noFlags++;
    }
    return counts;
  }

  // Legend footer note, Health and Power modes. Health: progress while element lists stream
  // in, then how many fresh stations lack a list (they count as operational)
  // or lack outage flags (an API without them: every silent sensor reads as
  // new, so say so rather than imply zero known outages).
  // Not aria-live — it'd chatter; the one-time completion goes to MCO.announce.
  function renderLegendNote() {
    const el = document.getElementById('legend-note');
    if (!el) return;
    let txt = '';
    if (activeMode === 'health' && stations.length) {
      if (_elementsProgress.loading) {
        txt = `Checking sensors… ${_elementsProgress.done}/${_elementsProgress.total}`;
      } else {
        const { unknown: u, noFlags: f } = countHealth();
        txt = [
          u ? `${u} station${u === 1 ? '' : 's'} without sensor list` : '',
          f ? `Outage flags unavailable for ${f} station${f === 1 ? '' : 's'}` : '',
          cameraState.failed && !cameraState.loaded ? 'Camera check unavailable'
            : cameraState.failed ? 'Camera check refresh failed; showing the last check'
            : cameraState.stale ? 'No new photos network-wide in 24 hours; cameras not checked'
            : cameraState.flagsFailed ? 'Camera outage flags unavailable' : '',
        ].filter(Boolean).join(' · ');
      }
    }
    // Power mode: until the first load every station reads "No power
    // data", so say why; after a failed refresh the classes are the last
    // good data's.
    if (activeMode === 'power' && stations.length) {
      txt = _powerFailed ? (_powerLoaded ? 'Power data refresh failed; showing the last load' : 'Power data unavailable')
        : !_powerLoaded ? 'Loading power data…' : '';
    }
    el.textContent = txt;
    el.hidden = !txt;
  }

  // ── Sub-network filter UI (chip toggles in navbar) ───────────────────────
  function buildFilterUI() {
    const allNetworks = [...new Set(stations.map(s => s.sub_network).filter(Boolean))].sort();
    const byNet = {};
    for (const s of stations) {
      if (!s.sub_network || isPartner(s)) continue;
      byNet[s.sub_network] = (byNet[s.sub_network] || 0) + 1;
    }
    subnetFiltersEl.innerHTML = '';
    for (const net of allNetworks) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'mco-chip';
      chip.dataset.network = net;
      chip.setAttribute('aria-pressed', activeNetworks.has(net) ? 'true' : 'false');
      const lbl = document.createElement('span');
      lbl.textContent = net;
      const count = document.createElement('span');
      count.className = 'mco-chip-count';
      count.dataset.network = net;
      count.textContent = String(byNet[net] || 0);
      chip.appendChild(lbl);
      chip.appendChild(count);
      chip.addEventListener('click', () => {
        const on = chip.getAttribute('aria-pressed') !== 'true';
        chip.setAttribute('aria-pressed', on ? 'true' : 'false');
        if (on) activeNetworks.add(net);
        else    activeNetworks.delete(net);
        MCO.lsSet('mco-status-networks', JSON.stringify([...activeNetworks]));
        rebuildSource();   // re-emit source so colocation reflects visible networks
        applyAllFilters();
        writeUrl();
      });
      subnetFiltersEl.appendChild(chip);
    }
  }
  // Only the legend-category visibility filter is applied here. Sub-network
  // filtering happens at source-emit time (see rebuildSource), so hidden-network
  // features aren't even in the source — no layer filter needed.
  const catFilter = () => ['in', ['get', currentCatKey()], ['literal', [...currentCats()]]];
  // The open station's --selection-ring (kit selectionPaint): on its anchor
  // dot, or on its foot while the spider is open.
  function paintSelection() {
    if (!map) return;
    const sel = ['==', ['get', 'station'], _selectedStation || ''];
    if (map.getLayer('stations-selected')) {
      map.setFilter('stations-selected', ['all', MCO.map.colocation.ANCHOR_ONLY, catFilter(), sel]);
    }
    if (map.getLayer('spider-selected')) map.setFilter('spider-selected', ['all', catFilter(), sel]);
  }
  function applyAllFilters() {
    if (!map || !map.getLayer('stations-layer')) return;
    const catMatch = catFilter();
    const anchorOnly = ['all', MCO.map.colocation.ANCHOR_ONLY, catMatch];
    for (const lid of ['stations-hit', 'stations-layer', 'stations-id-label']) {
      if (map.getLayer(lid)) map.setFilter(lid, anchorOnly);
    }
    // The badge: stacked anchors only (the kit's filter), in a shown category.
    const badge = MCO.map.colocation.badgeFilter(catMatch);
    for (const lid of ['stations-badge', 'stations-badge-disc']) {
      if (map.getLayer(lid)) map.setFilter(lid, badge);
    }
    for (const lid of ['spider-hit', 'spider-layer', 'spider-id-label']) {
      if (map.getLayer(lid)) map.setFilter(lid, catMatch);
    }
    paintSelection();
    updateEmptyState();
  }

  // Show a small callout when current filter state hides everything, so the
  // user knows the empty map is intentional and how to recover.
  const emptyStateEl = document.getElementById('empty-state');
  function updateEmptyState() {
    if (!emptyStateEl || stations.length === 0) {
      if (emptyStateEl) emptyStateEl.hidden = true;
      return;
    }
    let msg = null;
    if (activeNetworks.size === 0) {
      msg = '<strong>No networks selected.</strong> Click HydroMet or AgriMet to show stations.';
    } else if (currentCats().size === 0) {
      msg = '<strong>All legend categories hidden.</strong> Click a legend row to show stations.';
    } else if (shownStations().length === 0) {
      msg = 'No stations match the current filters.';
    }
    if (msg) {
      emptyStateEl.innerHTML = `<div class="empty-state-card">${msg}</div>`;
      emptyStateEl.hidden = false;
    } else {
      emptyStateEl.hidden = true;
    }
  }

  // ── Search (kit combobox + flyTo + popup) ────────────────────────────────
  // MCO.initSearchBox (kit 0.8.0): the APG combobox — roles and aria-*, the
  // ranking (accent/typo-tolerant, id or name), Up/Down/Home/End/Enter/Esc,
  // and a polite result count. The app supplies the items and what a pick does.
  const SEARCH_MAX_RESULTS = 8;
  const searchBox = MCO.initSearchBox({
    input: searchInput,
    listbox: searchDropdown,
    label: 'Stations',
    limit: SEARCH_MAX_RESULTS,
    items: () => stations
      .filter((s) => stationById.has(s.station))
      .map((s) => ({
        id: s.station, label: MCO.stationName(s),
        meta: isPartner(s) ? `${s.partner.network} station ${s.partner.id}` : `${s.station} · ${s.sub_network || '—'}`,
      })),
    value: () => _selectedStation,
    onSelect: (id) => selectStation(id),
  });

  // ── Phone bar (kit 0.21.0 compact drawer) + landscape rail (1.0.0) ──────
  // data-rail="compact": on a portrait phone the bar is one row (badge ·
  // mode select · search · ☰) and ☰ opens the brand, controls and meta as a
  // right drawer; on a short landscape phone the bar is the 56px rail at the
  // right edge with the same drawer beside it. Either way, while the drawer is open the rest of
  // the page (and the rest of the bar) is inert, and Esc / the scrim / ☰
  // close it with focus back on the button that opened it. The bar's search
  // button opens the drawer on the field (the kit's search option).
  const railSearchBtn = document.getElementById('btn-rail-search');
  const rail = MCO.initNavRail({
    toggle: document.getElementById('btn-rail-menu'),
    drawer: document.getElementById('nav-drawer'),
    scrim: document.getElementById('nav-scrim'),
    search: { toggle: railSearchBtn, input: searchInput },
  });
  const inDrawer = () => rail.isRail() || rail.isDrawerMode();
  // The legend on a phone (kit 1.0.0, Kyle 2026-11-12): on compact the
  // floating legend moves into a "Legend" group at the end of the ☰ drawer,
  // and a small Legend button takes its corner on the map and opens the
  // drawer at it. Above compact it floats as before. The panel moves with
  // its collapse and row toggles.
  MCO.initLegendDrawer({ panel: document.getElementById('legend'), rail });
  // The help button is a bar tool: the kit moves it into the drawer only when
  // the bar has no room for it. It keeps a dialog opened from the open drawer
  // usable and returns focus to the button, so the drawer stays open under it.

  function selectStation(stationId) {
    // Picking from the drawer: close it and let the detail take focus; the
    // sheet hands focus back to the bar's search button when it closes.
    const opener = inDrawer() ? railSearchBtn : searchInput;
    if (rail.isOpen()) rail.close({ restoreFocus: false });
    else searchInput.blur();
    goTo(stationId, { push: true, opener });
  }

  // Search pick, ?station= deep link and Back/Forward all come through here.
  // MCO.map.flyToAndOpen (kit 0.21.0) re-enables a hidden network first,
  // opens at once if the station is already in view, and otherwise flies
  // (jumps under reduced motion) and opens once the map is idle with the
  // station in view. The old copy opened on the first `moveend`, which a
  // reduced-motion jump fires before the listener existed, so a deep link
  // zoomed and opened nothing. opts.push: a new history entry when this
  // opens a detail (writeUrl); opts.keepCamera: a deep link that names its
  // own camera, so don't zoom past it.
  function goTo(stationId, opts) {
    const s = stationById.get(stationId);
    if (!s) { MCO.showToast('Station not found'); return; }
    if (!map) return;
    if (coloc) coloc.close();
    MCO.map.flyToAndOpen(map, {
      center: [s.longitude, s.latitude],
      zoom: opts && opts.keepCamera ? map.getZoom() : SEARCH_FLY_ZOOM,
      speed: SEARCH_FLY_SPEED,
      ensureVisible: () => {
        if (!s.sub_network || activeNetworks.has(s.sub_network)) return;
        // Re-enable its sub-network so the user can see the dot.
        activeNetworks.add(s.sub_network);
        MCO.lsSet('mco-status-networks', JSON.stringify([...activeNetworks]));
        for (const chip of subnetFiltersEl.querySelectorAll('.mco-chip')) {
          if (chip.dataset.network === s.sub_network) chip.setAttribute('aria-pressed', 'true');
        }
        rebuildSource();
        applyAllFilters();
      },
      open: () => openStation(stationId, opts),
    });
  }

  // ── Station detail content ───────────────────────────────────────────────
  // Built with DOM APIs + textContent (HOUSE-STYLE §7): MCO.map.popupContent
  // (kit 0.8.0) gives the subtitle, .mco-facts list and action links (the
  // sheet's own <h2> carries the name); the network badge, category pills,
  // stamp, missing-sensor list and the other stations at the site are this
  // app's, inserted before the facts. Never setHTML of API strings.
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  // A category pill: the label in words on the category's color (index.html).
  const pill = (cls, label) => el('span', `pop-pill ${cls}`, label);
  function detailNode(stationId) {
    const s = stationById.get(stationId);
    if (!s) return document.createDocumentFragment();
    if (isPartner(s)) return partnerDetail(s);
    const ts = latestById.get(stationId) ?? null;
    const mins = minutesSince(ts);
    const status = statusBucket(mins);
    const pillLbl = status === 'fresh' ? 'fresh' : status === 'stale' ? 'stale' : 'no data';
    const elev = (typeof s.elevation === 'number') ? `${s.elevation.toFixed(0)} m` : null;
    const installed = (typeof s.date_installed === 'number') ? MCO.formatDateMT(s.date_installed) : null;
    const frag = MCO.map.popupContent({
      title: null,
      subtitle: s.station,
      facts: [['County', s.county], ['Elevation', elev], ['Installed', installed]],
      actions: [
        { label: 'Open dashboard', href: DASH_URL(stationId) },
        { label: 'Latest data', href: LATEST_FOR_URL(stationId) },
      ],
    });
    const root = frag.querySelector('.mco-popup');
    const before = root.querySelector('.mco-facts');

    // Badge + pills. Health pill only when it adds something: a "no data"
    // station is already a total outage.
    const tags = el('div', 'pop-tags');
    tags.append(el('span', 'pop-badge', s.sub_network || '—'),
      pill(status, pillLbl));
    const hKey = healthKey(stationId, mins);
    const { emergent, known } = splitMissing(stationId);
    if (!(hKey === 'outage' && status === 'null')) {
      const hLbl = hKey === 'partial' ? `${emergent.length} sensor${emergent.length === 1 ? '' : 's'} down`
        : hKey === 'known' ? `${known.length} known outage${known.length === 1 ? '' : 's'}`
        : healthClass(hKey).short;
      tags.append(pill(hKey, hLbl));
    }
    // Power pill, in every mode, for a station with a power feed.
    const pKey = powerById.has(stationId) ? powerKey(stationId) : null;
    if (pKey) tags.append(pill(`power-${pKey}`, powerClass(pKey).short));
    const stamp = el('div', 'pop-stamp');
    stamp.append(el('div', null, ts == null ? '—' : MCO.formatStampMT(ts)), el('div', null, relativeStamp(ts)));
    root.insertBefore(tags, before);
    root.insertBefore(stamp, before);

    // The sensors behind a "partial" or "known" verdict, news first. Only for
    // a fresh station: a stale station's sensor list is moot.
    if (hKey !== 'outage') {
      if (emergent.length) {
        const box = el('div', 'pop-missing');
        const ul = el('ul');
        for (const e of emergent) ul.append(el('li', null, e.label));
        box.append(el('strong', null, 'Sensors not reporting'), ul);
        root.insertBefore(box, before);
      }
      if (known.length) {
        const box = el('div', 'pop-missing pop-known');
        const ul = el('ul');
        for (const e of known) ul.append(el('li', null, knownText(e)));
        box.append(el('strong', null, 'Known outages'), ul);
        root.insertBefore(box, before);
      }
      if (!emergent.length && !known.length && !elementsById.has(stationId)) {
        root.insertBefore(el('div', 'pop-missing pop-missing-note',
          elementsFailed.has(stationId) ? 'Sensor list unavailable' : 'Checking sensors…'), before);
      }
    }

    if (pKey) root.insertBefore(powerBlock(stationId), before);

    // The other visible stations at this site (kit colocation): the keyboard
    // and touch route across a site, since the canvas spider is pointer-only.
    const sibs = coloc ? coloc.siblings(stationId) : [];
    if (sibs.length) {
      const box = el('div', 'pop-siblings');
      box.append(el('h3', null, 'Also at this site'));
      const ul = el('ul');
      for (const m of sibs) {
        const b = el('button', 'nav-btn', `${m.name} (${m.sub_network || 'station'})`);
        b.type = 'button';
        b.addEventListener('click', () => openStation(m.station, { push: false }));
        const li = el('li');
        li.append(b);
        ul.append(li);
      }
      box.append(ul);
      root.insertBefore(box, before);
    }
    return frag;
  }

  // A partner station's detail: whose it is and where its data is. The
  // Mesonet has no reports, sensors or power for it.
  function partnerDetail(s) {
    const net = s.partner.network;
    const elev = (typeof s.elevation === 'number') ? `${s.elevation.toFixed(0)} m` : null;
    const frag = MCO.map.popupContent({
      title: null,
      subtitle: `${net} station ${s.partner.id}`,
      facts: [['County', s.county], ['Elevation', elev], ['Records since', MCO.formatDateStr(s.date_installed)]],
      actions: MCO.partnerLinks(s),
    });
    const root = frag.querySelector('.mco-popup');
    const before = root.querySelector('.mco-facts');
    const tags = el('div', 'pop-tags');
    tags.append(el('span', 'pop-badge', net));
    const note = el('p', 'pop-missing pop-missing-note');
    const a = el('a', null, net);
    a.href = s.partner.homeUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    note.append('Installed and maintained by ', a, ` (${s.partner.operator}), not the Mesonet. The Mesonet has no data for it.`);
    root.insertBefore(tags, before);
    root.insertBefore(note, before);
    return frag;
  }

  // The sheet's power block (every mode; only for a station in powerById):
  // the latest power record as label/value pairs, the reasons behind the
  // class, and the Power data button. A voltage-only station shows its two
  // voltages. Missing values (null, or a sub-minValidV voltage) are "—".
  function powerBlock(stationId) {
    const row = powerById.get(stationId);
    const emc = powerTable(stationId) === 'emc';
    const num = (x, digits, unit) => (typeof x === 'number' && Number.isFinite(x)) ? `${x.toFixed(digits)} ${unit}` : '—';
    const v = validV(row.batt_volt_v), m = powerMinV(row);
    const t = powerTimeMs(row);
    const facts = [
      ['Battery now', v == null ? '—' : fmtV(v)],
      ['24-hour minimum', m == null ? '—' : fmtV(m)],
    ];
    if (emc) {
      facts.push(
        ['Charge state', row.charge_state_label || (row.charge_state ?? '—')],
        ['Load state', row.load_state_label || (row.load_state ?? '—')],
        ['Net battery current', num(row.net_battery_current_a, 2, 'A')],
        ['Battery temperature', num(row.battery_temp_c, 1, '°C')],
      );
    }
    facts.push(['Power record', t == null ? '—' : `${MCO.formatStampMT(t)} (${relativeStamp(t)})`]);

    const box = el('div', 'pop-power');
    box.append(el('h3', null, emc ? 'Power' : 'Power · voltage only'));
    const dl = el('dl');
    for (const [k, val] of facts) dl.append(el('dt', null, k), el('dd', null, String(val)));
    box.append(dl);
    // The reasons, less the "voltage only" line the heading already says.
    const reasons = powerReasons(stationId).filter((r) => !r.startsWith('Voltage only'));
    if (reasons.length) {
      const ul = el('ul');
      for (const r of reasons) ul.append(el('li', null, r));
      box.append(ul);
    }
    const btn = el('button', 'nav-btn', 'Power data');
    btn.type = 'button';
    btn.id = 'btn-power-data';
    btn.addEventListener('click', () => openPowerData(stationId, btn));
    box.append(btn);
    return box;
  }

  // ── Power data dialog ────────────────────────────────────────────────────
  // One station's power history from its Parquet file: a chart over a
  // table, a range (7 days, 30 days or All, counted back from the station's
  // newest record), a CSV of the range, and links to the file and the
  // README. The reader (vendor/parquet.min.js, scripts/vendor.sh) and ECharts
  // load on the first open; the default page load fetches neither. Each file
  // is one row group (25 KB – 2 MB), so it is fetched whole, not by range
  // requests: one read per station per page load, read again when
  // stations.json reports a newer record. The dialog is the kit's
  // initInfoModal (close buttons, backdrop, focus to the close button on
  // open and back to the opener on close); a native modal <dialog> traps
  // focus and takes Esc before the kit's Esc stack, so Esc closes it and not
  // the sheet under it.
  const ECHARTS = {
    src: 'https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js',
    integrity: 'sha384-C2iskrW/uPW46KzOjrvJIQo4YkV8lkD+QS0CrDN18IIPIpT/g2USu8bTP3nvmIAD',
  };
  const POWER_FILE_TIMEOUT_MS = 30 * 1000;
  // The table draws its range a page at a time, newest first. The first
  // page is every record in the newest POWER_TABLE_DAYS days and at least
  // POWER_PAGE_ROWS rows (200 rows is 16 days at the 2-hour cadence but 17
  // hours at a 5-minute station's). Later pages come in as the table region
  // is scrolled to within POWER_SCROLL_PX of its end, or from the button
  // under it.
  const POWER_PAGE_ROWS = 200;
  const POWER_TABLE_DAYS = 3;
  const POWER_SCROLL_PX = 240;
  const POWER_RANGES = [
    { key: '7d',  label: '7 days',  days: 7 },
    { key: '30d', label: '30 days', days: 30 },
    { key: 'all', label: 'All',     days: null },
  ];
  // qc_flags bits (the power README), in words for the table and the CSV.
  const QC_BITS = [[1, 'out of order'], [2, 'conflicting source'], [4, 'controller read failed'], [8, 'station/program mismatch']];
  function qcWords(q) {
    if (q == null) return null;
    const n = Number(q);
    if (!n) return 'none';
    const words = QC_BITS.filter(([b]) => n & b).map(([, w]) => w);
    const rest = n & ~15;
    if (rest) words.push(`other (${rest})`);
    return words.join('; ');
  }
  // The table's columns after the time: the Parquet column, its header
  // (units in it), decimals (null for text), and emc: true for the
  // controller's, left out at a voltage-only station. The CSV has the same
  // columns under their Parquet names.
  const POWER_COLS = [
    { key: 'batt_volt_v',                label: 'Battery (V)',             digits: 2 },
    { key: 'batt_volt_min_v',            label: 'Interval minimum (V)',    digits: 2 },
    { key: 'charge_state_label',         label: 'Charge state',            digits: null, emc: true },
    { key: 'load_state_label',           label: 'Load state',              digits: null, emc: true },
    { key: 'net_battery_current_a',      label: 'Net battery current (A)', digits: 2, emc: true },
    { key: 'charge_current_a',           label: 'Charge current (A)',      digits: 2, emc: true },
    { key: 'array_current_a',            label: 'Array current (A)',       digits: 2, emc: true },
    { key: 'load_current_a',             label: 'Load current (A)',        digits: 2, emc: true },
    { key: 'battery_terminal_voltage_v', label: 'Battery terminal (V)',    digits: 2, emc: true },
    { key: 'load_voltage_v',             label: 'Load voltage (V)',        digits: 2, emc: true },
    { key: 'battery_temp_c',             label: 'Battery temp. (°C)',      digits: 1, emc: true },
    { key: 'heatsink_temp_c',            label: 'Heatsink temp. (°C)',     digits: 1, emc: true },
    { key: 'ambient_temp_c',             label: 'Ambient temp. (°C)',      digits: 1, emc: true },
    { key: 'total_ah_charge',            label: 'Total charge (Ah)',       digits: 1, emc: true },
    { key: 'total_ah_load',              label: 'Total load (Ah)',         digits: 1, emc: true },
    { key: 'qc_flags',                   label: 'QC flags',                digits: null, qc: true },
  ];
  // The chart's picks. volts: voltages under minValidV (the logger's 0.0 V
  // restart value) are left off the chart, so the axis isn't dragged to 0.
  const POWER_METRICS = [
    { key: 'voltage', label: 'Battery voltage', unit: 'V', digits: 2, volts: true,
      series: [['batt_volt_v', 'Battery'], ['batt_volt_min_v', 'Interval minimum']] },
    { key: 'current', label: 'Currents', unit: 'A', digits: 2, emc: true,
      series: [['net_battery_current_a', 'Net battery'], ['charge_current_a', 'Charge'], ['array_current_a', 'Array'], ['load_current_a', 'Load']] },
    { key: 'temp', label: 'Temperatures', unit: '°C', digits: 1, emc: true,
      series: [['battery_temp_c', 'Battery'], ['heatsink_temp_c', 'Heatsink'], ['ambient_temp_c', 'Ambient']] },
  ];

  // Mountain Time on the chart axis (as mesonet-aq does): ECharts formats a
  // time axis in browser-local time or UTC only, so each timestamp is
  // shifted by the America/Denver offset and drawn with useUTC.
  const _mtOffsets = new Map();
  const _mtParts = new Intl.DateTimeFormat('en-US', {
    timeZone: MCO.TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  function mtOffset(ms) {
    const h = Math.floor(ms / 3600000);
    let off = _mtOffsets.get(h);
    if (off === undefined) {
      const p = Object.fromEntries(_mtParts.formatToParts(new Date(h * 3600000)).map((x) => [x.type, x.value]));
      off = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - h * 3600000;
      _mtOffsets.set(h, off);
    }
    return off;
  }
  // The CSV's Mountain Time column: "2026-11-17 11:00 MST".
  const _mtCsv = new Intl.DateTimeFormat('en-US', {
    timeZone: MCO.TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
  function mtCsvStamp(ms) {
    const p = Object.fromEntries(_mtCsv.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
  }
  const fmtCount = (n) => n.toLocaleString('en-US');

  // Loaders: the promise cache dedupes concurrent calls and forgets a
  // failure, so Retry refetches.
  const powerCache = MCO.promiseCache();
  const parquetLib = () => powerCache.cached('lib', () => import('./vendor/parquet.min.js'));
  function loadECharts() {
    return powerCache.cached('echarts', () => new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = ECHARTS.src;
      s.integrity = ECHARTS.integrity;
      s.crossOrigin = 'anonymous';
      s.onload = () => resolve(window.echarts);
      s.onerror = () => { s.remove(); reject(new Error('chart library failed to load')); };
      document.head.appendChild(s);
    }));
  }
  // The station's file. The URL from stations.json is used only if it is
  // under POWER_BASE, so a string from the network never becomes a fetch or
  // link target unchecked.
  function powerFileUrl(stationId) {
    const meta = powerMetaById.get(stationId);
    return meta && typeof meta.parquet === 'string' && meta.parquet.startsWith(`${POWER_BASE}/`)
      ? meta.parquet : POWER_PARQUET_URL(stationId);
  }
  // One row as the dialog uses it: t (ms), then the columns. `timestamp`
  // arrives as a Date, `record` (int64) as a BigInt (not kept: JSON and
  // arithmetic both choke on it); the rest are Numbers, strings or null.
  function normalizePowerRow(r) {
    const ts = r.timestamp;
    const o = { t: ts instanceof Date ? ts.getTime() : Date.parse(ts) };
    for (const c of POWER_COLS) {
      const v = r[c.key];
      o[c.key] = v == null ? null : typeof v === 'bigint' ? Number(v) : v;
    }
    return o;
  }
  const _powerFileKey = new Map();            // station id → its current cache key
  function readPowerFile(stationId) {
    const url = powerFileUrl(stationId);
    const meta = powerMetaById.get(stationId);
    const key = `file|${url}|${(meta && meta.last) || ''}`;
    const old = _powerFileKey.get(stationId);
    if (old && old !== key) powerCache.invalidate(old);
    _powerFileKey.set(stationId, key);
    return powerCache.cached(key, async () => {
      const pq = await parquetLib();
      const res = await fetch(url, { signal: AbortSignal.timeout(POWER_FILE_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      if (!buf.byteLength) throw new Error('empty file');
      const raw = await pq.parquetReadObjects({
        file: buf,
        compressors: { ZSTD: (input) => pq.zstdDecompress(input) },
      });
      const rows = raw.map(normalizePowerRow).filter((r) => Number.isFinite(r.t)).sort((a, b) => b.t - a.t);
      if (!rows.length) throw new Error('no records');
      if (rows.length !== raw.length) console.warn(`Power: ${raw.length - rows.length} ${stationId} records without a time left out`);
      return rows;
    });
  }

  const powerDialog = MCO.initInfoModal({ dialog: powerModal });
  const pEl = {
    title:  document.getElementById('power-modal-title'),
    sub:    document.getElementById('power-modal-sub'),
    range:  document.getElementById('power-range'),
    metric: document.getElementById('power-metric'),
    metricWrap: document.getElementById('power-metric-wrap'),
    status: document.getElementById('power-status'),
    noticeHost: document.getElementById('power-notice-host'),
    chart:  document.getElementById('power-chart'),
    note:   document.getElementById('power-chart-note'),
    count:  document.getElementById('power-count'),
    wrap:   document.getElementById('power-table-wrap'),
    more:   document.getElementById('power-more'),
    csv:    document.getElementById('power-csv'),
    parquet: document.getElementById('power-parquet-link'),
  };
  document.getElementById('power-modal-readme').href = POWER_README_URL;
  // The status line takes focus back when the failure notice's Retry
  // removes the button that had it.
  pEl.status.tabIndex = -1;
  let powerChart = null;
  // The drawn table: its rows (the range, newest first), body and count.
  let _ptable = { rows: [], body: null, drawn: 0 };

  // picks: { range, metric } from the URL (maybeOpenPowerView), each the
  // default when missing or unknown. From the button there are none: the
  // range starts at 7 days and the chart pick stays as it was last left.
  function openPowerData(stationId, openerButton, picks) {
    if (!powerById.has(stationId)) return;
    const s = stationById.get(stationId);
    const emc = powerTable(stationId) === 'emc';
    pd.station = stationId;
    pd.rows = null;
    pd.range = picks && POWER_RANGES.some((r) => r.key === picks.range) ? picks.range : POWER_RANGES[0].key;
    if (picks) pd.metric = picks.metric || POWER_METRICS[0].key;   // an unknown or controller-only pick is settled below
    pd.zoom = (picks && picks.zoom) || null;
    pEl.title.textContent = `Power data · ${s ? s.name : stationId}`;
    pEl.sub.textContent = `${stationId} · ${emc ? 'charge controller' : 'voltage only'} · Mountain Time`;
    for (const input of pEl.range.querySelectorAll('input')) input.checked = input.value === pd.range;
    // A voltage-only station has only the voltages to chart.
    const metrics = POWER_METRICS.filter((m) => emc || !m.emc);
    if (!metrics.some((m) => m.key === pd.metric)) pd.metric = 'voltage';
    pEl.metric.replaceChildren(...metrics.map((m) => {
      const o = el('option', null, m.label);
      o.value = m.key;
      return o;
    }));
    pEl.metric.value = pd.metric;
    pEl.metricWrap.hidden = metrics.length < 2;
    pEl.parquet.href = powerFileUrl(stationId);
    clearPowerView();
    // The kit returns focus to whatever had it at open: the button.
    if (openerButton && openerButton.isConnected) openerButton.focus();
    if (!powerModal.open) powerDialog.open();
    writeUrl();
    loadPowerDialog();
  }

  function clearPowerView() {
    disposePowerChart();
    closePowerNotice();
    pEl.chart.hidden = false;
    pEl.chart.setAttribute('aria-label', 'Power chart. The data is in the table that follows.');
    pEl.note.hidden = true;
    pEl.note.textContent = '';
    pEl.count.textContent = '';
    pEl.wrap.replaceChildren();
    pEl.wrap.hidden = true;
    pEl.more.hidden = true;
    pEl.csv.disabled = true;
    _ptable = { rows: [], body: null, drawn: 0 };
  }
  function closePowerNotice() {
    if (pd.notice) { pd.notice.close(); pd.notice = null; }
  }

  async function loadPowerDialog() {
    const seq = ++pd.seq;
    const id = pd.station;
    closePowerNotice();
    pEl.chart.hidden = false;
    pEl.status.textContent = 'Loading power records…';
    MCO.announce('Loading power records.');
    let rows;
    try {
      rows = await readPowerFile(id);
    } catch (err) {
      if (seq !== pd.seq || !powerModal.open) return;
      console.warn(`Power records for ${id} unavailable:`, err.message);
      pEl.status.textContent = 'The power records failed to load.';
      pEl.chart.hidden = true;
      pd.notice = MCO.notice({
        tone: 'danger', politeness: 'polite', dismissible: false,
        text: 'The power records failed to load. Check your connection and try again.',
        container: pEl.noticeHost, returnFocus: pEl.status,
        action: { label: 'Retry', onClick: () => loadPowerDialog() },
      });
      return;
    }
    if (seq !== pd.seq || !powerModal.open) return;
    pd.rows = rows;
    renderPowerView(true);
  }

  // The records in the selected range, newest first.
  function powerRangeRows() {
    const all = pd.rows || [];
    const r = POWER_RANGES.find((x) => x.key === pd.range) || POWER_RANGES[0];
    if (!r.days || !all.length) return all;
    const start = all[0].t - r.days * 86400000;
    const n = all.findIndex((x) => x.t <= start);
    return n < 0 ? all : all.slice(0, n);
  }
  const rangeLabel = () => {
    const r = POWER_RANGES.find((x) => x.key === pd.range) || POWER_RANGES[0];
    return r.days ? `Last ${r.label} of records` : 'All records';
  };

  function renderPowerView(announce) {
    const rows = powerRangeRows();
    pEl.status.textContent = rows.length
      ? `${rangeLabel()}: ${MCO.formatStampMT(rows[rows.length - 1].t)} to ${MCO.formatStampMT(rows[0].t)}.`
      : 'No power records.';
    renderPowerTable(rows);
    pEl.csv.disabled = !rows.length;
    drawPowerChart();
    if (announce) MCO.announce(`${rangeLabel()}. ${pEl.count.textContent}`);
  }

  // ── The table ──
  function powerColumns() {
    const emc = powerTable(pd.station) === 'emc';
    return POWER_COLS.filter((c) => emc || !c.emc);
  }
  function powerCell(c, r) {
    const v = r[c.key];
    if (c.qc) return qcWords(v) ?? '—';
    if (v == null) return '—';
    if (c.digits == null) return String(v);
    const n = Number(v);
    if (!Number.isFinite(n)) return '—';
    const t = n.toFixed(c.digits);
    return /^-0\.?0*$/.test(t) ? t.slice(1) : t;   // -0.004 reads 0.00, not -0.00
  }
  function renderPowerTable(rows) {
    const cols = powerColumns();
    const s = stationById.get(pd.station);
    const table = el('table');
    table.append(el('caption', null,
      `Power records, ${s ? s.name : pd.station}, ${rangeLabel().toLowerCase()}, newest first. Times are Mountain Time.`));
    const thead = el('thead');
    const hr = el('tr');
    const th0 = el('th', 'is-text', 'Time (Mountain)');
    th0.scope = 'col';
    hr.append(th0);
    for (const c of cols) {
      const th = el('th', c.digits == null ? 'is-text' : null, c.label);
      th.scope = 'col';
      hr.append(th);
    }
    thead.append(hr);
    const body = el('tbody');
    table.append(thead, body);
    pEl.wrap.replaceChildren(table);
    pEl.wrap.scrollTop = 0;
    pEl.wrap.hidden = !rows.length;
    _ptable = { rows, body, drawn: 0 };
    appendPowerRows(Math.min(rows.length, Math.max(POWER_PAGE_ROWS, powerFirstPage(rows))));
  }
  // How many of the rows (newest first) fall in the newest POWER_TABLE_DAYS days.
  function powerFirstPage(rows) {
    if (!rows.length) return 0;
    const start = rows[0].t - POWER_TABLE_DAYS * 86400000;
    const n = rows.findIndex((r) => r.t < start);
    return n < 0 ? rows.length : n;
  }
  function appendPowerRows(upTo) {
    const cols = powerColumns();
    const frag = document.createDocumentFragment();
    for (let i = _ptable.drawn; i < upTo; i++) {
      const r = _ptable.rows[i];
      const tr = el('tr');
      const th = el('th', null, MCO.formatStampMT(r.t));
      th.scope = 'row';
      tr.append(th);
      for (const c of cols) tr.append(el('td', c.digits == null ? 'is-text' : null, powerCell(c, r)));
      frag.append(tr);
    }
    _ptable.body.append(frag);
    _ptable.drawn = upTo;
    const total = _ptable.rows.length;
    pEl.count.textContent = `Showing ${fmtCount(_ptable.drawn)} of ${fmtCount(total)} records.`;
    const left = total - _ptable.drawn;
    pEl.more.hidden = left <= 0;
    pEl.more.textContent = `Show ${fmtCount(Math.min(POWER_PAGE_ROWS, left))} more`;
  }
  // More rows: focus stays on the button while there are more; when the
  // last page is in, it moves to the table region the rows went into.
  pEl.more.addEventListener('click', () => {
    if (!_ptable.body) return;
    appendPowerRows(Math.min(_ptable.rows.length, _ptable.drawn + POWER_PAGE_ROWS));
    if (pEl.more.hidden) pEl.wrap.focus();
    MCO.announce(pEl.count.textContent);
  });
  // The same page when the table region is scrolled near its end (mouse,
  // touch or the arrow keys in the focused region). Nothing is announced
  // and focus doesn't move: the count line and the button's label update.
  pEl.wrap.addEventListener('scroll', () => {
    if (!_ptable.body || _ptable.drawn >= _ptable.rows.length) return;
    if (pEl.wrap.scrollHeight - pEl.wrap.scrollTop - pEl.wrap.clientHeight > POWER_SCROLL_PX) return;
    appendPowerRows(Math.min(_ptable.rows.length, _ptable.drawn + POWER_PAGE_ROWS));
  }, { passive: true });
  pEl.range.addEventListener('change', (e) => {
    pd.zoom = null;                            // a new range or chart pick starts unzoomed
    if (!e.target.value || !pd.rows) { pd.range = e.target.value || pd.range; writeUrl(); return; }
    pd.range = e.target.value;
    writeUrl();
    renderPowerView(true);
  });
  pEl.metric.addEventListener('change', () => {
    pd.metric = pEl.metric.value;
    pd.zoom = null;
    writeUrl();
    if (pd.rows) drawPowerChart();
  });

  // ── The chart ──
  function disposePowerChart() {
    if (powerChart) { powerChart.dispose(); powerChart = null; }
  }
  async function drawPowerChart() {
    const seq = pd.seq;
    let echarts;
    try {
      echarts = await loadECharts();
    } catch (err) {
      if (seq !== pd.seq) return;
      pEl.note.hidden = false;
      pEl.note.textContent = 'The chart failed to load. The records are in the table and the CSV.';
      return;
    }
    if (seq !== pd.seq || !powerModal.open || !pd.rows) return;
    paintPowerChart(echarts);
  }
  // Drawn with pd.zoom, so a theme change keeps the zoom and a link restores
  // it; a new range or chart pick has cleared it.
  function paintPowerChart(echarts) {
    const m = POWER_METRICS.find((x) => x.key === pd.metric) || POWER_METRICS[0];
    const rows = powerRangeRows();
    const tok = MCO.chartTokens();
    const colors = MCO.palette.categorical(Math.max(2, m.series.length), MCO.getTheme());
    const meta = powerMetaById.get(pd.station);
    const cadence = ((meta && meta.interval_minutes) || 120) * 60000;
    // The axis is in Mountain-shifted ms (below), and so is the zoom window.
    const zoom = pd.zoom ? { startValue: pd.zoom.from + mtOffset(pd.zoom.from), endValue: pd.zoom.to + mtOffset(pd.zoom.to) } : {};
    let dropped = 0;
    let lo = Infinity;
    const series = m.series.map(([key, name], i) => {
      const data = [];
      let prev = null;
      for (let k = rows.length - 1; k >= 0; k--) {          // oldest first
        const r = rows[k];
        const y = r[key] == null ? null : Number(r[key]);
        if (y != null && m.volts && !(y >= POWER_RULES.minValidV)) { dropped++; continue; }
        if (prev != null && r.t - prev > cadence * 1.6) data.push([prev + cadence + mtOffset(prev), null]);  // break at a gap
        data.push([r.t + mtOffset(r.t), y]);
        if (y != null && y < lo) lo = y;
        prev = r.t;
      }
      return {
        type: 'line', name, data, color: colors[i],
        showSymbol: false, sampling: 'lttb', connectNulls: false,
        lineStyle: { width: 1.5, type: i === 1 && m.volts ? 'dotted' : 'solid' },
      };
    });
    // Voltage: the class thresholds as dashed lines, in view.
    const table = powerTable(pd.station);
    const limits = !m.volts ? [] : table === 'emc'
      ? [[POWER_RULES.emc.low, `Low under ${POWER_RULES.emc.low} V`], [POWER_RULES.emc.critical, `Critical under ${POWER_RULES.emc.critical} V`]]
      : [[POWER_RULES.battery_only.low, `Low under ${POWER_RULES.battery_only.low} V`]];
    if (limits.length) {
      series[0].markLine = {
        silent: true, symbol: 'none',
        lineStyle: { color: tok.textMuted, type: 'dashed', width: 1 },
        label: { color: tok.textSecondary, fontFamily: tok.fontUi, fontSize: 10, formatter: (p) => p.name,
          backgroundColor: tok.surface, padding: [1, 3] },   // legible over the lines
        // Low's label above its line, Critical's below, so they never overlap.
        data: limits.map(([y, name], k) => ({ yAxis: y, name, label: { position: k ? 'insideEndBottom' : 'insideEndTop' } })),
      };
    }
    const floor = limits.length ? Math.min(lo, ...limits.map(([y]) => y)) : null;

    disposePowerChart();
    powerChart = echarts.init(pEl.chart, null, { renderer: 'canvas' });
    powerChart.setOption({
      animation: !MCO.reducedMotion(),
      useUTC: true,                              // timestamps are pre-shifted to Mountain
      textStyle: { fontFamily: tok.fontUi, color: tok.text },
      grid: { left: 56, right: 16, top: 34, bottom: 56 },
      // Right-aligned, clear of the axis unit; one scrolling row when narrow.
      legend: { top: 0, right: 8, type: pEl.chart.clientWidth < 520 ? 'scroll' : 'plain',
        textStyle: { color: tok.textSecondary }, inactiveColor: tok.textMuted, pageTextStyle: { color: tok.textSecondary } },
      tooltip: {
        trigger: 'axis', backgroundColor: tok.tooltipBg, borderColor: tok.tooltipBorder,
        textStyle: { color: tok.text, fontFamily: tok.fontUi },
        valueFormatter: (y) => (y == null ? '—' : `${Number(y).toFixed(m.digits)} ${m.unit}`),
      },
      xAxis: {
        type: 'time', axisLine: { lineStyle: { color: tok.grid } },
        axisLabel: { color: tok.textSecondary, hideOverlap: true }, splitLine: { show: false },
      },
      yAxis: {
        // The unit runs along the axis, so it never meets the legend.
        type: 'value', name: m.unit, nameLocation: 'middle', nameRotate: 90, nameGap: 36,
        nameTextStyle: { color: tok.textSecondary },
        axisLabel: { color: tok.textSecondary }, splitLine: { lineStyle: { color: tok.grid } },
        scale: true,
        ...(floor != null && Number.isFinite(floor) ? { min: Math.floor(floor - 0.5) } : {}),
      },
      dataZoom: [
        { type: 'inside', ...zoom },
        { type: 'slider', height: 18, bottom: 8, borderColor: tok.grid, textStyle: { color: tok.textSecondary }, ...zoom },
      ],
      series,
    });
    powerChart.on('datazoom', onPowerZoom);
    const n = rows.length;
    pEl.chart.setAttribute('aria-label',
      `${m.label}, ${rangeLabel().toLowerCase()}, ${fmtCount(n)} records. The data is in the table that follows.`);
    pEl.note.hidden = !dropped;
    pEl.note.textContent = dropped
      ? `${fmtCount(dropped)} voltage reading${dropped === 1 ? '' : 's'} under ${POWER_RULES.minValidV} V (logger restarts) ${dropped === 1 ? 'is' : 'are'} left off the chart; the table lists ${dropped === 1 ? 'it' : 'them'} as recorded.`
      : '';
  }
  // The user's zoom (slider, wheel, pinch or drag) into pd.zoom, to the
  // minute, and from there the URL: null at the full extent. The URL write
  // waits for the gesture to settle (a drag fires this continuously, and
  // Safari caps history.replaceState calls).
  let _zoomUrlTimer = 0;
  function onPowerZoom() {
    if (!powerChart) return;
    const z = (powerChart.getOption().dataZoom || [])[0];
    if (!z) return;
    const unshift = (v) => {                   // Mountain-shifted ms → UTC ms
      const t = v - mtOffset(v - mtOffset(v));
      return Math.round(t / 60000) * 60000;
    };
    const full = z.start <= 0 && z.end >= 100;
    const from = unshift(z.startValue), to = unshift(z.endValue);
    pd.zoom = !full && Number.isFinite(from) && Number.isFinite(to) && from < to ? { from, to } : null;
    clearTimeout(_zoomUrlTimer);
    _zoomUrlTimer = setTimeout(writeUrl, 300);
  }
  document.addEventListener('mco:themechange', () => {
    if (powerChart && window.echarts && powerModal.open && pd.rows) paintPowerChart(window.echarts);
  });
  window.addEventListener('resize', () => powerChart && powerChart.resize());

  // ── CSV of the range ──
  function powerCSV(rows) {
    const cols = powerColumns();
    const q = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    // Seven significant digits: the float32 columns' noise
    // (27.979999542236328) goes, their precision stays.
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? String(+n.toPrecision(7)) : '';
    };
    const head = ['station', 'timestamp_utc', 'time_mountain'];
    for (const c of cols) head.push(c.key, ...(c.qc ? ['qc_notes'] : []));
    const lines = [head.join(',')];
    for (const r of rows) {
      const vals = [pd.station, new Date(r.t).toISOString().replace('.000Z', 'Z'), mtCsvStamp(r.t)];
      for (const c of cols) {
        const v = r[c.key];
        if (c.qc) vals.push(v == null ? '' : num(v), qcWords(v) || '');
        else if (v == null) vals.push('');
        else vals.push(c.digits == null ? v : num(v));
      }
      lines.push(vals.map(q).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
  pEl.csv.addEventListener('click', () => {
    const rows = powerRangeRows();
    if (!rows.length) return;
    const url = URL.createObjectURL(new Blob([powerCSV(rows)], { type: 'text/csv;charset=utf-8' }));
    const a = el('a');
    a.href = url;
    a.download = `${pd.station}_power_${pd.range}.csv`;
    a.hidden = true;
    powerModal.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    MCO.announce(`Downloading ${fmtCount(rows.length)} records as CSV.`);
  });

  // Closed (×, Esc, backdrop, Back): drop the chart and the records, put
  // focus on the Power data button (the kit returns it to the opener, but a
  // sheet refill may have replaced that button since), and take view=power
  // out of the URL.
  powerModal.addEventListener('close', () => {
    const id = pd.station;
    pd.seq++;                                  // a read still in flight is dropped
    clearPowerView();
    pd.station = null;
    pd.rows = null;
    pd.zoom = null;
    clearTimeout(_zoomUrlTimer);
    const btn = document.getElementById('btn-power-data');
    if (btn && _sheetFor === id && document.activeElement !== btn) btn.focus();
    writeUrl();
  });

  // ?view=power (on load, or Back/Forward): open the dialog once the named
  // station's sheet is open and the power files are in. A station with no
  // power feed drops it.
  function maybeOpenPowerView() {
    const id = _pendingPowerView;
    if (!id || _sheetFor !== id || !_powerLoaded) return;
    _pendingPowerView = null;
    if (!powerById.has(id)) { writeUrl(); return; }
    const picks = _pendingPowerPicks;
    if (!powerModal.open) { openPowerData(id, document.getElementById('btn-power-data'), picks); return; }
    // Already open on this station (Back/Forward): take the entry's picks.
    if (pd.station !== id) return;
    const range = POWER_RANGES.some((r) => r.key === picks.range) ? picks.range : POWER_RANGES[0].key;
    const metric = [...pEl.metric.options].some((o) => o.value === picks.metric) ? picks.metric : POWER_METRICS[0].key;
    const same = (a, b) => (!a && !b) || (!!a && !!b && a.from === b.from && a.to === b.to);
    if (range === pd.range && metric === pd.metric && same(picks.zoom, pd.zoom)) return;
    pd.range = range;
    pd.metric = metric;
    pd.zoom = picks.zoom;
    for (const input of pEl.range.querySelectorAll('input')) input.checked = input.value === range;
    pEl.metric.value = metric;
    if (pd.rows) renderPowerView(true);
  }

  // ── Station detail: MCO.initSheet at every width ────────────────────────
  // End-docked above compact; on compact (kit 1.0.0) one full-height panel
  // under the bar, which stays live. Stations never open an anchored popup.
  const sheetEl    = document.getElementById('station-sheet');
  const sheetTitle = document.getElementById('station-sheet-title');
  const sheetBody  = sheetEl.querySelector('.mco-sheet-body');
  let _sheetFor = null;                       // station shown in the sheet, or null
  MCO.metrics.observe('--chrome-h', document.getElementById('navbar'));
  const sheet = MCO.initSheet({
    sheet: sheetEl,
    fallbackFocus: document.getElementById('main'),
    onState: (state) => {
      // Closed by the user (×, Esc, Back): clear the selection.
      if (state === 'closed' && _sheetFor) {
        _sheetFor = null;
        _selectedStation = null;
        paintSelection();
        renderSRTable();
        MCO.announce('Station closed.');
        afterDetailClosed();
      }
    },
  });
  function fillSheet(stationId) {
    sheetTitle.textContent = MCO.stationName(stationById.get(stationId));
    sheetBody.replaceChildren(detailNode(stationId));
  }

  // opts.push: open as drill-down — a new history entry when no station was
  // open (HOUSE-STYLE §4), so Back closes it. Switching stations, deep links
  // and history navigation replace. opts.opener: where focus returns on close.
  function openStation(stationId, opts) {
    const s = stationById.get(stationId);
    if (!s) return;
    const push = !!(opts && opts.push) && !_selectedStation;
    _selectedStation = stationId;
    _sheetFor = stationId;
    fillSheet(stationId);
    sheet.open({ opener: opts && opts.opener });
    paintSelection();
    renderSRTable();
    announcePopup(stationId);
    writeUrl({ push });
    if (_pendingPowerView && _pendingPowerView !== stationId) _pendingPowerView = null;
    maybeOpenPowerView();
  }

  // ── Map event wiring (called from initMap) ───────────────────────────────
  function wireMapEvents() {
    // Every style.load — the first one, each theme switch, a watchBasemap
    // retry or its blank fallback — wipes our sources and layers: re-add them
    // and repopulate the stations source. The first one also starts the data
    // fetch, once layers exist, so rebuildSource never lands before its
    // source (and so a dead basemap can't strand the data: 'load' never fires
    // for a style that failed).
    map.on('style.load', () => {
      addCustomLayers();
      rebuildSource();
      if (_mapReady) return;
      _mapReady = true;
      zoomFloor.refresh();
      loadAll();
    });

    // Reflect every pan/zoom in the URL so the view is sharable. (The kit's
    // colocation keeps an open spider's feet at a constant pixel offset.)
    map.on('moveend', () => writeUrl());
  }

  // ── URL writes ──────────────────────────────────────────────────────────
  // Lists are space-joined; URLSearchParams encodes spaces as '+', giving
  // tidy URLs like net=agrimet. Enum-string values are lowercase. Defaults are
  // elided (kit §4): both-networks-on emits no net param at all.
  // replaceUrlState for view adjustments; pushUrlState (kit 0.8.0) only for
  // the first step into a station detail, marked so a close can step back
  // over it instead of leaving a dead entry.
  function writeUrl(opts) {
    const params = {};
    if (activeMode !== 'status') params.mode = activeMode;
    if (activeNetworks.size !== KNOWN_NETWORKS.length) {
      params.net = [...activeNetworks].map(n => n.toLowerCase()).join(' ');
    }
    for (const m of Object.values(MODES)) {
      if (m.cats.size !== m.all.length) params[m.param] = [...m.cats].join(' ');
    }
    if (labelsOn) params.labels = 'on';
    if (legendCtl && legendCtl.isCollapsed()) params.legend = 'collapsed';
    // Clean URL (kit 0.8.0): the theme only when it differs from what a fresh
    // visit would get (the OS preference), the camera only when it isn't the
    // default Montana fit.
    const theme = MCO.getTheme();
    if (theme !== MCO.osTheme()) params.theme = theme;
    if (map) Object.assign(params, MCO.map.cameraParamsIfDefault(map));
    else {
      // Map not created yet: keep the camera the URL arrived with.
      for (const k of ['lng', 'lat', 'zoom']) if (urlParams.has(k)) params[k] = urlParams.get(k);
    }
    if (_selectedStation) params.station = _selectedStation;
    // Only while the Power data dialog is open, for the station under it.
    // Its range, chart pick and zoom ride along, each only when not the default.
    if (_selectedStation && powerModal.open && pd.station === _selectedStation) {
      params.view = 'power';
      if (pd.range !== POWER_RANGES[0].key) params.range = pd.range;
      if (pd.metric !== POWER_METRICS[0].key) params.chart = pd.metric;
      if (pd.zoom) { params.from = zoomStamp(pd.zoom.from); params.to = zoomStamp(pd.zoom.to); }
    }
    if (!kbdShortcuts) params.kbd = 'off';   // preserve the a11y opt-out across navigation
    if (opts && opts.push) MCO.pushUrlState(params, { state: { mcoDetail: _selectedStation } });
    else MCO.replaceUrlState(params);
  }

  // Close the station sheet from the app (an empty-map click, Back).
  // opts.fromHistory: Back/Forward already moved the URL; just re-sync it.
  function closeDetail(opts) {
    if (!_sheetFor && !_selectedStation) return;
    if (_sheetFor) { _sheetFor = null; sheet.close({ restoreFocus: false }); }
    if (_selectedStation) {
      _selectedStation = null;
      paintSelection();
      renderSRTable();
      if (opts && opts.fromHistory) MCO.announce('Station closed.');
      afterDetailClosed(opts);
    }
  }
  // A detail the user just closed: if its entry was pushed, step back over
  // it (the popstate below re-syncs the URL); otherwise rewrite this one.
  function afterDetailClosed(opts) {
    if (!(opts && opts.fromHistory) && history.state && history.state.mcoDetail) history.back();
    else writeUrl();
  }
  // Back / Forward across a drill-down entry: open or close the detail to
  // match, then re-sync the rest of the URL to the live view (the camera may
  // have moved since that entry was written). Hash-only changes (the skip
  // link's #main) are left alone.
  // view=power follows the URL too: an entry without it closes the Power
  // data dialog, and one with it reopens the dialog once its station's
  // sheet is open (view is only ever written by replace, never pushed).
  MCO.onUrlState((params, hash) => {
    if (!stations.length) return;
    const st = MCO.getParamLower('station', params);
    const wantPower = !!st && MCO.getParamLower('view', params) === 'power';
    if (powerModal.open && (!wantPower || st !== pd.station)) powerDialog.close();
    _pendingPowerView = wantPower ? st : null;
    _pendingPowerPicks = powerViewParams(params);
    if (st === _selectedStation) { maybeOpenPowerView(); if (!hash) writeUrl(); return; }
    if (!st) closeDetail({ fromHistory: true });
    else if (stationById.has(st)) goTo(st);
  });

  // ── Hover tooltip ────────────────────────────────────────────────────────
  // (The colocated sites' hover fan-out is the kit's colocation.)
  // The tooltip is MCO.map.initCursorTooltip (kit 0.8.0): the query, cursor,
  // edge-flipped positioning, textContent fill and mouseout cleanup. The first
  // value line (relative time) is the accent value; the stamp and health
  // lines below it are styled down in index.html.
  function tooltipFor(f) {
    const stationId = f.properties.station;
    const s = stationById.get(stationId);
    if (!s) return null;
    if (isPartner(s)) {
      return { name: MCO.stationName(s), sub: `${s.partner.network} station ${s.partner.id}`, line: ['Not a Mesonet station', `Data at ${s.partner.network}`] };
    }
    const ts = latestById.get(stationId) ?? null;
    const fresh = healthKey(stationId, minutesSince(ts)) !== 'outage';
    const { emergent, known } = fresh ? splitMissing(stationId) : { emergent: [], known: [] };
    const lines = ts == null ? ['no record'] : [relativeStamp(ts), MCO.formatStampMT(ts)];
    if (emergent.length) lines.push(`${emergent.length} sensor${emergent.length === 1 ? '' : 's'} not reporting`);
    if (known.length) lines.push(`${known.length} known outage${known.length === 1 ? '' : 's'}`);
    // Power mode only: the class and the voltages behind it.
    if (activeMode === 'power') lines.push(powerSummary(stationId));
    const n = f.properties.colocationCount;
    if (n > 1) lines.push(`${n} stations at this site`);
    return { name: s.name, sub: s.station, line: lines };
  }

  // Layers queried in order; the kit skips any not yet added, and the
  // map-level handlers survive setStyle (theme switch).
  const HOVER_LAYERS = [
    'stations-layer', 'stations-badge', 'stations-id-label',
    'spider-layer', 'spider-id-label',
  ];
  function wireMapHover() {
    MCO.map.initCursorTooltip(map, {
      layers: HOVER_LAYERS,
      element: document.getElementById('tooltip'),
      render: tooltipFor,
    });
  }

  // Global keyboard shortcut: / focuses search. Esc is the kit's (its
  // escStack unwinds one layer per press: the dialog, the drawer, the
  // sheet, then the spider) and stays live regardless of ?kbd=off.
  window.addEventListener('keydown', (e) => {
    if (!kbdShortcuts) return;
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const t = e.target;
      const inField =
        t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      if (inField) return;
      e.preventDefault();
      if (inDrawer()) { rail.open(searchInput, { opener: railSearchBtn }); return; }
      searchInput.focus();
      searchInput.select();
    }
  });
  // Esc in the field: the kit closes the list, then clears the text (and
  // stops the key there). Once it lets Esc through, the drawer (if the field
  // is in one) takes it and returns focus; in the desktop bar, leave the field.
  searchInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || rail.isOpen()) return;
    searchInput.blur();
  });

  // ── Mode toggle ──────────────────────────────────────────────────────────
  // Single entry point for mode changes.
  function setMode(mode) {
    if (!MODES[mode] || mode === activeMode) return;
    activeMode = mode;
    MCO.lsSet('mco-status-mode', activeMode);
    modeControl.set(activeMode);
    railModeSelect.value = activeMode;
    refreshDotColors();
    applyAllFilters();  // category filter belongs to the active mode
    // The power-failure notice belongs to Power mode only.
    if (activeMode === 'power') showPowerNotice();
    else if (_powerNotice) _powerNotice.close();
    writeUrl();
  }
  // Mode buttons above 1400px, a <select> at or below it (the bar's shed
  // rung; index.html). The kit mirrors one into the other and moves focus
  // across when a breakpoint flip hides the focused one.
  const modeControl = MCO.initSegmentedFallback({
    group: document.getElementById('mode-seg'),
    select: document.getElementById('mode-select'),
    mq: '(max-width: 1400px)',
    onChange: (v) => setMode(v),
  });
  modeControl.set(activeMode);
  // The phone bar's hot control: the same choice (index.html #rail-mode-select).
  const railModeSelect = document.getElementById('rail-mode-select');
  railModeSelect.value = activeMode;
  railModeSelect.addEventListener('change', () => setMode(railModeSelect.value));

  // ── Labels toggle ────────────────────────────────────────────────────────
  let labelsOn = (() => {
    const u = getLower('labels');
    if (u === 'on' || u === 'off') return u === 'on';
    return MCO.lsGet('mco-status-labels') === 'on';
  })();
  const labelsBtn = document.getElementById('btn-labels');
  labelsBtn.setAttribute('aria-pressed', labelsOn ? 'true' : 'false');
  function applyLabelsVisibility() {
    if (!map) return;
    const vis = labelsOn ? 'visible' : 'none';
    for (const lid of ['stations-id-label', 'spider-id-label']) {
      if (map.getLayer(lid)) map.setLayoutProperty(lid, 'visibility', vis);
    }
  }
  labelsBtn.addEventListener('click', () => {
    labelsOn = !labelsOn;
    labelsBtn.setAttribute('aria-pressed', labelsOn ? 'true' : 'false');
    MCO.lsSet('mco-status-labels', labelsOn ? 'on' : 'off');
    applyLabelsVisibility();
    writeUrl();
  });

  // ── Legend collapse/expand (kit collapsible + animated body) ────────────
  // URL ?legend= wins; then localStorage — including values written by the
  // pre-kit version of this app ('collapsed'/'expanded' rather than '1'/'0').
  const legendToggleBtn = document.getElementById('legend-toggle-btn');
  const legendBodyEl    = document.getElementById('legend-body');
  const startCollapsed = (() => {
    const u = getLower('legend');
    if (u === 'open' || u === 'collapsed') return u === 'collapsed';
    const saved = MCO.lsGet('mco-status-legend');
    if (saved === 'collapsed' || saved === '1') return true;
    if (saved === 'expanded'  || saved === '0') return false;
    return false;
  })();
  let legendCtl = null;
  legendCtl = MCO.initCollapsible({
    toggle: legendToggleBtn,
    body: legendBodyEl,
    storageKey: 'mco-status-legend',
    startCollapsed,
    onChange: (collapsed) => {
      // Swapped label: the button names the ACTION it will perform (§5.7).
      legendToggleBtn.setAttribute('aria-label', collapsed ? 'Expand legend' : 'Collapse legend');
      if (legendCtl) writeUrl();   // skip the init call (map camera not settled)
    },
  });

  // ── Legend (Plotly-style toggles) ────────────────────────────────────────
  // Click toggles a category; double-click (or Shift+Enter) isolates it, and
  // isolating the isolated one shows everything again — MCO.initLegendToggles
  // (kit 0.8.0), which also announces each change. Rows are .mco-legend-row:
  // "off" dims the swatch and strikes the label, never the row's opacity
  // (that was a 2.7:1 label, WCAG 1.4.3). Rows are rebuilt per mode, so the
  // toggles are re-initialized with them.
  let legendToggles = null;

  function renderLegend() {
    if (legendToggles) legendToggles.dispose();
    legendRowsEl.innerHTML = '';
    // Every row gets a live count + share (refreshLegendCounts); the counts
    // ignore the toggles, so a hidden category still reports its number.
    // Rows, colors and labels are the mode's registry set; "No record" (drawn
    // hollow) follows it in the modes that have one.
    const rows = catSet(SET_FOR_MODE[activeMode]);
    if (hasNoRecordMode(activeMode)) {
      rows.push({ key: 'null', color: null, label: activeMode === 'power' ? powerClass('null').label : 'No record' });
    }
    // The partner stations' row: hollow, like No record, and counted apart.
    const nets = [...new Set(PARTNERS.map((p) => p.partner.network))].join(', ');
    rows.push({ key: 'partner', color: null, label: `${nets} (data at ${nets})` });
    legendTitleEl.textContent = MODES[activeMode].title;
    const rowEls = rows.map((r) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'mco-legend-row';
      row.dataset.key = r.key;
      // The swatch is the marker's shape: a circle in the category color,
      // and No record the hollow ring stationPaint draws.
      const sw = document.createElement('span');
      sw.className = 'mco-legend-swatch';
      if (r.key === 'null' || r.key === 'partner') {
        sw.dataset.shape = 'hollow';
        sw.style.setProperty('--swatch', cssVar('--dot-stroke', 'currentColor'));
      } else {
        sw.dataset.shape = 'circle';
        sw.style.setProperty('--swatch', r.color);
      }
      sw.setAttribute('aria-hidden', 'true');
      const lb = document.createElement('span');
      lb.className = 'mco-legend-label';
      lb.textContent = r.label;
      // Live count + share of the visible-network stations, filled by
      // refreshLegendCounts() (also on every rebuildSource tick).
      const n = document.createElement('span');
      n.className = 'mco-legend-count';
      const pct = document.createElement('span');
      pct.className = 'legend-pct';
      row.append(sw, lb, n, pct);
      legendRowsEl.appendChild(row);
      return row;
    });
    legendToggles = MCO.initLegendToggles({
      rows: rowEls,
      visible: currentCats(),
      noun: 'categories',
      onChange: (visible) => {
        MODES[activeMode].cats = visible;
        applyAllFilters();
        writeUrl();
      },
    });
    const hint = document.createElement('div');
    hint.className = 'legend-hint';
    hint.textContent = 'Click to toggle · Double-click to isolate';
    legendRowsEl.appendChild(hint);
    // Health mode only: sensor-list load progress / stations without a list.
    const note = document.createElement('div');
    note.className = 'legend-note';
    note.id = 'legend-note';
    note.hidden = true;
    legendRowsEl.appendChild(note);
    refreshLegendCounts();
  }

  // Per-category counts for the active mode over the visible-network stations
  // (shownStations), NOT filtered by the legend toggles — hiding a
  // category must not zero its count.
  function legendCounts() {
    const prop = currentCatKey();
    const counts = {};
    let total = 0;
    for (const s of shownStations()) {
      if (isPartner(s)) { counts.partner = (counts.partner || 0) + 1; continue; }
      const mins = minutesSince(latestById.get(s.station) ?? null);
      const key = prop === 'staleStatus' ? statusBucket(mins)
        : prop === 'timeBinKey' ? timeBinKey(mins)
        : prop === 'powerKey' ? powerKey(s.station)
        : healthKey(s.station, mins);
      counts[key] = (counts[key] || 0) + 1;
      total++;
    }
    return { counts, total };
  }
  function refreshLegendCounts() {
    if (!stations.length) return;   // before data: rows show labels only
    const { counts, total } = legendCounts();
    for (const row of legendRowsEl.querySelectorAll('.mco-legend-row')) {
      const n = counts[row.dataset.key] || 0;
      row.querySelector('.mco-legend-count').textContent = String(n);
      // A share of the Mesonet's stations: the partner row has none.
      row.querySelector('.legend-pct').textContent = total && row.dataset.key !== 'partner' ? `(${Math.round((n / total) * 100)}%)` : '';
    }
    renderLegendNote();
  }

  // ── Periodic ticks ───────────────────────────────────────────────────────
  setInterval(rebuildSource, REPAINT_TICK_MS);   // recompute minutesSince locally
  setInterval(refreshLatest, LATEST_REFRESH_MS); // re-poll the API

  // ── Boot ─────────────────────────────────────────────────────────────────
  // The map's 'load' event drives the data fetch — see wireMapEvents() above.
  renderLegend();
  MCO.map.loadMapLibre().then(initMap, onMapFail);
})();
