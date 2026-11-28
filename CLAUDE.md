# 聚點 MidMeet — 專案說明（給 Claude Code）

## 專案是什麼
課程「設計思考與行動APP程式設計應用」Project B。
多人中間點搜尋 Web App：使用者在地圖上標出 2–10 位參與者的出發地，系統依道路交通時間找出對所有人最公平的碰面地點（車站／咖啡廳／餐廳），並推薦前 3 名。

完整需求見 `docs/PRD.md`（系統規劃書）。畫面設計稿在 `docs/ui/*.dc.html`：這是設計工具的原始碼，無法直接在瀏覽器開啟，請讀其中的 HTML 結構與 inline style 當作版面、配色、字級的參考（`01-桌機主畫面` 為主畫面標準）。`docs/ui/` 若另有 PNG 截圖，以截圖為準。

## 硬性限制（課程規定，不可更改）
- 純前端靜態網頁，部署在 **GitHub Pages**。不要用任何需要建置伺服器的框架；可以用原生 ES Modules，不使用打包工具。
- 登入：**Firebase Authentication**（Google 登入）。
- 資料：**Cloud Firestore**，並寫安全規則（`firestore.rules`）。
- Firebase 必須維持在免費 **Spark 方案**：**不可使用 Cloud Functions**、不可用需要付費的服務。
- 不用 Google Maps Platform（需付費）。

> 已決定不做 AI 功能（不使用 Firebase AI Logic / Gemini）。

## 技術選型
| 用途 | 技術 |
| --- | --- |
| 地圖 | Leaflet 1.9 + Esri World Light Gray Canvas 淺灰底圖（不需金鑰；必須顯示「Powered by Esri」與資料來源含 © OpenStreetMap 貢獻者）。地名、地點、路線仍用下列 OSM 服務。CARTO 底圖現在需要 API key，不要用。地圖以 `maxBounds` 限制在台灣附近（含離島；東邊多留約 3 度海面讓東海岸能移到右側面板左邊），最小縮放 7 |
| 地名轉座標 | Nominatim（全站每秒最多 1 次；禁止邊打字邊查，只在按「搜尋」時查；結果要快取） |
| 候選碰面地點 | Overpass API（只在按「找中間點」時查一次；結果快取到 Firestore `poiCache`） |
| 交通時間矩陣、路線 | OSRM 公開服務（FOSSGIS `routing.openstreetmap.de`）；失敗時退回直線距離並標示「概略」 |
| 軌道運輸（簡化版） | 交通部 TDX：由本機腳本 `tools/fetch-rail.js` 用使用者自己的金鑰（存在不 commit 的 `.env`）抓取車站、站間行駛時間、班距，輸出靜態 `data/rail.json` 隨網站部署；前端在瀏覽器內計算。**前端絕不呼叫 TDX、不放 Client Secret**。畫面需標示資料來源（政府資料開放授權） |

### 軌道運輸簡化版（profile = `rail`）
- 時間 = 步行到車站 + 平均候車（班距一半）+ 站間行駛時間 + 轉乘時間 + 步行到目的地；不依出發時刻查實際班次（時刻表版留到 V2）。
- 步行段以直線距離 × 繞路係數 ÷ 步行速度估算，不逐段呼叫 OSRM。
- 範圍：台鐵、高鐵、各都會區捷運與輕軌。
- 集合點只推薦車站（不查 Overpass、隱藏地點類型）：`railMeetup` 替所有車站算每人時間與車資，取前 3 個彼此相隔 ≥ 800 公尺的車站。
- 排序：**公平 = 比車資**（最高車資由低到高，同分比總車資、再比最久時間）；效率 = 總時間（同分比最久時間）。
- 車資：`data/rail.json` 的 `fares`（每系統上三角矩陣，TDX ODFare）。全票：台鐵未滿 50 公里取區間車、50 公里以上取自強號（依 ODFare 的 TravelDistance；無該車種則取最低價／其他自強級），高鐵標準車廂對號座、捷運／輕軌單程票。沿最快路線，同一系統連續搭乘算一段，跨系統分段相加，不含轉乘優惠。每人時間橫條下方顯示車資。
- 計算邏輯寫成純函式並附單元測試。

