// 地圖：Leaflet + OpenStreetMap 圖磚。只負責畫，不保存業務狀態。
const L = window.L;

const DEFAULT_CENTER = [24.99, 121.30]; // 桃園附近
const DEFAULT_ZOOM = 11;

let map;
const participantMarkers = new Map(); // id -> L.Marker
let resultLayer = null;
let routeLayer = null;
let pendingLayer = null;

export function initMap(el) {
  map = L.map(el, { zoomControl: false, attributionControl: false }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);

  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者',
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

function dotIcon(color) {
  return L.divIcon({
    className: '',
    html: `<span class="pin-dot" style="background:${color}"></span>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

/** 新增或更新一位參與者的標記 */
export function upsertParticipant(p, { onDragEnd } = {}) {
  let m = participantMarkers.get(p.id);
  if (!m) {
    m = L.marker([p.lat, p.lng], { icon: dotIcon(p.color), draggable: true, keyboard: true, title: p.label, riseOnHover: true }).addTo(map);
    m.on('dragend', () => {
      const ll = m.getLatLng();
      onDragEnd?.({ lat: ll.lat, lng: ll.lng });
    });
    participantMarkers.set(p.id, m);
  } else {
    m.setLatLng([p.lat, p.lng]);
    m.setIcon(dotIcon(p.color));
  }
  m.options.title = p.label;
  m.getElement()?.setAttribute('title', p.label);
  m.bindTooltip(p.label, { direction: 'top', offset: [0, -12] });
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
    radius: radiusM, color: '#0F766E', weight: 2, dashArray: '6 6', fillColor: '#0F766E', fillOpacity: 0.06, interactive: false,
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
 * 畫每位參與者的路線
 * @param {Array<{color:string, coords:Array<[number,number]>, approx:boolean}>} routes coords 為 [lat,lng]
 */
export function drawRoutes(routes) {
  clearRoutes();
  routeLayer = L.layerGroup().addTo(map);
  for (const r of routes) {
    L.polyline(r.coords, { color: '#FFFFFF', weight: 9, opacity: 0.9, interactive: false }).addTo(routeLayer);
    L.polyline(r.coords, {
      color: r.color, weight: 5, opacity: 0.95, lineCap: 'round', dashArray: r.approx ? '8 10' : null, interactive: false,
    }).addTo(routeLayer);
  }
  // 參與者標記保持在路線上方（標記在 markerPane，本來就在 overlayPane 之上）
}

export function clearRoutes() {
  routeLayer?.remove();
  routeLayer = null;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
