// 軌道運輸簡化版：在瀏覽器內用 data/rail.json 計算時間（純函式，不連網、不碰 DOM）
//
// 時間 = 步行到車站 + 候車（班距一半）+ 站間行駛 + 轉乘步行 + 步行到目的地
// 不依出發時刻查實際班次；步行以直線距離 × 繞路係數 ÷ 步行速度估算。
import { haversineM, SPEED_MPS, DETOUR_FACTOR, scoreCandidates, rankCandidates } from './midpoint.js';

export const ACCESS_RADIUS_M = 3000; // 出發地附近多遠內的車站可步行前往
export const EGRESS_RADIUS_M = 2000; // 目的地附近多遠內的車站可步行抵達
export const FALLBACK_NEAREST = 2; // 半徑內沒有車站時，改取最近的幾站
export const HUB_COUNT = 3; // 軌道模式：在幾個最適合的車站附近找地點
export const HUB_MIN_GAP_M = 800; // 挨在一起的車站（例如同一站的台鐵與捷運）只留一個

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

  return { stations, lines, S, adj, onboardInfo, systems: data.systems ?? {}, source: data.source };
}

/** 車站顯示名稱：「中壢」→「中壢站」，高鐵加前綴 */
export function stationLabel(s) {
  const base = s.name.endsWith('站') ? s.name : `${s.name}站`;
  return s.system === 'THSR' ? `高鐵${base}` : base;
}

/**
 * 以所有參與者的軌道時間評分每個車站，依公平／效率挑出前 n 個（彼此至少相隔 HUB_MIN_GAP_M）
 * @returns {Array<{name,lat,lng,system,label,maxS,sumS}>}
 */
export function bestStations(graph, participants, { mode = 'fair', n = HUB_COUNT } = {}) {
  const { durations } = railMatrix(graph, participants, graph.stations);
  const scored = scoreCandidates({ durations }, graph.stations);
  const out = [];
  for (const s of rankCandidates(scored, mode, scored.length)) {
    if (out.some((h) => haversineM(h, s) < HUB_MIN_GAP_M)) continue;
    out.push({ name: s.name, lat: s.lat, lng: s.lng, system: s.system, label: stationLabel(s), maxS: s.maxS, sumS: s.sumS });
    if (out.length >= n) break;
  }
  return out;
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
 * @returns {{durations:number[][], distances:null[][]}} [參與者][候選點]，秒
 */
export function railMatrix(graph, participants, candidates) {
  const durations = participants.map((p) => {
    const tree = fromOrigin(graph, p);
    return candidates.map((c) => Math.round(bestArrival(graph, tree, p, c).sec));
  });
  return { durations, distances: participants.map(() => candidates.map(() => null)) };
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
    return { sec: Math.round(best.sec), legs: [{ kind: 'walk', coords: [[origin.lat, origin.lng], [dest.lat, dest.lng]], sec: Math.round(best.sec) }] };
  }

  // 從下車站往回追到起點
  const chain = []; // [node, kindIntoNode]
  for (let n = best.egress; n !== -1; n = tree.prev[n]) chain.push([n, tree.prevKind[n]]);
  chain.reverse();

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
  return { sec: Math.round(best.sec), legs };
}

/** 路線文字摘要，例如「步行 6 分 → 台鐵 中壢→桃園 → 步行 3 分」 */
export function describeRoute(route) {
  const m = (s) => `${Math.max(1, Math.round(s / 60))} 分`;
  return route.legs
    .filter((l) => l.kind === 'ride' || l.sec >= 60)
    .map((l) => (l.kind === 'walk' ? `步行 ${m(l.sec)}` : `${l.line} ${l.from}→${l.to}`))
    .join(' → ');
}
