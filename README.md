# QiuTest

在 Mac 上從本會話的秋哥助手專屬工作樹取樣，交給 Buildbot 排程。Windows 測試機主動連回 Mac。兩端各自限制一個工作，日常執行不需要 RDP、GitHub 或遠端 AI 帳號。

## 日常使用

每個 AI 會話、每項實作任務各自從秋哥助手本機 `feature/dev` 的提交建立乾淨工作樹。已有未提交內容的其他目錄保持原狀。不自動抓取遠端、合併、提交或推送。核對起點後只在回傳的 `workspaceRoot` 編輯與測試。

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

## 人工測試

在 Mac 的秋哥助手倉庫執行。先確認 `win-01` 已登入並解鎖，保留同一個 Windows 桌面。沿用本次會話身分。

```bash
qiu-test manual latest --wait --json
# 記下回傳的 id 和 workspaceRoot，以下命令各自獨立使用
qiu-test manual status <id> --json
qiu-test manual extend <id> --workspace <workspaceRoot> --json
qiu-test manual stop <id> --workspace <workspaceRoot> --json
```

- `latest` 從本機 `feature/dev` 的已提交版本建立臨時整合工作樹。要手測本次未提交修改，在自己的任務工作樹執行 `qiu-test run --suite manual --wait --json`。這兩種模式都會凍結快照，前者結束後只回收確認乾淨且仍由本次擁有的臨時工作樹，後者保留開發工作樹。
- Windows 忙碌時拒絕新的人工測試，保留原工作。從準備到完成清理，後續 Windows 自動工作以 `heldBy` 標示等候，之後按序派送凍結的輸入。Mac 繼續執行。只有同一會話可以續時或結束。
- `PREPARING` 最多 15 分鐘。Playwright 核對獨立設定目錄和 IPC 版本，進入「个人离线使用」，FlaUI 核對同一程序的可見視窗與互動桌面。`--wait` 在 `RUNNING` 且 `manual.phase=READY` 時返回。此時直接在 Windows 操作。交付後不自動操作介面、錄影或截圖。實機每 8 秒透過雙向 TLS 連回控制端 7444 埠，核對工作識別、提交、快照與來源摘要；逾 35 秒未收到心跳顯示 `DISCONNECTED`。
- 可操作後預留 2 小時。每次 `extend` 增加 1 小時，最多共 8 小時。斷線時 Windows 沿用最後確認的期限。按主視窗的 ×、執行 `stop` 或到期會結束，回收本次程序、資料庫與暫存檔。請先將要保留的檔案另行匯出到測試目錄之外。沿用 Electron 測試入口的網路限制，不使用正式帳號。
- 結束後從原倉庫執行 `qiu-test report <id> --json`，核對結束原因、資源紀錄和建置日誌。啟動失敗時另保留可取得的限長診斷。`CLOSED` 表示已結束並確認回收，人工觀察另記，不能代替自動驗收，也不列入合併後重跑。
- 可用 `QIUTEST_MANUAL_JOB=<id> QIUTEST_WORKSPACE=<workspaceRoot> npx playwright test e2e/manual.spec.ts --output=test-results/manual` 核對同一視窗的連續心跳。此案例保留視窗供人操作。

## 合併與資源回收

- 取得合併授權並完成本機合併後，從原倉庫執行 `qiu-test finish --workspace <工作樹絕對路徑> --json`。新提交已進入本機 `feature/dev` 時，自動在獨立整合工作樹重跑該任務實際用過的 Windows 原始碼套件，各一次。失敗時保留原任務。只回收本會話已合併、乾淨、未鎖定且無使用中工作的工作樹和對應分支。專用工作樹的 node_modules 與測試輸出視為可重建。外部合併或缺測時，合併負責人主動用 `qiu-test integrate TASK-123 --suite electron --json` 補驗。沒有全域 Git 掛鉤。
- Mac 一次只做一次快照或內容核對，等待上限 12，磁碟可用空間不足 2 GiB 時拒絕取樣。歷史工作只快取最近一批，完整報告留在磁碟。相同壓縮內容核對雜湊後可用硬連結去重，各自仍有獨立的識別與權限。結束會話時回收可釋放的快照。
- 每小時與取樣前掃描專用快取。`qiu-test gc --json` 預覽，`--apply` 套用。快照保存 7 天，超過 4 GiB 時從超過 1 小時的舊檔開始回收。已標記的不完整取樣至少保留 24 小時。未引用的執行環境 ZIP 保留 30 天，超過 2 GiB 時優先回收超過 24 小時的舊檔。排隊中、執行中、取消未確認、來源不明和舊版未標記的資料受保護。保留報告、失敗證據與快照索引。此清理不會刪除開發工作樹。
- Windows 以 Job Object 管理單次工作的程序樹，結束時清理後代及獨立目錄，記錄峰值記憶體、剩餘程序、磁碟空間及清理結果。異常中斷的工作區須符合標記且超過 1 小時、已釋放鎖，後續工作才回收。每次從已驗證的唯讀壓縮檔解開專屬依賴；解開前預留解壓容量及 3 GiB 空間。

