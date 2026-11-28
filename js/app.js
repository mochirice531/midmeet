// 聚點 MidMeet 主程式：狀態與畫面串接
import * as M from './map.js';
import { searchPlace, reversePlace } from './geocode.js';
import { computeMidpoint, rankCandidates, CATEGORIES } from './midpoint.js';
import { fetchPois, TYPE_LABELS, setPoiCache } from './poi.js';
import { fetchTable, fetchRoute } from './routing.js';
import { buildRailGraph, railMatrix, railRoute, describeRoute, railMeetup } from './rail.js';
import { isConfigured } from './firebase.js';
import { watchAuth, signInWithGoogle, signOutUser } from './auth.js';
import { ensureUserProfile, saveMeetup, listMeetups, deleteMeetup, firestorePoiCache } from './db.js';

// 參與者顏色：低飽和度、彼此仍好分辨；白字縮寫疊在上面仍清楚
export const COLORS = [
  { main: '#56708F' }, // 灰藍
  { main: '#B0704E' }, // 陶土
  { main: '#7A6A9C' }, // 灰紫
  { main: '#A0607A' }, // 乾燥玫瑰
  { main: '#9A8247' }, // 赭黃
  { main: '#5E8770' }, // 鼠尾草綠
  { main: '#4E8288' }, // 灰青
  { main: '#7D6650' }, // 棕
  { main: '#6B7280' }, // 灰
  { main: '#8E6A8F' }, // 灰莓
];
// 舊版高飽和色 → 新色（讀取舊聚會時依順序換掉）
const LEGACY_COLORS = ['#1D4ED8', '#C2410C', '#7C3AED', '#BE185D', '#A16207', '#15803D', '#B91C1C', '#0369A1', '#475569', '#A21CAF'];
const migrateColor = (c) => {
  const k = LEGACY_COLORS.indexOf(String(c).toUpperCase());
  return k >= 0 ? COLORS[k].main : c;
};
const MAX_PARTICIPANTS = 10;
const MIN_PARTICIPANTS = 2;

const state = {
  participants: [], // {id,label,lat,lng,address,color,source}
  adding: false,
  busy: false,
  profile: 'driving', // driving | cycling | foot（V1 才開放切換）
  mode: 'fair', // fair | efficient（V1 才開放切換）
  categories: [...CATEGORIES],
  result: null, // computeMidpoint 的結果 + chosen
  user: null, // Firebase 使用者；本機試用模式為 null
  meetupId: null, // 目前開啟的聚會（尚未儲存為 null）
  dirty: false, // 是否有未儲存的變更
  focusId: null, // 地圖上加粗顯示路線的參與者
  editOpen: false, // 結果畫面中是否展開「修改條件」
};
let resultToken = 0; // 參與者變動後讓進行中的計算／路線作廢

const $ = (id) => document.getElementById(id);
const els = {
  list: $('participant-list'),
  btnAdd: $('btn-add'),
  btnFind: $('btn-find'),
  addPanel: $('add-panel'),
  btnAddCancel: $('btn-add-cancel'),
  searchForm: $('search-form'),
  searchInput: $('search-input'),
  btnSearch: $('btn-search'),
  searchResults: $('search-results'),
  result: $('result'),
  resultPlace: $('result-place'),
  resultApprox: $('result-approx'),
  rankList: $('rank-list'),
  timeBars: $('time-bars'),
  calc: $('calc'),
  panel: document.querySelector('.panel'),
  summary: $('summary'),
  summaryText: $('summary-text'),
  summaryDots: $('summary-dots'),
  setup: $('setup'),
  calcMsg: $('calc-msg'),
  resultNote: $('result-note'),
  railHint: $('rail-hint'),
  status: $('status'),
  toast: $('toast'),
  meetupName: $('meetup-name'),
  saveState: $('save-state'),
  btnSave: $('btn-save'),
  dlg: $('meetups-dialog'),
  dlgList: $('meetups-list'),
  dlgStatus: $('meetups-status'),
};

// ---------- 參與者 ----------
let idSeq = 0;
const newId = () => `p${Date.now().toString(36)}${(idSeq++).toString(36)}`;

function markerHandlers(id) {
  return { onDragEnd: (pos) => moveParticipant(id, pos), onClick: () => setFocus(id) };
}

/** 選中一位參與者：地圖上他的路線加粗、其他人變淡；再按一次取消 */
function setFocus(id) {
  state.focusId = state.focusId === id ? null : id;
  M.focusRoute(state.focusId);
  for (const li of els.list.children) li.classList.toggle('focused', li.dataset.id === state.focusId);
  for (const row of els.timeBars.children) row.classList.toggle('focused', row.dataset.pid === state.focusId);
}

