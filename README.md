# 台北路名大考驗

認路靠記憶，不靠導航。地圖上沒有任何路名或地名標籤，只有路的線條和你答出來的東西。

- 範圍：台北市 12 區＋新北市 29 區，共 41 區，開始前自己勾選
- 題目：選中區域內所有有名字的路、街、大道；每一段各算一題
- 三種模式：自由輸入、看路猜名、看名找路

## 指令

```bash
npm install
npm run build-data              # 處理資料（用 .cache/ 的快取）
npm run build-data -- --refresh # 重新從 Overpass 下載 OSM 道路
npm test                        # 名稱比對測試
npm run dev                     # 本機開發
npm run build                   # 打包到 dist/
```

## 資料

| 來源 | 內容 |
| --- | --- |
| [taiwan-atlas](https://github.com/dkaoster/taiwan-atlas) `towns-10t.json` | 內政部鄉鎮市區界線（1:10000），取台北市、新北市 41 區 |
| OpenStreetMap（Overpass API） | `highway` 帶 `name` 的路 |
| [內政部戶政司 全國路名資料](https://data.gov.tw/dataset/35321)（115 年） | 每區的官方路名清單，用來校對（不提供幾何） |

處理流程（`scripts/build-data.ts`）：

1. 依 41 區的外框切成 3×3 區塊下載，快取在 `.cache/overpass/`（不進 git）。Overpass 主站連不上時會自動換鏡像站。
2. 每條 way 沿線每 30 公尺取樣，算出在每個區的長度；超過一半在 41 區外的 way 丟掉。
3. 排除規則：名稱含「巷」「弄」、國道（motorway、含「高速公路」「國道」）、快速道路與高架、匝道（`*_link`、含「匝道」「交流道」）、引道、以「橋」結尾、隧道／地下道、基底名稱不是以「路」「街」「大道」結尾的（步道、廣場、聚落名）、service 等非一般道路。以「道路」結尾而官方路名資料沒有的（產業道路、聯外道路、無名道路、A1道路）視為泛稱，不收。
4. 用官方路名資料校對：OSM 把真的街道標成 `service` 的，只要官方說那一區有這條路就收回來；名稱以外的規則照樣適用。
5. 同名的 way 依空間連通分組（相距 400 公尺內視為同一條）：相連的合成一個 MultiLineString；不同地方的同名路（例如板橋的中山路和三峽的中山路）是不同的題目，但自由輸入時打一次兩條都會亮。
6. 所屬區：一條路在某區長度 ≥ 150 公尺或占全長 ≥ 25% 就算經過該區（避免只是在區界擦過一下就被算進去）。沿著區界走的路，官方資料說隔壁區也有、而且離隔壁區 40 公尺內，就也算隔壁區。
7. 清掉雜訊：只有 service 路段組成、同區又有同名主路的（停車場、側車道）；不到 50 公尺、同區已有同名路或官方這區沒有的零碎小段。
8. 道格拉斯－普克簡化（3 公尺），輸出一個 TopoJSON。

輸出：

- `public/data/map.topo.json`：道路＋區界
- `public/data/roads-index.json`：`id`、`name`（正式名稱）、`districts`（所屬區）、`base`（基底路名）、`seg`（段號）、`en`（英文名，路名牌用）、`cls`（道路等級，只影響線寬）
- `data/stats.txt`：每區題數、總題數、排除數
- `data/coverage.md`：每區官方路名 vs. 題庫，列出官方有但題庫沒有、題庫有但官方沒有的路名（目前涵蓋 96.5%）

### 手動修正：`data/overrides.json`

| 欄位 | 用途 | 例子 |
| --- | --- | --- |
| `renameWays` | 用 OSM way id 修正單一路段名稱（段數標錯） | `{"123456": "中山北路二段"}` |
| `renameNames` | 整批改名；右邊空字串等於排除 | `{"右轉橋和路": "橋和路"}` |
| `excludeWays` | 排除特定 way | `[123456]` |
| `excludeNames` | 排除整個路名 | `["某某路"]` |
| `includeNames` | 強制收錄被規則排除的名字 | `["某某橋"]` |
| `aliases` | 別名 | `{"凱達格蘭大道": ["凱道"]}` |
| `districtFix` | 手動修正所屬區 | `{"某某路": {"add": ["大安區"], "remove": ["中正區"]}}` |

改完重跑 `npm run build-data`（不用重新下載）。被排除的名稱會列在 `.cache/excluded-names.txt`，方便檢查。

## 名稱比對

- 臺／台視為相同
- 段號接受國字（三段）、阿拉伯數字（3段）、全形數字（３段）
- 前後空白、全半形一律正規化
- 只打有分段的基底路名不算對，會提示「中山北路共 7 段，已答 2 段」並列出還沒答的段
- 不接受錯字，不做模糊比對

## 部署

純靜態網站：沒有後端、不用登入，執行時不呼叫任何 API，進度存在瀏覽器的 localStorage。

這個 repo 推到 `main` 時，`.github/workflows/deploy.yml` 會自動打包並發布到 GitHub Pages。第一次要到 repo 的 **Settings → Pages**，把 **Source** 設成 **GitHub Actions**。發布後網址是 `https://<帳號>.github.io/taipei-road-quiz/`。

`npm run build` 的結果在 `dist/`，`base: './'`，所有路徑都是相對的，也可以直接丟到任何靜態主機（Netlify、Cloudflare Pages 等）。
