// 軌道運輸簡化版：在瀏覽器內用 data/rail.json 計算時間與車資（純函式，不連網、不碰 DOM）
//
// 時間 = 步行到車站 + 候車（班距一半）+ 站間行駛 + 轉乘步行 + 步行到目的地
// 車資 = 沿最快路線，同一系統連續搭乘算一段（起站到迄站全票），跨系統各段相加
// 不依出發時刻查實際班次；步行以直線距離 × 繞路係數 ÷ 步行速度估算。
import { haversineM, SPEED_MPS, DETOUR_FACTOR, centroid, TOP_N } from './midpoint.js';

export const ACCESS_RADIUS_M = 3000; // 出發地附近多遠內的車站可步行前往
export const EGRESS_RADIUS_M = 2000; // 目的地附近多遠內的車站可步行抵達
export const FALLBACK_NEAREST = 2; // 半徑內沒有車站時，改取最近的幾站
export const STATION_MIN_GAP_M = 800; // 推薦車站彼此至少相隔多遠（同一站的台鐵、高鐵、捷運只留一個）
export const FAIR_TIME_FACTOR = 1.5; // 公平（比車資）時，最久時間可比最佳者多到幾倍…
export const FAIR_TIME_SLACK_S = 20 * 60; // …再加多少秒

const EDGE_BOARD = 0;
const EDGE_RIDE = 1;
const EDGE_ALIGHT = 2;
const EDGE_TRANSFER = 3;

/** 步行秒數 */
export function walkSec(a, b) {
  return (haversineM(a, b) * DETOUR_FACTOR) / SPEED_MPS.foot;
}

/**
 * 把 rail.json 轉成圖。
 * 節點 0..S-1 是「在車站（月台外）」；其後每個（路線, 車站）組合是「在該路線車上」。
 * 上車（候車）、乘車、下車、轉乘步行各是一種邊。
 */
export function buildRailGraph(data) {
  const stations = data.stations.map(([system, name, lat, lng]) => ({ system, name, lat, lng }));
  const S = stations.length;
  const lines = data.lines.map((l) => ({ id: l.id, system: l.system, name: l.name }));
  const onboardKey = new Map(); // `${li}:${s}` -> node
  const onboardInfo = []; // node - S -> {line, station}
  const adj = [];
  for (let i = 0; i < S; i++) adj.push([]);

  const onboard = (li, s) => {
    const k = `${li}:${s}`;
    let n = onboardKey.get(k);
    if (n === undefined) {
      n = S + onboardInfo.length;
      onboardKey.set(k, n);
      onboardInfo.push({ line: li, station: s });
      adj.push([]);
    }
    return n;
  };

  data.lines.forEach((l, li) => {
    const waits = new Map();
    for (let i = 0; i < (l.waits?.length ?? 0); i += 2) waits.set(l.waits[i], l.waits[i + 1]);
    const boarded = new Set();
    const link = (s) => {
      const n = onboard(li, s);
      if (!boarded.has(s)) {
        boarded.add(s);
        adj[s].push([n, waits.get(s) ?? l.wait, EDGE_BOARD]);
        adj[n].push([s, 0, EDGE_ALIGHT]);
      }
      return n;
    };
    for (let i = 0; i < l.edges.length; i += 3) {
      const [a, b, sec] = [l.edges[i], l.edges[i + 1], l.edges[i + 2]];
      if (a === b || a < 0 || b < 0 || a >= S || b >= S) continue;
      adj[link(a)].push([link(b), sec, EDGE_RIDE]);
    }
  });

  for (let i = 0; i < (data.transfers?.length ?? 0); i += 3) {
    const [a, b, sec] = [data.transfers[i], data.transfers[i + 1], data.transfers[i + 2]];
    if (a < S && b < S) adj[a].push([b, sec, EDGE_TRANSFER]);
  }

  // 車資：每個系統一個上三角矩陣
  const fares = {};
  for (const [system, { st, m }] of Object.entries(data.fares ?? {})) {
    fares[system] = { pos: new Map(st.map((g, k) => [g, k])), n: st.length, m };
  }

  return { stations, lines, S, adj, onboardInfo, fares, systems: data.systems ?? {}, source: data.source };
}

/** 同一系統兩站間的全票票價；沒有資料回傳 null */
export function fareBetween(graph, a, b) {
  if (a === b) return 0;
  const sys = graph.stations[a]?.system;
  if (!sys || sys !== graph.stations[b]?.system) return null;
  const f = graph.fares[sys];
  if (!f) return null;
  let i = f.pos.get(a);
  let j = f.pos.get(b);
  if (i == null || j == null) return null;
  if (i > j) [i, j] = [j, i];
  const v = f.m[i * f.n - (i * (i + 1)) / 2 + (j - i - 1)];
  return v > 0 ? v : null;
}