function nextColor() {
  const used = new Set(state.participants.map((p) => p.color));
  return (COLORS.find((c) => !used.has(c.main)) ?? COLORS[state.participants.length % COLORS.length]).main;
}

function nextLabel() {
  const used = new Set(state.participants.map((p) => p.label));
  for (let n = 1; ; n++) if (!used.has(`參與者 ${n}`)) return `參與者 ${n}`;
}

/** Google 地圖搜尋連結：有店名就搜「店名 行政區」，沒有就用座標 */
function googleMapsUrl(cand) {
  const named = cand.name && !/^[\d.,\s-]+$/.test(cand.name);
  const query = named ? `${cand.name} ${cand.address || ''}`.trim() : `${cand.lat},${cand.lng}`;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

function formatLatLng({ lat, lng }) {
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

function addParticipant({ lat, lng, address, label, source = 'map' }) {
  if (state.participants.length >= MAX_PARTICIPANTS) {
    toast(`最多 ${MAX_PARTICIPANTS} 位參與者`);
    return null;
  }
  const p = {
    id: newId(),
    label: label || nextLabel(),
    lat, lng,
    address: address || formatLatLng({ lat, lng }),
    color: nextColor(),
    source,
  };
  state.participants.push(p);
  M.upsertParticipant(p, markerHandlers(p.id));
  participantsChanged();
  if (!address) fillAddress(p);
  return p;
}

function moveParticipant(id, { lat, lng }) {
  const p = state.participants.find((x) => x.id === id);
  if (!p) return;
  Object.assign(p, { lat, lng, address: formatLatLng({ lat, lng }), source: 'map' });
  M.upsertParticipant(p, markerHandlers(p.id));
  participantsChanged();
  fillAddress(p);
}

/** 用反查地址取代座標文字；若查詢期間點又被移動就放棄 */
async function fillAddress(p) {
  const { lat, lng } = p;
  try {
    const place = await reversePlace(lat, lng);
    if (!place || p.lat !== lat || p.lng !== lng || !state.participants.includes(p)) return;
    p.address = place.address || place.name || p.address;
    setDirty(true);
    render();
  } catch { /* 查不到就保留座標文字 */ }
}

function renameParticipant(id, label) {
  const p = state.participants.find((x) => x.id === id);
  if (!p) return;
  p.label = label.trim().slice(0, 20) || p.label;
  M.upsertParticipant(p, markerHandlers(p.id));
  participantsChanged({ keepResult: true });
}

function removeParticipant(id) {
  if (state.focusId === id) { state.focusId = null; M.focusRoute(null); }
  state.participants = state.participants.filter((x) => x.id !== id);
  M.removeParticipant(id);
  participantsChanged();
}

function participantsChanged({ keepResult = false } = {}) {
  if (!keepResult) invalidateResult();
  setDirty(true);
  render();
  if (keepResult && state.result) showResult({ refit: false }); // 改名時更新時間橫條上的名字
}

// ---------- 找中間點 ----------
function invalidateResult() {
  resultToken++;
  if (state.busy) { setBusy(false); setStatus(''); }
  if (!state.result) return;
  state.result = null;
  M.clearResult();
  els.result.hidden = true;
  state.editOpen = false;
  setStatus('參與者已變更，請重新按「找中間點」。');
  renderView();
}

async function onFind() {
  const participants = state.participants.slice();
  if (participants.length < MIN_PARTICIPANTS || state.busy) return;
  setAdding(false);
  invalidateResult();
  const token = resultToken;
  setBusy(true);
  render();
  setStatus('');
  try {
    const onProgress = (msg) => { if (token === resultToken) els.calcMsg.textContent = msg; };
    let result;
    if (state.profile === 'rail') {
      // 軌道：只推薦車站，在瀏覽器內算每個車站的時間與車資
      onProgress('計算每個車站的時間與車資…');
      const graph = await getRailGraph();
      await new Promise((r) => setTimeout(r, 30)); // 讓動畫先畫出來
      result = railMeetup(graph, participants, { mode: state.mode });
    } else {
      result = await computeMidpoint(
        participants,
        { profile: state.profile, mode: state.mode, categories: state.categories },
        { fetchPois, fetchTable: tableFor, onProgress },
      );
    }
    if (token !== resultToken) return;
    if (!result.top.length) throw new Error('找不到所有人都到得了的地點');
    state.result = { ...result, chosen: 0, computedAt: new Date().toISOString() };
    setDirty(true);
    setStatus(result.warnings.join('；'));
    showResult();
  } catch (err) {
    if (token === resultToken) setStatus(`找中間點失敗：${err.message}`, { error: true });
  } finally {
    if (token === resultToken) setBusy(false);
    render();
  }
}

/** 計算中狀態：按鈕轉圈、卡片內動畫、地圖上往中心匯聚的線 */
function setBusy(on) {
  state.busy = on;
  els.calc.hidden = !on;
  els.btnFind.classList.toggle('is-busy', on);
  els.btnFind.textContent = on ? '計算中…' : '找中間點';
  els.btnFind.setAttribute('aria-busy', String(on));
  if (on) {
    els.calcMsg.textContent = '準備中…';
    M.showPending(state.participants);
    M.fitPoints(state.participants);
  } else {
    M.clearPending();
  }
  renderView();
}

function setPlace(name, detail) {
  const strong = document.createElement('strong');
  strong.textContent = name;
  const span = document.createElement('span');
  span.textContent = detail;
  els.resultPlace.replaceChildren(strong, span);
}

function chooseCandidate(i) {
  if (!state.result || i === state.result.chosen) return;
  state.result.chosen = i;
  setDirty(true);
  showResult({ refit: false });
}

export function formatDuration(sec) {
  const min = Math.max(1, Math.round(sec / 60));
  return min < 60 ? `${min} 分` : `${Math.floor(min / 60)} 時 ${min % 60} 分`;
}

/** 車資：0 元（步行即可到）顯示「免車資」，查不到顯示「車資 —」 */
function formatFare(v) {
  if (v == null) return '車資 —';
  return v === 0 ? '免車資' : `$${v}`;
}

function formatDistance(m) {
  if (m == null) return '';
  return m < 1000 ? `${Math.round(m)} 公尺` : `${(m / 1000).toFixed(1)} 公里`;
}

function showResult({ refit = true } = {}) {
  const r = state.result;
  const c = r.top[r.chosen];
  els.result.hidden = false;
  renderView();
  els.resultApprox.hidden = !r.approx;
  els.resultNote.hidden = r.profile !== 'rail';
  els.resultNote.textContent = r.profile === 'rail'
    ? `軌道只推薦車站；${r.mode === 'efficient' ? '效率依總時間排序' : '公平依「車資最高的人」由低到高排序'}。時間為簡化估算（步行＋平均候車＋站間行駛＋轉乘，未依實際班次、不含公車）。車資為全票：台鐵未滿 50 公里以區間車、50 公里以上以自強號計，高鐵標準車廂、捷運單程票，跨系統分段相加、不含轉乘優惠。滑過名字可看路線。資料來源：交通部 TDX 運輸資料流通服務。`
    : '';

  // 地點名稱與地址（地址由下方前 3 名的反查補上）
  setPlace(c.name, c.address || (TYPE_LABELS[c.type] ?? ''));

  // 前 3 名：名次、店名、行政區、時間徽章
  els.rankList.replaceChildren(...r.top.map((cand, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(i === r.chosen));
    const rk = document.createElement('b');
    rk.className = 'rk';
    rk.textContent = String(i + 1);
    const text = document.createElement('span');
    text.className = 'rk-text';
    const strong = document.createElement('strong');
    strong.textContent = cand.name;
    strong.title = cand.name;
    const area = document.createElement('span');
    area.className = 'rk-area';
    const typeLabel = TYPE_LABELS[cand.type] ?? '';
    area.textContent = cand.address ? `${typeLabel} ${cand.address}`.trim() : typeLabel;
    text.append(strong, area);
    const badge = document.createElement('small');
    badge.className = 'rk-badge';
    badge.textContent = r.mode === 'efficient'
      ? `合計 ${formatDuration(cand.sumS)}`
      : (r.profile === 'rail' && cand.maxFare != null ? `最高 ${formatFare(cand.maxFare)}` : `最久 ${formatDuration(cand.maxS)}`);
    btn.append(rk, text, badge);
    btn.addEventListener('click', () => chooseCandidate(i));
    // 箭頭：在 Google 地圖搜尋這家店（店名＋行政區）
    const gmap = document.createElement('a');
    gmap.className = 'rk-gmap';
    gmap.target = '_blank';
    gmap.rel = 'noopener';
    gmap.href = googleMapsUrl(cand);
    gmap.title = '在 Google 地圖開啟';
    gmap.setAttribute('aria-label', `在 Google 地圖開啟「${cand.name}」`);
    gmap.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg>';
    li.append(btn, gmap);
    if (!cand.address) {
      reversePlace(cand.lat, cand.lng).then((pl) => {
        if (!pl?.area) return;
        cand.address = pl.area;
        area.textContent = `${typeLabel} ${pl.area}`.trim();
        gmap.href = googleMapsUrl(cand);
        if (state.result === r && r.top[r.chosen] === cand) setPlace(cand.name, cand.address);
      }).catch(() => {});
    }
    return li;
  }));

  // 每人時間：白底淺灰軌道，長度依實際分鐘數比例
  els.timeBars.replaceChildren(...state.participants.map((p, i) => {
    const t = c.times[i];
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'tb-row' + (state.focusId === p.id ? ' focused' : '');
    row.dataset.pid = p.id;
    row.style.setProperty('--pc', p.color);
    row.setAttribute('aria-label', `${p.label} ${formatDuration(t)}，在地圖上突顯路線`);
    const name = document.createElement('span');
    name.className = 'tb-name';
    name.textContent = p.label;
    name.title = p.label;
    const track = document.createElement('span');
    track.className = 'tb-track';
    const fill = document.createElement('span');
    fill.className = 'tb-fill';
    fill.style.width = `${c.maxS > 0 ? Math.max(4, (t / c.maxS) * 100) : 100}%`;
    track.append(fill);
    track.title = formatDistance(c.distances[i]);
    const val = document.createElement('span');
    val.className = 'tb-val' + (t === c.maxS ? ' max' : '');
    val.textContent = formatDuration(t);
    // 軌道：時間下方顯示車資
    const fare = c.fares?.[i];
    if (c.fares) {
      const small = document.createElement('small');
      small.className = 'tb-fare' + (r.mode !== 'efficient' && fare != null && fare === c.maxFare ? ' max' : '');
      small.textContent = formatFare(fare);
      val.append(small);
      row.setAttribute('aria-label', `${p.label} ${formatDuration(t)}，車資 ${formatFare(fare)}，在地圖上突顯路線`);
    }
    row.append(name, track, val);
    row.addEventListener('click', () => setFocus(p.id));
    return row;
  }));
  els.timeBars.setAttribute('aria-label', `${c.name}：` + state.participants.map((p, i) => `${p.label} ${formatDuration(c.times[i])}`).join('、'));

  M.showResult({ centroid: r.centroid, radiusM: r.radiusM, top: r.top, chosen: r.chosen, onChoose: chooseCandidate });
  if (refit) M.fitPoints([...state.participants, ...r.top]);
  loadRoutes(r);
}

// ---------- 路線：每位參與者各一條，用該人的顏色 ----------
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function loadRoutes(r) {
  const idx = r.chosen;
  const c = r.top[idx];
  const participants = state.participants.slice();
  r.routeCache ??= {};
  r.routeCache[idx] ??= mapLimit(participants, 2, async (p) => {
    const straight = { pid: p.id, color: p.color, coords: [[p.lat, p.lng], [c.lat, c.lng]], approx: true };
    if (r.profile === 'rail' && !r.approx) {
      // 軌道：步行段畫虛線、乘車段畫實線（站與站之間以直線連接）
      const route = railRoute(await getRailGraph(), p, c);
      return {
        segments: route.legs.map((l) => ({ pid: p.id, color: p.color, coords: l.coords, approx: l.kind === 'walk' })),
        desc: describeRoute(route),
      };
    }
    if (r.approx) return { segments: [straight] }; // 路線服務稍早就失敗，直接畫直線
    try {
      const route = await fetchRoute(p, c, r.profile);
      return { segments: [{ pid: p.id, color: p.color, coords: route.coords, approx: false }] };
    } catch {
      return { segments: [straight], failed: true };
    }
  });
  M.clearRoutes();
  const routes = await r.routeCache[idx];
  if (state.result !== r || r.chosen !== idx) return; // 期間換了地點或結果已作廢
  M.drawRoutes(routes.flatMap((x) => x.segments));
  // 軌道路線摘要放在時間橫條的名字提示上
  routes.forEach((x, i) => {
    const nameEl = els.timeBars.children[i]?.querySelector('.tb-name');
    if (nameEl && x.desc) nameEl.title = `${state.participants[i]?.label ?? ''}：${x.desc}`;
  });
  if (routes.some((x) => x.failed)) setStatus('部分路線無法取得，以虛線直線表示。');
}

// ---------- 軌道資料（只在選「軌道」時才下載） ----------
let railGraphPromise = null;
function getRailGraph() {
  railGraphPromise ??= fetch('data/rail.json')
    .then((res) => { if (!res.ok) throw new Error(`軌道資料載入失敗（${res.status}）`); return res.json(); })
    .then(buildRailGraph)
    .catch((err) => { railGraphPromise = null; throw err; });
  return railGraphPromise;
}

/** 交通時間矩陣：軌道在瀏覽器內計算，其餘交給 OSRM */
async function tableFor(participants, candidates, profile) {
  if (profile === 'rail') return railMatrix(await getRailGraph(), participants, candidates);
  return fetchTable(participants, candidates, profile);
}

// ---------- 儲存聚會 ----------
function setDirty(v) {
  state.dirty = v;
  if (!state.user) { els.saveState.textContent = ''; return; }
  els.saveState.textContent = v
    ? (state.meetupId ? '有未儲存的變更' : (state.participants.length ? '尚未儲存' : ''))
    : (state.meetupId ? '已儲存' : '');
}

/** 只存需要的欄位（不存全部候選點分數與路線） */
function serializeResult() {
  const r = state.result;
  if (!r) return null;
  return {
    centroid: r.centroid,
    radiusM: r.radiusM,
    approx: r.approx,
    usedOrigins: r.usedOrigins,
    top: r.top.map(({ index, ...c }) => c),
    chosen: r.chosen,
    computedAt: r.computedAt,
  };
}

async function onSave() {
  if (!state.user) { toast('登入後才能儲存聚會'); return; }
  if (!state.participants.length) { toast('請先新增參與者再儲存'); return; }
  const name = els.meetupName.value.trim().slice(0, 60) || '未命名聚會';
  els.meetupName.value = name;
  els.btnSave.disabled = true;
  els.saveState.textContent = '儲存中…';
  try {
    state.meetupId = await saveMeetup(state.user.uid, state.meetupId, {
      name,
      profile: state.profile,
      mode: state.mode,
      category: state.categories,
      participants: state.participants,
      result: serializeResult(),
    });
    setDirty(false);
    toast(`已儲存「${name}」`);
  } catch (err) {
    console.error(err);
    setDirty(state.dirty);
    toast(`儲存失敗：${err.code === 'permission-denied' ? '沒有權限（請確認 Firestore 規則已發布）' : err.message}`);
  } finally {
    els.btnSave.disabled = !state.user;
  }
}

/** 清空地圖與卡片上的規劃 */
function clearPlan() {
  setAdding(false);
  resultToken++;
  setBusy(false);
  for (const p of state.participants) M.removeParticipant(p.id);
  state.participants = [];
  state.result = null;
  M.clearResult();
  els.result.hidden = true;
  state.focusId = null;
  state.editOpen = false;
  setStatus('');
  renderView();
}

/** 開啟已儲存的聚會；m 為 null 表示開新的空白聚會 */
function applyMeetup(m) {
  clearPlan();
  state.meetupId = m?.id ?? null;
  els.meetupName.value = m?.name ?? '';
  state.profile = m?.profile ?? 'driving';
  state.mode = m?.mode ?? 'fair';
  state.categories = m?.category?.length ? [...m.category] : [...CATEGORIES];
  state.participants = (m?.participants ?? []).map((p) => ({ ...p, color: migrateColor(p.color) }));
  for (const p of state.participants) M.upsertParticipant(p, markerHandlers(p.id));

  const r = m?.result;
  if (r?.top?.length) {
    state.result = {
      ...r,
      profile: state.profile,
      mode: state.mode,
      warnings: [],
      chosen: Math.min(Math.max(0, r.chosen ?? 0), r.top.length - 1),
    };
  }
  render();
  if (state.result) showResult();
  else if (state.participants.length) M.fitPoints(state.participants);
  setDirty(false);
}

function confirmDiscard() {
  if (!state.dirty || !state.participants.length) return true;
  return window.confirm('目前的聚會有未儲存的變更，確定要離開嗎？');
}

// ---------- 我的聚會 ----------
function formatDate(ts) {
  const d = ts?.toDate?.();
  if (!d) return '';
  return d.toLocaleString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

async function openMeetups() {
  if (!state.user) { toast('登入後才能使用「我的聚會」'); return; }
  setMenu(false);
  els.dlgList.replaceChildren();
  els.dlgStatus.textContent = '載入中…';
  if (!els.dlg.open) els.dlg.showModal();
  try {
    renderMeetups(await listMeetups(state.user.uid));
  } catch (err) {
    console.error(err);
    els.dlgStatus.textContent = `讀取失敗：${err.message}`;
  }
}

function renderMeetups(items) {
  els.dlgStatus.textContent = items.length ? '' : '還沒有儲存的聚會。標好參與者後按卡片上的「儲存」，就會出現在這裡。';
  els.dlgList.replaceChildren(...items.map((m) => {
    const li = document.createElement('li');
    li.className = 'meetup-card' + (m.id === state.meetupId ? ' current' : '');

    const text = document.createElement('div');
    text.className = 'mc-text';
    const strong = document.createElement('strong');
    strong.textContent = m.name;
    strong.title = m.name;
    const meta = document.createElement('div');
    meta.className = 'mc-meta';
    const dots = document.createElement('span');
    dots.className = 'mc-dots';
    dots.setAttribute('aria-hidden', 'true');
    for (const p of m.participants ?? []) {
      const i = document.createElement('i');
      i.style.background = p.color;
      dots.append(i);
    }
    const count = document.createElement('span');
    count.textContent = `${m.participants?.length ?? 0} 人`;
    const place = document.createElement('span');
    const chosen = m.result?.top?.[m.result.chosen ?? 0];
    place.textContent = chosen ? `地點：${chosen.name}` : '尚未找中間點';
    const date = document.createElement('span');
    date.textContent = formatDate(m.updatedAt);
    meta.append(dots, count, place, date);
    text.append(strong, meta);

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'mc-open';
    open.textContent = m.id === state.meetupId ? '目前開啟' : '開啟';
    open.addEventListener('click', () => {
      if (m.id !== state.meetupId && !confirmDiscard()) return;
      applyMeetup(m);
      els.dlg.close();
    });

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'mc-delete';
    del.textContent = '刪除';
    del.setAttribute('aria-label', `刪除「${m.name}」`);
    del.addEventListener('click', async () => {
      if (!window.confirm(`確定要刪除「${m.name}」嗎？刪除後無法復原。`)) return;
      del.disabled = true;
      try {
        await deleteMeetup(state.user.uid, m.id);
        li.remove();
        if (m.id === state.meetupId) { state.meetupId = null; setDirty(true); }
        if (!els.dlgList.children.length) renderMeetups([]);
        else els.dlgStatus.textContent = `已刪除「${m.name}」`; // 對話框開著時 toast 會被蓋住
      } catch (err) {
        del.disabled = false;
        toast(`刪除失敗：${err.message}`);
      }
    });

    li.append(text, open, del);
    return li;
  }));
}

// ---------- 新增模式 ----------
function setAdding(on) {
  state.adding = on;
  els.addPanel.hidden = !on;
  els.btnAdd.classList.toggle('active', on);
  els.btnAdd.setAttribute('aria-expanded', String(on));
  M.setPicking(on);
  if (on) els.searchInput.focus();
  else els.searchResults.replaceChildren();
}

// ---------- 地名搜尋（只在送出表單時查詢） ----------
async function onSearch(e) {
  e.preventDefault();
  const q = els.searchInput.value.trim();
  if (!q) return;
  els.btnSearch.disabled = true;
  els.btnSearch.textContent = '搜尋中…';
  try {
    const places = await searchPlace(q, { viewbox: M.viewbox() });
    renderSearchResults(places);
  } catch (err) {
    renderSearchResults([], err.message);
  } finally {
    els.btnSearch.disabled = false;
    els.btnSearch.textContent = '搜尋';
  }
}

function renderSearchResults(places, error) {
  if (!places.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = error || '找不到這個地點，換個關鍵字或直接點地圖試試。';
    els.searchResults.replaceChildren(li);
    return;
  }
  els.searchResults.replaceChildren(...places.map((pl) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    const strong = document.createElement('strong');
    strong.textContent = pl.name;
    const small = document.createElement('small');
    small.textContent = pl.display;
    btn.append(strong, small);
    btn.addEventListener('click', () => {
      const p = addParticipant({ lat: pl.lat, lng: pl.lng, address: pl.address || pl.name, source: 'search' });
      if (!p) return;
      M.focusPoint(p, 14);
      els.searchInput.value = '';
      els.searchResults.replaceChildren();
      els.searchInput.focus();
    });
    li.append(btn);
    return li;
  }));
}

// ---------- 畫面 ----------
function initial(label) {
  const chars = Array.from(label.trim());
  return chars.length ? chars[chars.length - 1] : '?';
}

const PIN_SVG = '<svg width="26" height="32" viewBox="0 0 24 30" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 29s10-11 10-18a10 10 0 0 0-20 0c0 7 10 18 10 18z"/></svg>';
const X_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function renderParticipant(p) {
  const li = document.createElement('li');
  li.className = 'participant';
  li.dataset.id = p.id;
  li.style.setProperty('--pc', p.color);
  if (state.focusId === p.id) li.classList.add('focused');

  const avatar = document.createElement('span');
  avatar.className = 'p-avatar';
  avatar.style.color = p.color;
  avatar.textContent = initial(p.label);

  const text = document.createElement('span');
  text.className = 'p-text';
  const name = document.createElement('input');
  name.className = 'p-name';
  name.value = p.label;
  name.maxLength = 20;
  name.setAttribute('aria-label', '參與者名字');
  name.addEventListener('input', () => { avatar.textContent = initial(name.value || p.label); });
  name.addEventListener('change', () => renameParticipant(p.id, name.value));
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); });
  const addr = document.createElement('span');
  addr.className = 'p-addr';
  addr.textContent = p.address;
  addr.title = p.address;
  text.append(name, addr);

  const locate = document.createElement('button');
  locate.type = 'button';
  locate.className = 'icon-btn';
  locate.style.color = p.color;
  locate.setAttribute('aria-label', `在地圖上定位${p.label}`);
  locate.innerHTML = PIN_SVG;
  locate.addEventListener('click', () => { M.focusPoint(p); if (state.focusId !== p.id) setFocus(p.id); });

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'icon-btn remove';
  remove.setAttribute('aria-label', `刪除${p.label}`);
  remove.innerHTML = X_SVG;
  remove.addEventListener('click', () => removeParticipant(p.id));

  li.append(avatar, text, locate, remove);
  return li;
}

