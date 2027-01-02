# QiuTest

在 Mac 上從本會話的秋哥助手專屬工作樹取樣，交給 Buildbot 排程。Windows 測試機主動連回 Mac。兩端各自限制一個工作，日常執行不需要 RDP、GitHub 或遠端 AI 帳號。

## 日常使用

每個 AI 會話、每項實作任務各自從秋哥助手本機 `feature/dev` 的提交建立乾淨工作樹。已有未提交內容的其他目錄保持原狀。一般任務不自動抓取遠端、合併、提交或推送。人工測試的 `latest` 會單獨檢查遠端版本。核對起點後只在回傳的 `workspaceRoot` 編輯與測試。

```sh
# 在已登記的秋哥助手倉庫執行。沒有客戶端識別時，由 AI 為這次會話產生並沿用同一個 UUID。
qiu-test start TASK-123 --json
# 切換到輸出的 workspaceRoot。外部執行則每次指定 --workspace 絕對路徑。
```

CLI 依序讀取 `QIUTEST_SESSION_OWNER`、`CODEX_THREAD_ID`、`CLAUDE_CODE_SESSION_ID`、`GEMINI_SESSION_ID`。缺少識別時用 `export QIUTEST_SESSION_OWNER="$(uuidgen)"` 設定一次，後續命令須沿用同值。不要寫入共用環境檔。MCP 使用 `start_session` 並在同一連線帶入 `workspaceRoot`，沒有外部識別時由 stdio 程序產生專用身分。需跨程序續接時使用穩定的會話識別。不同會話禁止共用可寫的依賴目錄、設定、資料庫和開發埠。這些檢查防止誤用，同一作業系統帳號仍能存取本機檔案。

按實際變更選擇套件。下列為獨立範例。

```sh
qiu-test devices
qiu-test run --platform windows --suite probe --wait
qiu-test run --platform windows --suite shortcuts --wait --json
qiu-test run --platform windows --suite browser --wait
qiu-test run --suite native --wait
qiu-test run --suite lan --wait
qiu-test run --suite electron --wait
qiu-test jobs
```

