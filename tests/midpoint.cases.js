// midpoint.js 的測試案例：瀏覽器（midpoint.test.html）與 Node（midpoint.test.js）共用
import {
  centroid, haversineM, selectCandidates, participantsAsCandidates, estimateMatrix,
  scoreCandidates, rankCandidates, computeMidpoint, candidatesAroundHubs, MAX_COORDS, HUB_RADIUS_M,
} from '../js/midpoint.js';

// ---------- 迷你 assert ----------
function fail(msg) { throw new Error(msg); }
const eq = (a, b, msg = '') => { if (a !== b) fail(`${msg} 預期 ${JSON.stringify(b)}，實際 ${JSON.stringify(a)}`); };
const deepEq = (a, b, msg = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) fail(`${msg} 預期 ${JSON.stringify(b)}，實際 ${JSON.stringify(a)}`); };
const near = (a, b, tol, msg = '') => { if (Math.abs(a - b) > tol) fail(`${msg} 預期約 ${b}（±${tol}），實際 ${a}`); };
const ok = (v, msg = '') => { if (!v) fail(msg || '預期為真'); };
async function rejects(fn, msg = '') { try { await fn(); } catch { return; } fail(msg || '預期丟出錯誤'); }

// ---------- 測試資料 ----------
const P = [
  { label: '小明', lat: 24.9680, lng: 121.1950 }, // 中央大學
  { label: '阿華', lat: 24.9890, lng: 121.3140 }, // 桃園車站
  { label: '小美', lat: 25.0610, lng: 121.3680 }, // 林口長庚
  { label: '阿哲', lat: 24.8016, lng: 120.9717 }, // 新竹車站
];
const poi = (name, type, lat, lng, osmId = `node/${name}`) => ({ name, type, lat, lng, osmId });