// ---------- 兩階段面板：設定條件 → 查看結果 ----------
const PROFILE_LABELS = { driving: '開車', cycling: '自行車', foot: '步行', rail: '軌道' };
const MODE_LABELS = { fair: '公平優先', efficient: '效率優先' };

function renderView() {
  const view = state.result || state.busy ? 'result' : 'setup';
  els.panel.dataset.view = view;
  const collapsed = view === 'result' && !state.editOpen;
  els.setup.hidden = collapsed;
  els.summary.hidden = view !== 'result';
  els.summary.setAttribute('aria-expanded', String(!collapsed));
  els.summaryText.textContent = `${state.participants.length} 位參與者・${PROFILE_LABELS[state.profile]}・${MODE_LABELS[state.mode]}`;
  els.summaryDots.replaceChildren(...state.participants.slice(0, 5).map((p) => {
    const i = document.createElement('i');
    i.style.background = p.color;
    return i;
  }));
}

els.summary.addEventListener('click', () => {
  state.editOpen = !state.editOpen;
  renderView();
});

function render() {
  // 正在編輯名字時不要整個重畫，避免游標跳掉
  const editing = document.activeElement?.classList.contains('p-name') ? document.activeElement.closest('li')?.dataset.id : null;
  els.list.replaceChildren(...state.participants.map(renderParticipant));
  if (editing) els.list.querySelector(`li[data-id="${editing}"] .p-name`)?.focus();

  const n = state.participants.length;
  els.btnAdd.disabled = n >= MAX_PARTICIPANTS && !state.adding;
  els.btnFind.disabled = state.busy || n < MIN_PARTICIPANTS;
  els.btnFind.title = n < MIN_PARTICIPANTS ? `至少需要 ${MIN_PARTICIPANTS} 位參與者` : '';
  renderOptions();
  renderView();
}

