// 從交通部 TDX 抓取軌道資料，輸出前端用的靜態檔 data/rail.json（軌道運輸簡化版）
//
// 用法（在專案根目錄）：node tools/fetch-rail.js
// 需要 .env：TDX_CLIENT_ID=...  TDX_CLIENT_SECRET=...（.env 不會被 commit）
//
// 簡化模型：
//   - 車站：台鐵、高鐵、各捷運／輕軌的車站與座標
//   - 路線（line）：同一路線上相鄰（或可直達）車站之間的乘車秒數
//   - 候車：台鐵／高鐵依各站每日發車數估算平均班距；捷運依 Frequency 的班距；候車 = 班距 / 2
//   - 轉乘：距離 400 公尺內的不同車站之間以步行連接
//   - 車資：各系統起訖站全票（台鐵未滿 50 公里取區間車、50 公里以上取自強號，高鐵取標準車廂對號座、捷運／輕軌取單程票），存成上三角矩陣
// 資料來源：交通部 TDX 運輸資料流通服務（政府資料開放授權條款－第 1 版）
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'data/rail.json');
const API = 'https://tdx.transportdata.tw/api/basic';
const TOKEN_URL = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';

const METRO = {
  TRTC: '台北捷運',
  NTMC: '新北捷運',
  TYMC: '桃園捷運',
  TMRT: '台中捷運',
  KRTC: '高雄捷運',
  KLRT: '高雄輕軌',
  NTDLRT: '淡海輕軌',
  NTALRT: '安坑輕軌',
};
const SERVICE_HOURS = 18; // 估算台鐵／高鐵平均班距時的每日營運時數
const WAIT_MIN_S = 120;
const WAIT_MAX_S = 45 * 60;
const DEFAULT_METRO_HEADWAY_S = 10 * 60;
const TRANSFER_RADIUS_M = 400;
const TRANSFER_BASE_S = 120; // 轉乘固定加時（找路、上下樓）
const WALK_MPS = 4.5 / 3.6;
const DETOUR = 1.3;
const REQUEST_GAP_MS = 1500;
const TRA_EXPRESS_KM = 50; // 台鐵起訖站距離達此公里數，車資以自強號計
const ESTIMATE_KMH = 20; // 沒有站間行駛時間的輕軌，以此平均時速估算

