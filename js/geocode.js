// 地名 ↔ 座標：Nominatim
// 使用規範：全站每秒最多 1 次、不可邊打字邊查（只在按「搜尋」時呼叫）、結果要快取。
const BASE = 'https://nominatim.openstreetmap.org';
const MIN_INTERVAL_MS = 1100;
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;
const COUNTRY = 'tw';

// ---------- 全站排隊：上一個請求結束後至少隔 1.1 秒才送下一個 ----------
let chain = Promise.resolve();
let lastAt = 0;
function throttled(task) {
  const run = chain.then(async () => {
    const wait = lastAt + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try { return await task(); } finally { lastAt = Date.now(); }
  });
  chain = run.catch(() => {});
  return run;
}

// ---------- localStorage 快取 ----------
function cacheGet(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return undefined;
    const { t, v } = JSON.parse(raw);
    if (Date.now() - t > CACHE_TTL_MS) { localStorage.removeItem(key); return undefined; }
    return v;
  } catch { return undefined; }
}
function cacheSet(key, v) {
  try { localStorage.setItem(key, JSON.stringify({ t: Date.now(), v })); } catch { /* 空間滿就不快取 */ }
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (res.status === 429) throw new Error('地名查詢太頻繁，請稍候再試');
  if (!res.ok) throw new Error(`地名查詢失敗（${res.status}）`);
  return res.json();
}

/** 原始 Nominatim /search（走同一個全站節流），給 poi.js 當 Overpass 的備援 */
export function nominatimSearchRaw(params) {
  const p = new URLSearchParams({ format: 'jsonv2', 'accept-language': 'zh-TW', ...params });
  return throttled(() => getJson(`${BASE}/search?${p}`));
}

/** 把 Nominatim 的 address 物件縮成「桃園市中壢區」這種短地址 */
export function shortAddress(a = {}) {
  // 台灣的 OSM 資料：市/縣在 city/county，區/鄉鎮在 town 或 city_district，suburb 常是「里」
  const parts = [a.city || a.county || a.state, a.town || a.city_district || a.district || a.suburb || a.village];
  return [...new Set(parts.filter(Boolean))].join('');
}

const isStation = (r) => (r.category || r.class) === 'railway' && ['station', 'halt', 'stop'].includes(r.type);

function toPlace(r) {
  const a = r.address || {};
  const area = shortAddress(a);
  const road = a.road ? `${a.road}${a.house_number ? String(a.house_number).replace(/號$/, '') + '號' : ''}` : '';
  let name = r.name || road || area || r.display_name?.split(',')[0] || '';
  // OSM 的車站名稱常只有「中壢」，補上「站」比較好認
  if (isStation(r) && name && !name.endsWith('站')) name += '站';
  // 完整地址：縣市＋區＋路名門牌（沒有路名就用地名）
  // 路沒有名字時：縣市區＋里＋社區／聚落名，例如「桃園市中壢區洽溪里 悅新西雅圖」
  const li = a.suburb && !area.includes(a.suburb) ? a.suburb : '';
  const locality = [r.name, a.neighbourhood, a.residential, a.hamlet, a.quarter].find((x) => x && x !== area && x !== li) || '';
  const address = road ? `${area}${road}` : [`${area}${li}`, locality].filter(Boolean).join(' ');
  return {
    name,
    area,
    address,
    display: r.display_name || name,
    lat: Number(r.lat),
    lng: Number(r.lon),
  };
}

/**
 * 依關鍵字搜尋地點
 * @param {string} q
 * @param {{viewbox?:[number,number,number,number]}} [opts] viewbox = [西經, 北緯, 東經, 南緯]
 * @returns {Promise<Array<{name,area,display,lat,lng}>>}
 */
export async function searchPlace(q, { viewbox } = {}) {
  q = q.trim();
  if (!q) return [];
  const vb = viewbox ? viewbox.map((n) => n.toFixed(2)).join(',') : '';
  const key = `mm:geo2:${COUNTRY}:${vb}:${q}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const params = new URLSearchParams({
    q, format: 'jsonv2', addressdetails: '1', limit: '5', countrycodes: COUNTRY, 'accept-language': 'zh-TW',
  });
  // 以目前地圖範圍為優先（不限制在範圍內）
  if (vb) params.set('viewbox', vb);
  let data = await throttled(() => getJson(`${BASE}/search?${params}`));

  // Nominatim 對中文斷詞不佳：「中壢車站」常找不到名為「中壢」的車站，此時改查「中壢」並把車站排前面
  const m = q.match(/^(.+?)(?:火車站|高鐵站|捷運站|車站|站)$/);
  if (m && !data.some((r) => isStation(r) && (r.name || '').includes(m[1]))) {
    params.set('q', m[1]);
    const more = await throttled(() => getJson(`${BASE}/search?${params}`));
    data = [...more.filter(isStation), ...data, ...more.filter((r) => !isStation(r))];
  }

  const seen = new Set();
  const places = data.map(toPlace).filter((p) => {
    const k = `${p.name}@${p.lat.toFixed(3)},${p.lng.toFixed(3)}`;
    return seen.has(k) ? false : seen.add(k);
  }).slice(0, 6);
  cacheSet(key, places);
  return places;
}

/**
 * 座標轉地址（點地圖、拖曳、顯示中間點地址時用）
 * @returns {Promise<{name,area,display,lat,lng}|null>}
 */
export async function reversePlace(lat, lng) {
  const key = `mm:rev2:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = cacheGet(key);
  if (hit !== undefined) return hit;
  const params = new URLSearchParams({
    lat: lat.toFixed(6), lon: lng.toFixed(6), format: 'jsonv2', addressdetails: '1', zoom: '18', 'accept-language': 'zh-TW',
  });
  const data = await throttled(() => getJson(`${BASE}/reverse?${params}`));
  const place = data && !data.error ? toPlace(data) : null;
  cacheSet(key, place);
  return place;
}