// ---------- 交通方式／排序／地點類型 ----------
const optEls = {
  profile: $('seg-profile'),
  mode: $('seg-mode'),
  category: $('chips-category'),
};

function renderOptions() {
  for (const b of optEls.profile.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === state.profile));
  for (const b of optEls.mode.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === state.mode));
  for (const b of optEls.category.querySelectorAll('button')) b.setAttribute('aria-pressed', String(state.categories.includes(b.dataset.v)));
  // 軌道模式只推薦車站，「公平」改比車資
  const rail = state.profile === 'rail';
  optEls.category.closest('.opt-row').hidden = rail;
  els.railHint.hidden = !rail;
  optEls.mode.querySelector('[data-v="fair"]').title = rail ? '讓車資最高的那個人花最少' : '讓花最久的那個人時間最短';
}

/** 已經有結果（或正在算）時，設定改變就重新計算 */
function recomputeIfNeeded() {
  if (!state.result && !state.busy) return;
  if (state.busy) invalidateResult();
  onFind();
}

function setProfile(v) {
  if (v === state.profile) return;
  state.profile = v;
  setDirty(true);
  renderOptions();
  recomputeIfNeeded();
}

function setMode(v) {
  if (v === state.mode) return;
  state.mode = v;
  setDirty(true);
  renderOptions();
  const r = state.result;
  if (r?.profile !== 'rail' && r?.scored?.length && !state.busy) {
    // 不用連網：用已算好的全部候選點分數重新排序
    r.mode = v;
    r.top = rankCandidates(r.scored, v);
    r.chosen = 0;
    r.routeCache = {};
    showResult({ refit: false });
  } else {
    recomputeIfNeeded(); // 從雲端開啟的聚會只存了前 3 名，需要重算
  }
}