// ---------- 讀 .env ----------
function readEnv() {
  let text;
  try { text = readFileSync(resolve(ROOT, '.env'), 'utf8'); } catch { fail('找不到 .env，請在專案根目錄建立並填入 TDX_CLIENT_ID / TDX_CLIENT_SECRET'); }
  const env = {};
  for (const line of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  if (!env.TDX_CLIENT_ID || !env.TDX_CLIENT_SECRET) fail('.env 裡的 TDX_CLIENT_ID 或 TDX_CLIENT_SECRET 是空的（記得存檔）');
  return env;
}

function fail(msg) {
  console.error(`✘ ${msg}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- TDX ----------
async function getToken(env) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.TDX_CLIENT_ID, client_secret: env.TDX_CLIENT_SECRET }),
  });
  if (!res.ok) fail(`取得 TDX 權杖失敗（HTTP ${res.status}），請確認金鑰是否正確`);
  return (await res.json()).access_token;
}

let lastRequestAt = 0;
async function tdx(token, path, { optional = false } = {}) {
  const url = `${API}${path}${path.includes('?') ? '&' : '?'}%24format=JSON`;
  for (let attempt = 0; attempt < 7; attempt++) {
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' } });
    if (res.status === 429) {
      const backoff = Math.min(60000, 5000 * 2 ** attempt);
      process.stdout.write(`  （TDX 限流，${backoff / 1000} 秒後重試）\n`);
      await sleep(backoff);
      continue;
    }
    if (!res.ok) {
      if (optional) { console.warn(`  ⚠ ${path} → HTTP ${res.status}，略過`); return null; }
      fail(`${path} → HTTP ${res.status}`);
    }
    return res.json();
  }
  if (optional) { console.warn(`  ⚠ ${path} 一直被限流，略過`); return null; }
  fail(`${path} 一直被限流，請稍後再執行`);
}

/**
 * 大型回應（台鐵 ODFare 解壓後數百 MB，無法一次 JSON.parse）：串流讀取，用正規式逐筆取出起訖站與票價
 * TDX 有時回傳 gzip 卻沒有 Content-Encoding 標頭，所以自己判斷魔術位元組
 */
async function tdxStreamOD(token, path, onRecord) {
  const url = `${API}${path}?%24format=JSON`;
  for (let attempt = 0; attempt < 7; attempt++) {
    const wait = lastRequestAt + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, 'Accept-Encoding': 'gzip' } });
    if (res.status === 429) { await sleep(Math.min(60000, 5000 * 2 ** attempt)); continue; }
    if (!res.ok) { console.warn(`  ⚠ ${path} → HTTP ${res.status}，略過`); return false; }
    const raw = Readable.fromWeb(res.body);
    const first = await new Promise((resolve, reject) => { raw.once('readable', () => resolve(raw.read())); raw.once('error', reject); });
    raw.unshift(first);
    const text = first && first[0] === 0x1f && first[1] === 0x8b ? raw.pipe(createGunzip()) : raw;
    text.setEncoding('utf8');
    // 每筆結尾必須是「]…}」才算完整（避免區塊邊界把 TravelDistance 切掉）
    const re = /"OriginStationID":"([^"]+)".*?"DestinationStationID":"([^"]+)"(?:.*?"TrainType":(\d+))?.*?"Fares":\[(.*?)\](?:,"TravelDistance":([\d.]+))?[^{}\[\]]*\}/g;
    let buf = '';
    for await (const chunk of text) {
      buf += chunk;
      let m;
      let last = 0;
      re.lastIndex = 0;
      while ((m = re.exec(buf))) { onRecord(m[1], m[2], m[3] == null ? null : Number(m[3]), m[4], m[5] == null ? null : Number(m[5])); last = re.lastIndex; }
      buf = buf.slice(last);
    }
    return true;
  }
  console.warn(`  ⚠ ${path} 一直被限流，略過`);
  return false;
}

/** 從 Fares 陣列文字取出符合條件的票價 */
function priceOf(faresText, { ticket = 1, fareClass = 1, cabin } = {}) {
  const re = /\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(faresText))) {
    const f = m[1];
    const num = (k) => { const x = f.match(new RegExp(`"${k}":(\\d+)`)); return x ? Number(x[1]) : null; };
    if (num('TicketType') !== ticket || num('FareClass') !== fareClass) continue;
    if (cabin != null && num('CabinClass') != null && num('CabinClass') !== cabin) continue;
    return num('Price');
  }
  return null;
}

// 車資：fares[system] = Map(`a,b`（a<b，全域車站索引）-> 票價)
const fares = {};
function setFare(system, a, b, price, prefer = true) {
  if (a < 0 || b < 0 || a === b || !(price > 0)) return;
  const k = a < b ? `${a},${b}` : `${b},${a}`;
  fares[system] ??= new Map();
  const old = fares[system].get(k);
  if (old == null || (prefer && price < old)) fares[system].set(k, price);
}

async function fetchFares(token) {
  console.log('▶ 高鐵車資');
  for (const r of (await tdx(token, '/v2/Rail/THSR/ODFare', { optional: true })) ?? []) {
    const p = (r.Fares ?? []).find((f) => f.TicketType === 1 && f.FareClass === 1 && f.CabinClass === 1);
    if (p) setFare('THSR', idxOf('THSR', r.OriginStationID), idxOf('THSR', r.DestinationStationID), p.Price);
  }

  console.log('▶ 台鐵車資（資料很大，串流讀取約需 1–3 分鐘）');
  // 未滿 50 公里用區間車（TrainType 6）；50 公里以上用自強號（TrainType 3）
  // 沒有該車種票價時：區間車改取最低價；自強號改取其他自強級（太魯閣 1、普悠瑪 2、自強 3000 型 11）最低價，再沒有就取最低價
  // 同一對車站常有兩個方向（例如臺北→桃園的「順行」是繞島一圈 846 公里），只採用距離最短的那個方向
  const byKey = new Map(); // k -> Map(里程 -> Map(車種 -> 最低價))
  let n = 0;
  await tdxStreamOD(token, '/v3/Rail/TRA/ODFare', (o, d, type, faresText, dist) => {
    const a = idxOf('TRA', o);
    const b = idxOf('TRA', d);
    if (a < 0 || b < 0 || a === b) return;
    const price = priceOf(faresText, { ticket: 1, fareClass: 1 });
    if (!(price > 0)) return;
    const k = a < b ? `${a},${b}` : `${b},${a}`;
    if (!byKey.has(k)) byKey.set(k, new Map());
    const byDist = byKey.get(k);
    const dk = dist ?? Infinity;
    if (!byDist.has(dk)) byDist.set(dk, new Map());
    const types = byDist.get(dk);
    const t = type ?? -1;
    if (!types.has(t) || price < types.get(t)) types.set(t, price);
    if (++n % 200000 === 0) console.log(`  已讀 ${n} 筆`);
  });
  const min = (arr) => (arr.length ? Math.min(...arr) : null);
  fares.TRA = new Map();
  let express = 0;
  for (const [k, byDist] of byKey) {
    const dist = Math.min(...byDist.keys());
    const types = byDist.get(dist);
    const all = min([...types.values()]);
    let price;
    if (Number.isFinite(dist) && dist >= TRA_EXPRESS_KM) {
      price = types.get(3) ?? min([1, 2, 11].map((t) => types.get(t)).filter((v) => v != null)) ?? all;
      express++;
    } else {
      price = types.get(6) ?? all;
    }
    fares.TRA.set(k, price);
  }
  console.log(`  台鐵：${express} 組起訖站 ≥ ${TRA_EXPRESS_KM} 公里，以自強號計`);

  for (const [op, opName] of Object.entries(METRO)) {
    console.log(`▶ ${opName}車資`);
    for (const r of (await tdx(token, `/v2/Rail/Metro/ODFare/${op}`, { optional: true })) ?? []) {
      const p = (r.Fares ?? []).find((f) => f.TicketType === 1 && f.FareClass === 1);
      if (p) setFare(op, idxOf(op, r.OriginStationID), idxOf(op, r.DestinationStationID), p.Price);
    }
  }
}

/** 每個系統：該系統車站的全域索引 st，與上三角矩陣 m（i<j，依 st 順序；0 表示沒有資料） */
function packFares() {
  const out = {};
  for (const [system, map] of Object.entries(fares)) {
    if (!map.size) continue;
    const st = stations.map((s, i) => (s.system === system ? i : -1)).filter((i) => i >= 0);
    const m = [];
    for (let i = 0; i < st.length; i++) for (let j = i + 1; j < st.length; j++) m.push(map.get(`${st[i]},${st[j]}`) ?? 0);
    const filled = m.filter(Boolean).length;
    console.log(`  ${system}：${st.length} 站，${filled}/${m.length} 組起訖站有票價`);
    out[system] = { st, m };
  }
  return out;
}

// ---------- 工具 ----------
function haversineM(a, b) {
  const R = 6371008.8;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------- 組資料 ----------
const stations = []; // {system, name, lat, lng}
const stationIndex = new Map(); // `${system}:${StationID}` -> idx
const lines = []; // {id, system, name, defaultWait, waits: Map(idx->sec), edges: Map(`a,b`->sec[])}

function addStation(system, id, name, pos) {
  const key = `${system}:${id}`;
  if (stationIndex.has(key)) return stationIndex.get(key);
  if (!pos || pos.PositionLat == null || pos.PositionLon == null) return -1;
  const idx = stations.length;
  stations.push({ system, name, lat: +pos.PositionLat.toFixed(5), lng: +pos.PositionLon.toFixed(5) });
  stationIndex.set(key, idx);
  return idx;
}
const idxOf = (system, id) => stationIndex.get(`${system}:${id}`) ?? -1;

// agg：同一對車站有多筆時間時怎麼合併。台鐵／高鐵用中位數（快慢車混合）；
// 捷運用最小值（有些系統如高雄輕軌給的是任兩站的環狀行駛時間，反向補上的值會偏大）
function newLine(id, system, name, defaultWait, agg = 'median') {
  const line = { id, system, name, defaultWait, agg, waits: new Map(), edges: new Map() };
  lines.push(line);
  return line;
}
function addEdge(line, a, b, sec) {
  if (a < 0 || b < 0 || a === b || !(sec > 0)) return;
  const k = `${a},${b}`;
  if (!line.edges.has(k)) line.edges.set(k, []);
  line.edges.get(k).push(sec);
}

/** 台鐵／高鐵：由定期時刻表建出相鄰停靠站的乘車時間，並以各站發車數估候車時間 */
function buildIntercity(system, name, trains) {
  const line = newLine(system, system, name, 15 * 60);
  const departures = new Map(); // idx -> 每日發車次數
  for (const t of trains) {
    const stops = [...(t.StopTimes ?? [])].sort((a, b) => a.StopSequence - b.StopSequence);
    for (let i = 0; i < stops.length - 1; i++) {
      const a = idxOf(system, stops[i].StationID);
      const b = idxOf(system, stops[i + 1].StationID);
      const dep = stops[i].DepartureTime || stops[i].ArrivalTime;
      const arr = stops[i + 1].ArrivalTime || stops[i + 1].DepartureTime;
      if (!dep || !arr) continue;
      let min = toMin(arr) - toMin(dep);
      if (min < 0) min += 1440;
      addEdge(line, a, b, min * 60 + 30); // +30 秒：停站時間
      if (a >= 0) departures.set(a, (departures.get(a) ?? 0) + 1);
    }
  }
  for (const [idx, n] of departures) {
    const perDirection = Math.max(1, n / 2);
    const headway = (SERVICE_HOURS * 3600) / perDirection;
    line.waits.set(idx, Math.round(clamp(headway / 2, WAIT_MIN_S, WAIT_MAX_S)));
  }
  return line;
}

/** 捷運班距：以平日各時段的 (最短+最長)/2 依時段長度加權平均 */
function headwayOf(freqs, lineId) {
  const rows = (freqs ?? []).filter((f) => f.LineID === lineId);
  const weekday = rows.filter((f) => f.ServiceDay?.Monday) ;
  const use = weekday.length ? weekday : rows;
  let total = 0;
  let weight = 0;
  for (const f of use) {
    for (const h of f.Headways ?? []) {
      let span = toMin(h.EndTime) - toMin(h.StartTime);
      if (span <= 0) span += 1440;
      const mid = ((h.MinHeadwayMins ?? 0) + (h.MaxHeadwayMins ?? h.MinHeadwayMins ?? 0)) / 2;
      if (!mid) continue;
      total += mid * span;
      weight += span;
    }
  }
  return weight ? (total / weight) * 60 : DEFAULT_METRO_HEADWAY_S;
}

async function main() {
  const env = readEnv();
  console.log('▶ 取得 TDX 權杖…');
  const token = await getToken(env);

  // 高鐵
  console.log('▶ 高鐵車站與時刻表');
  for (const s of await tdx(token, '/v2/Rail/THSR/Station')) addStation('THSR', s.StationID, s.StationName?.Zh_tw, s.StationPosition);
  const thsrTt = await tdx(token, '/v2/Rail/THSR/GeneralTimetable');
  buildIntercity('THSR', '高鐵', thsrTt.map((x) => x.GeneralTimetable));

  // 台鐵
  console.log('▶ 台鐵車站與時刻表');
  const traSt = await tdx(token, '/v3/Rail/TRA/Station');
  for (const s of traSt.Stations ?? []) addStation('TRA', s.StationID, s.StationName?.Zh_tw, s.StationPosition);
  const traTt = await tdx(token, '/v3/Rail/TRA/GeneralTrainTimetable');
  buildIntercity('TRA', '台鐵', traTt.TrainTimetables ?? []);

  // 捷運／輕軌
  for (const [op, opName] of Object.entries(METRO)) {
    console.log(`▶ ${opName}（${op}）`);
    const st = await tdx(token, `/v2/Rail/Metro/Station/${op}`, { optional: true });
    if (!st?.length) continue;
    for (const s of st) addStation(op, s.StationID, s.StationName?.Zh_tw, s.StationPosition);
    const s2s = await tdx(token, `/v2/Rail/Metro/S2STravelTime/${op}`, { optional: true });
    const freqs = await tdx(token, `/v2/Rail/Metro/Frequency/${op}`, { optional: true });
    const lineInfo = await tdx(token, `/v2/Rail/Metro/Line/${op}`, { optional: true });
    const lineNames = new Map((lineInfo ?? []).map((l) => [l.LineID, l.LineName?.Zh_tw]));
    const lineName = (lineId) => `${opName}${lineNames.get(lineId) ? ' ' + lineNames.get(lineId) : ''}`;
    const lineWait = (lineId) => Math.round(clamp(headwayOf(freqs, lineId) / 2, 60, WAIT_MAX_S));

    if (!s2s?.length) {
      // 沒有站間行駛時間（例如淡海、安坑輕軌）：依車站順序與里程估算
      const sol = await tdx(token, `/v2/Rail/Metro/StationOfLine/${op}`, { optional: true });
      if (!sol?.length) { console.warn(`  ⚠ ${op} 沒有站間行駛時間也沒有車站順序，略過`); continue; }
      console.log(`  （${op} 沒有站間行駛時間，依里程以時速 ${ESTIMATE_KMH} 公里估算）`);
      for (const l of sol) {
        const line = newLine(`${op}-${l.LineID}`, op, lineName(l.LineID), lineWait(l.LineID), 'min');
        const seq = [...(l.Stations ?? [])].sort((a, b) => a.Sequence - b.Sequence);
        for (let i = 0; i < seq.length - 1; i++) {
          const a = idxOf(op, seq[i].StationID);
          const b = idxOf(op, seq[i + 1].StationID);
          if (a < 0 || b < 0) continue;
          let km = (seq[i + 1].CumulativeDistance ?? 0) - (seq[i].CumulativeDistance ?? 0);
          if (!(km > 0)) km = haversineM(stations[a], stations[b]) / 1000 * 1.2;
          const sec = Math.round((km / ESTIMATE_KMH) * 3600 + 30);
          addEdge(line, a, b, sec);
          addEdge(line, b, a, sec);
        }
      }
      continue;
    }

    const byLine = new Map();
    for (const route of s2s) {
      const lineId = route.LineID || route.LineNo || route.RouteID;
      if (!byLine.has(lineId)) byLine.set(lineId, newLine(`${op}-${lineId}`, op, lineName(lineId), lineWait(lineId), 'min'));
      const line = byLine.get(lineId);
      for (const t of route.TravelTimes ?? []) {
        const a = idxOf(op, t.FromStationID);
        const b = idxOf(op, t.ToStationID);
        const sec = (t.RunTime ?? 0) + (t.StopTime ?? 0);
        addEdge(line, a, b, sec);
        addEdge(line, b, a, sec); // 只給單向時視為雙向相同
      }
    }
  }

  await fetchFares(token);

  // 轉乘步行（不同車站、400 公尺內）
  console.log('▶ 計算轉乘步行連結');
  const transfers = [];
  for (let i = 0; i < stations.length; i++) {
    for (let j = i + 1; j < stations.length; j++) {
      const d = haversineM(stations[i], stations[j]);
      if (d > TRANSFER_RADIUS_M) continue;
      const sec = Math.round(TRANSFER_BASE_S + (d * DETOUR) / WALK_MPS);
      transfers.push(i, j, sec, j, i, sec);
    }
  }

  // 輸出（精簡格式）
  const out = {
    source: '交通部 TDX 運輸資料流通服務',
    license: '政府資料開放授權條款－第 1 版',
    generatedAt: new Date().toISOString(),
    model: '簡化版：步行 + 平均候車（班距一半）+ 站間行駛 + 轉乘步行；不依實際班次',
    systems: { TRA: '台鐵', THSR: '高鐵', ...METRO },
    stations: stations.map((s) => [s.system, s.name, s.lat, s.lng]),
    lines: lines
      .filter((l) => l.edges.size)
      .map((l) => ({
        id: l.id,
        system: l.system,
        name: l.name,
        wait: l.defaultWait,
        waits: [...l.waits].flat(),
        edges: [...l.edges].flatMap(([k, secs]) => [...k.split(',').map(Number), Math.round(l.agg === 'min' ? Math.min(...secs) : median(secs))]),
      })),
    transfers,
    fareNote: '全票：台鐵未滿 50 公里區間車、50 公里以上自強號，高鐵標準車廂對號座、捷運／輕軌單程票；跨系統分段相加，不含轉乘優惠',
    fares: packFares(),
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out));
  const kb = (JSON.stringify(out).length / 1024).toFixed(0);
  console.log(`✔ 已輸出 data/rail.json：${out.stations.length} 站、${out.lines.length} 條路線、${transfers.length / 6} 組轉乘，約 ${kb} KB`);
}

main().catch((err) => fail(err.stack || err.message));
