# SITCON 大地遊戲

大地遊戲後端 API 與管理後台。Flutter 玩家 App 位於獨立的 `2027-game-app` 專案。

## 專案結構

- `frontend/`：Next.js 管理後台
- `backend/gateway/`：TypeScript + Fastify API，透過 Prisma 存取 PostgreSQL
- `landing/`：獨立的繁體中文 App 下載頁、NFC 與早鳥補給的瀏覽器備援

## 快速開始

需要 Node.js 26、npm，以及 macOS 或 Linux（arm64／x64）。在專案根目錄執行：

```bash
npm run dev
```

首次啟動會安裝依賴、建立本機 PostgreSQL 並初始化資料，不需要 Docker、`.env` 或手動執行 SQL。

- 管理後台：[http://127.0.0.1:4173](http://127.0.0.1:4173)
- API：[http://127.0.0.1:8787/api/health](http://127.0.0.1:8787/api/health)

按 `Ctrl+C` 停止。資料與本機金鑰保存在 `.sitcon-dev-login/`，下次啟動會沿用；不會讀取或修改舊版 `.sitcon-dev/`。所有服務只接受本機連線。

## 發放玩家登入權杖

為每位玩家產生一組獨立的登入權杖（24 個隨機位元組，編碼為不含補位符號的 base64url，共 32 字元）。在管理後台的玩家頁面選擇 UTF-8 單欄 CSV 匯入，可用 `token` 作為首行欄名。私下交付權杖，不要把權杖放在連結或公開文件中。原先已發放的 43 字元權杖仍可登入。重複匯入不會變更帳號；再次登入會保留進度，並使前一個登入工作階段失效。

## 綁定 NTAG

先在管理後台的 NFC 標籤頁面匯入 UTF-8 單欄 CSV，每行一個 14 位大寫十六進位 ID，可用 `uid` 作為首行欄名。兩種 CSV 都會略過重複與已登錄的值，並在有無效資料時拒絕整批。只有已匯入、啟用的標籤可以綁定或掃描。

登錄只確認 ID 在清單中，無法分辨原始晶片與寫有相同 URL 的副本。

在玩家名牌、發卡站、打卡小石或攤位的標籤 ID 旁按「解除綁定」。解除後可以將同一個 ID 綁到其他目標，不會清除玩家進度或已領取的獎勵。

在「發卡站」或「打卡小石」新增、移除站點或管理 NFC 綁定。移除站點會解除標籤綁定，不會收回已發出的獎勵。

工作人員模式可查詢發卡站。需要在 App 綁定標籤的工作人員，另在後台授予「發卡站綁定權限」。庫存與領取時段以發卡站設定為準；舊站若顯示庫存未確認，須先盤點並儲存剩餘數量，才能發放。

補發名牌請使用玩家頁的「更換名牌」，原標籤會同步停用，已取得的獎勵不變。

「Hall of Shame」僅供管理員查看，依目前會眾的名牌補發次數排名。只計入將已綁定的名牌換成不同標籤的成功操作；首次綁定、解除後重新綁定、同標籤提交均不計。工作人員、講者、攤位人員和已移除的帳號不列入。

在「攤位管理」新增、編輯或移除攤位，並綁定已登錄且未綁定的標籤。移除會解除標籤綁定，並將指派到該攤位的人員改回一般玩家；既有進度與獎勵保留，重建同一識別碼會沿用既有紀錄。玩家掃描攤位只記錄造訪；指派到該攤位的人員用攤位模式掃玩家名牌，才會記錄該攤位的任務完成。

遠端測試環境可在後端設定 `REMOTE_STATION_FIXTURES=true`，讓 App 的模擬清單使用發卡站已綁定且啟用的 ID，走正常掃描流程。此設定會將對應 ID 傳給已登入玩家，只能用在測試環境；預設關閉。

## 早鳥 QR

用 24 個隨機位元組產生一個未補位的 base64url 活動代碼（32 字元）。QR 網址為 `https://2027-game.sitcon.party/early-bird#<活動代碼>`；它不是玩家登入權杖。只把代碼的 SHA-256 小寫十六進位摘要設為後端的 `EARLY_BIRD_CODE_SHA256`。未設定摘要時不接受新領取，已預約的獎勵不受影響。正式網域與兩平台的簽署關聯驗證完成前不要發行 QR。

## 發放卡包與活動結算

- **遠端卡包**：在「活動與參數」或玩家工作區指定對象、數量、理由及 App 內通知。先預覽，再核對收件人數、排除數與總包數後確認。名單或欄位改變須重新預覽；勿用新識別碼重送結果未明的投遞，請先查投遞紀錄。
- **議程卡包**：先儲存時段識別碼與台灣時間。系統在結束前 5 分鐘起計算一次建議，主辦方可調整為每人 1–3 包。只發送已確認的時段；活動進行中逾時確認會立即補發。活動結束時，尚未發送的時段標記為已略過。
- **統計與歷程**：總覽的遊戲統計每 5 分鐘更新；發卡站庫存與開放狀態仍依目前值顯示。異常訊號供人工查核，不是違規證據。「活動與參數」保留結束當時的統計；玩家工作區的遊戲歷程只顯示所選帳號，不含登入或聯絡資料。
- **遊戲排行榜**：查看已啟用且已報到玩家的對戰積分、好友、星球、打卡小石和任務排名。活動結束後顯示與玩家 App 相同的結算結果。
- **角色名單**：在玩家頁匯入第一欄是 `player_id` 的 UTF-8 CSV，或單獨增刪標籤。未比對到的 ID 不會建立帳號。會眾、工作人員與講者標籤不授予 NFC 掃描或綁定權限。

## 預覽下載頁與驗證 App Links

安裝 Nginx 後，於 `landing/` 執行：

```bash
nginx -e /dev/null -t -p "$PWD/" -c nginx.conf
nginx -e /dev/null -p "$PWD/" -c nginx.conf -g 'daemon off;'
```

本機只監聽 `127.0.0.1:4180`。測試 `/`、`/download`、`/tag/04A1B2C3D4E5F6`、`/early-bird`；格式錯誤的標籤路徑與 `/api/*` 應回 `404`。兩個商店的下載入口預設不開放。確認台灣商店可公開下載後，才將對應項目改為正式的 [App Store](https://apps.apple.com/app/id6841632690) 或 [Google Play](https://play.google.com/store/apps/details?id=org.sitcon.game101010) 連結，不帶 NFC ID 或早鳥代碼。

正式站 `https://2027-game.sitcon.party` 的 `/`、`/download`、`/tag/…` 與 `/early-bird` 由下載頁提供，並回傳 `Referrer-Policy: no-referrer`。入口代理及靜態站都不得記錄 NFC 請求路徑。Landing 映像從 `landing/public/.well-known/` 提供下列檔案；未提供時回 `404`：

- `assetlinks.json` 由 Git 版控。陣列項目包含 `relation: ["delegate_permission/common.handle_all_urls"]`，`target` 的 `namespace` 為 `android_app`、`package_name` 為 `org.sitcon.game101010`。更新 `sha256_cert_fingerprints` 時使用 **Play Console → App integrity → App signing key certificate** 的發行指紋；不可使用上傳金鑰或 debug 指紋。
- `apple-app-site-association`（無副檔名）：`applinks.apps` 為空陣列，`applinks.details` 的 `appID` 必須與預計發行的已簽署 iOS App 的 `application-identifier` 相同，`paths` 為 `["/tag/*", "/early-bird"]`。確認同一份 App 的 Associated Domains 包含 `applinks:2027-game.sitcon.party`。

正式兩個 URL 都須直接回 `200` 和 `Content-Type: application/json`，不驗證登入、不轉址。發行前用 Play 實際簽署的測試安裝包驗證 `adb shell pm get-app-links org.sitcon.game101010` 顯示正式網域為 `verified`，並用實體 iPhone／Android 測試冷啟動、已開啟 App、未安裝 App、NFC 與早鳥 QR；`/download` 必須留在瀏覽器。

## 常用指令

- `backend/gateway/`：`npm run typecheck`、`npm test`
- `frontend/`：`npm run build`、`npm test`

## 補充

- Dokploy 使用三個 Dockerfile Applications，共用 `2027-game.sitcon.party` 的 HTTPS 網域。保留請求路徑，不開啟 Strip Path：
  - `/` → Landing，port `4180`，`landing/Dockerfile`（context：`landing`）。
  - `/api/` → Backend，port `8787`，`backend/Dockerfile`（context：`.`）。設 `API_PUBLIC_ORIGIN=https://2027-game.sitcon.party`；正式環境不得開啟 `REMOTE_STATION_FIXTURES`。
  - `/admin` → Frontend，port `4173`，`frontend/Dockerfile`（context：`frontend`）。Docker build argument 設 `ADMIN_BASE_PATH=/admin`；執行環境的 `PUBLIC_ORIGIN` 與 `BACKEND_URL` 都設為 `https://2027-game.sitcon.party`。`/admin` 會轉址至 `/admin/`，再要求登入。
- 部署時在後端與管理後台設定相同的 `ADMIN_USERNAME` 和 `ADMIN_PASSWORD_FILE`。用唯讀掛載提供至少 16 字元的密碼，不要把密碼提交到 Git。管理後台與 API 之間使用 HTTPS；本機 loopback 開發不需設定。
- 第一次設定已發行登入權杖的後端時，用全新 PostgreSQL 資料庫並依序套用 `backend/gateway/prisma/migrations/`；不要匯入更早版本的遊戲狀態或憑證。已使用此登入系統的 v2 資料庫保留原有帳號與進度，不必為卡包或統計功能重設資料庫。
- 只在後端設定 `PLAYER_JWT_SECRET_FILE`，指向後端程序可讀的唯讀掛載檔。內容為 32 個隨機位元組的標準 base64url 編碼（43 字元，不含補位符號）；使用專用金鑰，不要沿用管理員密碼或任何玩家權杖。不要提交到 Git，也不要提供給前端。金鑰應在重新部署後保持不變；更換金鑰後，玩家須重新登入。
