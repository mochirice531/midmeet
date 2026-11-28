// 交通時間矩陣與路線：OSRM 公開服務（FOSSGIS routing.openstreetmap.de）
// 座標格式為「經度,緯度」。
const BASES = {
  driving: 'https://routing.openstreetmap.de/routed-car',
  cycling: 'https://routing.openstreetmap.de/routed-bike',
  foot: 'https://routing.openstreetmap.de/routed-foot',
};
const TABLE_TIMEOUT_MS = 15000;
const ROUTE_TIMEOUT_MS = 15000;

const base = (profile) => BASES[profile] ?? BASES.driving;
const lngLat = (p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`;

const RETRY_MS = [1000, 2500]; // 429／503（請求太頻繁、暫時忙碌）時的重試間隔
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, timeoutMs) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getJsonOnce(url, timeoutMs);
    } catch (err) {
      if (!err.retryable || attempt >= RETRY_MS.length) throw err;
      await sleep(RETRY_MS[attempt]);
    }
  }
}

async function getJsonOnce(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (res.status === 429 || res.status === 503) {
      throw Object.assign(new Error(res.status === 429 ? '請求太頻繁' : '服務暫時忙碌'), { retryable: true });
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error(data?.message || `HTTP ${res.status}`);
    if (data.code !== 'Ok') throw new Error(data.message || data.code);
    return data;
  } catch (err) {
    throw err.name === 'AbortError' ? new Error('逾時') : err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 參與者 → 候選點的時間（秒）與距離（公尺）矩陣
 * @returns {Promise<{durations:number[][], distances:number[][]}>} [參與者][候選點]
 */
export async function fetchTable(participants, candidates, profile = 'driving') {
  const coords = [...participants, ...candidates].map(lngLat).join(';');
  const sources = participants.map((_, i) => i).join(';');
  const destinations = candidates.map((_, j) => participants.length + j).join(';');
  const url = `${base(profile)}/table/v1/driving/${coords}?sources=${sources}&destinations=${destinations}&annotations=duration,distance`;
  const data = await getJson(url, TABLE_TIMEOUT_MS);
  return { durations: data.durations, distances: data.distances ?? null };
}

/**
 * 單一路線
 * @returns {Promise<{coords:Array<[number,number]>, duration:number, distance:number}>} coords 為 [lat,lng]
 */
export async function fetchRoute(from, to, profile = 'driving') {
  const url = `${base(profile)}/route/v1/driving/${lngLat(from)};${lngLat(to)}?overview=full&geometries=geojson`;
  const data = await getJson(url, ROUTE_TIMEOUT_MS);
  const r = data.routes[0];
  return {
    coords: r.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
    duration: r.duration,
    distance: r.distance,
  };
}
