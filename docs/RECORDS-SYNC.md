# 網頁版分享 → 地端主機 同步介面（2026-12-17 定案）

## 目的
academic-share-web（Vercel）每次傳送的分享，要定時同步進地端主機（mumuren-bot）的文章庫，含兩張字卡圖片存回主機本機。
舊的 Google Sheets 348 筆一次補進主機，圖片能確定配對的才補。

## A. Vercel 端：每次傳送多存一份完整紀錄
- 位置：Vercel Blob `records/<YYYY-MM-DD>/<sentAtMs>.json`，access public、addRandomSuffix: true。
- 寫入時機：api/proxy.js 成功推播之後、與 writeSheets 同時；失敗只 console.error，不影響回應。`_test` 不寫。
- 內容（v=1）：
```json
{ "v": 1, "sentAt": "ISO 字串", "mode": "both|summary|full|card",
  "titleZh": "", "titleOrig": "", "source": "", "date": "", "url": "原樣（可能是 DOI 或網址）",
  "abstract": "", "editorial": "", "keyPoints": ["..."],
  "images": { "summary": "blob url 或 null", "full": "blob url 或 null", "card": "單張模式的 url 或 null" },
  "resend": false }
```

## B. Vercel 端：讀取入口 GET /api/records
- 驗證：`Authorization: Bearer <RECORDS_TOKEN>`（Vercel 環境變數 RECORDS_TOKEN）。用 timing-safe 比對。沒設環境變數 → 503；token 錯 → 401。不開 CORS（只給主機伺服器呼叫）。
- `?kind=records&since=<ISO>&limit=<1..200>`：列 `records/` 中 uploadedAt > since 的 blob，依 uploadedAt 升冪，伺服器端抓每個 JSON 內容。
  回 `{ "items": [ { "pathname", "uploadedAt", "record": {…v1…} } ], "next_since": "最後一筆 uploadedAt 或原 since", "has_more": bool }`
- `?kind=cards&from=<ISO>&to=<ISO>`：列 `cards/` 中 uploadedAt 在 [from, to] 的 blob（舊資料補圖用），回 `{ "items": [ { "url", "pathname", "uploadedAt", "kind": "summary|full|card" } ] }`，kind 由 pathname `cards/<day>/<kind>-xxxx.jpg` 解析。範圍上限 31 天。

## C. 主機端（mumuren-bot）
- 每小時同步（config 可關）：用鑰匙圈 `academic-records-token` 呼叫 /api/records?kind=records，游標存 DB（kv 或既有設定表），匯入文章、下載圖片、排 kb.index。
- 一次性補舊：腳本讀公開的 https://academic-share-web.vercel.app/api/sheets（348 列，欄位：傳送時間、模式、中文標題、英文標題、來源、文章日期、摘要、連結；摘要格式＝abstract + "\n\n---\n" + "1. 重點\n2. 重點"），
  圖片用 kind=cards 在 [傳送時間-3 分, 傳送時間+2 分] 內找，**summary 與 full 各恰好一張才配對**，否則只匯文字。2026-08-23 以前沒有 blob 圖。
- 去重：網址正規化後的 url_hash 已存在（不論來源）就跳過。