## 中間點演算法（`js/midpoint.js`，純函式，要有單元測試）
1. 幾何中心 = 所有參與者經緯度的平均。
2. Overpass 查中心半徑 r 內的地點，r 依序 1500 → 3000 → 6000 公尺，直到 ≥ 5 個；取最近 30 個（車站優先）。仍為 0 → 用參與者出發地當候選。
3. OSRM `table`：座標 = 參與者 + 候選點，`sources` = 參與者索引，`destinations` = 候選點索引，`annotations=duration,distance`。座標格式是「經度,緯度」。總座標數 ≤ 40。
4. 評分：每個候選點 j 算 `maxS = max_i t[i][j]`、`sumS = Σ_i t[i][j]`。
   - 公平模式：依 maxS 由小到大，同分比 sumS。
   - 效率模式：依 sumS 由小到大，同分比 maxS。
   - 取前 3 名。
5. 對選定地點，每位參與者各呼叫一次 OSRM `route`（`overview=full&geometries=geojson`），用該人的顏色畫線。

## Firestore 資料結構
- `users/{uid}`：displayName, email, photoURL, createdAt
- `users/{uid}/meetups/{id}`：name, profile(driving/cycling/foot/rail), mode(fair/efficient), category[], participants[{id,label,lat,lng,address,color,source}], result{centroid,radiusM,top[{name,type,lat,lng,osmId,times[],distances[],maxS,sumS}],chosen,computedAt}, createdAt, updatedAt（舊資料可能有 aiNote: null，規則仍允許，程式不再寫入）
- `poiCache/{key}`：pois[], fetchedAt（key = 中心取到小數第 3 位 + 半徑 + 類型）
- 規則：users 底下只有本人可讀寫；participants 上限 10；poiCache 登入者可讀寫。

## 建議檔案結構
```
index.html          # 主畫面（地圖 + 右側浮動卡片，見 docs/ui）
css/style.css
js/firebase-config.js   # 使用者自行貼上 Firebase 設定
js/auth.js  js/db.js  js/map.js  js/geocode.js  js/poi.js
js/routing.js  js/midpoint.js  js/rail.js  js/app.js
firestore.rules
tests/midpoint.test.html   # 瀏覽器開啟即可跑的測試，或用 node --test
docs/
```

## 畫面（以 docs/ui 為準）
- 字型 Noto Sans TC；主色改為珊瑚紅色系（#D25353 主色、#9E3B3B 深色、#EA7B7B 淺色、#FFEAD3 米色底）；參與者顏色為低飽和度，依序 #56708F、#B0704E、#7A6A9C、#A0607A（共 10 色見 `js/app.js` COLORS）。
- 頂部列：左「聚點」標誌；右「我的聚會」按鈕、頭像按鈕。
- 地圖鋪滿；右上浮動面板分兩階段：①設定條件（參與者清單、＋新增地點、交通／排序／地點類型、找中間點）②查看結果（頂部摺疊條可展開修改條件；前 3 名卡片、每人時間橫條、複製分享連結）。
- 參與者在地圖上是帶名字縮寫的水滴型大頭針；點參與者或時間橫條可加粗該人路線、其餘變淡。
- 每位參與者固定一種顏色；介面語言為繁體中文。

## 開發里程碑
1. **MVP（12/04 前）**：地圖標點、搜尋、找中間點、前 3 名與路線、Google 登入、Firestore 存取、部署 GitHub Pages。
2. **V1（12/11 前）**：公平/效率與交通方式切換（含軌道運輸簡化版）、錯誤處理、測試紀錄。
3. **V2（有空再做）**：分享唯讀連結、開啟 Google 地圖導航、軌道運輸時刻表版（依出發時間查實際班次）。

## 工作方式
- 一次只做一個里程碑的一小步，做完先讓我在瀏覽器測試再繼續。
- 每完成一個功能就 git commit，訊息用中文簡述。
- 需要我在 Firebase 主控台手動設定的事（開 Google 登入、建 Firestore、加授權網域）請列成步驟清單告訴我，不要假設已完成。
- 不要把任何金鑰以外的機密寫進程式；Firebase 前端設定值可以公開，安全靠 `firestore.rules`。