export const cases = [
  ['centroid：取經緯度平均', () => {
    const c = centroid([{ lat: 0, lng: 0 }, { lat: 2, lng: 4 }]);
    deepEq(c, { lat: 1, lng: 2 });
  }],
  ['centroid：單點就是自己', () => {
    deepEq(centroid([{ lat: 25.1, lng: 121.5 }]), { lat: 25.1, lng: 121.5 });
  }],
  ['centroid：空陣列丟錯', async () => {
    await rejects(() => centroid([]));
  }],

  ['haversineM：同一點為 0', () => {
    eq(haversineM(P[0], P[0]), 0);
  }],
  ['haversineM：赤道上經度差 1 度約 111.2 公里', () => {
    near(haversineM({ lat: 0, lng: 0 }, { lat: 0, lng: 1 }), 111195, 50);
  }],
  ['haversineM：中央大學到桃園車站約 12 公里', () => {
    near(haversineM(P[0], P[1]), 12100, 400);
  }],

  ['selectCandidates：車站優先，其次依距離', () => {
    const center = { lat: 25, lng: 121 };
    const pois = [
      poi('近咖啡', 'cafe', 25.001, 121),
      poi('遠車站', 'station', 25.02, 121),
      poi('近車站', 'station', 25.005, 121),
      poi('中餐廳', 'restaurant', 25.003, 121),
    ];
    deepEq(selectCandidates(pois, center).map((p) => p.name), ['近車站', '遠車站', '近咖啡', '中餐廳']);
  }],
  ['selectCandidates：最多 30 個', () => {
    const pois = Array.from({ length: 50 }, (_, i) => poi(`店${i}`, 'cafe', 25 + i * 0.001, 121));
    eq(selectCandidates(pois, { lat: 25, lng: 121 }).length, 30);
  }],
  ['selectCandidates：參與者 + 候選點 ≤ 40', () => {
    const pois = Array.from({ length: 50 }, (_, i) => poi(`店${i}`, 'cafe', 25 + i * 0.001, 121));
    eq(selectCandidates(pois, { lat: 25, lng: 121 }, { nParticipants: 10 }).length, 30);
    eq(selectCandidates(pois, { lat: 25, lng: 121 }, { nParticipants: 15 }).length, MAX_COORDS - 15);
  }],
  ['selectCandidates：同一 osmId 只留一個', () => {
    const pois = [poi('A', 'cafe', 25, 121, 'node/1'), poi('A', 'cafe', 25, 121, 'node/1'), poi('B', 'cafe', 25.01, 121, 'node/2')];
    eq(selectCandidates(pois, { lat: 25, lng: 121 }).length, 2);
  }],

  ['participantsAsCandidates：用出發地當候選', () => {
    const c = participantsAsCandidates(P.slice(0, 2));
    eq(c.length, 2);
    eq(c[0].type, 'origin');
    eq(c[1].lat, P[1].lat);
  }],

  ['estimateMatrix：維度為 [參與者][候選點]，距離含繞路係數', () => {
    const cands = [{ lat: 0, lng: 1 }, { lat: 0, lng: 0 }];
    const m = estimateMatrix([{ lat: 0, lng: 0 }], cands, 'driving');
    eq(m.durations.length, 1);
    eq(m.durations[0].length, 2);
    near(m.distances[0][0], 111195 * 1.3, 100);
    eq(m.distances[0][1], 0);
    ok(m.durations[0][0] > 0);
  }],
  ['estimateMatrix：步行比開車慢', () => {
    const c = [{ lat: 0, lng: 0.05 }];
    const car = estimateMatrix([{ lat: 0, lng: 0 }], c, 'driving').durations[0][0];
    const foot = estimateMatrix([{ lat: 0, lng: 0 }], c, 'foot').durations[0][0];
    ok(foot > car * 5, `步行 ${foot} 應遠大於開車 ${car}`);
  }],

  ['scoreCandidates：計算 maxS 與 sumS', () => {
    const cands = [{ name: 'X' }, { name: 'Y' }];
    const s = scoreCandidates({ durations: [[10, 30], [20, 5]], distances: [[100, 300], [200, 50]] }, cands);
    eq(s.length, 2);
    deepEq([s[0].maxS, s[0].sumS], [20, 30]);
    deepEq([s[1].maxS, s[1].sumS], [30, 35]);
    deepEq(s[1].times, [30, 5]);
    deepEq(s[1].distances, [300, 50]);
    eq(s[1].index, 1);
  }],
  ['scoreCandidates：有人到不了（null）就排除', () => {
    const s = scoreCandidates({ durations: [[10, null], [20, 5]] }, [{ name: 'X' }, { name: 'Y' }]);
    deepEq(s.map((c) => c.name), ['X']);
  }],

  ['rankCandidates：公平模式依 maxS', () => {
    // A: max 30 sum 40；B: max 25 sum 50；C: max 25 sum 45
    const s = scoreCandidates({ durations: [[10, 25, 20], [30, 25, 25]] }, [{ name: 'A' }, { name: 'B' }, { name: 'C' }]);
    deepEq(rankCandidates(s, 'fair').map((c) => c.name), ['C', 'B', 'A']);
  }],
  ['rankCandidates：效率模式依 sumS', () => {
    const s = scoreCandidates({ durations: [[10, 25, 20], [30, 25, 25]] }, [{ name: 'A' }, { name: 'B' }, { name: 'C' }]);
    deepEq(rankCandidates(s, 'efficient').map((c) => c.name), ['A', 'C', 'B']);
  }],
  ['rankCandidates：效率模式 sumS 同分比 maxS', () => {
    // A: sum 40 max 30；B: sum 40 max 20
    const s = scoreCandidates({ durations: [[10, 20], [30, 20]] }, [{ name: 'A' }, { name: 'B' }]);
    deepEq(rankCandidates(s, 'efficient').map((c) => c.name), ['B', 'A']);
  }],
  ['rankCandidates：只取前 3 名，且不改動原陣列', () => {
    const s = scoreCandidates({ durations: [[5, 4, 3, 2, 1]] }, 'ABCDE'.split('').map((name) => ({ name })));
    deepEq(rankCandidates(s, 'fair').map((c) => c.name), ['E', 'D', 'C']);
    eq(s[0].name, 'A');
  }],

  ['computeMidpoint：候選點不足時擴大半徑', async () => {
    const radii = [];
    const r = await computeMidpoint(P, {}, {
      fetchPois: async (_c, radius) => {
        radii.push(radius);
        return radius < 6000 ? [poi('只有一個', 'cafe', 24.95, 121.2)] : Array.from({ length: 6 }, (_, i) => poi(`站${i}`, 'station', 24.95 + i * 0.01, 121.2));
      },
      fetchTable: async (ps, cs) => ({ durations: ps.map((_, i) => cs.map((_, j) => 600 + i * 60 + j * 10)), distances: ps.map(() => cs.map(() => 1000)) }),
    });
    deepEq(radii, [1500, 3000, 6000]);
    eq(r.radiusM, 6000);
    eq(r.top.length, 3);
    eq(r.top[0].name, '站0');
    eq(r.approx, false);
  }],
  ['computeMidpoint：找不到地點時用出發地', async () => {
    const r = await computeMidpoint(P.slice(0, 2), {}, {
      fetchPois: async () => [],
      fetchTable: async (ps, cs) => ({ durations: [[0, 900], [900, 0]], distances: [[0, 9000], [9000, 0]] }),
    });
    ok(r.usedOrigins);
    eq(r.top[0].type, 'origin');
  }],
  ['computeMidpoint：OSRM 失敗時改用直線估算並標示概略', async () => {
    const r = await computeMidpoint(P, { profile: 'driving' }, {
      fetchPois: async () => Array.from({ length: 5 }, (_, i) => poi(`店${i}`, 'cafe', 24.95 + i * 0.01, 121.2)),
      fetchTable: async () => { throw new Error('timeout'); },
    });
    ok(r.approx);
    eq(r.top.length, 3);
    ok(r.warnings.length > 0);
  }],
  ['computeMidpoint：Overpass 失敗也能給結果', async () => {
    const r = await computeMidpoint(P.slice(0, 3), {}, {
      fetchPois: async () => { throw new Error('429'); },
      fetchTable: async (ps, cs) => ({ durations: ps.map(() => cs.map(() => 100)), distances: ps.map(() => cs.map(() => 100)) }),
    });
    ok(r.usedOrigins);
    eq(r.top.length, 3);
  }],
  ['candidatesAroundHubs：車站本身＋步行範圍內地點，標上最近車站，太遠的排除', () => {
    const hubs = [{ label: '甲站', lat: 25, lng: 121 }, { label: '乙站', lat: 25.1, lng: 121 }];
    const c = candidatesAroundHubs(hubs, [
      [poi('近咖啡', 'cafe', 25.002, 121), poi('遠咖啡', 'cafe', 25.02, 121), poi('甲站本身', 'station', 25.0005, 121)],
      [poi('乙餐廳', 'restaurant', 25.1, 121.003)],
    ]);
    deepEq(c.map((x) => x.name), ['甲站', '近咖啡', '乙站', '乙餐廳']);
    eq(c[1].nearStation, '甲站');
    ok(c[1].walkM > 200 && c[1].walkM < HUB_RADIUS_M * 1.3, '步行距離含繞路係數');
    eq(c[0].walkM, 0);
  }],
  ['candidatesAroundHubs：沒勾車站類型就不放車站本身', () => {
    const c = candidatesAroundHubs([{ label: '甲站', lat: 25, lng: 121 }], [[poi('近咖啡', 'cafe', 25.002, 121)]], { categories: ['cafe'] });
    deepEq(c.map((x) => x.name), ['近咖啡']);
  }],
  ['computeMidpoint：有 findHubs 時只在車站附近找地點', async () => {
    const centers = [];
    const r = await computeMidpoint(P, { profile: 'rail' }, {
      findHubs: async () => [{ label: '桃園站', lat: 24.989, lng: 121.314 }],
      fetchPois: async (center, radius) => { centers.push([center.lat, radius]); return [poi('站前咖啡', 'cafe', 24.990, 121.314)]; },
      fetchTable: async (ps, cs) => ({ durations: ps.map(() => cs.map((_, j) => 600 + j)), distances: null }),
    });
    deepEq(centers, [[24.989, HUB_RADIUS_M]]);
    eq(r.radiusM, HUB_RADIUS_M);
    deepEq(r.top.map((x) => x.name), ['桃園站', '站前咖啡']);
  }],
  ['computeMidpoint：findHubs 失敗時退回中心搜尋', async () => {
    const r = await computeMidpoint(P, { profile: 'rail' }, {
      findHubs: async () => { throw new Error('壞了'); },
      fetchPois: async () => Array.from({ length: 5 }, (_, i) => poi(`店${i}`, 'cafe', 24.95 + i * 0.01, 121.2)),
      fetchTable: async (ps, cs) => ({ durations: ps.map(() => cs.map(() => 100)), distances: null }),
    });
    eq(r.top.length, 3);
    ok(r.warnings.some((w) => w.includes('車站計算失敗')));
  }],
  ['computeMidpoint：少於 2 人丟錯', async () => {
    await rejects(() => computeMidpoint(P.slice(0, 1), {}, { fetchPois: async () => [], fetchTable: async () => ({}) }));
  }],
];
