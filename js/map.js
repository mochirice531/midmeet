// 地圖：Leaflet + OpenStreetMap 圖磚。只負責畫，不保存業務狀態。
const L = window.L;

const DEFAULT_CENTER = [24.99, 121.30]; // 桃園附近
const DEFAULT_ZOOM = 11;

let map;
const participantMarkers = new Map(); // id -> L.Marker
let resultLayer = null;
let routeLayer = null;
let pendingLayer = null;
const routeLines = new Map(); // pid -> [光暈, 白邊, 色線]
let routeFocus = null;
const ACCENT = '#D25353';

export function initMap(el) {
  // 地圖限制在台灣附近（含金門、馬祖、蘭嶼、綠島、澎湖），拖不出去、也不能縮到看見整個亞洲
  // 東邊多留約 3 度海面：右側浮動面板會蓋住地圖，東海岸要能拖到面板左邊、放大時也不會被擠向西邊
  const TAIWAN_BOUNDS = L.latLngBounds([21.3, 117.6], [26.9, 125.6]);
  map = L.map(el, {
    zoomControl: false,
    attributionControl: false,
    maxBounds: TAIWAN_BOUNDS,
    maxBoundsViscosity: 1,
    minZoom: 7,
  }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);

  // 底圖：Esri World Light Gray Canvas 淺灰極簡圖磚（不需金鑰）；底色與地名分兩層
  // 地名搜尋、候選地點、路線仍使用 OpenStreetMap 的服務（Nominatim／Overpass／OSRM）
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas';
  L.tileLayer(`${ESRI}/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`, {
    maxNativeZoom: 16,
    maxZoom: 19,
    attribution: 'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener">Esri</a>｜底圖資料 Esri、HERE、Garmin、© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者',
  }).addTo(map);
  L.tileLayer(`${ESRI}/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, {
    maxNativeZoom: 16,
    maxZoom: 19,
  }).addTo(map);

  // 先加版權、再加縮放：左下角是由下往上插入，縮放鈕會排在左邊
  L.control.attribution({ position: 'bottomleft', prefix: false }).addTo(map);
  L.control.zoom({ position: 'bottomleft', zoomInTitle: '放大地圖', zoomOutTitle: '縮小地圖' }).addTo(map);

  return map;
}

/** 地圖容器從隱藏變成顯示後要重新計算大小 */
export function refreshSize() {
  requestAnimationFrame(() => map.invalidateSize());
}

export function onMapClick(cb) {
  map.on('click', (e) => cb({ lat: e.latlng.lat, lng: e.latlng.lng }));
}

/** 目前地圖範圍 [西, 北, 東, 南]，給地名搜尋做優先排序 */
export function viewbox() {
  const b = map.getBounds();
  return [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()];
}

export function setPicking(on) {
  map.getContainer().classList.toggle('picking', on);
}

/** 名字的最後一個字當縮寫（「參與者 1」→「1」、「小明」→「明」） */
function initialOf(label) {
  const chars = Array.from(String(label ?? '').trim());
  return chars.length ? chars[chars.length - 1] : '?';
}

/** 水滴型大頭針，中間是名字縮寫 */
function pinIcon(color, label) {
  return L.divIcon({
    className: 'pin-wrap',
    html: `<span class="pin" style="--pin:${color}"><svg width="34" height="44" viewBox="0 0 34 44" aria-hidden="true"><path d="M17 42.5S3 27.6 3 16.8A14 14 0 0 1 31 16.8C31 27.6 17 42.5 17 42.5z" fill="${color}" stroke="#FFFFFF" stroke-width="3"/></svg><b>${escapeHtml(initialOf(label))}</b></span>`,
    iconSize: [34, 44],
    iconAnchor: [17, 42],
    tooltipAnchor: [0, -38],
  });
}

/** 新增或更新一位參與者的標記 */
export function upsertParticipant(p, { onDragEnd, onClick } = {}) {
  let m = participantMarkers.get(p.id);
  if (!m) {
    m = L.marker([p.lat, p.lng], { icon: pinIcon(p.color, p.label), draggable: true, keyboard: true, title: p.label, riseOnHover: true }).addTo(map);
    m.on('click', () => m._onClick?.());
    m.on('dragend', () => {
      const ll = m.getLatLng();
      onDragEnd?.({ lat: ll.lat, lng: ll.lng });
    });
    participantMarkers.set(p.id, m);
  } else {
    m.setLatLng([p.lat, p.lng]);
    m.setIcon(pinIcon(p.color, p.label));
  }
  m._onClick = onClick;
  m.options.title = p.label;
  m.getElement()?.setAttribute('title', p.label);
  m.bindTooltip(p.label, { direction: 'top' });
}

export function removeParticipant(id) {
  participantMarkers.get(id)?.remove();
  participantMarkers.delete(id);
}

export function focusPoint({ lat, lng }, zoom = 15) {
  map.flyTo([lat, lng], Math.max(map.getZoom(), zoom), { duration: 0.6 });
}

export function fitPoints(points, padding = [60, 60]) {
  if (!points.length) return;
  if (points.length === 1) return focusPoint(points[0], 14);
  const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lng]));
  map.flyToBounds(bounds, { paddingTopLeft: padding, paddingBottomRight: rightPadding(padding), duration: 0.6, maxZoom: 15 });
}

// 桌機右側有浮動卡片，fit 時右邊多留一些空間
function rightPadding(padding) {
  const w = map.getContainer().clientWidth;
  return w > 640 ? [Math.min(520, w * 0.45), padding[1]] : [padding[0], Math.round(map.getContainer().clientHeight * 0.55)];
}

/**
 * 顯示推薦結果：中心搜尋範圍、前 3 名標記、選定地點標籤
 * @param {{centroid:{lat,lng}, radiusM:number, top:Array, chosen:number, onChoose:(i:number)=>void}} r
 */
export function showResult({ centroid, radiusM, top, chosen, onChoose }) {
  clearResult();
  resultLayer = L.layerGroup().addTo(map);

  L.circle([centroid.lat, centroid.lng], {
    radius: radiusM, color: ACCENT, weight: 2, dashArray: '6 6', fillColor: ACCENT, fillOpacity: 0.05, interactive: false,
  }).addTo(resultLayer);

  top.forEach((c, i) => {
    if (i === chosen) return;
    L.marker([c.lat, c.lng], {
      icon: L.divIcon({ className: '', html: `<span class="rank-dot">${i + 1}</span>`, iconSize: [28, 28], iconAnchor: [14, 14] }),
      title: `第 ${i + 1} 名：${c.name}`,
      zIndexOffset: 500,
    }).on('click', () => onChoose(i)).addTo(resultLayer);
  });

  const c = top[chosen];
  L.marker([c.lat, c.lng], {
    icon: L.divIcon({
      className: '',
      html: `<div class="mid-label"><span><small>中間點</small>${escapeHtml(c.name)}</span><svg width="20" height="14" viewBox="0 0 20 14" aria-hidden="true"><path d="M0 0h20L10 14z" fill="currentColor"/></svg></div>`,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    }),
    title: c.name,
    zIndexOffset: 1000,
    interactive: false,
  }).addTo(resultLayer);
}

export function clearResult() {
  resultLayer?.remove();
  resultLayer = null;
  clearRoutes();
  clearPending();
}

/**
 * 計算中的動畫：每位參與者以自己的顏色畫一條流向中心的虛線，中心有擴散的圓
 * @param {Array<{lat:number,lng:number,color:string}>} participants
 */
export function showPending(participants) {
  clearPending();
  if (!participants.length) return;
  const lat = participants.reduce((s, p) => s + p.lat, 0) / participants.length;
  const lng = participants.reduce((s, p) => s + p.lng, 0) / participants.length;
  pendingLayer = L.layerGroup().addTo(map);
  for (const p of participants) {
    L.polyline([[p.lat, p.lng], [lat, lng]], {
      color: p.color, weight: 4, opacity: 0.85, lineCap: 'round', className: 'pending-line', interactive: false,
    }).addTo(pendingLayer);
  }
  L.marker([lat, lng], {
    icon: L.divIcon({ className: '', html: '<span class="pending-core"><i></i><i></i><i></i><b></b></span>', iconSize: [18, 18], iconAnchor: [9, 9] }),
    interactive: false,
    keyboard: false,
  }).addTo(pendingLayer);
}

export function clearPending() {
  pendingLayer?.remove();
  pendingLayer = null;
}

/**
 * 畫每位參與者的路線：半透明光暈 + 白色底邊 + 該人顏色的線
 * @param {Array<{pid:string, color:string, coords:Array<[number,number]>, approx:boolean}>} routes coords 為 [lat,lng]
 */
export function drawRoutes(routes) {
  clearRoutes();
  routeLayer = L.layerGroup().addTo(map);
  for (const r of routes) {
    const glow = L.polyline(r.coords, { color: r.color, weight: 16, opacity: 0.14, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(routeLayer);
    const casing = L.polyline(r.coords, { color: '#FFFFFF', weight: 9, opacity: 0.95, lineCap: 'round', lineJoin: 'round', interactive: false }).addTo(routeLayer);
    const line = L.polyline(r.coords, {
      color: r.color, weight: 5, opacity: 1, lineCap: 'round', lineJoin: 'round', dashArray: r.approx ? '8 10' : null, interactive: false,
    }).addTo(routeLayer);
    if (!routeLines.has(r.pid)) routeLines.set(r.pid, []);
    routeLines.get(r.pid).push([glow, casing, line]);
  }
  applyRouteFocus();
  // 參與者標記保持在路線上方（標記在 markerPane，本來就在 overlayPane 之上）
}

/** 目前選中的參與者路線加粗，其他人變淡；pid 為 null 表示全部正常顯示 */
export function focusRoute(pid) {
  routeFocus = pid;
  applyRouteFocus();
}

function applyRouteFocus() {
  for (const [pid, parts] of routeLines) {
    const on = routeFocus === pid;
    const dim = routeFocus != null && !on;
    for (const [glow, casing, line] of parts) {
      glow.setStyle({ opacity: dim ? 0 : on ? 0.22 : 0.14, weight: on ? 20 : 16 });
      casing.setStyle({ opacity: dim ? 0.5 : 0.95, weight: on ? 12 : 9 });
      line.setStyle({ opacity: dim ? 0.3 : 1, weight: on ? 8 : 5 });
      if (on) { glow.bringToFront(); casing.bringToFront(); line.bringToFront(); }
    }
  }
}

export function clearRoutes() {
  routeLayer?.remove();
  routeLayer = null;
  routeLines.clear();
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