function toggleCategory(v) {
  const has = state.categories.includes(v);
  if (has && state.categories.length === 1) { toast('至少要選一種地點類型'); return; }
  state.categories = has ? state.categories.filter((c) => c !== v) : CATEGORIES.filter((c) => c === v || state.categories.includes(c));
  setDirty(true);
  renderOptions();
  recomputeIfNeeded();
}

for (const [el, fn] of [[optEls.profile, setProfile], [optEls.mode, setMode], [optEls.category, toggleCategory]]) {
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-v]');
    if (b) fn(b.dataset.v);
  });
}

export function setStatus(msg, { error = false } = {}) {
  els.status.hidden = !msg;
  els.status.textContent = msg || '';
  els.status.classList.toggle('error', error);
}

let toastTimer;
export function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3000);
}

// ---------- 啟動 ----------
M.initMap($('map'));
M.onMapClick((pos) => {
  if (!state.adding) return;
  addParticipant({ ...pos, source: 'map' });
});

els.btnAdd.addEventListener('click', () => setAdding(!state.adding));
els.btnAddCancel.addEventListener('click', () => setAdding(false));
els.searchForm.addEventListener('submit', onSearch);
els.btnFind.addEventListener('click', () => { state.editOpen = false; onFind(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.adding) setAdding(false); });
$('btn-meetups').addEventListener('click', openMeetups);
$('btn-meetups-close').addEventListener('click', () => els.dlg.close());
els.dlg.addEventListener('click', (e) => { if (e.target === els.dlg) els.dlg.close(); }); // 點背景關閉
$('btn-new-meetup').addEventListener('click', () => {
  if (!confirmDiscard()) return;
  applyMeetup(null);
  els.dlg.close();
});
els.btnSave.addEventListener('click', onSave);
els.meetupName.addEventListener('input', () => setDirty(true));
els.meetupName.addEventListener('keydown', (e) => { if (e.key === 'Enter') els.meetupName.blur(); });
window.addEventListener('beforeunload', (e) => {
  if (state.user && state.dirty && state.participants.length) e.preventDefault();
});

