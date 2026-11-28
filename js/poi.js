// 候選碰面地點：Overpass API（滿載時退避重試，仍失敗則改用 Nominatim 類別搜尋）
// 只在按「找中間點」時查詢；結果快取（目前存 localStorage，接上 Firestore 後改存 poiCache）。
import { nominatimSearchRaw } from './geocode.js';
import { haversineM } from './midpoint.js';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const TIMEOUT_MS = 8000;
const BACKOFF_MS = [800, 1600]; // 伺服器滿載（429/502/503/504）時的重試間隔
const OVERPASS_COOLDOWN_MS = 2 * 60 * 1000; // 整輪失敗後，這段時間內直接走備援，避免每個半徑都重試一輪
let overpassDownUntil = 0;
const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;

export const TYPE_LABELS = { station: '車站', cafe: '咖啡廳', restaurant: '餐廳', origin: '出發地' };

// 每種類型對應的 Overpass 篩選條件（都要有名字）
const SELECTORS = {
  station: ['["railway"~"^(station|halt)$"]["name"]', '["public_transport"="station"]["name"]'],
  cafe: ['["amenity"="cafe"]["name"]'],
  restaurant: ['["amenity"="restaurant"]["name"]'],
};

/** 快取 key：中心取到小數第 3 位 + 半徑 + 類型 */
export function poiCacheKey(center, radiusM, categories) {
  return `${center.lat.toFixed(3)},${center.lng.toFixed(3)}_${radiusM}_${[...categories].sort().join('+')}`;
}

// ---------- 快取（可替換成 Firestore） ----------
const localCache = {
  async get(key) {
    try {
      const raw = localStorage.getItem(`mm:poi:${key}`);
      if (!raw) return null;
      const { fetchedAt, pois } = JSON.parse(raw);
      return Date.now() - fetchedAt > CACHE_TTL_MS ? null : pois;
    } catch { return null; }
  },
  async set(key, pois) {
    try { localStorage.setItem(`mm:poi:${key}`, JSON.stringify({ fetchedAt: Date.now(), pois })); } catch { /* 空間滿 */ }
  },
};
let cache = localCache;
/**
 * 登入後接上 Firestore poiCache：先查本機，再查 Firestore；寫入時兩邊都寫。
 * 傳 null 則只用本機快取。
 * @param {{get:(key:string)=>Promise<Array|null>, set:(key:string, pois:Array)=>Promise<void>}|null} remote
 */
export function setPoiCache(remote) {
  cache = !remote ? localCache : {
    async get(key) {
      const local = await localCache.get(key);
      if (local) return local;
      const hit = await remote.get(key).catch((err) => { console.warn('poiCache 讀取失敗：', err.message); return null; });
      if (hit) await localCache.set(key, hit);
      return hit;
    },
    async set(key, pois) {
      await localCache.set(key, pois);
      await remote.set(key, pois).catch((err) => console.warn('poiCache 寫入失敗：', err.message));
    },
  };
}

export function buildQuery(center, radiusM, categories) {
  const around = `(around:${Math.round(radiusM)},${center.lat.toFixed(6)},${center.lng.toFixed(6)})`;
  const lines = categories.flatMap((cat) => (SELECTORS[cat] ?? []).map((sel) => `  nwr${sel}${around};`));
  return `[out:json][timeout:25];\n(\n${lines.join('\n')}\n);\nout center tags;`;
}

function classify(tags) {
  if (['station', 'halt'].includes(tags.railway) || tags.public_transport === 'station') return 'station';
  if (tags.amenity === 'cafe') return 'cafe';
  if (tags.amenity === 'restaurant') return 'restaurant';
  return null;
}

export function parseElements(elements) {
  const out = [];
  for (const el of elements ?? []) {
    const tags = el.tags ?? {};
    const lat = el.lat ?? el.center?.lat;
    const lng = el.lon ?? el.center?.lon;
    const type = classify(tags);
    let name = tags['name:zh-TW'] || tags['name:zh'] || tags.name;
    if (lat == null || lng == null || !type || !name) continue;
    if (type === 'station' && tags.railway && !name.endsWith('站')) name += '站';
    out.push({ name, type, lat, lng, osmId: `${el.type}/${el.id}` });
  }
  return out;
}