Windows 快取最近一份壓縮快照、執行環境和唯讀依賴包，執行時重新驗證檔案。專案有編輯時重新取樣。未登記正式建置、安裝包、發行或任意遠端命令。

`electron` 使用 `scripts/build-electron-test.mjs` 和 `e2e/transition-electron.config.ts`。只在拋棄式還原副本加入專項 spec 及 Windows 測試環境變數。個人目錄、暫存、資料庫及 Electron 設定獨立。沿用應用程式測試入口的回環網路限制，不停用實機網路。這是同一 Windows 使用者下的資料隔離，不提供惡意程式沙箱。僅提交可信任的工作區。FlaUI 核對 Electron 的程序及視窗控制代碼，表單操作由 Playwright 執行，拖放透過 Playwright 的 HTML5 事件，未模擬資源管理器的實體鍵鼠。證據 ZIP 保留階段日誌、截圖和測試資料摘要，失敗時盡可能保留 Trace。請將原始 Trace 留在本機。

`lan` 僅在作業期間於 Mac 的指定區域網路介面開啟 7444，限制 Windows 位址、雙向憑證及工作識別碼。兩端 FTP 都僅監聽回環位址。Mac 依快照 lockfile 從 npm 離線快取安裝所需子集，缺少依賴時停止，不連結開發目錄。另一份核對結果位於 `~/.local/share/qiu-test/evidence/<工作 UUID>.lan.json`。

## 介面和部署

CLI 和 stdio MCP 共用 `127.0.0.1:7422` 的本機 REST API，必須持有本機權杖。MCP 提供 `start_session`、`finish_session`、`list_devices`、`get_device_status`、`create_snapshot`、`run_test`、`get_job_status`、`get_test_report`、`get_failure_evidence`、`cancel_job`、`retry_test`、`extend_manual`、`stop_manual`。用戶端可執行 Node 24 加上本倉庫 `mcp-server/index.ts` 的絕對路徑。用戶端自己的工作區信任與工具審批仍有效。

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

變更 Windows 原生工具後重新執行 `deployment/native.py`。秋哥助手 lockfile 有變動時，執行 `.venv/bin/python deployment/electron.py` 重新準備依賴，接著重新載入 Buildbot 設定。Mac 只依 lockfile 安裝 Windows 相依套件且不執行 npm 生命週期腳本。Electron 及 Prisma 引擎均校驗 SHA-256。Windows 第一次執行會傳輸並解壓依賴。`deployment/runtime.py` 按快照提交準備專案鎖定的官方 Windows Codex 套件，先在 Mac 核對來源和檔案，再於 Windows 執行倉庫的 `--verify --qiuge-commit`。首次準備從本機 Git 物件建立暫時的稀疏副本，需要對應提交、離線 npm 依賴與可取得的官方檔案；可事先執行 `.venv/bin/python deployment/runtime.py`。Windows 啟動及重啟時另透過 IPC 讀取允許的唯讀權限設定，不傳送 AI 提示或複製個人登入資料。原生測試使用 Windows 內建 .NET Framework 4.8，不需要額外安裝 .NET SDK。

三個用戶端完成登記後，執行 `.venv/bin/python deployment/clients.py`，從各自登記的啟動命令列出工具及兩台節點。此檢查不呼叫模型。Gemini 信任範圍僅針對兩個專案資料夾。已獲 Windows 測試建置授權時，以 `QIUTEST_DESKTOP=1 QIUTEST_WORKSPACE=<專屬工作樹> QIUTEST_SNAPSHOT=<快照ID> npx playwright test e2e/desktop.spec.ts` 依序執行原生、雙機同步和 Electron 測試。

執行 `QIUTEST_CONCURRENCY=1 npx playwright test e2e/sessions.spec.ts --output=test-results/sessions` 可在專用 Windows 節點演練 CLI 和 MCP 兩個會話，從相同基準同時修改同一測試檔。核對跨會話拒絕、實機雜湊、不同斷言數、來源變更失效、程序與目錄回收。演練只復原自己寫入且仍相符的檔案。

Mac 的設定、憑證、SQLite、工作、快照及證據位於 `~/.local/share/qiu-test`。以 `.venv/bin/python deployment/services.py stop` 停止並移除三個登入項，保留資料。重新啟用用 `start`。Windows 的檔案位於 `%LOCALAPPDATA%\QiuTest`，停用時移除使用者啟動資料夾內的 `QiuTest Worker.lnk`，只結束該目錄下執行 `start.py` 的 pythonw.exe，或下次登出後生效。不必變更防火牆或關閉 RDP。

取消 CLI 整合時只移除指向本倉庫的 `~/.local/bin/qiu-test` 符號連結。MCP 分別使用 `codex mcp remove qiu-test`、`claude mcp remove qiu-test -s user`、`gemini mcp remove -s user qiu-test`。