render();

// ---------- 登入 ----------
const authEls = {
  landing: $('landing'),
  app: $('app'),
  btnLogin: $('btn-login'),
  loginError: $('landing-error'),
  setupNotice: $('setup-notice'),
  btnLocal: $('btn-local'),
  btnAccount: $('btn-account'),
  menu: $('account-menu'),
  name: $('account-name'),
  email: $('account-email'),
  btnLogout: $('btn-logout'),
};
const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

function showScreen(screen) {
  document.body.classList.remove('auth-pending');
  authEls.landing.hidden = screen !== 'landing';
  authEls.app.hidden = screen !== 'app';
  if (screen === 'app') M.refreshSize();
}

function renderAccount(user) {
  const name = user?.displayName || user?.email || '本機試用';
  authEls.name.textContent = name;
  authEls.email.textContent = user?.email || '未登入，資料不會儲存';
  authEls.btnLogout.textContent = user ? '登出' : '回到首頁';
  authEls.btnAccount.setAttribute('aria-label', `帳號選單：${name}`);
  authEls.btnAccount.replaceChildren();
  if (user?.photoURL) {
    const img = document.createElement('img');
    img.src = user.photoURL;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => { authEls.btnAccount.textContent = initial(name); });
    authEls.btnAccount.append(img);
  } else {
    authEls.btnAccount.textContent = user ? initial(name) : '試';
  }
}

