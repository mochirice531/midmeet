// rail.js 的測試案例（瀏覽器與 Node 共用）
import { buildRailGraph, railMatrix, railRoute, describeRoute, walkSec, nearbyStations, stationLabel, fareBetween, railMeetup } from '../js/rail.js';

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
  // 上三角：AB AC AD AE BC BD BE CD CE DE（CD = 0 表示沒有資料）
  fares: { T: { st: [0, 1, 2, 3, 4], m: [20, 30, 30, 50, 20, 25, 40, 0, 35, 30] } },
};
const G = buildRailGraph(DATA);
const at = (lat, lng) => ({ lat, lng });

export const cases = [
  ['fareBetween：查上三角矩陣，順序不影響，沒有資料回傳 null', () => {
    eq(fareBetween(G, 0, 4), 50);
    eq(fareBetween(G, 4, 0), 50);
    eq(fareBetween(G, 1, 3), 25);
    eq(fareBetween(G, 2, 3), null);
    eq(fareBetween(G, 2, 2), 0);
  }],
  ['railRoute：同一系統連續搭乘（含轉乘）算一段車資', () => {
    // A → 一號線到 C → 轉乘 D → 二號線到 E：同系統，以 A→E 計 50 元
    eq(railRoute(G, at(0, 0), at(0, 0.20)).fare, 50);
    eq(railRoute(G, at(0, 0), at(0, 0.10)).fare, 30);
  }],
  ['railMatrix：附上每人到每個候選點的車資，步行可到為 0', () => {
    const m = railMatrix(G, [at(0, 0)], [at(0, 0), at(0, 0.05)]);
    eq(m.fares[0][0], 0);
    eq(m.fares[0][1], 20);
  }],
  ['railMeetup：只推薦車站；公平比最高車資，同分比總車資再比時間；相鄰車站只留一個', () => {
    const r = railMeetup(G, [at(0, 0), at(0, 0.20)], { mode: 'fair' });
    eq(r.top.map((t) => t.name).join(','), 'D站,B站,E站');
    ok(r.top.every((t) => t.type === 'station'));
    eq(r.top[0].fares.join(','), '30,30');
    eq(r.top[0].maxFare, 30);
    eq(r.top[1].maxFare, 40);
  }],
  ['railMeetup：公平不選遠方只能走路到（免車資但很久）的車站', () => {
    const far = buildRailGraph({ ...DATA, stations: [...DATA.stations, ['T', 'F', 0, 1.5]] });
    const r = railMeetup(far, [at(0, 0), at(0, 0.20)], { mode: 'fair' });
    ok(!r.top.some((t) => t.name === 'F站'), '不應推薦 F站');
    eq(r.top[0].name, 'D站');
  }],
  ['railMeetup：效率依總時間', () => {
    const r = railMeetup(G, [at(0, 0), at(0, 0.20)], { mode: 'efficient' });
    eq(r.top[0].name, 'E站');
    ok(r.top[0].sumS <= r.top[1].sumS);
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
