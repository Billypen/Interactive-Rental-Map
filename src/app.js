/* ============================================================
   落脚上海 · 租房通勤地图 — prototype application (vanilla JS + Leaflet)
   Everything runs in the browser. Photos are kept as original blobs in IndexedDB.
   ============================================================ */
(function () {
  'use strict';

  const DATA = window.SH_MAP_DATA;
  const { META, RENTALS, ROUTE_TABLE, NETWORK, SUBWAYS, SEED_SPECS, LINE_COLORS, BUNDLED_RECORD, BUNDLED_PHOTOS, ISOCHRONES } = DATA;
  const BUNDLED_RECORD_LIST = (Array.isArray(DATA.BUNDLED_RECORDS) && DATA.BUNDLED_RECORDS.length) ? DATA.BUNDLED_RECORDS : [BUNDLED_RECORD];
  const BUNDLED_RECORD_IDS = new Set(BUNDLED_RECORD_LIST.map((r) => r.id));
  const isBundledUser = (c) => BUNDLED_RECORD_IDS.has(c.id);
  const ISO_BANDS = (ISOCHRONES && Array.isArray(ISOCHRONES.bands)) ? ISOCHRONES.bands : [];
  const ISO_BAND_IDS = ISO_BANDS.map((b) => b.id);
  const ISO_LEVEL_BANDS = new Map(ISO_BANDS.filter((b) => b.hi != null).map((b) => [b.hi, b.id]));
  const isoLayerLabel = (band) => band.hi == null ? '60+' : '≤' + band.hi;
  const ISO_DEFAULT_OFF_HI = [15, 25, 35, 40, 50, 55];
  const ISO_DEFAULT_OFF = new Set(ISO_BANDS.filter((b) => ISO_DEFAULT_OFF_HI.includes(b.hi)).map((b) => b.id));
  const APP_ID = 'luojiao-shanghai';
  const DB_NAME = 'luojiao-shanghai-v1';
  const STORE_STATE = 'kv';
  const STORE_PHOTOS = 'photos';

  const TARGET = { lat: Number(META.target.lat), lng: Number(META.target.lon), station: META.target.station };
  const TARGET_LL = [TARGET.lat, TARGET.lng];
  const FOCUS_NAME = '南京东路地铁口';
  const FOCUS_APPROX = '黄浦区 · 南京东路附近';
  // The "大白饭" aside is a joke conversion. This is DeepSeek's published off-peak,
  // cache-hit input price for deepseek-flash: ¥0.02 per million tokens = ¥2e-8 per token.
  const RICE_TOKEN_PRICE = 0.02 / 1000000;
  const RICE_PRICE_LABEL = 'deepseek-v4.1-flash 谷时·缓存命中输入 ¥0.02/百万 tokens';
  const RICE_PRICE_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';
  const REF_DOT_BASE_RADIUS = 2.55;
  const WORKDAYS = Number(META.workdaysPerMonth || 22);
  const TRIPS = Number(META.tripsPerMonth || WORKDAYS * 2);
  const SH_BOUNDS = L.latLngBounds([30.62, 120.80], [31.95, 122.18]);
  const TILE_URL = 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';

  // --- Commute model constants (mirrors .scratch/route_model.py) --------------
  const WALK_SPEED_M_PER_MIN = 75; // ≈4.5 km/h
  const ROAD_FACTOR = 1.25;
  const ACCESS_MIN = 4;  // enter station + wait
  const EXIT_MIN = 1;    // exit the station onto the street

  const RATING_TONES = {
    high: { color: '#117a62', label: '优先看' },
    good: { color: '#2c7899', label: '值得看' },
    mid: { color: '#c48822', label: '可备选' },
    low: { color: '#c15b49', label: '待观察' },
    none: { color: '#7c8780', label: '待评级' },
  };
  // Continuous RGB heat scales: blue = cheaper, cyan → yellow → orange → red = more expensive.
  const PRICE_COLORS = ['#2f7dc0', '#69b8d6', '#f2d36b', '#ed9855', '#d5463e'];
  // Breakpoints are the five tick values on the reference map (all six quantile bins).
  // Prices below/above the range clamp to the end colours rather than wrapping.
  const PRICE_STOPS = [59.1, 81.7, 101.3, 123.7, 159.9];
  const PRICE_TICKS = ['<59.1', '81.7', '101.3', '123.7', '159.9+'];
  // Candidate dots use a continuous total-monthly-rent scale, so every listing (including
  // the one without a known area) gets a comparable colour. Values outside clamp.
  const CAND_RENT_STOPS = [4000, 5500, 7500, 10000, 15000];
  const hexRgb = (hex) => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  const PRICE_RGB = PRICE_COLORS.map(hexRgb);
  const rgbCss = (rgb) => 'rgb(' + rgb.map(Math.round).join(', ') + ')';
  function rgbAt(v, stops, palette) {
    v = Number(v);
    if (v <= stops[0]) return palette[0];
    if (v >= stops[stops.length - 1]) return palette[palette.length - 1];
    let i = 0;
    while (i < stops.length - 2 && v >= stops[i + 1]) i++;
    const t = (v - stops[i]) / (stops[i + 1] - stops[i]);
    return palette[i].map((c, k) => c + (palette[i + 1][k] - c) * t);
  }
  function priceColor(v) {
    const n = Number(v);
    return Number.isFinite(n) ? rgbCss(rgbAt(n, PRICE_STOPS, PRICE_RGB)) : '#8d9992';
  }
  function inkForRgb(rgb) {
    const lin = rgb.map((c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
    const lum = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    return (1.05 / (lum + 0.05)) >= ((lum + 0.05) / 0.061) ? '#fffdf7' : '#14231b';
  }
  function candidateRentTone(rent) {
    const rgb = rgbAt(Number(rent) || 0, CAND_RENT_STOPS, PRICE_RGB);
    return { color: rgbCss(rgb), ink: inkForRgb(rgb) };
  }
  const COMMUTE_COLORS = ['#2aa384', '#75b980', '#e5cb65', '#e69a5d', '#da7058'];
  const LIGHT_INK_LINES = new Set(['2号线', '3号线', '7号线', '9号线', '10号线', '15号线', '16号线', '17号线', '18号线']);
  // A couple of stations sit very close to other shortlisted pins; nudge their name tags clear.
  const HUB_POSITION_OVERRIDES = { '徐家汇': { dx: 56, dy: 19 } };
  const HUB_NUDGE = { '交通大学': { dx: 20, dy: 0 }, '徐家汇': { dx: 8, dy: 0 } };
  // These eight hubs get the larger coloured-dot station style. All stations are hoverable;
  // station cards are no longer shown permanently at overview zoom.
  const HUB_STATIONS_TO_LABEL = new Set(['四川北路', '世纪大道', '静安寺', '交通大学', '上海科技馆', '世纪公园', '五角场', '徐家汇']);

  // --- Tiny DOM & formatting helpers -----------------------------------------
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const icon = (name, cls) => '<svg class="ic' + (cls ? ' ' + cls : '') + '" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const nowIso = () => new Date().toISOString();
  const uid = (prefix) => {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return prefix + '-' + window.crypto.randomUUID();
    return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9);
  };
  const fmtInt = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
  const fmtOne = (n) => (Number(n) || 0).toFixed(1);
  const fmtArea = (n) => { const v = Number(n); return Number.isInteger(v) ? String(v) : v.toFixed(1); };
  const fmtMoney = (n) => { const v = Number(n); if (!Number.isFinite(v)) return '—'; return Number.isInteger(v) ? fmtInt(v) : String(Math.round(v * 100) / 100); };
  const fmtRentShort = (n) => (Number(n) / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  const fmtMinutes = (n) => { const v = Math.round(Number(n) * 10) / 10; return Number.isInteger(v) ? String(v) : v.toFixed(1); };
  const fmtBytes = (n) => { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; };
  const median = (arr) => { const a = arr.filter(Number.isFinite).slice().sort((x, y) => x - y); if (!a.length) return null; const m = Math.floor(a.length / 2); return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
  const debounce = (fn, ms) => { let t = null; return function () { const args = arguments, ctx = this; clearTimeout(t); t = setTimeout(() => fn.apply(ctx, args), ms); }; };
  const lineColor = (line) => LINE_COLORS[line] || '#8d9992';
  const lineInk = (line) => LIGHT_INK_LINES.has(line) ? '#17231e' : '#fffdf6';
  const lineShort = (line) => String(line || '').replace(/号线$/, '');
  const lineBadge = (line, extra) => '<span class="line-badge ' + (extra || '') + '" style="--line:' + lineColor(line) + ';--line-ink:' + lineInk(line) + '">' + esc(lineShort(line)) + '</span>';
  const STATION_LINES = new Map();
  SUBWAYS.forEach((s) => {
    const raw = String(s.line == null ? '' : s.line).trim();
    const m = raw.match(/^地铁(\d+)号线/);
    const family = m ? m[1] + '号线' : raw;
    if (!LINE_COLORS[family] || !s.name) return;
    if (!STATION_LINES.has(s.name)) STATION_LINES.set(s.name, []);
    if (!STATION_LINES.get(s.name).includes(family)) STATION_LINES.get(s.name).push(family);
  });
  const ratingTone = (rating) => {
    if (rating == null || rating === '' || !Number.isFinite(Number(rating))) return RATING_TONES.none;
    const r = Number(rating);
    if (r >= 4.5) return RATING_TONES.high;
    if (r >= 4) return RATING_TONES.good;
    if (r >= 3.5) return RATING_TONES.mid;
    return RATING_TONES.low;
  };
  const guessKind = (name) => /公寓|酒店|公馆/.test(String(name || '')) ? '公寓' : '小区';
  const unitPriceOf = (c) => c.area > 0 ? c.rent / c.area : null;
  const toastIcon = (type) => icon(type === 'error' || type === 'warn' ? 'info' : 'check');

  // --- Haversine & offline commute estimator ---------------------------------
  const havMeters = (lat1, lng1, lat2, lng2) => {
    const R = 6371000, toRad = Math.PI / 180;
    const p1 = lat1 * toRad, p2 = lat2 * toRad, dp = (lat2 - lat1) * toRad, dl = (lng2 - lng1) * toRad;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };
  const STATIONS = Object.keys(ROUTE_TABLE).map((name) => ({ name, lat: ROUTE_TABLE[name].c[0], lng: ROUTE_TABLE[name].c[1], route: ROUTE_TABLE[name] }));

  function findPreferredStation(preferredStation) {
    const name = String(preferredStation == null ? '' : preferredStation).trim().replace(/站$/, '');
    if (!name) return null;
    return STATIONS.find((s) => s.name === name) || null;
  }

  function estimateCommute(lat, lng, preferredStation) {
    lat = Number(lat); lng = Number(lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const directM = havMeters(lat, lng, TARGET.lat, TARGET.lng);
    const walkRaw = directM * ROAD_FACTOR / WALK_SPEED_M_PER_MIN + 1;
    const walkResult = () => ({
      mode: 'walk', minutes: Math.max(1, Math.ceil(walkRaw)),
      fare: 0, monthlyCommute: 0, station: null, line: null, stops: 0, transfers: 0,
      walkMeters: Math.round(directM), legs: [],
    });
    const preferred = findPreferredStation(preferredStation);
    // Door-to-door estimate = best of walking directly, or walking to a metro station
    // (any station; a stated preferred station restricts the station choice to that one).
    // This is the same continuous surface used by the commute-time isochrone layer.
    let bestRaw = walkRaw, bestStation = null, bestDist = directM, bestPref = false;
    if (preferred && preferred.name !== TARGET.station) {
      const d = havMeters(lat, lng, preferred.lat, preferred.lng);
      const raw = d * ROAD_FACTOR / WALK_SPEED_M_PER_MIN + ACCESS_MIN + preferred.route.ride + EXIT_MIN;
      if (raw < bestRaw) { bestRaw = raw; bestStation = preferred; bestDist = d; bestPref = true; }
    } else if (!preferred) {
      for (let i = 0; i < STATIONS.length; i++) {
        const s = STATIONS[i];
        const d = havMeters(lat, lng, s.lat, s.lng);
        const raw = d * ROAD_FACTOR / WALK_SPEED_M_PER_MIN + ACCESS_MIN + s.route.ride + EXIT_MIN;
        if (raw < bestRaw - 1e-9) { bestRaw = raw; bestStation = s; bestDist = d; }
      }
    }
    if (!bestStation) return walkResult();
    const r = bestStation.route;
    const minutes = Math.max(1, Math.ceil(bestRaw));
    const legs = (r.legs || []).map((leg) => ({ line: leg.line, stations: leg.stations.slice() }));
    return {
      mode: 'transit', minutes, fare: r.fare, monthlyCommute: r.fare * TRIPS,
      station: bestStation.name, line: legs[0] ? legs[0].line : null, stops: r.stops, transfers: r.transfers,
      walkMeters: Math.round(bestDist), legs, preferredStation: bestPref,
    };
  }

  const commuteCache = new Map();
  function computeCommuteForCandidate(c) {
    const base = estimateCommute(c.lat, c.lon, c.stationPreference || null);
    if (!base) return null;
    const ov = c.commuteOverride;
    if (ov && (ov.minutes != null || ov.fare != null)) {
      const m = ov.minutes != null && Number.isFinite(Number(ov.minutes)) ? Math.max(1, Math.round(Number(ov.minutes))) : base.minutes;
      const f = ov.fare != null && Number.isFinite(Number(ov.fare)) ? Math.max(0, Number(ov.fare)) : base.fare;
      return Object.assign({}, base, { minutes: m, fare: f, monthlyCommute: Math.round(f * TRIPS * 100) / 100, overridden: true });
    }
    return Object.assign({}, base, { overridden: false });
  }
  function commuteFor(c) {
    const sig = [c.lat, c.lon, c.stationPreference || '', c.commuteOverride && c.commuteOverride.minutes, c.commuteOverride && c.commuteOverride.fare].join('|');
    const hit = commuteCache.get(c.id);
    if (hit && hit.sig === sig) return hit.value;
    const val = computeCommuteForCandidate(c);
    commuteCache.set(c.id, { sig, value: val });
    return val;
  }

  function makeCandidateFromRental(index, spec) {
    spec = spec || {};
    const x = RENTALS[index];
    if (!x) throw new Error('Unknown rental index ' + index);
    const ts = spec.createdAt || nowIso();
    return {
      id: spec.id || ('seed-' + index), code: String(spec.code || ''),
      sourceId: spec.sourceId != null ? spec.sourceId : (x[10] != null ? x[10] : index), origin: 'reference',
      name: x[3], lat: Number(x[0]), lon: Number(x[1]), kind: guessKind(x[3]),
      rent: Number(x[7]), area: Number(x[8]), district: x[4], address: x[5],
      rentMode: x[9], sourceType: x[6], sourceLabel: '参考站公开数据',
      rating: spec.rating == null ? null : Number(spec.rating), notes: spec.notes || '',
      photos: [], commuteOverride: null, stationPreference: null, createdAt: ts, updatedAt: ts,
    };
  }
  function makeSeedState() {
    return { version: 2, nextCode: SEED_SPECS.length + 1, candidates: SEED_SPECS.map((s) => makeCandidateFromRental(s.index, { code: s.code, rating: s.rating, sourceId: s.sourceId })), installedBundles: [] };
  }

  // --- IndexedDB -------------------------------------------------------------
  let db = null;
  let storageOK = true;
  let state = { version: 2, nextCode: 1, candidates: [], installedBundles: [] };
  let migratedLegacyState = false;
  const photoBlobs = new Map();
  const photoURLCache = new Map();
  const refEstimateCache = new Array(RENTALS.length);
  let notesSaveTimer = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) { reject(new Error('IndexedDB unavailable')); return; }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(STORE_STATE)) d.createObjectStore(STORE_STATE, { keyPath: 'key' });
        if (!d.objectStoreNames.contains(STORE_PHOTOS)) d.createObjectStore(STORE_PHOTOS, { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('无法打开本地数据库'));
      req.onblocked = () => reject(new Error('本地数据库被其他页面占用'));
    });
  }
  function dbGet(store, key) {
    return new Promise((resolve, reject) => {
      if (!db) { resolve(null); return; }
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('读取失败'));
    });
  }
  function dbPut(store, value) {
    return new Promise((resolve, reject) => {
      if (!db) { reject(new Error('本地存储不可用')); return; }
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('写入失败'));
      tx.onabort = () => reject(tx.error || new Error('写入被中止'));
    });
  }
  function dbDelete(store, key) {
    return new Promise((resolve, reject) => {
      if (!db) { resolve(); return; }
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('删除失败'));
      tx.onabort = () => reject(tx.error || new Error('删除被中止'));
    });
  }
  function dbClear(store) {
    return new Promise((resolve, reject) => {
      if (!db) { resolve(); return; }
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('清空失败'));
      tx.onabort = () => reject(tx.error || new Error('清空被中止'));
    });
  }
  function snapshotState() {
    return JSON.parse(JSON.stringify({ version: 2, nextCode: state.nextCode, candidates: state.candidates, installedBundles: state.installedBundles || [] }));
  }
  async function saveState() {
    if (!db) return false;
    try { await dbPut(STORE_STATE, { key: 'state', value: snapshotState() }); return true; }
    catch (err) { console.warn('save state failed', err); showStorageWarning('本地保存失败：修改可能只在本次打开有效，请用「备份 → 导出备份」留存数据。'); return false; }
  }
  function showStorageWarning(msg) { const el = $('#storageWarning'); if (el) { el.textContent = msg; el.hidden = false; } }
  function flagStorageUnavailable() {
    storageOK = false; db = null;
    showStorageWarning('当前浏览器禁用了本地存储：修改只在本次打开有效。可用右上角「备份」导出 JSON。');
  }
  function photoURL(id) {
    if (photoURLCache.has(id)) return photoURLCache.get(id);
    const blob = photoBlobs.get(id);
    if (!blob) return '';
    const url = URL.createObjectURL(blob);
    photoURLCache.set(id, url);
    return url;
  }
  function revokeAllPhotoURLs() { photoURLCache.forEach((url) => { try { URL.revokeObjectURL(url); } catch (_) {} }); photoURLCache.clear(); }

  async function initData() {
    try {
      db = await openDB();
      const rec = await dbGet(STORE_STATE, 'state');
      if (rec && rec.value && Array.isArray(rec.value.candidates)) state = normalizeLoadedState(rec.value);
      else state = makeSeedState();
      // Adds the bundled test listings once (also migrates v0.1 state), and puts
      // their JPGs into IndexedDB without changing a single byte.
      await ensureBundledSeeds();
      await cleanupOrphanPhotos();
      if (migratedLegacyState) { migratedLegacyState = false; await saveState(); }
      // Load every archived original blob into memory (not analysed, only for display).
      await loadPhotoBlobs();
    } catch (err) {
      console.warn('Local persistence unavailable, using memory only.', err);
      flagStorageUnavailable();
      if (!state.candidates.length) state = makeSeedState();
      try { await ensureBundledSeeds(); } catch (_) {}
    }
  }
  function normalizeLoadedState(value) {
    // Older builds installed the bundled test listings under these id / bundle prefixes;
    // drop them and their photos so the sanitized test records replace them cleanly.
    const isLegacyBundled = (c) => c && typeof c.id === 'string' && /^(user-|wechat-)/.test(c.id);
    const rawCandidates = Array.isArray(value.candidates) ? value.candidates : [];
    const droppedLegacy = rawCandidates.some(isLegacyBundled);
    if (droppedLegacy) migratedLegacyState = true;
    const candidates = rawCandidates.filter((c) => c && typeof c === 'object' && !isLegacyBundled(c)).map((c) => ({
      id: String(c.id || uid('cand')), code: String(c.code || ''), sourceId: c.sourceId == null ? null : Number(c.sourceId), origin: c.origin === 'manual' ? 'manual' : 'reference',
      name: String(c.name || '未命名候选'), lat: Number(c.lat), lon: Number(c.lon), kind: c.kind === '公寓' ? '公寓' : '小区',
      rent: Number(c.rent) || 0, area: c.area == null ? null : Number(c.area), district: String(c.district || ''), address: String(c.address || ''),
      rentMode: ['整租', '按间'].includes(c.rentMode) ? c.rentMode : (c.rentMode || '未注明'), sourceType: c.sourceType || null, sourceLabel: c.sourceLabel || (c.origin === 'manual' ? '手动添加' : '参考站公开数据'),
      rating: c.rating == null || c.rating === '' ? null : Number(c.rating), notes: typeof c.notes === 'string' ? c.notes : '',
      photos: Array.isArray(c.photos) ? c.photos.filter((p) => p && p.id).map((p) => ({ id: String(p.id), name: String(p.name || '现场照片'), type: String(p.type || 'image/jpeg'), size: Number(p.size) || 0, addedAt: p.addedAt || nowIso(), sha256: p.sha256 || null })) : [],
      commuteOverride: c.commuteOverride && typeof c.commuteOverride === 'object' ? { minutes: c.commuteOverride.minutes == null ? null : Number(c.commuteOverride.minutes), fare: c.commuteOverride.fare == null ? null : Number(c.commuteOverride.fare) } : null,
      stationPreference: c.stationPreference ? String(c.stationPreference) : null,
      createdAt: c.createdAt || nowIso(), updatedAt: c.updatedAt || c.createdAt || nowIso(),
    }));
    state = { version: 2, nextCode: droppedLegacy ? 1 : Math.max(Number(value.nextCode) || 1, nextCodeFromCandidates(candidates)), candidates, installedBundles: Array.isArray(value.installedBundles) ? value.installedBundles.map(String).filter((b) => !b.startsWith('wechat-')) : [] };
    // ensure codes are not empty
    let n = 1;
    candidates.forEach((c) => { if (!c.code) c.code = String(n).padStart(2, '0'); n = Math.max(n, parseInt(c.code, 10) || 0); });
    state.nextCode = Math.max(state.nextCode, n + 1);
    return state;
  }
  function nextCodeFromCandidates(cs) { return cs.reduce((m, c) => Math.max(m, parseInt(c.code, 10) || 0), 0) + 1; }
  async function loadPhotoBlobs() {
    if (!db) return; // memory-only fallback: handlePhotoFiles / ensureBundledSeeds already filled photoBlobs
    let changed = false;
    for (const c of state.candidates) {
      const keep = [];
      for (const p of (c.photos || [])) {
        let rec = null;
        try { rec = await dbGet(STORE_PHOTOS, p.id); } catch (_) {}
        if (rec && rec.blob) { photoBlobs.set(p.id, rec.blob); keep.push(p); }
        else changed = true;
      }
      if (keep.length !== (c.photos || []).length) c.photos = keep;
    }
    if (changed) await saveState();
  }
  function dbKeys(store) {
    return new Promise((resolve, reject) => {
      if (!db) { resolve([]); return; }
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error || new Error('读取失败'));
    });
  }
  async function cleanupOrphanPhotos() {
    if (!db) return;
    const keep = new Set();
    for (const c of state.candidates) for (const p of (c.photos || [])) keep.add(p.id);
    let keys = [];
    try { keys = await dbKeys(STORE_PHOTOS); } catch (_) { return; }
    for (const key of keys) {
      if (keep.has(key)) continue;
      try { await dbDelete(STORE_PHOTOS, key); } catch (_) {}
      photoBlobs.delete(key);
    }
  }

  function decodeBundledPhoto(photoId) {
    const packed = BUNDLED_PHOTOS[photoId];
    if (!packed || typeof packed.b64 !== 'string') return null;
    const bin = atob(packed.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: packed.mime || 'application/octet-stream' });
  }

  function makeBundledCandidate(r) {
    return {
      id: r.id, code: nextCode(), sourceId: null, origin: 'manual',
      name: r.name, lat: Number(r.lat), lon: Number(r.lon), kind: r.kind, rent: Number(r.rent), area: r.area,
      district: r.district, address: r.address, rentMode: r.rentMode, sourceType: null, sourceLabel: r.sourceLabel,
      rating: r.rating == null ? null : Number(r.rating), notes: r.notes || '',
      photos: r.photos.map((p) => Object.assign({}, p)),
      commuteOverride: null, stationPreference: r.stationPreference || null,
      createdAt: r.createdAt, updatedAt: r.updatedAt,
    };
  }

  // Idempotent, one-time installation of the real listings supplied by the user. Existing
  // v0.1 state has no installedBundles field, so new listings are added without losing edits.
  async function ensureBundledSeeds() {
    if (!Array.isArray(state.installedBundles)) state.installedBundles = [];
    let changed = false;
    for (const r of BUNDLED_RECORD_LIST) {
      if (!state.installedBundles.includes(r.bundleId)) {
        if (!state.candidates.some((c) => c.id === r.id)) state.candidates.push(makeBundledCandidate(r));
        state.installedBundles.push(r.bundleId);
        changed = true;
      }
      const c = state.candidates.find((x) => x.id === r.id);
      if (c) {
        for (const p of (c.photos || [])) {
          if (!BUNDLED_PHOTOS[p.id] || photoBlobs.has(p.id)) continue;
          let have = null;
          try { have = await dbGet(STORE_PHOTOS, p.id); } catch (_) {}
          if (have && have.blob) { photoBlobs.set(p.id, have.blob); continue; }
          const blob = decodeBundledPhoto(p.id);
          if (!blob) continue;
          photoBlobs.set(p.id, blob);
          if (db) {
            try { await dbPut(STORE_PHOTOS, { id: p.id, candidateId: c.id, originalName: p.name, type: p.type, size: p.size, addedAt: p.addedAt, sha256: p.sha256 || null, blob }); }
            catch (err) { console.warn('bundled photo persist failed', err); showStorageWarning('内置房源照片写入本地存储失败：本次可查看，请用「备份 → 导出备份」保存原图。'); }
          }
        }
      }
    }
    if (changed) await saveState();
  }

  // --- App state & UI preferences --------------------------------------------
  let ui = {
    selected: null,
    filters: { search: '', type: 'all', maxRent: null, minRating: 0, photoOnly: false },
    sort: 'default',
    layers: { refs: true, metro: true, iso: true },
    isoBands: new Set(ISO_BAND_IDS.filter((id) => !ISO_DEFAULT_OFF.has(id))),
    refColor: 'price',
    legendOpen: false,
    pinSize: 100,
    refSize: 100,
    privacy: false,
  };
  let rentBound = 20000;
  let modalMode = null;
  let editingId = null;
  let draftPick = null;
  let draftPickMarker = null;
  let mapCtxPoint = null;
  let lastFocusedBeforeModal = null;
  let map = null;
  let refRenderer = null;
  let refLayer = null;
  let refMarkers = [];
  let metroGroup = null;
  let hubGroup = null;
  let isoGroup = null;
  const isoBandLayers = new Map();
  const isoLineLayers = new Map();
  let candidateLayer = null;
  let routeLayer = null;
  let refHighlightLayer = null;
  let targetMarker = null;
  const stationMarkers = new Map();
  let pinnedRouteStationNames = [];
  let stationHoverName = null;
  let stationHoverFrame = null;

  function getCandidate(id) { return state.candidates.find((c) => c.id === id) || null; }
  function selectedCandidate() { return ui.selected && ui.selected.type === 'candidate' ? getCandidate(ui.selected.id) : null; }
  function nextCode() { const code = String(state.nextCode || 1).padStart(2, '0'); state.nextCode = (Number(state.nextCode) || 1) + 1; return code; }

  // ============================================================
  // Leaflet map
  // ============================================================
  function buildMap() {
    map = L.map('map', {
      center: [31.235, 121.485], zoom: 12, minZoom: 10, maxZoom: 18, zoomSnap: 0.25, zoomDelta: 0.5,
      zoomControl: false, attributionControl: true, maxBounds: SH_BOUNDS.pad(0.08), maxBoundsViscosity: 0.8,
      worldCopyJump: false, keyboard: true,
    });
    map.attributionControl.setPrefix('');
    L.tileLayer(TILE_URL, { subdomains: '1234', minZoom: 10, maxZoom: 18, attribution: '底图 © 高德地图', crossOrigin: false }).addTo(map);

    map.createPane('isoPane');    map.getPane('isoPane').style.zIndex = '340';    map.getPane('isoPane').style.pointerEvents = 'none';
    map.createPane('metroPane');  map.getPane('metroPane').style.zIndex = '360';  map.getPane('metroPane').style.pointerEvents = 'none';
    map.createPane('refPane');    map.getPane('refPane').style.zIndex = '410';    map.getPane('refPane').style.pointerEvents = 'auto';
    map.createPane('routePane');  map.getPane('routePane').style.zIndex = '450';  map.getPane('routePane').style.pointerEvents = 'none';
    map.createPane('stationPane');map.getPane('stationPane').style.zIndex = '590';

    L.control.zoom({ position: 'bottomright' }).addTo(map);

    targetMarker = L.marker(TARGET_LL, { icon: makeTargetIcon(), pane: 'markerPane', interactive: true, keyboard: true, title: '南京东路地铁口', zIndexOffset: 2000 }).addTo(map);
    targetMarker.on('click', () => {
      const el = targetMarker.getElement();
      if (el) el.classList.toggle('target-pinned');
    });
    map.on('move zoom resize', updateTargetLabelSide);
    map.on('contextmenu', handleMapContextMenu);
    map.on('click movestart zoomstart', closeMapContextMenu);

    buildIsoLegend();
    buildIsochrones();
    buildMetroNetwork();
    buildRentalDots();

    routeLayer = L.layerGroup().addTo(map);
    refHighlightLayer = L.layerGroup().addTo(map);
    candidateLayer = L.layerGroup().addTo(map);

    syncLayerVisibility();
    fitInitialView();
    updateTargetLabelSide();
  }

  function makeTargetIcon() {
    const html = '<div class="target-wrap"><span class="target-pulse"></span><span class="target-pulse two"></span><span class="target-core">地铁</span>' +
      '<div class="target-label"><strong>南京东路地铁口 <i>2/10号线</i></strong><small>' + icon('train') +
      '南京东路站 <b>·</b> 南京东路河南中路口</small></div></div>';
    return L.divIcon({ className: 'target-marker', html, iconSize: [0, 0], iconAnchor: [0, 0] });
  }

  // Keep the focal card on the side with room, especially when the details drawer covers the
  // right part of the map and the target is the right end of the active route.
  function updateTargetLabelSide() {
    if (!map || !targetMarker) return;
    const el = targetMarker.getElement();
    if (!el) return;
    const label = el.querySelector('.target-label');
    const point = map.latLngToContainerPoint(TARGET_LL);
    const mapW = map.getSize().x;
    const drawerOpen = !$('#drawer').hidden && window.innerWidth >= 1024;
    const rightLimit = mapW - (drawerOpen ? 404 + 28 : 10);
    const labelW = label ? label.offsetWidth : 200;
    const rightSpace = rightLimit - (point.x + 36);
    const leftSpace = point.x - 36 - 8;
    el.classList.toggle('target-label-left', rightSpace < labelW && leftSpace > rightSpace);
  }

  // Privacy veil for screen sharing: clicking the eye replaces the exact destination with ***
  // everywhere it is shown (sidebar card, map target + hover card, isochrone label, drawer).
  // Calculations, saved candidates, coordinates on the map and the route itself are unchanged.
  function applyPrivacyMode() {
    const on = !!ui.privacy;
    document.body.classList.toggle('privacy-on', on);
    $('.focus-card h2').innerHTML = on ? '***' : '南京东路地铁口 <span class="floor">2/10号线</span>';
    $('.focus-address').innerHTML = on ? FOCUS_APPROX : '黄浦区南京东路河南中路口 <span>·</span> 南京东路站';
    $('.focus-precision').textContent = on ? '隐私模式 · 已隐藏' : '点位为地铁口近似位置';
    $('.focus-metro').innerHTML = on
      ? '<span class="focus-private-note">' + icon('eye-off') + ' 具体位置与地址已隐藏</span>'
      : '<span class="line-chip" style="--line:#82c341;--line-ink:#152615">2</span><span class="line-chip" style="--line:#a98ad6;--line-ink:#211735">10</span><span>南京东路站 <b>出入口</b></span>';
    $('#focusPrivacyValue').textContent = on ? '***' : '南京东路地铁口';
    const btn = $('#focusPrivacyToggle');
    btn.setAttribute('aria-pressed', String(on));
    btn.setAttribute('aria-label', on ? '显示完整通勤目的地' : '隐藏通勤目的地，仅保留大致位置');
    btn.title = on ? '点击恢复完整目的地' : '点击隐藏具体目的地（隐私模式）';
    const use = btn.querySelector('use'); if (use) use.setAttribute('href', on ? '#i-eye-off' : '#i-eye');
    $('#isoLegendText').textContent = on ? '到*** · 累计等时圈（分钟）' : '到地铁口 · 累计等时圈（分钟）';
    $('#isoLegend').setAttribute('aria-label', on ? '通勤等时圈图例（目的地已隐藏，离线估算）' : '到南京东路地铁口的累计通勤等时圈图例（离线估算）');
    $('#legendTargetFloor').textContent = on ? '***' : '地铁口';
    if (targetMarker && targetMarker.getElement()) {
      const el = targetMarker.getElement();
      const core = el.querySelector('.target-core'); if (core) core.textContent = on ? '***' : '地铁';
      const label = el.querySelector('.target-label');
      if (label) label.innerHTML = on
        ? '<strong>***</strong><small>' + icon('pin') + FOCUS_APPROX + '</small>'
        : '<strong>南京东路地铁口 <i>2/10号线</i></strong><small>' + icon('train') + '南京东路站 <b>·</b> 南京东路河南中路口</small>';
      el.title = on ? '通勤目的地已隐藏为 ***' : FOCUS_NAME;
      updateTargetLabelSide();
    }
  }

  // Cumulative commute-time layers in 5-minute steps: ≤5, ≤10, … ≤60, then 60+. The data holds
  // 13 disjoint 5-minute rings (paint masks) plus contour lines at 5…60. Each ring is painted
  // with the colour of the shortest selected threshold that still covers it, so hiding a
  // threshold makes its ring fall through to the next longer active layer instead of leaving a
  // hole; contour lines appear only for the selected thresholds. The master pill toggles all.
  function buildIsoLegend() {
    const host = $('#isoKeys');
    if (!host) return;
    host.innerHTML = ISO_BANDS.map((band) => {
      const label = isoLayerLabel(band);
      const tip = band.hi == null
        ? '点击显示或隐藏 60+ 底色层'
        : '点击显示或隐藏 ' + label + ' 分钟层；隐藏后该范围由下一档覆盖';
      return '<button type="button" class="iso-key" data-iso-band="' + esc(band.id) + '" aria-pressed="true" title="' + esc(tip) + '">' +
        '<i style="--sw:' + esc(band.color) + '"></i>' + esc(label) + '</button>';
    }).join('');
    syncIsoBandLayers();
  }

  function buildIsochrones() {
    isoGroup = L.layerGroup();
    isoBandLayers.clear();
    isoLineLayers.clear();
    if (!ISO_BANDS.length) return;
    ISO_BANDS.forEach((band) => {
      const layer = L.geoJSON(band.geometry, {
        pane: 'isoPane', interactive: false,
        style: () => ({ stroke: false, fillColor: band.color, fillOpacity: 0.40, fillRule: 'evenodd' }),
      });
      isoBandLayers.set(band.id, layer);
      isoGroup.addLayer(layer);
    });
    (ISOCHRONES.lines || []).forEach((line) => {
      const latlngs = line.coords.map(([lon, lat]) => [lat, lon]);
      const pl = L.polyline(latlngs, {
        pane: 'isoPane', interactive: false, color: '#fffdf7', weight: line.level === 5 ? 1.5 : 1.2,
        opacity: line.level === 5 ? 0.94 : 0.84, lineCap: 'round', lineJoin: 'round',
      });
      if (!isoLineLayers.has(line.level)) isoLineLayers.set(line.level, []);
      isoLineLayers.get(line.level).push(pl);
      isoGroup.addLayer(pl);
    });
    syncIsoBandLayers();
  }

  function isoOwnerIndex(i) {
    for (let j = i; j < ISO_BANDS.length; j++) if (ui.isoBands.has(ISO_BANDS[j].id)) return j;
    return -1;
  }

  function syncIsoBandLayers() {
    if (isoBandLayers.size) {
      ISO_BANDS.forEach((band, i) => {
        const layer = isoBandLayers.get(band.id);
        if (!layer) return;
        const j = isoOwnerIndex(i);
        if (j < 0) {
          layer.setStyle({ stroke: false, fillColor: band.color, fillOpacity: 0 });
          return;
        }
        const owner = ISO_BANDS[j];
        layer.setStyle({ stroke: false, fillColor: owner.color, fillOpacity: owner.hi == null ? 0.19 : 0.40 });
      });
      isoLineLayers.forEach((pls, level) => {
        const bandId = ISO_LEVEL_BANDS.get(level);
        const visible = !!bandId && ui.isoBands.has(bandId);
        pls.forEach((pl) => pl.setStyle({ opacity: visible ? (level === 5 ? 0.94 : 0.84) : 0 }));
      });
    }
    $$('#isoKeys .iso-key').forEach((btn) => {
      const on = ui.isoBands.has(btn.dataset.isoBand);
      btn.classList.toggle('is-off', !on);
      btn.setAttribute('aria-pressed', String(on));
    });
    const allBtn = $('#isoAllBands');
    if (allBtn) allBtn.hidden = ISO_BAND_IDS.every((id) => ui.isoBands.has(id));
  }

  function buildMetroNetwork() {
    metroGroup = L.layerGroup();
    hubGroup = L.layerGroup();
    stationMarkers.clear();
    // 1) white casing under every route segment, then 2) coloured cores.
    NETWORK.forEach((net) => net.segments.forEach((seg) => {
      L.polyline(seg, { pane: 'metroPane', color: '#fffdf7', weight: 4.3, opacity: 0.7, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(metroGroup);
    }));
    NETWORK.forEach((net) => net.segments.forEach((seg) => {
      L.polyline(seg, { pane: 'metroPane', color: net.color, weight: 2.15, opacity: 0.78, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(metroGroup);
    }));

    // The origin stations used by the demo shortlist get a larger coloured dot.
    const hubLines = new Map();
    SEED_SPECS.forEach((spec) => {
      const x = RENTALS[spec.index];
      const e = estimateCommute(x[0], x[1]);
      if (e && e.mode === 'transit' && e.station && HUB_STATIONS_TO_LABEL.has(e.station) && !hubLines.has(e.station)) hubLines.set(e.station, e.line);
    });

    // Every station has a dot + bound tooltip, but no station name card is permanently drawn at
    // overview zoom. A map mousemove reveals the nearest station card (dots still pass clicks
    // through to reference points / the map).
    Object.keys(ROUTE_TABLE).forEach((name) => {
      const r = ROUTE_TABLE[name];
      const hubLine = hubLines.get(name);
      const isHub = !!hubLine;
      const marker = L.circleMarker(r.c, {
        pane: 'stationPane', radius: isHub ? 4.5 : 2.65,
        fillColor: isHub ? lineColor(hubLine) : '#fffdf7', fillOpacity: isHub ? 1 : 0.96,
        color: isHub ? '#fffdf7' : '#2a3d34', weight: isHub ? 1.8 : 1, opacity: isHub ? 1 : 0.58,
        interactive: false, className: 'station-dot',
      }).addTo(hubGroup);
      marker.bindTooltip(stationTipHtml(name), stationTipOptions());
      stationMarkers.set(name, marker);
    });
    initStationHover();
  }

  function stationTipHtml(name) {
    const lines = STATION_LINES.get(name) || [];
    return lines.map((l) => lineBadge(l)).join('') + '<span>' + esc(name) + '</span>';
  }
  function stationTipOptions() {
    return { direction: 'auto', offset: [0, -3], opacity: 1, className: 'station-tip', sticky: false };
  }
  function closeStationHover() {
    if (stationHoverName && stationMarkers.get(stationHoverName)) stationMarkers.get(stationHoverName).closeTooltip();
    stationHoverName = null;
  }
  // Pointer-friendly: reveal the nearest station's card within a small pixel radius even when
  // its tiny dot is hidden under a candidate pin. The dots themselves stay non-interactive so
  // they never steal clicks from reference points.
  function initStationHover() {
    map.on('mousemove', (e) => {
      if (stationHoverFrame) return;
      const cp = { x: e.containerPoint.x, y: e.containerPoint.y };
      stationHoverFrame = requestAnimationFrame(() => {
        stationHoverFrame = null;
        if (!ui.layers.metro) { closeStationHover(); return; }
        const tmEl = targetMarker && targetMarker.getElement();
        if (tmEl && tmEl.matches(':hover')) {
          closeStationHover();
          return;
        }
        let best = null, bestD = Infinity;
        stationMarkers.forEach((marker, name) => {
          const p = map.latLngToContainerPoint(marker.getLatLng());
          const d = Math.hypot(p.x - cp.x, p.y - cp.y);
          if (d < bestD) { bestD = d; best = name; }
        });
        if (best && bestD <= 11 && !pinnedRouteStationNames.includes(best)) {
          if (stationHoverName !== best) {
            if (stationHoverName && stationMarkers.get(stationHoverName)) stationMarkers.get(stationHoverName).closeTooltip();
            stationMarkers.get(best).openTooltip();
            stationHoverName = best;
          }
        } else if (stationHoverName) {
          closeStationHover();
        }
      });
    });
    map.getContainer().addEventListener('mouseleave', () => {
      closeStationHover();
    });
  }
  function restorePinnedStationTips() {
    pinnedRouteStationNames.forEach((name) => {
      const m = stationMarkers.get(name);
      if (m) { m.closeTooltip(); m.bindTooltip(stationTipHtml(name), stationTipOptions()); }
    });
    pinnedRouteStationNames = [];
  }
  function pinStationLabel(name, lines, dx, dy) {
    const r = ROUTE_TABLE[name];
    if (!r) return;
    const badges = (lines && lines.length ? lines : (STATION_LINES.get(name) || [])).map((l) => lineBadge(l)).join('');
    const html = '<div class="hub-label route-station-label" style="--dx:' + dx.toFixed(1) + 'px;--dy:' + dy.toFixed(1) + 'px">' + badges + '<span>' + esc(name) + '</span></div>';
    L.marker(r.c, { icon: L.divIcon({ className: 'hub-icon', html, iconSize: [0, 0], iconAnchor: [0, 0] }), pane: 'stationPane', interactive: false, keyboard: false }).addTo(routeLayer);
    const m = stationMarkers.get(name);
    if (m) { m.closeTooltip(); m.unbindTooltip(); }
    pinnedRouteStationNames.push(name);
  }

  function commuteBin(m) { return m <= 15 ? 0 : m <= 24 ? 1 : m <= 34 ? 2 : m <= 44 ? 3 : 4; }
  function refEstimate(i) {
    if (!refEstimateCache[i]) { const x = RENTALS[i]; refEstimateCache[i] = estimateCommute(x[0], x[1]); }
    return refEstimateCache[i];
  }
  function refColor(i) {
    if (ui.refColor === 'commute') { const e = refEstimate(i); return COMMUTE_COLORS[commuteBin(e ? e.minutes : 999)]; }
    return priceColor(RENTALS[i][2]);
  }
  function buildRentalDots() {
    refRenderer = L.canvas({ pane: 'refPane', padding: 0.5 });
    refLayer = L.layerGroup();
    refMarkers = new Array(RENTALS.length);
    function handleRefClick() {
      const idx = this.options.rentalIndex;
      if (idx != null) openReference(idx);
    }
    for (let i = 0; i < RENTALS.length; i++) {
      const x = RENTALS[i];
      const m = L.circleMarker([x[0], x[1]], {
        renderer: refRenderer, pane: 'refPane', radius: REF_DOT_BASE_RADIUS * ui.refSize / 100, stroke: false, fill: true, fillOpacity: 0.58,
        fillColor: refColor(i), interactive: true, bubblingMouseEvents: false, rentalIndex: i,
      });
      m.on('click', handleRefClick);
      refMarkers[i] = m;
      refLayer.addLayer(m);
    }
  }
  function refreshRefColors() {
    for (let i = 0; i < refMarkers.length; i++) refMarkers[i].setStyle({ fillColor: refColor(i) });
  }

  function syncLayerVisibility() {
    if (!ui.layers.metro) closeStationHover();
    if (ui.layers.iso) { if (!map.hasLayer(isoGroup)) isoGroup.addTo(map); }
    else if (map.hasLayer(isoGroup)) map.removeLayer(isoGroup);
    map.getContainer().classList.toggle('iso-on', !!ui.layers.iso);
    $('#toggleIso').classList.toggle('active', !!ui.layers.iso);
    $('#toggleIso').setAttribute('aria-pressed', String(!!ui.layers.iso));
    $('#isoLegend').hidden = !ui.layers.iso;
    if (ui.layers.metro) {
      if (!map.hasLayer(metroGroup)) metroGroup.addTo(map);
      if (!map.hasLayer(hubGroup)) hubGroup.addTo(map);
    } else {
      if (map.hasLayer(metroGroup)) map.removeLayer(metroGroup);
      if (map.hasLayer(hubGroup)) map.removeLayer(hubGroup);
    }
    if (ui.layers.refs) { if (!map.hasLayer(refLayer)) refLayer.addTo(map); }
    else if (map.hasLayer(refLayer)) map.removeLayer(refLayer);
    $('#toggleRefs').classList.toggle('active', ui.layers.refs);
    $('#toggleRefs').setAttribute('aria-pressed', String(ui.layers.refs));
    $('#toggleMetro').classList.toggle('active', ui.layers.metro);
    $('#toggleMetro').setAttribute('aria-pressed', String(ui.layers.metro));
    updateLegend();
  }

  function fitInitialView() {
    if (!map) return;
    const pts = [TARGET_LL];
    state.candidates.forEach((c) => { if (Number.isFinite(c.lat) && Number.isFinite(c.lon)) pts.push([c.lat, c.lon]); });
    const bounds = L.latLngBounds(pts);
    map.fitBounds(bounds, { paddingTopLeft: [62, 108], paddingBottomRight: [62, 108], maxZoom: 13.1, animate: false });
  }

  function focusSelection(point, commute) {
    if (!map) return;
    const pts = [[point.lat, point.lon], TARGET_LL];
    if (commute && commute.mode === 'transit' && commute.legs) {
      commute.legs.forEach((leg) => leg.stations.forEach((n) => { if (ROUTE_TABLE[n]) pts.push(ROUTE_TABLE[n].c); }));
    }
    const mobile = window.innerWidth < 1024;
    const opts = {
      paddingTopLeft: [mobile ? 22 : 58, mobile ? 100 : 108],
      paddingBottomRight: [mobile ? 22 : 515, mobile ? 76 : 100],
      maxZoom: mobile ? 13.9 : 14.2, duration: 0.7,
    };
    try { map.flyToBounds(L.latLngBounds(pts), opts); } catch (_) { map.fitBounds(L.latLngBounds(pts), opts); }
  }

  // --- Route drawing ----------------------------------------------------------
  function clearRoute() {
    if (routeLayer) routeLayer.clearLayers();
    restorePinnedStationTips();
    if (refHighlightLayer) refHighlightLayer.clearLayers();
    const tm = targetMarker && targetMarker.getElement();
    if (tm) tm.classList.remove('target-reveal', 'target-pinned');
  }

  // Show name cards only for stations the active route actually uses: the origin and any
  // transfer point. (The destination is named by the focal target card.) Intermediate stations
  // keep their dots and reveal their names on hover via the station tooltips.
  function addPinnedRouteStations(point, commute) {
    const legs = (commute && commute.legs) || [];
    if (!legs.length) return;
    const origin = legs[0].stations[0];
    if (origin !== TARGET.station && ROUTE_TABLE[origin]) {
      let dx = 0, dy = 36;
      if (HUB_POSITION_OVERRIDES[origin]) {
        dx = HUB_POSITION_OVERRIDES[origin].dx; dy = HUB_POSITION_OVERRIDES[origin].dy;
      } else {
        const r = ROUTE_TABLE[origin];
        const vx = -(point.lon - r.c[1]) * Math.cos(r.c[0] * Math.PI / 180);
        const vy = point.lat - r.c[0];
        const len = Math.hypot(vx, vy);
        if (len > 1e-9) { dx = (vx / len) * 58; dy = (vy / len) * 58; }
      }
      if (HUB_NUDGE[origin]) { dx += HUB_NUDGE[origin].dx; dy += HUB_NUDGE[origin].dy; }
      pinStationLabel(origin, [legs[0].line], dx, dy);
    }
    for (let i = 1; i < legs.length; i++) {
      const prev = legs[i - 1], cur = legs[i];
      const junction = prev.stations[prev.stations.length - 1];
      if (junction === cur.stations[0] && junction !== origin && junction !== TARGET.station) {
        pinStationLabel(junction, [prev.line, cur.line], 0, -36);
      }
    }
  }

  function drawRoute(point, commute) {
    if (!routeLayer) return;
    routeLayer.clearLayers();
    restorePinnedStationTips();
    const tm = targetMarker && targetMarker.getElement();
    if (tm) { tm.classList.add('target-reveal'); tm.classList.remove('target-pinned'); updateTargetLabelSide(); }
    if (!commute) { if (tm) tm.classList.remove('target-reveal'); return; }
    if (commute.mode === 'walk' || !commute.legs || !commute.legs.length) {
      const line = L.polyline([[point.lat, point.lon], TARGET_LL], { pane: 'routePane', color: '#e8593c', weight: 3.2, opacity: 0.88, dashArray: '2 8', lineCap: 'round', interactive: false });
      line.addTo(routeLayer);
      const mid = [(point.lat + TARGET.lat) / 2, (point.lon + TARGET.lng) / 2];
      L.marker(mid, { pane: 'markerPane', interactive: false, keyboard: false, zIndexOffset: 850, icon: L.divIcon({ className: 'route-chip-wrap', html: '<span class="route-chip walk">' + icon('walk') + ' 步行 ' + esc(fmtMinutes(commute.minutes)) + ' 分钟</span>', iconSize: [0, 0], iconAnchor: [0, 0] }) }).addTo(routeLayer);
      return;
    }
    // walking approach from the listing to its origin station
    const firstLeg = commute.legs[0];
    if (firstLeg && ROUTE_TABLE[firstLeg.stations[0]]) {
      L.polyline([[point.lat, point.lon], ROUTE_TABLE[firstLeg.stations[0]].c], { pane: 'routePane', color: '#ffb38f', weight: 2.4, opacity: 0.92, dashArray: '2 6', lineCap: 'round', interactive: false }).addTo(routeLayer);
    }
    const allCoords = [];
    commute.legs.forEach((leg) => {
      const coords = leg.stations.map((n) => ROUTE_TABLE[n] ? ROUTE_TABLE[n].c : null).filter(Boolean);
      if (!coords.length) return;
      coords.forEach((pt) => allCoords.push(pt));
      L.polyline(coords, { pane: 'routePane', color: '#fffdf7', weight: 8.5, opacity: 0.94, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(routeLayer);
      L.polyline(coords, { pane: 'routePane', color: lineColor(leg.line), weight: 4.5, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(routeLayer);
      const last = coords[coords.length - 1];
      L.circleMarker(last, { pane: 'routePane', radius: 5.5, fillColor: lineColor(leg.line), fillOpacity: 1, color: '#fffdf7', weight: 2.2, interactive: false }).addTo(routeLayer);
    });
    // exit from the station to the target
    L.polyline([ROUTE_TABLE[TARGET.station].c, TARGET_LL], { pane: 'routePane', color: '#ffb38f', weight: 2.4, opacity: 0.92, dashArray: '2 6', lineCap: 'round', interactive: false }).addTo(routeLayer);
    // a compact time + fare flag near the midpoint of the first metro leg
    if (commute.legs[0] && ROUTE_TABLE[commute.legs[0].stations[0]]) {
      const st = ROUTE_TABLE[commute.legs[0].stations[0]].c;
      const mid = [(st[0] + TARGET.lat) / 2, (st[1] + TARGET.lng) / 2];
      L.marker(mid, { pane: 'markerPane', interactive: false, keyboard: false, zIndexOffset: 850, icon: L.divIcon({ className: 'route-chip-wrap', html: '<span class="route-chip">' + esc(fmtMinutes(commute.minutes)) + ' 分钟 · ¥' + esc(fmtMoney(commute.fare)) + '</span>', iconSize: [0, 0], iconAnchor: [0, 0] }) }).addTo(routeLayer);
    }
    addPinnedRouteStations(point, commute);
  }

  // ============================================================
  // Candidate markers
  // ============================================================
  function makeCandidateIcon(c, selected) {
    const tone = candidateRentTone(c.rent);
    return L.divIcon({
      className: 'candidate-marker',
      html: '<div class="cand-pin ' + (c.kind === '公寓' ? 'apartment' : 'community') + (selected ? ' selected' : '') + '" style="--tone:' + tone.color + ';--tone-ink:' + tone.ink + '"><span class="cand-dot">' + esc(fmtRentShort(c.rent)) + '</span></div>',
      iconSize: [64, 62], iconAnchor: [32, 19],
    });
  }
  function renderCandidateMarkers(filtered) {
    if (!candidateLayer) return;
    filtered = filtered || getFilteredCandidates();
    candidateLayer.clearLayers();
    const ids = new Set(filtered.map((c) => c.id));
    const selectedId = selectedCandidate() ? ui.selected.id : null;
    if (selectedId) ids.add(selectedId);
    state.candidates.forEach((c) => {
      if (!ids.has(c.id) || !Number.isFinite(c.lat) || !Number.isFinite(c.lon)) return;
      const selected = c.id === selectedId;
      const mk = L.marker([c.lat, c.lon], {
        icon: makeCandidateIcon(c, selected), pane: 'markerPane', title: c.name, alt: '候选 ' + c.code + ' ' + c.name,
        riseOnHover: true, zIndexOffset: selected ? 1500 : (isBundledUser(c) ? 780 : 400 + (parseInt(c.code, 10) || 0)), keyboard: true,
      });
      mk.on('click', () => openCandidate(c.id));
      mk.addTo(candidateLayer);
      const el = mk.getElement();
      if (el) { el.setAttribute('role', 'button'); el.setAttribute('aria-label', '候选 ' + c.code + '：' + c.name + '，月租 ' + fmtInt(c.rent) + ' 元'); }
    });
  }

  // ============================================================
  // Filter / list / summary
  // ============================================================
  function getFilteredCandidates() {
    const f = ui.filters;
    const q = f.search.trim().toLowerCase();
    let arr = state.candidates.filter((c) => {
      if (f.type !== 'all' && c.kind !== f.type) return false;
      if (f.maxRent != null && c.rent > f.maxRent) return false;
      if (f.minRating > 0 && !(c.rating != null && c.rating >= f.minRating)) return false;
      if (f.photoOnly && !(c.photos && c.photos.length)) return false;
      if (q) {
        const cm = commuteFor(c);
        const hay = [c.code, c.name, c.address, c.district, c.kind, c.notes, cm && cm.station, cm && cm.line, cm && cm.mode === 'walk' ? '步行' : ''].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const num = (v) => Number.isFinite(Number(v)) ? Number(v) : null;
    const cmMin = (c) => { const cm = commuteFor(c); return cm ? cm.minutes : 1e9; };
    const total = (c) => { const cm = commuteFor(c); return c.rent + (cm ? cm.monthlyCommute : 0); };
    switch (ui.sort) {
      case 'rentAsc': arr.sort((a, b) => a.rent - b.rent || (parseInt(a.code, 10) || 0) - (parseInt(b.code, 10) || 0)); break;
      case 'commuteAsc': arr.sort((a, b) => cmMin(a) - cmMin(b) || a.rent - b.rent); break;
      case 'ratingDesc': arr.sort((a, b) => (num(b.rating) ?? -1) - (num(a.rating) ?? -1) || cmMin(a) - cmMin(b)); break;
      case 'totalAsc': arr.sort((a, b) => total(a) - total(b) || a.rent - b.rent); break;
      default: arr.sort((a, b) => (isBundledUser(a) ? 0 : 1) - (isBundledUser(b) ? 0 : 1) || (parseInt(a.code, 10) || 9999) - (parseInt(b.code, 10) || 9999) || a.id.localeCompare(b.id));
    }
    return arr;
  }
  function computeRentBound() {
    const max = state.candidates.reduce((m, c) => Math.max(m, Number(c.rent) || 0), 0);
    return Math.max(20000, Math.ceil(max / 1000) * 1000);
  }
  function syncRentControls() {
    rentBound = computeRentBound();
    if (ui.filters.maxRent != null && ui.filters.maxRent >= rentBound) ui.filters.maxRent = null;
    const r = $('#rentRange');
    const min = 3000;
    r.min = String(min); r.max = String(rentBound);
    const val = ui.filters.maxRent == null ? rentBound : Math.min(rentBound, Math.max(min, ui.filters.maxRent));
    r.value = String(val);
    const pct = rentBound > min ? Math.max(0, Math.min(100, (val - min) / (rentBound - min) * 100)) : 100;
    r.style.setProperty('--range-fill', pct + '%');
    $('#rentOutput').textContent = ui.filters.maxRent == null ? '不限' : '≤ ¥' + fmtInt(val);
  }
  function applyPinSize() {
    ui.pinSize = Math.max(50, Math.min(150, Number(ui.pinSize) || 100));
    const r = $('#pinSizeRange');
    if (r) {
      r.value = String(ui.pinSize);
      r.style.setProperty('--range-fill', ((ui.pinSize - 50) / 100 * 100) + '%');
      r.setAttribute('aria-valuetext', ui.pinSize + '%（基准圆点直径 ' + Math.round(34 * ui.pinSize / 100) + ' 像素）');
    }
    const out = $('#pinSizeOutput');
    if (out) out.textContent = ui.pinSize + '%';
    document.documentElement.style.setProperty('--pin-scale', String(ui.pinSize / 100));
  }
  function applyRefSize() {
    ui.refSize = Math.max(50, Math.min(500, Number(ui.refSize) || 100));
    const r = $('#refSizeRange');
    if (r) {
      r.value = String(ui.refSize);
      const lo = Number(r.min) || 50, hi = Number(r.max) || 500;
      r.style.setProperty('--range-fill', (((ui.refSize - lo) / (hi - lo)) * 100) + '%');
      r.setAttribute('aria-valuetext', ui.refSize + '%（基准半径 ' + REF_DOT_BASE_RADIUS + ' 像素）');
    }
    const out = $('#refSizeOutput');
    if (out) out.textContent = ui.refSize + '%';
    const radius = REF_DOT_BASE_RADIUS * ui.refSize / 100;
    for (let i = 0; i < refMarkers.length; i++) {
      if (refMarkers[i] && typeof refMarkers[i].setRadius === 'function') refMarkers[i].setRadius(radius);
    }
    // Leaflet's Canvas renderer normally repaints only the bounds of the new circle. When the
    // radius shrinks, that leaves a faint halo from the previous larger circle, so clear the
    // whole reference canvas and redraw every marker at the new radius.
    if (refRenderer) {
      refRenderer._redrawBounds = null;
      refRenderer._redraw();
    }
  }
  function syncFilterControls() {
    $$('#typeFilter button').forEach((b) => { const on = b.dataset.type === ui.filters.type; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); });
    $$('#ratingChips button[data-rating]').forEach((b) => { const on = Number(b.dataset.rating) === Number(ui.filters.minRating); b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); });
    const p = $('#photoFilter'); p.classList.toggle('active', !!ui.filters.photoOnly); p.setAttribute('aria-pressed', String(!!ui.filters.photoOnly));
    if ($('#searchInput').value !== ui.filters.search) $('#searchInput').value = ui.filters.search;
    if ($('#sortSelect').value !== ui.sort) $('#sortSelect').value = ui.sort;
    syncRentControls();
  }
  function renderSummary(filtered) {
    $('#kpiCount').textContent = fmtInt(filtered.length);
    const rents = filtered.map((c) => c.rent).filter(Number.isFinite);
    const r = median(rents);
    $('#kpiRent').textContent = r == null ? '—' : fmtInt(r);
    const mins = filtered.map((c) => commuteFor(c)).filter(Boolean).map((e) => e.minutes);
    const m = median(mins);
    $('#kpiCommute').textContent = m == null ? '—' : String(Math.round(m));
    $('#resultCount').textContent = filtered.length === state.candidates.length ? state.candidates.length + ' 处' : filtered.length + ' / ' + state.candidates.length;
    $('#mobileCount').textContent = String(filtered.length);
    $('#typeCountAll').textContent = String(state.candidates.length);
    $('#typeCountCommunity').textContent = String(state.candidates.filter((c) => c.kind === '小区').length);
    $('#typeCountApt').textContent = String(state.candidates.filter((c) => c.kind === '公寓').length);
  }
  function renderList(filtered, preserveScroll) {
    const list = $('#candidateList');
    const prev = preserveScroll ? list.scrollTop : 0;
    if (!filtered.length) {
      const haveAny = state.candidates.length > 0;
      list.innerHTML = '<div class="candidate-empty"><div class="empty-ic">' + icon(haveAny ? 'search' : 'house') + '</div><strong>' + (haveAny ? '没有符合条件的候选' : '候选清单还是空的') + '</strong><p>' + (haveAny ? '放宽预算或评级，或者清除筛选再看看。' : '点击地图上的小圆点，把参考行情样本加入候选；也可以手动添加。') + '</p>' + (haveAny ? '<button type="button" data-action="clear-filters">清除全部筛选</button>' : '') + '</div>';
      return;
    }
    const activeId = selectedCandidate() ? ui.selected.id : null;
    list.innerHTML = filtered.map((c) => {
      const cm = commuteFor(c);
      const tone = ratingTone(c.rating);
      const active = c.id === activeId;
      const ratingHtml = c.rating == null ? '<span class="cand-rating unrated">未评</span>' : '<span class="cand-rating" style="--tone:' + tone.color + '"><span class="star">★</span>' + Number(c.rating).toFixed(1) + '</span>';
      const metaBits = [];
      metaBits.push(ratingHtml);
      if (c.area) metaBits.push('<span>' + fmtArea(c.area) + '㎡</span>');
      if (c.photos && c.photos.length) metaBits.push('<span class="photo-mini">' + icon('camera') + c.photos.length + '</span>');
      let commuteHtml = '通勤待估';
      if (cm) commuteHtml = '<b>' + fmtMinutes(cm.minutes) + '</b>分 · ' + (cm.mode === 'walk' ? '步行' : '通勤¥' + fmtMoney(cm.monthlyCommute) + '/月');
      const isUserProvided = isBundledUser(c);
      return '<button type="button" class="cand-card' + (isUserProvided ? ' user-card' : '') + (active ? ' active' : '') + '" data-id="' + esc(c.id) + '" data-kind="' + esc(c.kind) + '" style="--tone:' + tone.color + '" aria-pressed="' + active + '">' +
        '<span class="cand-code">' + esc(c.code) + '</span>' +
        '<span class="cand-main"><span class="cand-title-row"><span class="cand-name">' + esc(c.name) + '</span>' + (isUserProvided ? '<span class="cand-user">测试</span>' : '<span class="cand-kind">' + esc(c.kind) + (c.rentMode === '按间' ? ' · 按间' : '') + '</span>') + '</span>' +
        '<span class="cand-sub">' + metaBits.join('<span class="dot">·</span>') + '</span></span>' +
        '<span class="cand-side"><span class="cand-rent">¥' + fmtInt(c.rent) + '<small>/月</small></span><span class="cand-commute">' + commuteHtml + '</span></span></button>';
    }).join('');
    list.scrollTop = prev;
  }
  function markActiveCard(scrollToIt) {
    const activeId = selectedCandidate() ? ui.selected.id : null;
    $$('.cand-card', $('#candidateList')).forEach((el) => { const on = el.dataset.id === activeId; el.classList.toggle('active', on); el.setAttribute('aria-pressed', String(on)); });
    if (scrollToIt && activeId) { const el = $('.cand-card[data-id="' + cssEscape(activeId) + '"]', $('#candidateList')); if (el) el.scrollIntoView({ block: 'nearest' }); }
  }
  function cssEscape(s) { if (window.CSS && CSS.escape) return CSS.escape(s); return String(s).replace(/["\\]/g, '\\$&'); }

  function renderAllViews(opts) {
    opts = opts || {};
    const filtered = getFilteredCandidates();
    syncRentControls();
    syncFilterControls();
    renderSummary(filtered);
    renderList(filtered, opts.preserveListScroll !== false);
    renderCandidateMarkers(filtered);
    if (opts.rerenderDrawer && !$('#drawer').hidden) rerenderDrawer({ preserveScroll: opts.preserveDrawerScroll !== false });
    updateLegend();
  }

  // ============================================================
  // Legend
  // ============================================================
  function gradientCss(stops, palette) {
    palette = palette || PRICE_COLORS;
    const lo = stops[0], span = stops[stops.length - 1] - lo;
    return 'linear-gradient(90deg, ' + stops.map((v, i) => palette[i] + ' ' + (((v - lo) / span) * 100).toFixed(2) + '%').join(', ') + ')';
  }
  function updateLegend() {
    const modeBtns = $$('#legendModeSwitch button');
    modeBtns.forEach((b) => b.classList.toggle('active', b.dataset.mode === ui.refColor));
    const isPrice = ui.refColor === 'price';
    const ticksEl = $('#legendTicks');
    if (isPrice) {
      $('#legendGradient').style.background = gradientCss(PRICE_STOPS);
      ticksEl.classList.add('is-continuous');
      const lo = PRICE_STOPS[0], span = PRICE_STOPS[PRICE_STOPS.length - 1] - lo;
      ticksEl.innerHTML = PRICE_STOPS.map((v, i) => '<span style="left:' + (((v - lo) / span) * 100).toFixed(2) + '%">' + PRICE_TICKS[i] + '</span>').join('');
    } else {
      $('#legendGradient').style.background = 'linear-gradient(90deg, ' + COMMUTE_COLORS.join(', ') + ')';
      ticksEl.classList.remove('is-continuous');
      ticksEl.innerHTML = ['≤15', '16–24', '25–34', '35–44', '45+'].map((t) => '<span>' + t + '</span>').join('');
    }
    const candGradient = $('#legendCandGradient');
    if (candGradient) candGradient.style.background = gradientCss(CAND_RENT_STOPS);
    const label = $('#legendRef .legend-subhead > span:first-child');
    if (label) label.textContent = isPrice ? '参考行情点 · 元/㎡·月' : '参考行情点 · 单程分钟';
    $('#legendRef').classList.toggle('is-off', !ui.layers.refs);
  }
  function applyLegendState() {
    const lg = $('#legend'); lg.classList.toggle('collapsed', !ui.legendOpen);
    const b = $('#legendToggle'); b.textContent = ui.legendOpen ? '收起' : '展开'; b.setAttribute('aria-expanded', String(ui.legendOpen));
  }

  // ============================================================
  // Drawer content
  // ============================================================
  function riceUnitWord(exponent) {
    if (exponent < 4) return '';
    if (exponent < 8) return '万';
    const k = Math.floor(exponent / 4);
    return (k % 2 === 1 ? '万' : '') + '亿'.repeat(Math.floor(k / 2));
  }
  function formatRiceTokens(value) {
    if (!Number.isFinite(value)) return '—';
    if (value < 10000) return fmtInt(Math.round(value));
    const exponent = Math.floor(Math.log10(value));
    const k = Math.floor(exponent / 4);
    const scaled = value / Math.pow(10, k * 4);
    const digits = (scaled >= 100 ? scaled.toFixed(1) : scaled >= 10 ? scaled.toFixed(2) : scaled.toFixed(3)).replace(/\.?0+$/, '');
    return digits + riceUnitWord(exponent);
  }
  function whisperHTML(rent) {
    const monthly = Number(rent) || 0;
    const annual = monthly * 12;
    const tokens = annual / RICE_TOKEN_PRICE;
    const compact = formatRiceTokens(tokens);
    return '<aside class="whisper-card" aria-label="悄悄话"><div class="whisper-head"><span class="whisper-tag">' + icon('rice') + '悄悄话</span><span class="whisper-sub">只说给你听 · 算完别哭</span></div>' +
      '<p class="whisper-copy">天呐！你帮房东一年赚了 <span class="whisper-amount">¥' + fmtInt(annual) + '</span> 块钱，<br>换算成大白饭可是 <span class="whisper-tokens" title="约 ' + fmtInt(tokens) + ' 梁文谷（token）">' + esc(compact) + '</span> 梁文谷（token）！</p>' +
      '<p class="whisper-formula"><b>合计价格 = ¥' + fmtInt(monthly) + ' × 12 = ¥' + fmtInt(annual) + '<br>¥' + fmtInt(annual) + ' ÷ ¥0.00000002/token ≈ ' + esc(compact) + ' 梁文谷（token）</b><br>按 <a href="' + RICE_PRICE_URL + '" target="_blank" rel="noopener noreferrer">' + RICE_PRICE_LABEL + '</a> 折算；只是玩梗，不是账单或报价。</p></aside>';
  }

  function commuteSectionHTML(rent, cm) {
    const destTitle = ui.privacy ? '***' : FOCUS_NAME;
    const destShort = ui.privacy ? '***' : '地铁口';
    if (!cm) return '<div class="commute-card"><div class="commute-head"><div><span class="kicker">COMMUTE · ESTIMATE</span><h3>到' + destTitle + ' 的通勤</h3></div><span class="commute-chip">无法估算</span></div><p class="model-note">请检查坐标是否位于上海范围内。</p></div>';
    const isWalk = cm.mode === 'walk';
    const fareTxt = '¥' + fmtMoney(cm.fare);
    const totalTxt = '¥' + fmtMoney(rent + cm.monthlyCommute);
    const hours = cm.minutes * TRIPS / 60;
    let pieces = '', detail = '';
    if (isWalk) {
      pieces = '<span class="route-piece walk-piece">' + icon('walk') + '步行 <b>' + esc(cm.walkMeters) + 'm</b></span><span class="route-arrow">→</span><span class="route-piece">' + icon('target') + destShort + '</span>';
      detail = '沿路步行约 ' + esc(fmtMinutes(cm.minutes)) + ' 分钟到' + (ui.privacy ? '大致目的地附近' : '南京东路地铁口') + '；距离较近，估算模型不安排地铁。';
    } else {
      pieces = '<span class="route-piece walk-piece">' + icon('walk') + '步行 <b>' + esc(cm.walkMeters) + 'm</b></span>';
      (cm.legs || []).forEach((leg) => {
        pieces += '<span class="route-arrow">→</span><span class="route-piece">' + lineBadge(leg.line) + '<span><b>' + (leg.stations.length - 1) + '</b>站</span></span>';
      });
      pieces += '<span class="route-arrow">→</span><span class="route-piece">' + icon('target') + destShort + '</span>';
      const legText = (cm.legs || []).map((leg) => '<b>' + esc(leg.line) + '</b> ' + esc(leg.stations[0]) + ' → ' + esc(leg.stations[leg.stations.length - 1]) + '（' + (leg.stations.length - 1) + '站）').join('；');
      detail = '步行约 ' + esc(cm.walkMeters) + 'm 到 <b>' + esc(cm.station) + '</b> 站，乘 ' + legText + '，在南京东路站下车' + (cm.transfers > 0 ? '（换乘 ' + cm.transfers + ' 次）' : '（不换乘）') + (ui.privacy ? '，到达大致目的地附近。' : '，出站即到南京东路地铁口。');
    }
    const fareSub = isWalk ? '步行往返，无票价' : '¥' + fmtMoney(cm.fare) + ' × 44 程';
    return '<section class="commute-card" aria-label="通勤成本估算">' +
      '<div class="commute-head"><div><span class="kicker">COMMUTE · TO ' + destShort + '</span><h3>到' + destTitle + ' 的通勤</h3></div><span class="commute-chip">' + (cm.overridden ? '含手动校准' : '离线估算') + '</span></div>' +
      '<div class="commute-metrics"><div class="cm-metric"><div class="val"><strong>' + esc(fmtMinutes(cm.minutes)) + '</strong><span class="unit">分钟</span></div><span class="label">单程 · 门到门</span></div>' +
      '<div class="cm-metric fare-metric"><div class="val"><strong>' + fareTxt + '</strong><span class="unit">' + (isWalk ? '步行' : '/ 程') + '</span></div><span class="label">' + (isWalk ? '步行直达 · 无票价' : '地铁单程票价') + '</span></div></div>' +
      '<div class="route-summary">' + pieces + '</div><p class="route-detail">' + detail + '</p>' +
      '<div class="cost-grid"><div class="cost-box"><span class="cost-label">每月通勤</span><div class="cost-val">¥' + fmtMoney(cm.monthlyCommute) + '</div><span class="cost-sub">' + fareSub + ' · 约 ' + hours.toFixed(1) + ' 小时</span></div>' +
      '<div class="cost-box highlight"><span class="cost-label">月固定支出</span><div class="cost-val">' + totalTxt + '</div><span class="cost-sub">月租 + 通勤，不含水电等</span></div></div>' +
      '<p class="model-note">通勤是离线估算，不是实时导航：步行约 75m/分，进站候车 4 分，站间运行按站距估算，出站 1 分；在步行直达与乘地铁（自动选最快站点）间取更快方案。每月按 ' + WORKDAYS + ' 个工作日、往返 2 次（' + TRIPS + ' 程）。' + (cm.preferredStation ? '已按首选地铁站 ' + esc(cm.station) + ' 估算。' : '') + (cm.overridden ? '分钟与票价已套用你手动填写的校准值。' : '') + '</p></section>';
  }

  function photosHTML(c) {
    const photos = c.photos || [];
    if (!photos.length) {
      return '<button type="button" class="photo-dropzone" data-action="pick-photos" aria-label="添加现场照片">' +
        '<span class="photo-drop-icon">' + icon('camera') + '</span>' +
        '<span class="photo-drop-copy"><strong>添加现场照片</strong><span>点击或把图片拖到这里 · 可多选</span></span>' +
        '<span class="photo-cta">' + icon('plus') + '选择照片</span></button>';
    }
    return '<div class="photo-grid">' + photos.map((p) => {
      const url = photoURL(p.id);
      if (!url) return '';
      return '<div class="photo-tile"><button type="button" class="photo-open" data-action="view-photo" data-photo-id="' + esc(p.id) + '" aria-label="查看原图：' + esc(p.name) + '" title="点击查看原图"><img src="' + esc(url) + '" alt="现场照片存档：' + esc(p.name) + '" loading="lazy"></button>' +
        '<button type="button" class="photo-remove" data-action="remove-photo" data-photo-id="' + esc(p.id) + '" aria-label="删除照片：' + esc(p.name) + '" title="删除这张存档">' + icon('trash') + '</button>' +
        '<span class="photo-caption" title="' + esc(p.name) + '">' + esc(p.name) + ' · ' + fmtBytes(p.size) + '</span></div>';
    }).join('') + '<button type="button" class="photo-add-tile" data-action="pick-photos">' + icon('camera') + '<span>继续添加</span></button></div>';
  }

  function candidateDrawerHTML(c) {
    const cm = commuteFor(c);
    const tone = ratingTone(c.rating);
    const up = unitPriceOf(c);
    const photoSection = '<section class="detail-section photos-section" aria-label="现场照片存档"><div class="section-heading"><h3>现场照片</h3><span class="soft-badge">' + icon('archive') + '仅原图存档</span></div>' +
      '<p class="photo-privacy">文件只保存在这台设备的浏览器里；不压缩、不识别、不做任何图片分析。</p>' + photosHTML(c) + '</section>';
    const originRows = c.origin === 'reference' && c.sourceId != null
      ? '<dt>数据来源</dt><dd>参考站公开页面的挂牌样本（本次读取 ' + esc(META.generatedAt) + '；原页面未标采集日期）</dd><dt>参考记录</dt><dd>#' + esc(c.sourceId) + ' · ' + esc(c.sourceType || '未注明') + '</dd>'
      : '<dt>数据来源</dt><dd>' + esc(c.sourceLabel || '手动添加') + ' · 保存在本机</dd>';
    return '<div class="drawer-top"><div class="drawer-id"><span class="mini-code" style="--tone:' + tone.color + '">' + esc(c.code) + '</span><span>候选 ' + esc(c.code) + ' · ' + esc(c.kind) + '</span></div>' +
      '<div class="drawer-actions"><button type="button" class="icon-text-btn" data-action="edit" title="编辑候选信息">' + icon('edit') + '<span>编辑</span></button><button type="button" class="icon-btn danger" data-action="delete" title="删除此候选及照片存档" aria-label="删除候选">' + icon('trash') + '</button><button type="button" class="icon-btn" data-action="close" title="关闭详情" aria-label="关闭详情">' + icon('x') + '</button></div></div>' +
      '<div class="drawer-scroll" id="drawerScroll">' +
      '<header class="detail-head"><div class="detail-tags"><span class="kind-pill ' + (c.kind === '公寓' ? 'apartment' : '') + '">' + esc(c.kind) + '</span>' + (c.rentMode && c.rentMode !== '未注明' ? '<span class="tag-muted">' + esc(c.rentMode) + '</span>' : '') + (c.district ? '<span class="tag-muted">' + esc(c.district) + '</span>' : '') + (isBundledUser(c) ? '<span class="kind-pill user-pill">测试房源</span>' : '') + '</div>' +
      '<h2>' + esc(c.name) + '</h2><p class="detail-address">' + icon('pin') + '<span>' + esc(c.address || '未填写地址（手动添加的点位）') + '</span></p>' +
      '<div class="rating-line"><div class="stars" role="group" aria-label="初评，点击星星可改">' + [1, 2, 3, 4, 5].map((i) => {
        const fill = Math.max(0, Math.min(1, (c.rating || 0) - (i - 1)));
        return '<button type="button" class="star-btn" data-action="rate" data-star="' + i + '" aria-label="设为 ' + i + ' 分" title="设为 ' + i + ' 分"><span class="star-bg">★</span><span class="star-fg" style="width:' + (fill * 100).toFixed(0) + '%">★</span></button>';
      }).join('') + '</div><span class="rating-value">' + (c.rating == null ? '—' : Number(c.rating).toFixed(1)) + '</span><span class="tone-text" style="--tone:' + tone.color + '">' + tone.label + '</span></div>' +
      '<p class="rating-hint">' + (c.origin === 'reference' ? '演示初评，点击星星可改；不代表真实口碑或平台评分。' : '点击星星给候选打 1–5 分；可在「编辑」里填小数。') + '</p></header>' +
      '<section class="price-panel" aria-label="租金"><div class="price-main"><span class="currency">¥</span><strong>' + fmtInt(c.rent) + '</strong><span class="per">/ 月</span></div>' +
      '<div class="price-meta">' + (c.area ? fmtArea(c.area) + ' ㎡' + (up ? ' · 约 <b>¥' + fmtOne(up) + '</b>/㎡·月' : '') : '面积未填写') + (c.rentMode && c.rentMode !== '未注明' ? ' · ' + esc(c.rentMode) : '') + '</div></section>' +
      commuteSectionHTML(c.rent, cm) +
      whisperHTML(c.rent) +
      '<section class="detail-section notes-section" aria-label="看房备忘"><div class="section-heading"><h3>看房备忘</h3><span class="autosave" id="autosaveHint">自动保存</span></div>' +
      '<textarea class="notes-input" id="notesInput" rows="3" placeholder="记录采光、隔音、邻居、合同条款……">' + esc(c.notes || '') + '</textarea></section>' +
      photoSection +
      '<details class="provenance"><summary><span>数据来源与口径</span>' + icon('chevron') + '</summary><div class="provenance-body"><dl>' + originRows +
      '<dt>候选类别</dt><dd>' + esc(c.kind) + (c.origin === 'reference' ? '（参考样本按名称初分，可编辑）' : '（按房源信息初分，可编辑）') + '</dd><dt>坐标</dt><dd>' + Number(c.lat).toFixed(4) + ', ' + Number(c.lon).toFixed(4) + '（GCJ-02 底图坐标，近似点位）</dd>' +
      (c.stationPreference ? '<dt>首选地铁站</dt><dd>' + esc(c.stationPreference) + '（按房源标注／你的填写估算通勤）</dd>' : '') + '</dl>' +
      '<p>租金、面积与样本来源沿用参考站公开页面，不代表当前可租、真实成交价或平台实时报价。通勤为估算，不构成出行承诺。评级、备忘与照片均为你本机的原型数据。</p></div></details>' +
      '<div class="drawer-bottom-space"></div></div>';
  }

  function renderReferenceDrawer(index) {
    const x = RENTALS[index];
    const lat = x[0], lng = x[1], unit = x[2], name = x[3], district = x[4], address = x[5], source = x[6], rent = x[7], area = x[8], rentMode = x[9];
    const cm = Object.assign({}, estimateCommute(lat, lng), { overridden: false });
    const origId = x[10] != null ? x[10] : index;
    const existing = state.candidates.find((c) => c.sourceId === origId);
    const button = existing
      ? '<button type="button" class="btn btn-primary btn-block existing" data-action="add-reference" data-index="' + index + '">' + icon('check') + '已在候选清单 · 查看详情</button>'
      : '<button type="button" class="btn btn-primary btn-block" data-action="add-reference" data-index="' + index + '">' + icon('plus') + '加入候选清单</button>';
    $('#drawer').innerHTML = '<div class="drawer-top"><div class="drawer-id"><span class="mini-code ref">REF</span><span>参考行情点 · 样本 #' + (x[10] != null ? x[10] : index) + '</span></div>' +
      '<div class="drawer-actions"><button type="button" class="icon-btn" data-action="close" title="关闭详情" aria-label="关闭详情">' + icon('x') + '</button></div></div>' +
      '<div class="drawer-scroll" id="drawerScroll"><header class="detail-head"><div class="detail-tags"><span class="kind-pill ref-pill">挂牌样本</span><span class="tag-muted">' + esc(source) + '</span><span class="tag-muted">' + esc(rentMode) + '</span>' + (district ? '<span class="tag-muted">' + esc(district) + '</span>' : '') + '</div>' +
      '<h2>' + esc(name) + '</h2><p class="detail-address">' + icon('pin') + '<span>' + esc(address) + '</span></p></header>' +
      '<section class="price-panel" aria-label="挂牌租金"><div class="price-main"><span class="currency">¥</span><strong>' + fmtInt(rent) + '</strong><span class="per">/ 月 · ' + esc(rentMode) + '</span></div>' +
      '<div class="price-meta">' + (area ? fmtArea(area) + ' ㎡ · 页面单价约 <b>¥' + fmtOne(unit) + '</b>/㎡·月' : '页面未提供面积') + '</div></section>' +
      commuteSectionHTML(rent, cm) +
      whisperHTML(rent) +
      '<div class="reference-notice">' + icon('info') + '<span>这是参考站公开页面的挂牌样本，未核实当前是否可租。把它加入候选清单后，可以修改初评、写备忘并存照片；原始行情点不会被改动。</span></div>' +
      '<div class="drawer-bottom-space"></div></div><div class="drawer-footer">' + button + '</div>';
  }

  function rerenderDrawer(opts) {
    opts = opts || {};
    const drawer = $('#drawer');
    if (drawer.hidden || !ui.selected) return;
    const prevScroll = opts.preserveScroll !== false && $('#drawerScroll') ? $('#drawerScroll').scrollTop : 0;
    if (ui.selected.type === 'candidate') {
      const c = getCandidate(ui.selected.id);
      if (!c) { closeDrawer(); return; }
      drawer.innerHTML = candidateDrawerHTML(c);
    } else if (ui.selected.type === 'reference') {
      renderReferenceDrawer(ui.selected.index);
    }
    const sc = $('#drawerScroll'); if (sc) sc.scrollTop = prevScroll;
  }

  function openCandidate(id, opts) {
    opts = opts || {};
    const c = getCandidate(id);
    if (!c) return;
    ui.selected = { type: 'candidate', id };
    refHighlightLayer && refHighlightLayer.clearLayers();
    const cm = commuteFor(c);
    drawRoute(c, cm);
    const drawer = $('#drawer');
    drawer.hidden = false; drawer.setAttribute('aria-hidden', 'false');
    drawer.innerHTML = candidateDrawerHTML(c);
    document.body.classList.add('drawer-open', 'has-selection');
    closeMobileSidebar(); closeBackupMenu();
    renderCandidateMarkers();
    markActiveCard(true);
    if (opts.fly !== false) focusSelection(c, cm);
  }

  function openReference(index) {
    const x = RENTALS[index]; if (!x) return;
    closeBackupMenu(); closeMobileSidebar();
    ui.selected = { type: 'reference', index };
    const cm = estimateCommute(x[0], x[1]);
    clearRoute();
    if (refHighlightLayer) {
      L.circleMarker([x[0], x[1]], { pane: 'routePane', radius: 8.5, color: '#17231e', weight: 2.4, fillColor: '#fffdf8', fillOpacity: 1, interactive: false }).addTo(refHighlightLayer);
    }
    drawRoute({ lat: x[0], lon: x[1] }, cm);
    const drawer = $('#drawer'); drawer.hidden = false; drawer.setAttribute('aria-hidden', 'false');
    renderReferenceDrawer(index);
    document.body.classList.add('drawer-open', 'has-selection');
    renderCandidateMarkers(); markActiveCard(false);
    focusSelection({ lat: x[0], lon: x[1] }, cm);
  }

  function closeDrawer() {
    const drawer = $('#drawer');
    if (drawer.hidden) return;
    drawer.hidden = true; drawer.setAttribute('aria-hidden', 'true'); drawer.innerHTML = '';
    ui.selected = null;
    document.body.classList.remove('drawer-open', 'has-selection');
    clearRoute();
    updateTargetLabelSide();
    if (map) renderCandidateMarkers();
    markActiveCard(false);
  }

  function setRating(id, value) {
    const c = getCandidate(id); if (!c) return;
    const oldSig = commuteCache.get(c.id);
    c.rating = Math.max(0, Math.min(5, Number(value)));
    c.updatedAt = nowIso();
    if (oldSig) commuteCache.delete(c.id); // harmless; signature does not depend on rating
    saveState();
    renderAllViews({ rerenderDrawer: true, preserveListScroll: true, preserveDrawerScroll: true });
  }

  async function deleteCandidate(id) {
    const c = getCandidate(id); if (!c) return;
    const photoCount = (c.photos || []).length;
    const msg = '确定删除候选「' + c.name + '」吗？' + (photoCount ? '\n它的 ' + photoCount + ' 张已存档照片也会一并永久删除。' : '') + '\n此操作不可撤销。';
    if (!window.confirm(msg)) return;
    for (const p of (c.photos || [])) {
      try { await dbDelete(STORE_PHOTOS, p.id); } catch (err) { console.warn(err); }
      photoBlobs.delete(p.id);
      if (photoURLCache.has(p.id)) { URL.revokeObjectURL(photoURLCache.get(p.id)); photoURLCache.delete(p.id); }
    }
    state.candidates = state.candidates.filter((x) => x.id !== id);
    commuteCache.delete(id);
    const wasSelected = ui.selected && ui.selected.type === 'candidate' && ui.selected.id === id;
    if (wasSelected) { const drawer = $('#drawer'); drawer.hidden = true; drawer.setAttribute('aria-hidden', 'true'); drawer.innerHTML = ''; ui.selected = null; document.body.classList.remove('drawer-open', 'has-selection'); clearRoute(); }
    await saveState();
    renderAllViews({ preserveListScroll: true });
    showToast('已删除候选' + (photoCount ? '及 ' + photoCount + ' 张照片存档' : ''), 'info');
  }

  // ============================================================
  // Reference -> candidate
  // ============================================================
  function addOrViewReference(index) {
    const x = RENTALS[index]; if (!x) return;
    const origId = x[10] != null ? x[10] : index;
    const existing = state.candidates.find((c) => c.sourceId === origId);
    if (existing) { openCandidate(existing.id); return; }
    const c = makeCandidateFromRental(index, { id: uid('ref'), code: nextCode() });
    c.rating = null; c.notes = '';
    state.candidates.push(c);
    saveState();
    renderAllViews({ preserveListScroll: true });
    openCandidate(c.id);
    showToast('已加入候选 ' + c.code + ' · 可评级、写备忘、存照片', 'success');
  }

  // ============================================================
  // Notes
  // ============================================================
  function scheduleNotesSave() {
    clearTimeout(notesSaveTimer);
    notesSaveTimer = setTimeout(async () => {
      const ok = await saveState();
      const hint = $('#autosaveHint'); if (hint) hint.textContent = ok ? '已保存' : '仅本次有效';
    }, 380);
  }

  // ============================================================
  // Photos (original bytes only, never analysed)
  // ============================================================
  async function handlePhotoFiles(fileList) {
    const c = selectedCandidate(); if (!c) return;
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const images = files.filter((f) => f && typeof f.type === 'string' && f.type.startsWith('image/'));
    const skipped = files.length - images.length;
    if (!images.length) { showToast('没有可存档的图片文件（仅接受 image/*）', 'warn'); return; }
    let saved = 0;
    for (const file of images) {
      const id = uid('ph');
      const meta = { id, name: file.name || '现场照片', type: file.type || 'image/*', size: Number(file.size) || 0, addedAt: nowIso() };
      // Store the original File/Blob object untouched: no resize, no re-encode, no OCR/vision.
      photoBlobs.set(id, file);
      c.photos.push(meta);
      if (db) {
        try { await dbPut(STORE_PHOTOS, { id, candidateId: c.id, originalName: meta.name, type: meta.type, size: meta.size, addedAt: meta.addedAt, blob: file }); saved++; }
        catch (err) { console.warn('photo persist failed', err); showToast('照片已留在本次会话，但写入浏览器存储失败；请导出备份。', 'error', 5000); }
      } else { saved++; }
    }
    c.updatedAt = nowIso();
    await saveState();
    renderAllViews({ rerenderDrawer: true, preserveListScroll: true, preserveDrawerScroll: true });
    let msg = images.length + ' 张照片已原样存档' + (saved < images.length ? '（部分未写入磁盘）' : '');
    if (skipped) msg += ' · ' + skipped + ' 个非图片文件已跳过';
    showToast(msg, saved < images.length ? 'warn' : 'success');
  }

  async function removePhoto(photoId) {
    const c = selectedCandidate(); if (!c) return;
    const p = (c.photos || []).find((x) => x.id === photoId); if (!p) return;
    if (!window.confirm('仅删除这张照片的本地存档「' + p.name + '」？\n候选的其它数据不会改变。')) return;
    try { await dbDelete(STORE_PHOTOS, photoId); } catch (err) { console.warn(err); }
    c.photos = c.photos.filter((x) => x.id !== photoId);
    photoBlobs.delete(photoId);
    if (photoURLCache.has(photoId)) { URL.revokeObjectURL(photoURLCache.get(photoId)); photoURLCache.delete(photoId); }
    c.updatedAt = nowIso();
    await saveState();
    renderAllViews({ rerenderDrawer: true, preserveListScroll: true, preserveDrawerScroll: true });
    showToast('已删除这张照片存档', 'info');
  }

  let lightboxReturnFocus = null;
  function openLightbox(photoId) {
    let meta = null, owner = null;
    for (const c of state.candidates) { const p = (c.photos || []).find((x) => x.id === photoId); if (p) { meta = p; owner = c; break; } }
    if (!meta) return;
    const url = photoURL(photoId); if (!url) { showToast('找不到原图数据', 'error'); return; }
    lightboxReturnFocus = document.activeElement;
    $('#lightboxImg').src = url;
    $('#lightboxImg').alt = '现场照片原始存档：' + meta.name;
    $('#lightboxCaption').innerHTML = '<b>' + esc(meta.name) + '</b>' + fmtBytes(meta.size) + ' · ' + esc(formatTime(meta.addedAt)) + ' · 仅归档原图，未做分析';
    $('#lightbox').hidden = false;
    document.body.classList.add('lightbox-open');
    $('#lightboxClose').focus();
  }
  function closeLightbox() {
    if ($('#lightbox').hidden) return;
    $('#lightbox').hidden = true; $('#lightboxImg').src = ''; document.body.classList.remove('lightbox-open');
    if (lightboxReturnFocus && typeof lightboxReturnFocus.focus === 'function') { try { lightboxReturnFocus.focus(); } catch (_) {} }
    lightboxReturnFocus = null;
  }
  function formatTime(iso) {
    const d = new Date(iso); if (isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // ============================================================
  // Map blank-area context menu & draft pick
  // ============================================================
  function isBlankMapContextEvent(e) {
    const oe = e.originalEvent || {};
    const target = oe.target;
    if (target && typeof target.closest === 'function' &&
        target.closest('.leaflet-marker-icon, .leaflet-control, .leaflet-popup, .leaflet-tooltip, .leaflet-interactive')) return false;
    // Reference-price dots live on one canvas (no per-dot DOM target), so exclude clicks
    // within their painted radius geometrically.
    if (ui.layers.refs && refMarkers && refMarkers.length) {
      const cp = e.containerPoint || map.latLngToContainerPoint(e.latlng);
      const r = Math.max(5, REF_DOT_BASE_RADIUS * ui.refSize / 100 + 3);
      const r2 = r * r;
      for (let i = 0; i < refMarkers.length; i++) {
        const m = refMarkers[i]; if (!m) continue;
        const p = map.latLngToContainerPoint(m.getLatLng());
        const dx = p.x - cp.x, dy = p.y - cp.y;
        if (dx * dx + dy * dy <= r2) return false;
      }
    }
    return true;
  }

  function handleMapContextMenu(e) {
    const oe = e.originalEvent || {};
    if (oe.preventDefault) oe.preventDefault();
    closeBackupMenu();
    if (!e.latlng || !isBlankMapContextEvent(e)) { closeMapContextMenu(); return; }
    let clientX = Number(oe.clientX), clientY = Number(oe.clientY);
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      const rect = map.getContainer().getBoundingClientRect();
      const cp = e.containerPoint || { x: 0, y: 0 };
      clientX = rect.left + cp.x; clientY = rect.top + cp.y;
    }
    showMapContextMenu(clientX, clientY, e.latlng);
  }

  function showMapContextMenu(clientX, clientY, latlng) {
    const menu = $('#mapCtxMenu'); if (!menu || !latlng) return;
    mapCtxPoint = { lat: latlng.lat, lon: latlng.lng };
    const coordText = mapCtxPoint.lat.toFixed(6) + ', ' + mapCtxPoint.lon.toFixed(6);
    $('#mapCtxCoords').textContent = coordText;
    menu.style.left = '-9999px'; menu.style.top = '-9999px';
    menu.hidden = false;
    const pad = 8;
    const w = menu.offsetWidth || 242, h = menu.offsetHeight || 130;
    const x = Math.min(Math.max(pad, clientX), Math.max(pad, window.innerWidth - w - pad));
    const y = Math.min(Math.max(pad, clientY), Math.max(pad, window.innerHeight - h - pad));
    menu.style.left = x + 'px'; menu.style.top = y + 'px';
    setTimeout(() => { try { $('#mapCtxAddBtn').focus({ preventScroll: true }); } catch (_) {} }, 0);
  }

  function closeMapContextMenu() {
    const menu = $('#mapCtxMenu');
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    mapCtxPoint = null;
  }

  function makeDraftPickIcon() {
    return L.divIcon({
      className: 'pick-marker',
      html: '<span class="pick-dot"></span><span class="pick-pin">' + icon('plus') + '</span>',
      iconSize: [0, 0], iconAnchor: [0, 0],
    });
  }

  function clearDraftPick() {
    draftPick = null;
    if (draftPickMarker && map) { try { map.removeLayer(draftPickMarker); } catch (_) {} }
    draftPickMarker = null;
  }

  function syncDraftPick(lat, lon) {
    if (!draftPick) return;
    draftPick = { lat, lon };
    if (draftPickMarker) draftPickMarker.setLatLng([lat, lon]);
    $('#centerHint').textContent = '地图选点：' + lat.toFixed(6) + ', ' + lon.toFixed(6);
  }

  function legacyCopyText(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) { return false; }
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await Promise.race([
          navigator.clipboard.writeText(text),
          new Promise((_, reject) => setTimeout(() => reject(new Error('clipboard timeout')), 800)),
        ]);
        return true;
      }
    } catch (_) {}
    return legacyCopyText(text);
  }

  // ============================================================
  // Add / edit modal
  // ============================================================
  function setFormFromCandidate(c) {
    $('#fName').value = c.name || '';
    $('#fKind').value = c.kind === '公寓' ? '公寓' : '小区';
    $('#fRent').value = c.rent == null ? '' : c.rent;
    $('#fArea').value = c.area == null ? '' : c.area;
    $('#fRentMode').value = ['整租', '按间', '未注明'].includes(c.rentMode) ? c.rentMode : '未注明';
    $('#fRating').value = c.rating == null ? '' : c.rating;
    $('#fDistrict').value = c.district || '';
    $('#fAddress').value = c.address || '';
    $('#fLat').value = Number(c.lat).toFixed(6);
    $('#fLon').value = Number(c.lon).toFixed(6);
    $('#fStationPref').value = c.stationPreference || '';
    const ov = c.commuteOverride || {};
    $('#fOverrideMinutes').value = ov.minutes == null ? '' : ov.minutes;
    $('#fOverrideFare').value = ov.fare == null ? '' : ov.fare;
    $('#calibrateDetails').open = !!(ov.minutes != null || ov.fare != null);
  }
  function openAddModal(opts) {
    closeDrawer(); closeBackupMenu(); closeMobileSidebar(); closeMapContextMenu();
    modalMode = 'add'; editingId = null; lastFocusedBeforeModal = document.activeElement;
    clearDraftPick();
    const form = $('#candidateForm'); form.reset();
    $('#fKind').value = '小区'; $('#fRentMode').value = '整租';
    const center = map.getCenter();
    const pick = opts && Number.isFinite(Number(opts.lat)) && Number.isFinite(Number(opts.lon))
      ? { lat: Number(opts.lat), lon: Number(opts.lon) } : null;
    const lat = pick ? pick.lat : center.lat, lon = pick ? pick.lon : center.lng;
    $('#fLat').value = lat.toFixed(6); $('#fLon').value = lon.toFixed(6);
    $('#fName').value = ''; $('#fRent').value = ''; $('#fArea').value = ''; $('#fRating').value = ''; $('#fDistrict').value = ''; $('#fAddress').value = '';
    $('#fStationPref').value = '';
    $('#fOverrideMinutes').value = ''; $('#fOverrideFare').value = '';
    $('#calibrateDetails').open = false;
    if (pick) {
      draftPick = { lat, lon };
      draftPickMarker = L.marker([lat, lon], { icon: makeDraftPickIcon(), pane: 'markerPane', interactive: false, keyboard: false, zIndexOffset: 2600 }).addTo(map);
      $('#centerHint').textContent = '地图选点：' + lat.toFixed(6) + ', ' + lon.toFixed(6);
      $('#modalKicker').textContent = 'QUICK ADD · MAP PICK';
    } else {
      $('#centerHint').textContent = '当前地图中心：' + center.lat.toFixed(4) + ', ' + center.lng.toFixed(4);
      $('#modalKicker').textContent = 'NEW CANDIDATE';
    }
    $('#modalTitle').textContent = '添加候选'; $('#modalSaveBtn').textContent = '加入候选清单';
    hideFormError(); updateFormEstimate();
    $('#modalScrim').hidden = false;
    setTimeout(() => { try { $('#fName').focus(); } catch (_) {} }, 30);
  }
  function openEditModal(id) {
    const c = getCandidate(id); if (!c) return;
    closeBackupMenu(); closeMapContextMenu(); clearDraftPick(); modalMode = 'edit'; editingId = id; lastFocusedBeforeModal = document.activeElement;
    $('#candidateForm').reset(); setFormFromCandidate(c);
    const center = map.getCenter(); $('#centerHint').textContent = '当前地图中心：' + center.lat.toFixed(4) + ', ' + center.lng.toFixed(4);
    $('#modalKicker').textContent = 'EDIT CANDIDATE · ' + c.code; $('#modalTitle').textContent = '编辑候选'; $('#modalSaveBtn').textContent = '保存修改';
    hideFormError(); updateFormEstimate();
    $('#modalScrim').hidden = false;
    setTimeout(() => { try { $('#fName').focus(); $('#fName').select(); } catch (_) {} }, 30);
  }
  function closeModal() {
    if ($('#modalScrim').hidden) return;
    $('#modalScrim').hidden = true; modalMode = null; editingId = null;
    clearDraftPick();
    if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function' && document.body.contains(lastFocusedBeforeModal) && lastFocusedBeforeModal.offsetParent !== null) { try { lastFocusedBeforeModal.focus(); } catch (_) {} }
    lastFocusedBeforeModal = null;
  }
  function showFormError(msg) { const el = $('#formError'); el.textContent = msg; el.hidden = false; }
  function hideFormError() { const el = $('#formError'); el.hidden = true; el.textContent = ''; }
  function parseOptionalNumber(value) { const t = String(value == null ? '' : value).trim(); if (t === '') return null; const n = Number(t); return Number.isFinite(n) ? n : NaN; }
  function normalizeStationPreference(value) { return String(value == null ? '' : value).trim().replace(/站$/, ''); }
  function formCoordsValid(lat, lon) { return Number.isFinite(lat) && Number.isFinite(lon) && lat >= 30.65 && lat <= 31.95 && lon >= 120.85 && lon <= 122.15; }
  function updateFormEstimate() {
    const lat = Number($('#fLat').value), lon = Number($('#fLon').value);
    const box = $('#formEstimate'); const span = box.querySelector('span');
    const om = parseOptionalNumber($('#fOverrideMinutes').value), of = parseOptionalNumber($('#fOverrideFare').value);
    if (!formCoordsValid(lat, lon)) { box.classList.add('is-warn'); span.textContent = '请输入上海范围内的经纬度（纬度 30.65–31.95，经度 120.85–122.15）。'; return; }
    if (draftPick) syncDraftPick(lat, lon);
    const prefRaw = normalizeStationPreference($('#fStationPref').value);
    let pref = findPreferredStation(prefRaw);
    const prefMissing = !!prefRaw && !pref;
    if (pref && pref.name === TARGET.station) pref = null;
    const e = estimateCommute(lat, lon, pref ? pref.name : null);
    if (!e) { box.classList.add('is-warn'); span.textContent = '坐标无法估算通勤，请检查输入。'; return; }
    box.classList.toggle('is-warn', prefMissing);
    let txt = (pref ? '按首选站 ' + pref.name + ' 估算：' : (prefMissing ? '未找到站点「' + prefRaw + '」，按自动最优方案估算：' : '自动估算（步行或任一地铁站取更快）：')) + '单程约 ' + fmtMinutes(e.minutes) + ' 分钟 · ' + (e.mode === 'walk' ? '步行直达，无票价' : '地铁 ¥' + fmtMoney(e.fare) + '/程') + ' · 每月通勤约 ¥' + fmtMoney(e.monthlyCommute);
    if ((om != null && Number.isFinite(om)) || (of != null && Number.isFinite(of))) txt += ' · 保存后套用手动校准';
    span.textContent = txt;
  }
  function updateCenterHint() {
    if ($('#modalScrim').hidden || !map) return;
    if (modalMode === 'add' && draftPick) {
      $('#centerHint').textContent = '地图选点：' + draftPick.lat.toFixed(6) + ', ' + draftPick.lon.toFixed(6);
      return;
    }
    const c = map.getCenter(); $('#centerHint').textContent = '当前地图中心：' + c.lat.toFixed(4) + ', ' + c.lng.toFixed(4);
  }

  async function submitCandidateForm(ev) {
    ev.preventDefault(); hideFormError();
    const name = $('#fName').value.trim();
    const kind = $('#fKind').value === '公寓' ? '公寓' : '小区';
    const rent = parseOptionalNumber($('#fRent').value);
    const area = parseOptionalNumber($('#fArea').value);
    const rating = parseOptionalNumber($('#fRating').value);
    const rentMode = ['整租', '按间', '未注明'].includes($('#fRentMode').value) ? $('#fRentMode').value : '未注明';
    const district = $('#fDistrict').value.trim();
    const address = $('#fAddress').value.trim();
    const lat = parseOptionalNumber($('#fLat').value), lon = parseOptionalNumber($('#fLon').value);
    const stationPreference = normalizeStationPreference($('#fStationPref').value) || null;
    const om = parseOptionalNumber($('#fOverrideMinutes').value), of = parseOptionalNumber($('#fOverrideFare').value);
    const errs = [];
    if (!name) errs.push('请填写候选名称');
    if (rent == null || Number.isNaN(rent) || rent < 0) errs.push('月租需要填写为非负数字');
    if (area != null && (Number.isNaN(area) || area <= 0)) errs.push('面积如填写，需要大于 0');
    if (rating != null && (Number.isNaN(rating) || rating < 0 || rating > 5)) errs.push('初评需要在 0–5 分之间，或留空');
    if (!formCoordsValid(lat, lon)) errs.push('坐标需要在上海范围内（纬度 30.65–31.95，经度 120.85–122.15）');
    if (stationPreference && !findPreferredStation(stationPreference)) errs.push('首选地铁站未找到「' + stationPreference + '」，请填写内置站名或留空');
    if (om != null && (Number.isNaN(om) || om < 1 || om > 300)) errs.push('校准的单程分钟需要在 1–300 之间，或留空');
    if (of != null && (Number.isNaN(of) || of < 0 || of > 200)) errs.push('校准的单程票价需要在 0–200 元之间，或留空');
    if (!map) errs.push('地图尚未就绪，请稍后再试');
    if (errs.length) { showFormError(errs.join('；')); return; }
    const override = (om != null || of != null) ? { minutes: om == null ? null : Math.round(om), fare: of == null ? null : of } : null;
    const now = nowIso();
    let changedId = editingId;
    if (modalMode === 'add') {
      const c = {
        id: uid('cand'), code: nextCode(), sourceId: null, origin: 'manual', name, lat, lon, kind, rent,
        area: area == null ? null : area, district, address, rentMode, sourceType: null, sourceLabel: '手动添加',
        rating: rating == null ? null : Math.round(rating * 10) / 10, notes: '', photos: [], commuteOverride: override,
        stationPreference: stationPreference,
        createdAt: now, updatedAt: now,
      };
      state.candidates.push(c); changedId = c.id;
      await saveState(); closeModal();
      renderAllViews({ preserveListScroll: true });
      openCandidate(c.id);
      showToast('已添加候选 ' + c.code + ' · ' + c.name, 'success');
    } else if (modalMode === 'edit') {
      const c = getCandidate(editingId); if (!c) { closeModal(); return; }
      Object.assign(c, { name, kind, rent, area: area == null ? null : area, rating: rating == null ? null : Math.round(rating * 10) / 10, rentMode, district, address, lat, lon, commuteOverride: override, stationPreference, updatedAt: now });
      commuteCache.delete(c.id);
      await saveState(); closeModal();
      renderAllViews({ rerenderDrawer: true, preserveListScroll: true, preserveDrawerScroll: true });
      if (ui.selected && ui.selected.type === 'candidate' && ui.selected.id === c.id) { const cm = commuteFor(c); drawRoute(c, cm); if (!ui.selected || !$('#drawer').hidden) { /* keep current view; optional focus omitted */ } }
      showToast('已保存候选修改', 'success');
    }
  }

  // ============================================================
  // Backup / restore
  // ============================================================
  function blobToDataURL(blob) { return new Promise((resolve, reject) => { const fr = new FileReader(); fr.onload = () => resolve(String(fr.result)); fr.onerror = () => reject(fr.error || new Error('读取照片失败')); fr.readAsDataURL(blob); }); }
  function dataURLToBlob(dataUrl) {
    const parts = String(dataUrl).split(','); if (parts.length < 2) throw new Error('照片数据损坏');
    const mimeMatch = parts[0].match(/data:([^;]+);base64/i); const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
    const bin = atob(parts[1]); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  function dateStamp() { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()); }
  async function exportBackup() {
    try {
      showToast('正在打包备份，请稍候…', 'info', 1800);
      const photos = [];
      for (const c of state.candidates) for (const p of (c.photos || [])) {
        let blob = photoBlobs.get(p.id);
        if (!blob && db) { try { const rec = await dbGet(STORE_PHOTOS, p.id); blob = rec && rec.blob; } catch (_) {} }
        if (blob) photos.push({ id: p.id, candidateId: c.id, name: p.name, type: p.type, size: p.size, addedAt: p.addedAt, sha256: p.sha256 || null, dataUrl: await blobToDataURL(blob) });
      }
      const payload = { app: APP_ID, version: 1, exportedAt: nowIso(), note: 'Includes original archived photo bytes as base64 data URLs. Treat this file as private.', state: snapshotState(), photos };
      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
      const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = '落脚上海-租房备份-' + dateStamp() + '.json'; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 2500);
      showToast('已导出 ' + state.candidates.length + ' 个候选' + (photos.length ? '、' + photos.length + ' 张照片原图' : '') + '；备份含照片，请妥善保管', 'success', 4500);
    } catch (err) { console.error(err); showToast('导出失败：' + (err.message || err), 'error', 5000); }
  }
  function validateImportedState(data) {
    if (!data || data.app !== APP_ID || !data.state || !Array.isArray(data.state.candidates)) throw new Error('不是「落脚上海」的备份文件');
    if (Number(data.version) > 1) throw new Error('备份版本高于当前原型支持的版本');
    const raw = data.state.candidates.filter((c) => !(c && typeof c.id === 'string' && /^(user-|wechat-)/.test(c.id)));
    const seenIds = new Set();
    const candidates = raw.map((c, i) => {
      if (!c || typeof c !== 'object') throw new Error('第 ' + (i + 1) + ' 条候选格式有误');
      const name = String(c.name == null ? '' : c.name).trim(); const lat = Number(c.lat), lon = Number(c.lon), rent = Number(c.rent);
      if (!name) throw new Error('第 ' + (i + 1) + ' 条候选缺少名称');
      if (!formCoordsValid(lat, lon)) throw new Error('第 ' + (i + 1) + ' 条候选坐标不在上海范围内');
      if (!Number.isFinite(rent) || rent < 0) throw new Error('第 ' + (i + 1) + ' 条候选月租无效');
      let id = String(c.id || uid('cand')); if (seenIds.has(id)) id = uid('cand'); seenIds.add(id);
      const rating = c.rating == null || c.rating === '' ? null : Number(c.rating);
      if (rating != null && (!Number.isFinite(rating) || rating < 0 || rating > 5)) throw new Error('第 ' + (i + 1) + ' 条候选评级无效');
      return {
        id, code: String(c.code || String(i + 1).padStart(2, '0')), sourceId: c.sourceId == null ? null : Number(c.sourceId), origin: c.origin === 'manual' ? 'manual' : 'reference',
        name, lat, lon, kind: c.kind === '公寓' ? '公寓' : '小区', rent, area: (c.area == null || c.area === '') ? null : (Number.isFinite(Number(c.area)) && Number(c.area) > 0 ? Number(c.area) : null),
        district: String(c.district || ''), address: String(c.address || ''), rentMode: ['整租', '按间'].includes(c.rentMode) ? c.rentMode : '未注明',
        sourceType: c.sourceType || null, sourceLabel: c.sourceLabel || (c.origin === 'manual' ? '手动添加' : '参考站公开数据'),
        rating, notes: typeof c.notes === 'string' ? c.notes : '',
        photos: Array.isArray(c.photos) ? c.photos.filter((p) => p && p.id).map((p) => ({ id: String(p.id), name: String(p.name || '现场照片'), type: String(p.type || 'image/jpeg'), size: Number(p.size) || 0, addedAt: p.addedAt || nowIso(), sha256: p.sha256 || null })) : [],
        commuteOverride: c.commuteOverride && typeof c.commuteOverride === 'object' ? { minutes: c.commuteOverride.minutes == null ? null : Number(c.commuteOverride.minutes), fare: c.commuteOverride.fare == null ? null : Number(c.commuteOverride.fare) } : null,
        stationPreference: c.stationPreference ? String(c.stationPreference) : null,
        createdAt: c.createdAt || nowIso(), updatedAt: c.updatedAt || c.createdAt || nowIso(),
      };
    });
    const validPhotoIds = new Set();
    const photos = (Array.isArray(data.photos) ? data.photos : []).map((p) => {
      if (!p || !p.id || typeof p.dataUrl !== 'string' || !p.dataUrl.startsWith('data:')) throw new Error('备份中的照片存档数据损坏');
      const blob = dataURLToBlob(p.dataUrl); validPhotoIds.add(String(p.id));
      return { id: String(p.id), candidateId: String(p.candidateId || ''), originalName: String(p.name || '现场照片'), type: String(p.type || blob.type || 'image/jpeg'), size: Number(p.size) || blob.size, addedAt: p.addedAt || nowIso(), sha256: p.sha256 || null, blob };
    });
    candidates.forEach((c) => { c.photos = c.photos.filter((p) => validPhotoIds.has(p.id)); });
    const nextCode = Math.max(Number(data.state.nextCode) || 1, nextCodeFromCandidates(candidates));
    return { candidates, photos, nextCode, installedBundles: Array.isArray(data.state.installedBundles) ? data.state.installedBundles.map(String).filter((b) => !b.startsWith('wechat-')) : [] };
  }
  async function importBackupFile(file) {
    try {
      const text = await file.text(); let data; try { data = JSON.parse(text); } catch (_) { throw new Error('文件不是有效的 JSON'); }
      const parsed = validateImportedState(data);
      if (!window.confirm('导入将替换当前 ' + state.candidates.length + ' 个候选及其照片存档，且不可撤销。\n建议先导出当前备份。确定导入吗？')) return;
      revokeAllPhotoURLs(); photoBlobs.clear();
      try { await dbClear(STORE_PHOTOS); await dbClear(STORE_STATE); } catch (err) { console.warn('clear before import', err); }
      for (const p of parsed.photos) {
        photoBlobs.set(p.id, p.blob);
        try { await dbPut(STORE_PHOTOS, { id: p.id, candidateId: p.candidateId, originalName: p.originalName, type: p.type, size: p.size, addedAt: p.addedAt, sha256: p.sha256 || null, blob: p.blob }); }
        catch (err) { console.warn('restore photo failed', err); showToast('部分照片写入本地存储失败，请检查浏览器存储。', 'warn', 5000); break; }
      }
      state = { version: 2, nextCode: parsed.nextCode, candidates: parsed.candidates, installedBundles: parsed.installedBundles };
      commuteCache.clear(); refEstimateCache.fill(undefined);
      const drawer = $('#drawer'); drawer.hidden = true; drawer.setAttribute('aria-hidden', 'true'); drawer.innerHTML = ''; ui.selected = null; document.body.classList.remove('drawer-open', 'has-selection'); clearRoute();
      resetFiltersState();
      await ensureBundledSeeds();
      await saveState();
      renderAllViews({ preserveListScroll: false });
      fitInitialView();
      const archivedCount = state.candidates.reduce((n, c) => n + ((c.photos && c.photos.length) || 0), 0);
      showToast('已导入 ' + state.candidates.length + ' 个候选、' + archivedCount + ' 张照片原图', 'success', 4200);
    } catch (err) { console.error(err); showToast('导入失败：' + (err.message || '未知错误'), 'error', 5200); }
  }
  async function resetToSeeds() {
    if (!window.confirm('恢复初始示例将清除当前 ' + state.candidates.length + ' 个候选、评级、备忘和全部照片存档，且不可撤销。\n建议先导出备份。确定恢复吗？')) return;
    revokeAllPhotoURLs(); photoBlobs.clear(); commuteCache.clear(); refEstimateCache.fill(undefined);
    try { await dbClear(STORE_PHOTOS); await dbClear(STORE_STATE); } catch (err) { console.warn(err); }
    state = makeSeedState(); await ensureBundledSeeds(); await saveState();
    const drawer = $('#drawer'); drawer.hidden = true; drawer.setAttribute('aria-hidden', 'true'); drawer.innerHTML = ''; ui.selected = null; document.body.classList.remove('drawer-open', 'has-selection'); clearRoute();
    resetFiltersState();
    renderAllViews({ preserveListScroll: false });
    fitInitialView();
    showToast('已恢复初始内容：11 个参考示例 + 内置测试房源（含照片）', 'info', 4200);
  }

  // ============================================================
  // Mobile sidebar / legend / toasts
  // ============================================================
  function openMobileSidebar() {
    if (window.innerWidth >= 1024) return;
    document.body.classList.add('sidebar-open');
    $('#sidebar').inert = false;
    renderAllViews({ preserveListScroll: true });
  }
  function closeMobileSidebar() {
    document.body.classList.remove('sidebar-open');
    if (window.innerWidth < 1024) $('#sidebar').inert = true;
  }
  function syncResponsive() {
    if (window.innerWidth >= 1024) { document.body.classList.remove('sidebar-open'); $('#sidebar').inert = false; }
    else if (!document.body.classList.contains('sidebar-open')) $('#sidebar').inert = true;
    updateCenterHint();
  }
  function showToast(message, type, duration) {
    const region = $('#toastRegion'); if (!region) return;
    const el = document.createElement('div'); el.className = 'toast ' + (type === 'success' ? '' : (type || 'info'));
    el.innerHTML = toastIcon(type) + '<span>' + esc(message) + '</span>';
    region.appendChild(el);
    while (region.children.length > 3) region.removeChild(region.firstElementChild);
    setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, duration || 3200);
  }
  function closeBackupMenu() { const m = $('#backupMenu'); if (m && !m.hidden) { m.hidden = true; $('#backupBtn').setAttribute('aria-expanded', 'false'); } }
  function resetFiltersState() {
    ui.filters = { search: '', type: 'all', maxRent: null, minRating: 0, photoOnly: false };
    ui.sort = 'default';
    syncFilterControls();
  }

  // ============================================================
  // Events
  // ============================================================
  function bindUI() {
    const sidebar = $('#sidebar');
    // Filters
    $('#searchInput').addEventListener('input', (e) => { ui.filters.search = e.target.value; renderAllViews({ preserveListScroll: false }); });
    $('#typeFilter').addEventListener('click', (e) => { const b = e.target.closest('button[data-type]'); if (!b) return; ui.filters.type = b.dataset.type; renderAllViews({ preserveListScroll: false }); });
    $('#ratingChips').addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.id === 'photoFilter') { ui.filters.photoOnly = !ui.filters.photoOnly; renderAllViews({ preserveListScroll: false }); return; }
      if (b.dataset.rating == null) return;
      ui.filters.minRating = Number(b.dataset.rating); renderAllViews({ preserveListScroll: false });
    });
    $('#rentRange').addEventListener('input', (e) => {
      const v = Number(e.target.value); rentBound = computeRentBound();
      ui.filters.maxRent = v >= rentBound ? null : v;
      renderAllViews({ preserveListScroll: false });
    });
    $('#pinSizeRange').addEventListener('input', (e) => { ui.pinSize = Number(e.target.value); applyPinSize(); });
    $('#refSizeRange').addEventListener('input', (e) => { ui.refSize = Number(e.target.value); applyRefSize(); });
    $('#focusPrivacyToggle').addEventListener('click', () => {
      ui.privacy = !ui.privacy;
      applyPrivacyMode();
      if (!$('#drawer').hidden) rerenderDrawer({ preserveScroll: true });
    });
    $('#sortSelect').addEventListener('change', (e) => { ui.sort = e.target.value; renderAllViews({ preserveListScroll: true }); });
    $('#candidateList').addEventListener('click', (e) => {
      if (e.target.closest('[data-action="clear-filters"]')) { resetFiltersState(); renderAllViews({ preserveListScroll: false }); return; }
      const card = e.target.closest('.cand-card'); if (card) openCandidate(card.dataset.id);
    });

    // Layers
    $('#toggleRefs').addEventListener('click', () => { ui.layers.refs = !ui.layers.refs; syncLayerVisibility(); });
    $('#toggleMetro').addEventListener('click', () => { ui.layers.metro = !ui.layers.metro; syncLayerVisibility(); });
    $('#toggleIso').addEventListener('click', () => { ui.layers.iso = !ui.layers.iso; syncLayerVisibility(); });
    $('#isoLegend').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-iso-band]');
      if (chip) {
        const id = chip.dataset.isoBand;
        if (ui.isoBands.has(id)) ui.isoBands.delete(id); else ui.isoBands.add(id);
        syncIsoBandLayers();
        return;
      }
      if (e.target.closest('#isoAllBands')) {
        ISO_BAND_IDS.forEach((id) => ui.isoBands.add(id));
        syncIsoBandLayers();
      }
    });
    $('#legendModeSwitch').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-mode]'); if (!b || b.dataset.mode === ui.refColor) return;
      ui.refColor = b.dataset.mode; refreshRefColors(); updateLegend();
    });
    $('#legendToggle').addEventListener('click', () => { ui.legendOpen = !ui.legendOpen; applyLegendState(); });

    // Map tools
    $('#addCandidateBtn').addEventListener('click', () => openAddModal());
    $('#mapCtxAddBtn').addEventListener('click', () => {
      const pt = mapCtxPoint ? { lat: mapCtxPoint.lat, lon: mapCtxPoint.lon } : null;
      closeMapContextMenu();
      if (pt) openAddModal(pt);
    });
    $('#mapCtxCopyBtn').addEventListener('click', async () => {
      if (!mapCtxPoint) return;
      const text = mapCtxPoint.lat.toFixed(6) + ', ' + mapCtxPoint.lon.toFixed(6);
      closeMapContextMenu();
      const ok = await copyTextToClipboard(text);
      showToast(ok ? '已复制坐标 ' + text : '复制失败，请手动记录坐标 ' + text, ok ? 'success' : 'warn');
    });
    $('#backupBtn').addEventListener('click', (e) => { e.stopPropagation(); const m = $('#backupMenu'); const willOpen = m.hidden; m.hidden = !willOpen; $('#backupBtn').setAttribute('aria-expanded', String(willOpen)); });
    $('#backupMenu').addEventListener('click', async (e) => {
      const item = e.target.closest('[data-backup-action]'); if (!item) return;
      const action = item.dataset.backupAction; closeBackupMenu();
      if (action === 'export') await exportBackup();
      else if (action === 'import') { $('#importInput').value = ''; $('#importInput').click(); }
      else if (action === 'reset') await resetToSeeds();
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.map-tools')) closeBackupMenu();
      if (!e.target.closest('#mapCtxMenu')) closeMapContextMenu();
    });
    document.addEventListener('contextmenu', (e) => {
      if (!e.target.closest('#map') && !e.target.closest('#mapCtxMenu')) closeMapContextMenu();
    });
    $('#importInput').addEventListener('change', async (e) => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) await importBackupFile(f); });

    // Mobile sidebar
    $('#mobileMenuBtn').addEventListener('click', openMobileSidebar);
    $('#sidebarScrim').addEventListener('click', closeMobileSidebar);

    // Drawer delegation
    const drawer = $('#drawer');
    drawer.addEventListener('click', (e) => {
      const actionEl = e.target.closest('[data-action]'); if (!actionEl || !drawer.contains(actionEl)) return;
      const action = actionEl.dataset.action;
      if (action === 'close') { closeDrawer(); return; }
      if (action === 'edit') { const c = selectedCandidate(); if (c) openEditModal(c.id); return; }
      if (action === 'delete') { const c = selectedCandidate(); if (c) deleteCandidate(c.id); return; }
      if (action === 'rate') { const c = selectedCandidate(); if (c) setRating(c.id, Number(actionEl.dataset.star)); return; }
      if (action === 'pick-photos') { $('#photoInput').value = ''; $('#photoInput').click(); return; }
      if (action === 'view-photo') { openLightbox(actionEl.dataset.photoId); return; }
      if (action === 'remove-photo') { removePhoto(actionEl.dataset.photoId); return; }
      if (action === 'add-reference') { const idx = Number(actionEl.dataset.index); if (Number.isFinite(idx)) addOrViewReference(idx); return; }
    });
    drawer.addEventListener('input', (e) => {
      if (e.target && e.target.id === 'notesInput') {
        const c = selectedCandidate(); if (!c) return;
        c.notes = e.target.value; c.updatedAt = nowIso();
        const hint = $('#autosaveHint'); if (hint) hint.textContent = '保存中…';
        scheduleNotesSave();
      }
    });
    drawer.addEventListener('focusout', (e) => { if (e.target && e.target.id === 'notesInput') { clearTimeout(notesSaveTimer); saveState().then((ok) => { const h = $('#autosaveHint'); if (h) h.textContent = ok ? '已保存' : '仅本次有效'; }); } });
    drawer.addEventListener('dragover', (e) => { if (e.target.closest && e.target.closest('.photos-section') && selectedCandidate()) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; const dz = e.target.closest('.photo-dropzone'); if (dz) dz.classList.add('dragover'); } });
    drawer.addEventListener('dragleave', (e) => { if (e.target.closest) { const dz = e.target.closest('.photo-dropzone'); if (dz) dz.classList.remove('dragover'); } });
    drawer.addEventListener('drop', (e) => { if (e.target.closest && e.target.closest('.photos-section') && selectedCandidate()) { e.preventDefault(); $$('.dragover', drawer).forEach((x) => x.classList.remove('dragover')); if (e.dataTransfer && e.dataTransfer.files) handlePhotoFiles(e.dataTransfer.files); } });
    $('#photoInput').addEventListener('change', async (e) => { const files = e.target.files; if (files && files.length) await handlePhotoFiles(files); e.target.value = ''; });

    // Modal
    $('#modalCloseBtn').addEventListener('click', closeModal);
    $('#modalCancelBtn').addEventListener('click', closeModal);
    $('#modalScrim').addEventListener('mousedown', (e) => { if (e.target === $('#modalScrim')) closeModal(); });
    $('#candidateForm').addEventListener('submit', submitCandidateForm);
    $('#useCenterBtn').addEventListener('click', () => { if (!map) return; const c = map.getCenter(); $('#fLat').value = c.lat.toFixed(6); $('#fLon').value = c.lng.toFixed(6); updateFormEstimate(); });
    ['fLat', 'fLon', 'fStationPref', 'fOverrideMinutes', 'fOverrideFare'].forEach((id) => $('#' + id).addEventListener('input', updateFormEstimate));

    // Lightbox
    $('#lightboxClose').addEventListener('click', closeLightbox);
    $('#lightbox').addEventListener('click', (e) => { if (e.target === $('#lightbox')) closeLightbox(); });

    // Keyboard
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || e.key === 'Esc') {
        if (!$('#lightbox').hidden) { closeLightbox(); return; }
        if (!$('#modalScrim').hidden) { closeModal(); return; }
        if (!$('#mapCtxMenu').hidden) { closeMapContextMenu(); return; }
        if (!$('#backupMenu').hidden) { closeBackupMenu(); return; }
        if (document.body.classList.contains('sidebar-open')) { closeMobileSidebar(); return; }
        if (ui.selected) { closeDrawer(); return; }
      }
      if (e.key === 'Tab' && !$('#modalScrim').hidden) trapFocus(e, $('#modalCard'));
    });

    window.addEventListener('resize', debounce(syncResponsive, 120));
    window.addEventListener('resize', closeMapContextMenu);
    window.addEventListener('blur', closeMapContextMenu);
  }
  function trapFocus(e, container) {
    const focusable = $$('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, a[href]', container).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  // ============================================================
  // Boot
  // ============================================================
  async function boot() {
    bindUI();
    applyPinSize();
    applyRefSize();
    try { state = makeSeedState(); } catch (_) {}
    await initData();
    // Defensive: make sure an empty state still has a usable next code.
    if (!state.nextCode) state.nextCode = nextCodeFromCandidates(state.candidates);
    $$('.layer-count').forEach((el) => { el.textContent = fmtInt(RENTALS.length); });
    ui.filters.maxRent = null; ui.sort = 'default'; ui.selected = null;
    try { buildMap(); } catch (err) { console.error('map build failed', err); showToast('地图加载失败：' + (err.message || err), 'error', 6000); }
    applyPrivacyMode();
    applyLegendState();
    syncRentControls();
    syncFilterControls();
    renderAllViews({ preserveListScroll: false });
    syncResponsive();
    // Opt-in read-only-ish hook for automated verification; not used by the normal UI.
    if (new URLSearchParams(window.location.search).has('debug')) {
      window.__LUOJIAO_DEBUG__ = {
        getMap: () => map, getState: () => state, getUI: () => ui,
        priceColorFor: (v) => priceColor(v), candidateToneForRent: (rent) => candidateRentTone(rent),
        formatRiceTokens: (n) => formatRiceTokens(n),
      };
    }
    // On a narrow initial screen the list starts folded away; on desktop it is always visible.
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
