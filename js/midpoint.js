// 中間點演算法（純函式，不碰 DOM、不直接連網；網路呼叫由 computeMidpoint 的 deps 注入）
// 距離與時間全部由圖資服務或本檔的估算計算。

export const SEARCH_RADII = [1500, 3000, 6000]; // 公尺，依序擴大
export const MIN_CANDIDATES = 5;
export const MAX_CANDIDATES = 30;
export const MAX_COORDS = 40; // OSRM table 參與者 + 候選點總數上限
export const TOP_N = 3;
export const CATEGORIES = ['station', 'cafe', 'restaurant'];

// 直線估算用：平均速度（公尺/秒）與繞路係數
export const SPEED_MPS = { driving: 35 / 3.6, cycling: 15 / 3.6, foot: 4.5 / 3.6, rail: 25 / 3.6 };
export const DETOUR_FACTOR = 1.3;

/** 所有點經緯度的平均 */
export function centroid(points) {
  if (!points.length) throw new Error('centroid: 至少需要一個點');
  const s = points.reduce((acc, p) => ({ lat: acc.lat + p.lat, lng: acc.lng + p.lng }), { lat: 0, lng: 0 });
  return { lat: s.lat / points.length, lng: s.lng / points.length };
}

/** 兩點大圓距離（公尺） */
export function haversineM(a, b) {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * 從 POI 中選候選點：車站優先，其次依離中心距離；去除重複；數量不超過
 * min(MAX_CANDIDATES, MAX_COORDS - 參與者數)
 */
export function selectCandidates(pois, center, { nParticipants = 0, max = MAX_CANDIDATES } = {}) {
  const limit = Math.max(0, Math.min(max, MAX_COORDS - nParticipants));
  const seen = new Set();
  return pois
    .filter((p) => {
      const key = p.osmId ?? `${p.name}@${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
      return seen.has(key) ? false : seen.add(key);
    })
    .map((p) => ({ ...p, _d: haversineM(center, p) }))
    .sort((a, b) => (a.type === 'station' ? 0 : 1) - (b.type === 'station' ? 0 : 1) || a._d - b._d)
    .slice(0, limit)
    .map(({ _d, ...p }) => p);
}

/** 找不到任何地點時，用參與者出發地當候選 */
export function participantsAsCandidates(participants) {
  return participants.map((p) => ({
    name: `${p.label}的出發地`,
    type: 'origin',
    lat: p.lat,
    lng: p.lng,
    osmId: null,
  }));
}

/** OSRM 無法使用時，以直線距離 × 繞路係數 ÷ 平均速度估算 */
export function estimateMatrix(participants, candidates, profile = 'driving') {
  const v = SPEED_MPS[profile] ?? SPEED_MPS.driving;
  const distances = participants.map((p) => candidates.map((c) => Math.round(haversineM(p, c) * DETOUR_FACTOR)));
  const durations = distances.map((row) => row.map((d) => Math.round(d / v)));
  return { durations, distances };
}

/**
 * 對每個候選點 j 計算 maxS = max_i t[i][j]、sumS = Σ_i t[i][j]
 * 有任何人到不了（null / 非有限數）的候選點會被排除
 * @param {{durations:number[][], distances?:number[][]}} matrix  [參與者][候選點]，單位秒 / 公尺
 */
export function scoreCandidates(matrix, candidates) {
  const { durations, distances } = matrix;
  const out = [];
  candidates.forEach((c, j) => {
    const times = durations.map((row) => row[j]);
    if (!times.length || times.some((t) => t == null || !Number.isFinite(t))) return;
    const dists = distances ? distances.map((row) => row[j] ?? null) : times.map(() => null);
    out.push({
      ...c,
      index: j,
      times,
      distances: dists,
      maxS: Math.max(...times),
      sumS: times.reduce((a, b) => a + b, 0),
    });
  });
  return out;
}

/**
 * 依模式排序並取前 n 名
 * fair：maxS 小到大，同分比 sumS；efficient：sumS 小到大，同分比 maxS
 */
export function rankCandidates(scored, mode = 'fair', n = TOP_N) {
  const cmp = mode === 'efficient'
    ? (a, b) => a.sumS - b.sumS || a.maxS - b.maxS
    : (a, b) => a.maxS - b.maxS || a.sumS - b.sumS;
  return [...scored].sort((a, b) => cmp(a, b) || a.index - b.index).slice(0, n);
}

/**
 * 完整流程（網路相關以 deps 注入，方便測試）
 * @param {Array<{label,lat,lng}>} participants
 * @param {{profile?:string, mode?:string, categories?:string[]}} opts
 * @param {{
 *   fetchPois:(center:{lat,lng}, radiusM:number, categories:string[])=>Promise<Array>,
 *   fetchTable:(participants:Array, candidates:Array, profile:string)=>Promise<{durations:number[][], distances:number[][]}>,
 *   onProgress?:(msg:string)=>void,
 * }} deps
 */
export async function computeMidpoint(participants, opts, deps) {
  const { profile = 'driving', mode = 'fair', categories = CATEGORIES } = opts ?? {};
  const progress = deps.onProgress ?? (() => {});
  if (participants.length < 2) throw new Error('至少需要 2 位參與者');

  const center = centroid(participants);
  const warnings = [];

  // 1. 由小到大擴大搜尋半徑，直到候選點 ≥ MIN_CANDIDATES
  let pois = [];
  let radiusM = SEARCH_RADII[0];
  try {
    for (const r of SEARCH_RADII) {
      radiusM = r;
      progress(`搜尋中心 ${r >= 1000 ? r / 1000 + ' 公里' : r + ' 公尺'}內的地點…`);
      pois = await deps.fetchPois(center, r, categories);
      if (pois.length >= MIN_CANDIDATES) break;
    }
  } catch (err) {
    warnings.push(`附近地點查詢失敗（${err.message}），改用出發地比較`);
    pois = [];
  }

  let candidates = selectCandidates(pois, center, { nParticipants: participants.length });
  const usedOrigins = candidates.length === 0;
  if (usedOrigins) {
    candidates = participantsAsCandidates(participants);
    if (!warnings.length) warnings.push('附近找不到符合類型的地點，改用出發地比較');
  }

  // 2. 交通時間矩陣；失敗改用直線估算
  progress('計算每個人的交通時間…');
  let approx = false;
  let scored = [];
  try {
    const matrix = await deps.fetchTable(participants, candidates, profile);
    scored = scoreCandidates(matrix, candidates);
  } catch (err) {
    warnings.push(`路線服務暫時無法使用（${err.message}），時間為直線估算`);
  }
  if (!scored.length) {
    approx = true;
    scored = scoreCandidates(estimateMatrix(participants, candidates, profile), candidates);
  }

  return {
    centroid: center,
    radiusM,
    profile,
    mode,
    approx,
    usedOrigins,
    warnings,
    scored, // 全部候選點的分數，切換模式時可直接重排
    top: rankCandidates(scored, mode, TOP_N),
  };
}