| 套件 | 實際執行內容 |
| --- | --- |
| `probe` | 回報 OS、架構、磁碟、Node、Python，Windows 另檢查權限、Git 和 npm |
| `shortcuts` | 凍結已登記的工作區，驗證壓縮檔和逐檔 SHA-256，再執行 `tests/shortcutAccelerator.test.ts`。至少 5 項且全部通過，跳過也視為失敗 |
| `browser` | 用 Playwright 在全新的 Chrome 環境執行離線測試頁，選取中文路徑的二進位檔、讀取內容，再下載並比對位元組。僅驗證測試環境 |
| `native` | Windows 非提升權限工作階段，使用 FlaUI UIA3 在獨立 WinForms 視窗寫入、按下按鈕並核對回傳值。另記錄桌面鎖定及可互動狀態 |
| `electron` | 僅限授權的 Windows 隔離測試建置。建立空白資料庫，啟動實際 Electron 主程序及本機服務，在個人離線模式透過 UI 建立客戶與模具，拖放中文路徑的 PNG，核對寫入、關閉與新程序讀回，並驗證圖片解碼。兩次透過 IPC 核對版本並用 FlaUI 核對視窗 |
| `manual` | 僅依維護者要求，啟動獨立的 Windows Electron 個人離線桌面並留給人工操作。見[人工測試](#人工測試) |
| `lan` | Mac 從同一份快照載入 FileAssistantHandler，執行掃描、上傳及下載。Windows 使用測試 FTP 端點，兩端核對中文檔名、位元組數與 SHA-256。測試替代了 Electron 外殼和設定儲存，不涵蓋兩個桌面 UI 自動探索 |

以 `qiu-test snapshot --json` 取得快照 ID，分別用 `qiu-test run --platform macos --snapshot <ID> --wait` 和 `qiu-test run --platform windows --snapshot <ID> --wait` 測試相同內容。控制端核對已登記的 Git 倉庫、工作樹實體路徑、分支、會話憑證和任務。主目錄或未綁定的請求不能派發原始碼測試。收錄 Git 已追蹤與未忽略的新檔、刪除清單及二進位內容。排除符號連結、環境檔、憑證、個人設定、資料庫與建置快取。只登記可信任的工作區，檔名和私鑰標記過濾無法識別任意硬編碼機密。

- `qiu-test report <工作 UUID> --json` 回傳狀態、步驟、實機回報和 [Buildbot 控制台](http://127.0.0.1:8010/) 詳情連結。瀏覽器、原生和 Electron 報告的 `evidence.archive` 指向 Mac 上的日誌 ZIP。失敗時附上可取得的截圖與 Trace。
- `qiu-test cancel <工作 UUID>` 請求取消。以後續報告的終態為準。一般工作扣除等候人工測試的時間後，排程與執行合計逾 15 分鐘時標記錯誤並請求取消。
- `qiu-test retry <工作 UUID> --wait` 沿用原始快照。修復原始碼後應使用新的 `run`，避免重測舊內容。確認執行前的節點準備或檔案傳輸故障時，控制端在原期限內最多自動重派一次，保留首輪診斷。測試失敗、取消、逾時和不明狀態不觸發重派。成功退出碼為 0，等候後失敗、取消或錯誤為 1。
- 回報前用本會話的 `report` 複核。只接受 `status=PASSED` 且 `freshness=CURRENT` 的原始碼驗收。HEAD 或收錄內容改變會令舊通過結果成為 `STALE`，重試舊快照會被拒絕。清單中未即時核對的歷史報告為 `UNCHECKED`，未帶會話查詢為 `ARCHIVED`；`executionStatus` 僅表示當時的執行結果。

## Windows 自動測試快取

Codex、Claude Code、Gemini（含 Antigravity）一律使用本會話工作樹和凍結快照。執行 `qiu-test run --platform windows --suite electron --snapshot <ID> --wait --json` 或 MCP `run_test` 即自動使用快取。不得另傳原始碼、透過 SSH 安裝套件、切換鏡像或繞過佇列自建測試環境。使用中的手測保留原狀。

1. Mac 從已核對的快照讀取套件清單及鎖定檔。優先取用相符的預置或最近替代依賴包。只有缺少相符的包才在臨時目錄按 lockfile v3 準備 Windows x64 依賴，優先使用 npm 下載快取，停用安裝腳本。僅支援驗證過的 npm 公開來源與完整性摘要。現有 Electron node-gyp 的固定 Git 版本只接受本機具有對應 SHA-512 的封存檔。缺少此檔、鎖定檔不符或二進位版本未受支援時停止，不臨時執行 Git 或套件腳本。
2. Windows 只在依賴包 SHA-256 改變或驗證失敗時接收依賴包。自動測試獨占借出同一磁碟的 `node_modules` 目錄，使用前逐檔核對唯讀包，清除新增檔並修復缺失或變動檔案。未命中則解壓。程序全部結束後移除產生的檔案再歸還，無法安全歸還時隨工作區回收。不同工作不共用可寫目錄，不把資料庫、登入狀態、個人設定、截圖或測試結果帶到下一次。
3. 完整來源摘要（含未提交修改）、提交、依賴包、Node、執行環境、建置工具及環境變數相符時，才會驗證並複製 Prisma Client 和 Electron 測試建置到本次目錄。修改後重新取樣。每次仍執行執行環境驗證、Playwright、重啟及 FlaUI 檢查，不能以快取替代實測。
4. Windows 的 `cache-v1` 在獨占鎖內按最近使用時間回收，最多 3 份依賴、5 份建置，兩者合計 15 GiB。磁碟可用空間低於 20 GiB 時優先移除舊項，低於 26 GiB 或鎖已占用時略過此層。基礎壓縮包、測試證據和長期手測資料不在此清理範圍。手測只使用獨立解壓的依賴和新建置。
5. 交付前核對 `PASSED`、`freshness=CURRENT`、來源與工作編號。報告 `evidence.records` 末筆含 `cache.dependencies.hit`、`cache.buildHit`、`customCases`、各階段秒數 `timings`。另查 `evidence.resources` 的回收、峰值記憶體與快取統計。依賴歸還和清理時間已計入整體 `evidence.seconds`。

### 專項 Playwright 案例

固定測試未涵蓋的桌面流程，在本會話的秋哥助手原始碼加入 `e2e/qiutest/<name>.spec.ts` 後重新取樣。名稱以英數開頭，限 1–64 個英數、底線或連字號。每檔匯出一個非同步函式，第二參數可接收 Playwright 的 `TestInfo`。不另註冊測試或啟動共用服務。每案自動啟動和關閉獨立 Electron，核對報告中的檔名與 SHA-256，漏跑視為失敗。

```ts
import { expect } from '@playwright/test'
import type { NormalElectronFixture } from '../fixtures/transition-electron'

export default async function run({ page }: NormalElectronFixture) {
  await expect(page.getByRole('button', { name: '个人离线使用', exact: true })).toBeVisible({ timeout: 45000 })
}
```

驗證快取時先執行一次 `electron`，再從 QiuTest 執行下列回歸。僅在測試機空閒且無手測時使用。將變數指向同一會話的工作樹及快照。改為全新原始碼但沿用相同依賴時可用 `QIUTEST_EXPECT_CACHE=deps` 核對只命中依賴。

```sh
QIUTEST_DESKTOP=1 QIUTEST_EXPECT_CACHE=warm QIUTEST_WORKSPACE="$workspaceRoot" QIUTEST_SNAPSHOT="$snapshotId" npx playwright test e2e/desktop.spec.ts -g electron
```

## 人工測試

維護者要在 Windows 手測時，預設沿用長期資料。確認 `win-01` 已登入並解鎖，保留同一個 Windows 桌面。從 Mac 已登記的秋哥助手倉庫執行，沿用本次會話身分。

```bash
qiu-test manual latest --wait --json
# 記下回傳的 id 和 workspaceRoot，以下命令各自獨立使用
qiu-test manual status <id> --json
qiu-test manual extend <id> --workspace <workspaceRoot> --json
qiu-test manual stop <id> --workspace <workspaceRoot> --json
```

- MCP 用 `start_manual_latest`，傳 `projectRoot`，再查 `get_job_status`。交付前核對 `commit`、`manual.storage=persistent`、`status=RUNNING`、`manual.phase=READY` 及近期心跳。首次建立資料時 `manual.profile.resumed=false`，其後應為 `true`，報告還列出前次提交與備份數。
- 每次啟動比較本機及 `origin/feature/dev`，選取可快進的最新已提交版本。使用獨立 Git 引用、工作樹與快照，不切換共用分支，不收錄別人的未提交修改。若分叉、遠端不可用或凍結期間版本已變，停止派送並保留資料。依快照的鎖定檔選擇已核對的 Windows 依賴包，必要時重新準備；無法核對執行環境或 Prisma 引擎時停止。每次在獨立目錄建置測試程式。
- 使用期間約每 5 分鐘檢查更新。若有更新，`manual.availableCommit` 顯示新提交，Windows 支援通知時靜默提示一次。檢查失敗時 `manual.updateCheckFailed=true`。不打斷操作，等維護者同意結束本次測試，重新啟動再更新。
- 只有明確要求預覽任務中的修改才用工作樹內的 `qiu-test run --suite manual --wait --json` 或 MCP `run_test` 的 `manual`。此入口為 `temporary`，使用拋棄式資料並保留原開發工作樹。自動驗收也不共用長期資料。
- Windows 忙碌時拒絕新的人工測試。從準備到清理完成，後續 Windows 自動工作以 `heldBy` 標示等候，之後按序派送凍結的輸入。Mac 繼續執行。只有同一會話可以續時或結束。
- Playwright 核對獨立設定目錄和 IPC 版本，首次進入「个人离线使用」，其後沿用離線工作區。FlaUI 核對同一程序的可見視窗與互動桌面。交付後不自動操作介面、錄影或截圖。實機每 8 秒透過雙向 TLS 連回控制端 7444 埠；逾 35 秒未收到心跳顯示 `DISCONNECTED`。
- 可操作後預留 2 小時。每次 `extend` 增加 1 小時，最多共 8 小時。斷線時 Windows 沿用最後確認的期限。按主視窗的 ×、執行 `stop` 或到期會結束。從原倉庫執行 `qiu-test report <id> --json` 核對結束原因及資源紀錄。`CLOSED` 只表示工作已結束，不代表人工驗收通過。

### 人工測試與模擬資料

以下屬既有 Windows 手測環境操作，不用開發工作樹。Codex、Claude Code、Gemini（含 Antigravity）聽到「Windows 局域網手動測試」「手測資料是空的」「填充／補模擬資料」等說法，無需維護者提及 QiuTest。純原理詢問不操作環境。

1. 先執行 `qiu-test manual current --json` 或 MCP `get_current_manual`，找出現有手測。MCP 沒有新工具時直接用 CLI。不要把局域網上的測試機當成業務伺服器，不索取帳密、不猜 IP、不用 SSH、直接改資料庫或另開自動驗收。不要重啟、切換工作區、聚焦視窗或清除資料。
2. 僅在明確要求啟動且 `state=none` 時，從登記的專案根目錄用 `qiu-test manual latest --wait --json` 或 `start_manual_latest`，核對版本、`persistent`、`RUNNING`、`READY`、心跳與期限。沿用個人離線長期資料。只有明確要求預覽未提交程式才用拋棄式 `run --suite manual`。只有啟動會話可續時或結束。
3. 查詢、說資料空白或啟動手測都不代表同意寫入。只有維護者明確要求補資料且 `state=ready` 才規劃。這代表唯一的長期視窗已回報個人離線工作區指紋。剛啟動可等兩次心跳再查。遇到 `none`、`ambiguous`、`blocked`、工作區不明或舊版本，說明原因，保留現場。若「模組」可能指「模具」，只釐清有歧義的業務類別。
4. 用回傳的 `jobId`、`target` 執行 `qiu-test manual plan <jobId> --target <target> --counts '{"customers":1,"molds":10,"products":10,"styles":10,"tasks":10}' --json` 或 `plan_demo_data`。此例為客戶、模具、產品、款式、任務；只列獲准的類別，每類 1–20 筆。模具和產品需要模擬客戶，缺少時先確認是否增加。數量為固定模擬編號要補齊的總數，保留既有資料，重跑不重複新增。
5. 預覽僅列目標和範圍。向維護者說明並取得該批次一次性確認後，五分鐘內執行 `qiu-test manual seed <planId> --confirm --json` 或 `seed_demo_data({planId, confirm:true})`。工作或目標改變時停下重新辨識。核對 `done`、`created` 與 `existing` 逐類回報，不能把排隊當成成功。逾時先查 `manual current` 的 `lastSeed`，狀態未明不可重送。失敗可能已部分新增，保留資料並重新核對。

控制端只接受本機已驗證用戶端。辨識和填充可跨 AI 會話，不授予停止或續時的擁有者權限。計畫綁定工作與個人離線工作區，確認一次即失效。常駐視窗透過原有雙向 TLS 心跳接收限定類別和數量，同時只執行一筆，結果只回報編號、狀態與數量。工作器核對 Electron 主程序和頁面的受管理本機連線、離線身分與工作區，僅透過該視窗的回環業務 API 建立並回讀。編號使用 `QTDEMO-`，衝突或身份變更時停止，不覆寫、不刪除。恢復版、拋棄式預覽、升級演練和自動驗收不開放填充。

舊視窗仍在使用時，`manual current` 可唯讀辨識並回報 `controller-upgrade-pending`。首次安裝此功能用 `.venv/bin/python deployment/activate_when_idle.py` 等待排程清空，重載 Buildbot 和 API，下一次啟動才載入新工作器。以 `QIUTEST_DEMO_PROJECT=/絕對路徑/qiuge-helper npx playwright test e2e/demo.spec.ts` 在隔離資料庫和真實本機後端驗證。此測試模擬 Electron IPC，不連接使用中的桌面。

### 長期資料與升級

Windows 使用者的 `%LOCALAPPDATA%\QiuTest\manual\qiuge-helper` 由單一程序鎖定。固定子目錄 `qiuge-electron-e2e-qiutest1` 保留 SQLite、工作區、上傳檔案、文件、語言與瀏覽器設定。沿用測試程式的回環網路限制，請勿使用正式帳號。另存到外部路徑的檔案不在此備份內。

- 結束時回收執行程序和臨時建置目錄，保留長期資料。下次啟動清理已知快取和暫存，輪替超過 14 天的記錄。不得因資料異常自動清空或覆寫使用者的資料。
- 提交改變時先完整備份至 `backups`，最多保留最近 5 份，然後以 Prisma `migrate deploy` 更新資料庫。若啟動驗證前出錯，自動還原升級前資料；異常斷電則下次啟動先恢復。已交付桌面後不自動回退使用者的新資料。
- Mac 用本機 `refs/qiutest/last-manual-ready` 保留上次成功交付的原始碼提交。升級失敗且維護者要暫時沿用舊版時，執行 `qiu-test manual recover --wait --json`。只允許重建與 Windows 已確認資料版本完全相符的程式；不會覆寫新版資料或自動降級。後續仍以 `latest` 正常啟動。

### 驗證人工模式

在 QiuTest 倉庫執行下列專項驗證。第一項在兩次實機工作間保留專用演練資料，從本機開發分支的第一父提交快進到當前提交；核對離線狀態、客戶、模具、圖片、本機偏好、備份和獨立的失敗還原演練。兩次提交不一定有資料表變更。完成後只回收該次演練目錄和工作樹。第二項只觀察交付中的桌面並保持開啟。

```bash
QIUTEST_UPGRADE=1 npx playwright test e2e/manual-upgrade.spec.ts --output=test-results/upgrade
QIUTEST_MANUAL_JOB=<id> QIUTEST_WORKSPACE=<workspaceRoot> npx playwright test e2e/manual.spec.ts --output=test-results/manual
```

## 合併與資源回收

- 取得合併授權並完成本機合併後，從原倉庫執行 `qiu-test finish --workspace <工作樹絕對路徑> --json`。新提交已進入本機 `feature/dev` 時，自動在獨立整合工作樹重跑該任務實際用過的 Windows 原始碼套件，各一次。失敗時保留原任務。只回收本會話已合併、乾淨、未鎖定且無使用中工作的工作樹和對應分支。專用工作樹的 node_modules 與測試輸出視為可重建。外部合併或缺測時，合併負責人主動用 `qiu-test integrate TASK-123 --suite electron --json` 補驗。沒有全域 Git 掛鉤。
- Mac 一次只做一次快照或內容核對，等待上限 12，磁碟可用空間不足 2 GiB 時拒絕取樣。歷史工作只快取最近一批，完整報告留在磁碟。相同壓縮內容核對雜湊後可用硬連結去重，各自仍有獨立的識別與權限。結束會話時回收可釋放的快照。
- 每小時與取樣前掃描專用快取。`qiu-test gc --json` 預覽，`--apply` 套用。快照保存 7 天，超過 4 GiB 時從超過 1 小時的舊檔開始回收。已標記的不完整取樣至少保留 24 小時。未引用的執行環境 ZIP 保留 30 天，超過 2 GiB 時優先回收超過 24 小時的舊檔。排隊中、執行中、取消未確認、來源不明和舊版未標記的資料受保護。保留報告、失敗證據與快照索引。此清理不會刪除開發工作樹。
- Windows 以 Job Object 管理單次工作的程序樹，結束時清理後代及獨立目錄，記錄峰值記憶體、剩餘程序、磁碟空間及清理結果。異常中斷的工作區須符合標記且超過 1 小時、已釋放鎖，後續工作才回收。自動化優先獨占取用已驗證的依賴目錄，手測或未命中時從唯讀壓縮檔解開專屬依賴。解開前預留解壓容量及 3 GiB 空間。

Windows 快取最近一份壓縮快照、執行環境和唯讀依賴包，執行時重新驗證檔案。專案有編輯時重新取樣。未登記正式建置、安裝包、發行或任意遠端命令。

`electron` 使用 `scripts/build-electron-test.mjs` 和 `e2e/transition-electron.config.ts`。只在拋棄式還原副本加入專項 spec 及 Windows 測試環境變數。個人目錄、暫存、資料庫及 Electron 設定獨立。沿用應用程式測試入口的回環網路限制，不停用實機網路。這是同一 Windows 使用者下的資料隔離，不提供惡意程式沙箱。僅提交可信任的工作區。FlaUI 核對 Electron 的程序及視窗控制代碼，表單操作由 Playwright 執行，拖放透過 Playwright 的 HTML5 事件，未模擬資源管理器的實體鍵鼠。證據 ZIP 保留階段日誌、截圖和測試資料摘要，失敗時盡可能保留 Trace。請將原始 Trace 留在本機。

`lan` 僅在作業期間於 Mac 的指定區域網路介面開啟 7444，限制 Windows 位址、雙向憑證及工作識別碼。兩端 FTP 都僅監聽回環位址。Mac 依快照 lockfile 從 npm 離線快取安裝所需子集，缺少依賴時停止，不連結開發目錄。另一份核對結果位於 `~/.local/share/qiu-test/evidence/<工作 UUID>.lan.json`。

## 介面和部署

CLI 和 stdio MCP 共用 `127.0.0.1:7422` 的本機 REST API，必須持有本機權杖。MCP 提供 `start_session`、`finish_session`、`list_devices`、`get_device_status`、`create_snapshot`、`run_test`、`get_job_status`、`get_test_report`、`get_failure_evidence`、`cancel_job`、`retry_test`、`start_manual_latest`、`get_current_manual`、`plan_demo_data`、`seed_demo_data`、`extend_manual`、`stop_manual`。用戶端可執行 Node 24 加上本倉庫 `mcp-server/index.ts` 的絕對路徑。用戶端自己的工作區信任與工具審批仍有效。

Mac 使用 Node 24.14、uv、Git、Chrome。Windows 使用 x64、已登入的非提升權限工作階段及 Chrome。兩台裝置應保留相同的區域網路位址。新的控制端從本倉庫執行以下命令，現有控制端不要重新初始化。

```sh
umask 077
npm ci --ignore-scripts
uv venv --python 3.12 .venv
uv pip install -r requirements.txt
deployment/prepare.sh
.venv/bin/python deployment/init.py "$MAC_LAN_IP" "$WINDOWS_LAN_IP"
.venv/bin/python deployment/native.py
.venv/bin/python deployment/electron.py
.venv/bin/buildbot checkconfig "$HOME/.local/share/qiu-test/master"
.venv/bin/python deployment/services.py start
ln -s "$PWD/cli/index.ts" "$HOME/.local/bin/qiu-test"
.venv/bin/python deployment/enroll.py
```

配對服務只接受指定 Windows 位址，10 分鐘或一次完整傳輸後關閉。透過已確認的 RDP 工作階段，在普通 PowerShell 將 `https://<Mac IP>:7443/join` 下載為檔案，確認其 SHA-256 與控制端當次輸出完全相符後才執行。腳本固定伺服器公鑰並核對 ZIP 雜湊。受保護的工作目錄包含節點憑證，不可提交或分享。配對完成後，裝置透過雙向 TLS 連至 Mac 的 9989，轉送至回環介面 9988。快照與報告經相同的 Buildbot 連線傳輸。8010 僅開放本機檢視，控制操作需要驗證。憑證有效 730 天，換 IP 或到期須重新規劃配對。

## 驗證與停用

```sh
npm test
npx tsc
npx playwright test
QIUTEST_WINDOWS=1 npx playwright test
```

後兩項會實際派發 probe 與 browser，檢查 MCP、控制台及證據檔。修改瀏覽器測試後執行 `.venv/bin/python deployment/browser.py`，接著以 `.venv/bin/buildbot reconfig "$HOME/.local/share/qiu-test/master"` 更新控制端。API 有變更時，在工作結束後執行 `launchctl kickstart -k gui/$(id -u)/local.qiu-test.api`。

變更 Windows 原生工具後重新執行 `deployment/native.py`。長期人工測試會按凍結快照自動選擇依賴。一般自動化任務的秋哥助手 lockfile 有變動時，執行 `.venv/bin/python deployment/electron.py` 重新準備依賴，接著重新載入 Buildbot 設定。Mac 只依 lockfile 安裝 Windows 相依套件且不執行 npm 生命週期腳本。Electron 及 Prisma 引擎均校驗 SHA-256。Windows 第一次執行會傳輸並解壓依賴。`deployment/runtime.py` 按快照提交準備專案鎖定的官方 Windows Codex 套件，先在 Mac 核對來源和檔案，再於 Windows 執行倉庫的 `--verify --qiuge-commit`。首次準備從本機 Git 物件建立暫時的稀疏副本，需要對應提交、離線 npm 依賴與可取得的官方檔案；可事先執行 `.venv/bin/python deployment/runtime.py`。Windows 啟動及重啟時另透過 IPC 讀取允許的唯讀權限設定，不傳送 AI 提示或複製個人登入資料。原生測試使用 Windows 內建 .NET Framework 4.8，不需要額外安裝 .NET SDK。

三個用戶端完成登記後，執行 `.venv/bin/python deployment/clients.py`，從各自登記的啟動命令列出工具及兩台節點。此檢查不呼叫模型。Gemini 信任範圍僅針對兩個專案資料夾。已獲 Windows 測試建置授權時，以 `QIUTEST_DESKTOP=1 QIUTEST_WORKSPACE=<專屬工作樹> QIUTEST_SNAPSHOT=<快照ID> npx playwright test e2e/desktop.spec.ts` 依序執行原生、雙機同步和 Electron 測試。

執行 `QIUTEST_CONCURRENCY=1 npx playwright test e2e/sessions.spec.ts --output=test-results/sessions` 可在專用 Windows 節點演練 CLI 和 MCP 兩個會話，從相同基準同時修改同一測試檔。核對跨會話拒絕、實機雜湊、不同斷言數、來源變更失效、程序與目錄回收。演練只復原自己寫入且仍相符的檔案。

Mac 的設定、憑證、SQLite、工作、快照及證據位於 `~/.local/share/qiu-test`。以 `.venv/bin/python deployment/services.py stop` 停止並移除三個登入項，保留資料。重新啟用用 `start`。Windows 的檔案位於 `%LOCALAPPDATA%\QiuTest`，停用時移除使用者啟動資料夾內的 `QiuTest Worker.lnk`，只結束該目錄下執行 `start.py` 的 pythonw.exe，或下次登出後生效。不必變更防火牆或關閉 RDP。

取消 CLI 整合時只移除指向本倉庫的 `~/.local/bin/qiu-test` 符號連結。MCP 分別使用 `codex mcp remove qiu-test`、`claude mcp remove qiu-test -s user`、`gemini mcp remove -s user qiu-test`。