function setMenu(open) {
  authEls.menu.hidden = !open;
  authEls.btnAccount.setAttribute('aria-expanded', String(open));
}

function showLoginError(msg) {
  authEls.loginError.hidden = !msg;
  authEls.loginError.textContent = msg || '';
}

authEls.btnAccount.addEventListener('click', (e) => { e.stopPropagation(); setMenu(authEls.menu.hidden); });
document.addEventListener('click', (e) => { if (!authEls.menu.hidden && !authEls.menu.contains(e.target)) setMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });

authEls.btnLogin.addEventListener('click', async () => {
  showLoginError('');
  authEls.btnLogin.disabled = true;
  try {
    await signInWithGoogle(); // 成功後由 watchAuth 切換畫面
  } catch (err) {
    showLoginError(err.message);
  } finally {
    authEls.btnLogin.disabled = false;
  }
});

authEls.btnLogout.addEventListener('click', async () => {
  setMenu(false);
  if (!confirmDiscard()) return;
  state.dirty = false; // 已確認放棄，避免 beforeunload 再問一次
  await signOutUser();
  location.reload(); // 清掉畫面上的參與者與結果
});

if (!isConfigured) {
  authEls.btnLogin.disabled = true;
  authEls.setupNotice.hidden = false;
  authEls.btnLocal.hidden = !isLocalhost; // 試用模式只開放在本機開發時使用
  authEls.btnLocal.addEventListener('click', () => {
    renderAccount(null);
    els.btnSave.disabled = true;
    els.btnSave.title = '本機試用模式無法儲存';
    showScreen('app');
  });
}

watchAuth(async (user) => {
  state.user = user;
  if (!user) { setPoiCache(null); showScreen('landing'); return; }
  setPoiCache(firestorePoiCache);
  els.btnSave.disabled = false;
  els.btnSave.title = '';
  renderAccount(user);
  showScreen('app');
  try {
    await ensureUserProfile(user);
  } catch (err) {
    console.warn('建立使用者資料失敗：', err);
    toast('無法寫入使用者資料，請確認 Firestore 已建立並貼上安全規則');
  }
});
