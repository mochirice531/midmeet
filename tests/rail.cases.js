// rail.js 的測試案例（瀏覽器與 Node 共用）
import { buildRailGraph, railMatrix, railRoute, describeRoute, walkSec, nearbyStations, bestStations, stationLabel } from '../js/rail.js';

function fail(msg) { throw new Error(msg); }
const eq = (a, b, msg = '') => { if (a !== b) fail(`${msg} 預期 ${JSON.stringify(b)}，實際 ${JSON.stringify(a)}`); };
const near = (a, b, tol, msg = '') => { if (Math.abs(a - b) > tol) fail(`${msg} 預期約 ${b}（±${tol}），實際 ${a}`); };
const ok = (v, msg = '') => { if (!v) fail(msg || '預期為真'); };

// 測試用小路網（赤道附近，經度 0.01 度 ≈ 1.1 公里）
//   L1：A(0) — B(1) — C(2)，每段 300 秒，候車 120 秒
//   L2：D(3) — E(4)，600 秒，候車 300 秒；D 在 C 旁邊（轉乘 60 秒）
const DATA = {
  systems: { T: '測試鐵路' },
  stations: [
    ['T', 'A', 0, 0.00],
    ['T', 'B', 0, 0.05],
    ['T', 'C', 0, 0.10],
    ['T', 'D', 0.001, 0.10],
    ['T', 'E', 0, 0.20],
  ],
  lines: [
    { id: 'L1', system: 'T', name: '一號線', wait: 120, waits: [], edges: [0, 1, 300, 1, 0, 300, 1, 2, 300, 2, 1, 300] },
    { id: 'L2', system: 'T', name: '二號線', wait: 300, waits: [3, 200], edges: [3, 4, 600, 4, 3, 600] },
  ],
  transfers: [2, 3, 60, 3, 2, 60],
};
const G = buildRailGraph(DATA);
const at = (lat, lng) => ({ lat, lng });

export const cases = [
  ['bestStations：公平模式挑最大時間最小的車站，相鄰車站只留一個', () => {
    // A、E 兩人：D 最公平；C 緊鄰 D 被略過；其次是 B
    const hubs = bestStations(G, [at(0, 0), at(0, 0.20)], { mode: 'fair', n: 2 });
    eq(hubs.map((h) => h.name).join(','), 'D,B');
    eq(hubs[0].label, 'D站');
    ok(hubs[0].maxS <= hubs[1].maxS, '依 maxS 排序');
  }],
  ['stationLabel：補「站」、高鐵加前綴', () => {
    eq(stationLabel({ system: 'TRA', name: '中壢' }), '中壢站');
    eq(stationLabel({ system: 'THSR', name: '桃園' }), '高鐵桃園站');
    eq(stationLabel({ system: 'TRTC', name: '台北車站' }), '台北車站');
  }],
  ['walkSec：1 公里約 17 分（含繞路係數）', () => {
    near(walkSec(at(0, 0), at(0, 0.009)), 1040, 30);
  }],
  ['nearbyStations：半徑內沒有車站時取最近兩站', () => {
    const r = nearbyStations(G, at(1, 1), 3000);
    eq(r.length, 2);
  }],
  ['railRoute：同線搭乘 = 步行 + 候車 + 行駛 + 步行', () => {
    const r = railRoute(G, at(0, 0), at(0, 0.10));
    eq(r.sec, 120 + 600);
    eq(r.legs.filter((l) => l.kind === 'ride').length, 1);
    const ride = r.legs.find((l) => l.kind === 'ride');
    eq(ride.from, 'A');
    eq(ride.to, 'C');
    eq(ride.coords.length, 3, '經過 A、B、C 三站');
  }],
  ['railRoute：轉乘要加轉乘步行與新路線的候車', () => {
    const r = railRoute(G, at(0, 0), at(0, 0.20));
    // 候車 120 + 行駛 600 + 轉乘 60 + D 站候車 200 + 行駛 600
    eq(r.sec, 120 + 600 + 60 + 200 + 600);
    eq(r.legs.filter((l) => l.kind === 'ride').map((l) => l.line).join(','), '一號線,二號線');
    ok(describeRoute(r).includes('一號線 A→C'), describeRoute(r));
  }],
  ['railRoute：很近時直接步行', () => {
    const r = railRoute(G, at(0, 0.02), at(0, 0.025));
    eq(r.legs.length, 1);
    eq(r.legs[0].kind, 'walk');
  }],
  ['railMatrix：維度為 [參與者][候選點]，且與 railRoute 一致', () => {
    const ps = [at(0, 0), at(0, 0.2)];
    const cs = [at(0, 0.1), at(0, 0.05)];
    const m = railMatrix(G, ps, cs);
    eq(m.durations.length, 2);
    eq(m.durations[0].length, 2);
    eq(m.durations[0][0], railRoute(G, ps[0], cs[0]).sec);
    eq(m.durations[1][1], railRoute(G, ps[1], cs[1]).sec);
    eq(m.distances[0][0], null);
  }],
  ['railMatrix：搭車比走路慢時選擇走路', () => {
    // 從 B 走到 A 與 B 中間：走路比候車 120 秒 + 搭車更快
    const m = railMatrix(G, [at(0, 0.05)], [at(0, 0.045)]);
    near(m.durations[0][0], walkSec(at(0, 0.05), at(0, 0.045)), 1);
  }],
];