/** 車站顯示名稱：「中壢」→「中壢站」，高鐵加前綴 */
export function stationLabel(s) {
  const base = s.name.endsWith('站') ? s.name : `${s.name}站`;
  return s.system === 'THSR' ? `高鐵${base}` : base;
}

/** 某點附近可步行的車站：半徑內全部；半徑內沒有則取最近的幾站 */
export function nearbyStations(graph, point, radiusM) {
  const all = graph.stations.map((s, i) => ({ i, d: haversineM(point, s) }));
  const inside = all.filter((x) => x.d <= radiusM);
  if (inside.length) return inside;
  return all.sort((a, b) => a.d - b.d).slice(0, FALLBACK_NEAREST);
}

// ---------- 最短路徑（Dijkstra + 二元堆積） ----------
function dijkstra(graph, sources) {
  const N = graph.adj.length;
  const dist = new Float64Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const prevKind = new Int8Array(N).fill(-1);
  const heap = []; // [cost, node]
  const push = (c, n) => {
    heap.push([c, n]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };

  for (const { node, cost } of sources) {
    if (cost < dist[node]) { dist[node] = cost; push(cost, node); }
  }
  while (heap.length) {
    const [c, u] = pop();
    if (c > dist[u]) continue;
    for (const [v, w, kind] of graph.adj[u]) {
      const nc = c + w;
      if (nc < dist[v]) {
        dist[v] = nc;
        prev[v] = u;
        prevKind[v] = kind;
        push(nc, v);
      }
    }
  }
  return { dist, prev, prevKind };
}

/** 從最短路徑樹追出到某車站的節點序列 [node, 進入該節點的邊種類] */
function chainTo(tree, node) {
  const chain = [];
  for (let n = node; n !== -1; n = tree.prev[n]) chain.push([n, tree.prevKind[n]]);
  return chain.reverse();
}

/** 沿路線的乘車段：[{system, from, to}]（同一系統連續搭乘合併成一段） */
function rideSegments(graph, chain) {
  const segs = [];
  let board = -1;
  for (const [node, kind] of chain) {
    if (kind === EDGE_BOARD) board = graph.onboardInfo[node - graph.S].station;
    else if (kind === EDGE_ALIGHT && board >= 0) {
      const to = node;
      const system = graph.stations[board].system;
      const last = segs[segs.length - 1];
      if (last && last.system === system) last.to = to;
      else segs.push({ system, from: board, to });
      board = -1;
    }
  }
  return segs;
}

/** 車資：各段相加；有任何一段查不到就回傳 null */
function chainFare(graph, chain) {
  let sum = 0;
  for (const seg of rideSegments(graph, chain)) {
    const f = fareBetween(graph, seg.from, seg.to);
    if (f == null) return null;
    sum += f;
  }
  return sum;
}

function fromOrigin(graph, origin) {
  const access = nearbyStations(graph, origin, ACCESS_RADIUS_M);
  return dijkstra(graph, access.map(({ i }) => ({ node: i, cost: walkSec(origin, graph.stations[i]) })));
}

/** 從某參與者的最短路徑樹到目的地：比較直接步行與「搭車後步行」 */
function bestArrival(graph, tree, origin, dest) {
  let best = { sec: walkSec(origin, dest), egress: -1 };
  for (const { i } of nearbyStations(graph, dest, EGRESS_RADIUS_M)) {
    const sec = tree.dist[i] + walkSec(graph.stations[i], dest);
    if (sec < best.sec) best = { sec, egress: i };
  }
  return best;
}

/**
 * 交通時間矩陣（介面與 OSRM fetchTable 相同）
 * @returns {{durations:number[][], fares:(number|null)[][], distances:null[][]}} [參與者][候選點]，秒／元
 */
export function railMatrix(graph, participants, candidates) {
  const fares = [];
  const durations = participants.map((p) => {
    const tree = fromOrigin(graph, p);
    const row = [];
    fares.push(row);
    return candidates.map((c) => {
      const best = bestArrival(graph, tree, p, c);
      row.push(best.egress < 0 ? 0 : chainFare(graph, chainTo(tree, best.egress)));
      return Math.round(best.sec);
    });
  });
  return { durations, fares, distances: participants.map(() => candidates.map(() => null)) };
}

/**
 * 單人路線，拆成步行／乘車段落（畫地圖與說明用）
 * @returns {{sec:number, legs:Array<{kind:'walk'|'ride', coords:Array<[number,number]>, line?:string, from?:string, to?:string, sec:number}>}}
 */
export function railRoute(graph, origin, dest) {
  const tree = fromOrigin(graph, origin);
  const best = bestArrival(graph, tree, origin, dest);
  const pt = (s) => [graph.stations[s].lat, graph.stations[s].lng];
  if (best.egress < 0) {
    return { sec: Math.round(best.sec), fare: 0, legs: [{ kind: 'walk', coords: [[origin.lat, origin.lng], [dest.lat, dest.lng]], sec: Math.round(best.sec) }] };
  }

  // 從下車站往回追到起點
  const chain = chainTo(tree, best.egress);

  const legs = [];
  const first = chain[0][0];
  legs.push({ kind: 'walk', coords: [[origin.lat, origin.lng], pt(first)], sec: Math.round(tree.dist[first]) });

  let ride = null;
  for (let k = 1; k < chain.length; k++) {
    const [node, kind] = chain[k];
    const prevNode = chain[k - 1][0];
    const cost = tree.dist[node] - tree.dist[prevNode];
    if (kind === EDGE_BOARD) {
      const info = graph.onboardInfo[node - graph.S];
      ride = { kind: 'ride', line: graph.lines[info.line].name, coords: [pt(info.station)], from: graph.stations[info.station].name, sec: Math.round(cost) };
    } else if (kind === EDGE_RIDE && ride) {
      const info = graph.onboardInfo[node - graph.S];
      ride.coords.push(pt(info.station));
      ride.to = graph.stations[info.station].name;
      ride.sec += Math.round(cost);
    } else if (kind === EDGE_ALIGHT && ride) {
      legs.push(ride);
      ride = null;
    } else if (kind === EDGE_TRANSFER) {
      legs.push({ kind: 'walk', coords: [pt(prevNode), pt(node)], sec: Math.round(cost) });
    }
  }
  legs.push({ kind: 'walk', coords: [pt(best.egress), [dest.lat, dest.lng]], sec: Math.round(walkSec(graph.stations[best.egress], dest)) });
  return { sec: Math.round(best.sec), fare: chainFare(graph, chain), legs };
}

/** 路線文字摘要，例如「步行 6 分 → 台鐵 中壢→桃園 → 步行 3 分」 */
export function describeRoute(route) {
  const m = (s) => `${Math.max(1, Math.round(s / 60))} 分`;
  return route.legs
    .filter((l) => l.kind === 'ride' || l.sec >= 60)
    .map((l) => (l.kind === 'walk' ? `步行 ${m(l.sec)}` : `${l.line} ${l.from}→${l.to}`))
    .join(' → ');
}

const fareKey = (v) => (v == null ? Infinity : v);

/**
 * 軌道模式的集合點：只推薦車站
 * - 公平：比「最貴的那個人的車資」，同分比車資總和，再比最久時間
 * - 效率：比總時間，同分比最久時間
 * 彼此相隔不到 STATION_MIN_GAP_M 的車站只留名次最好的一個
 * @returns {{centroid, radiusM:null, profile:'rail', mode, approx:false, usedOrigins:false, warnings:string[], scored:Array, top:Array}}
 */
export function railMeetup(graph, participants, { mode = 'fair', n = TOP_N } = {}) {
  if (participants.length < 2) throw new Error('至少需要 2 位參與者');
  const { durations, fares } = railMatrix(graph, participants, graph.stations);
  const scored = graph.stations.map((s, j) => {
    const times = durations.map((row) => row[j]);
    const fs = fares.map((row) => row[j]);
    const known = fs.every((f) => f != null);
    return {
      name: stationLabel(s),
      type: 'station',
      lat: s.lat,
      lng: s.lng,
      osmId: null,
      index: j,
      times,
      distances: times.map(() => null),
      fares: fs,
      maxS: Math.max(...times),
      sumS: times.reduce((a, b) => a + b, 0),
      maxFare: known ? Math.max(...fs) : null,
      sumFare: known ? fs.reduce((a, b) => a + b, 0) : null,
    };
  });
  const cmp = mode === 'efficient'
    ? (a, b) => a.sumS - b.sumS || a.maxS - b.maxS
    : (a, b) => fareKey(a.maxFare) - fareKey(b.maxFare) || fareKey(a.sumFare) - fareKey(b.sumFare) || a.maxS - b.maxS || a.sumS - b.sumS;
  // 公平（比車資）只在時間合理的車站裡比：最久時間不超過「最佳最久時間 × 1.5 + 20 分」，
  // 避免遠方只能走路到（免車資卻要走好幾小時）的車站勝出
  const bestMax = Math.min(...scored.map((s) => s.maxS));
  const pool = mode === 'efficient' ? scored : scored.filter((s) => s.maxS <= bestMax * FAIR_TIME_FACTOR + FAIR_TIME_SLACK_S);
  const top = [];
  for (const s of pool.sort((a, b) => cmp(a, b) || a.index - b.index)) {
    if (top.some((t) => haversineM(t, s) < STATION_MIN_GAP_M)) continue;
    top.push(s);
    if (top.length >= n) break;
  }
  const warnings = mode === 'fair' && top.some((t) => t.maxFare == null) ? ['部分車資查不到，以時間排序'] : [];
  return { centroid: centroid(participants), radiusM: null, profile: 'rail', mode, approx: false, usedOrigins: false, warnings, scored: top, top };
}