async function postQuery(endpoint, query, ctrl) {
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: query }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const err = new Error([429, 502, 503, 504].includes(res.status) ? `伺服器忙碌（${res.status}）` : `HTTP ${res.status}`);
      err.busy = [429, 502, 503, 504].includes(res.status);
      throw err;
    }
    return await res.json();
  } catch (err) {
    if (err.name === 'AbortError') throw Object.assign(new Error('逾時'), { busy: true });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 同時向各 Overpass 端點送出，取最先成功的（其餘中止）。
 * 若全部很快就回「忙碌」，以指數退避再試；若是慢慢逾時就不再重試，交給備援。
 */
async function overpass(query) {
  let lastErr;
  for (let round = 0; round <= BACKOFF_MS.length; round++) {
    if (round > 0) await sleep(BACKOFF_MS[round - 1]);
    const t0 = Date.now();
    const ctrls = ENDPOINTS.map(() => new AbortController());
    try {
      const data = await Promise.any(ENDPOINTS.map((ep, i) => postQuery(ep, query, ctrls[i])));
      ctrls.forEach((c) => c.abort());
      return data;
    } catch (agg) {
      const errs = agg.errors ?? [agg];
      lastErr = errs[0];
      const retryable = errs.every((e) => e.busy || e instanceof TypeError);
      if (!retryable || Date.now() - t0 > 3000) break;
    }
  }
  throw Object.assign(lastErr ?? new Error('地點查詢失敗'), { busy: true });
}

// Nominatim 的類別片語（special phrases），Overpass 全掛時的備援
const NOMINATIM_PHRASES = { station: 'railway station', cafe: 'cafe', restaurant: 'restaurant' };

async function nominatimFallback(center, radiusM, categories) {
  const dLat = radiusM / 111320;
  const dLng = radiusM / (111320 * Math.cos((center.lat * Math.PI) / 180));
  const viewbox = [center.lng - dLng, center.lat + dLat, center.lng + dLng, center.lat - dLat].map((n) => n.toFixed(5)).join(',');
  const out = [];
  for (const cat of categories) {
    const q = NOMINATIM_PHRASES[cat];
    if (!q) continue;
    const rows = await nominatimSearchRaw({ q, viewbox, bounded: '1', limit: '40' });
    for (const r of rows) {
      const lat = Number(r.lat);
      const lng = Number(r.lon);
      if (!r.name || haversineM(center, { lat, lng }) > radiusM) continue;
      const name = cat === 'station' && !r.name.endsWith('站') ? `${r.name}站` : r.name;
      out.push({ name, type: cat, lat, lng, osmId: `${r.osm_type}/${r.osm_id}` });
    }
  }
  return out;
}

/**
 * 查詢中心半徑內的候選地點
 * @returns {Promise<Array<{name,type,lat,lng,osmId}>>}
 */
export async function fetchPois(center, radiusM, categories) {
  const key = poiCacheKey(center, radiusM, categories);
  const hit = await cache.get(key).catch(() => null);
  if (hit) return hit;

  let pois;
  try {
    if (Date.now() < overpassDownUntil) throw new Error('Overpass 稍早無回應，暫時略過');
    const data = await overpass(buildQuery(center, radiusM, categories));
    pois = parseElements(data.elements);
  } catch (err) {
    if (err.busy || err instanceof TypeError) overpassDownUntil = Date.now() + OVERPASS_COOLDOWN_MS;
    console.warn('Overpass 失敗，改用 Nominatim 類別搜尋：', err.message);
    pois = await nominatimFallback(center, radiusM, categories);
    // 備援結果不完整，不寫入快取，下次仍優先嘗試 Overpass
    return pois;
  }
  await cache.set(key, pois).catch(() => {});
  return pois;
}
