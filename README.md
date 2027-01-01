# QiuTest

在 Mac 上從目前的秋哥助手工作區取樣，交給 Buildbot 排程。Windows 測試機主動連回 Mac。兩端各自限制一個工作，日常執行不需要 RDP、GitHub 或遠端 AI 帳號。

## 日常使用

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
| `lan` | Mac 從同一份快照載入 FileAssistantHandler，執行掃描、上傳及下載。Windows 使用測試 FTP 端點，兩端核對中文檔名、位元組數與 SHA-256。測試替代了 Electron 外殼和設定儲存，不涵蓋兩個桌面 UI 自動探索 |

以 `qiu-test snapshot --json` 取得快照 ID，分別用 `qiu-test run --platform macos --snapshot <ID> --wait` 和 `qiu-test run --platform windows --snapshot <ID> --wait` 測試相同內容。預設專案路徑取自控制端設定，不隨呼叫者目前目錄改變。收錄 Git 已追蹤與未忽略的新檔、刪除清單及二進位內容。排除符號連結、環境檔、憑證、個人設定、資料庫與建置快取。只登記可信任的工作區，檔名和私鑰標記過濾無法識別任意硬編碼機密。

- `qiu-test report <工作 UUID> --json` 回傳狀態、步驟、實機回報和 [Buildbot 控制台](http://127.0.0.1:8010/) 詳情連結。瀏覽器、原生和 Electron 報告的 `evidence.archive` 指向 Mac 上的日誌 ZIP。失敗時附上可取得的截圖與 Trace。
- `qiu-test cancel <工作 UUID>` 請求取消。以後續報告的終態為準。排程與執行合計逾 15 分鐘時標記錯誤並請求取消。
- `qiu-test retry <工作 UUID> --wait` 沿用原始快照。修復原始碼後應使用新的 `run`，避免重測舊內容。確認執行前的節點準備或檔案傳輸故障時，控制端在原期限內最多自動重派一次，保留首輪診斷。測試失敗、取消、逾時和不明狀態不觸發重派。成功退出碼為 0，等候後失敗、取消或錯誤為 1。
- 每次快照會保留完整壓縮檔供重測，未自動清除。請留意磁碟空間。執行期間只使用獨立暫存目錄，正常結束後清除還原的工作區。

Windows 只保留最近一份壓縮快照和按雜湊區分的依賴快取，執行時重新驗證檔案。專案有編輯時重新取樣。未登記正式建置、安裝包、發行或任意遠端命令。

`electron` 使用 `scripts/build-electron-test.mjs` 和 `e2e/transition-electron.config.ts`。只在拋棄式還原副本加入專項 spec 及 Windows 測試環境變數。個人目錄、暫存、資料庫及 Electron 設定獨立。沿用應用程式測試入口的回環網路限制，不停用實機網路。這是同一 Windows 使用者下的資料隔離，不提供惡意程式沙箱。僅提交可信任的工作區。FlaUI 核對 Electron 的程序及視窗控制代碼，表單操作由 Playwright 執行，拖放透過 Playwright 的 HTML5 事件，未模擬資源管理器的實體鍵鼠。證據 ZIP 保留階段日誌、截圖和測試資料摘要，失敗時盡可能保留 Trace。請將原始 Trace 留在本機。

`lan` 僅在作業期間於 Mac 的指定區域網路介面開啟 7444，限制 Windows 位址、雙向憑證及工作識別碼。兩端 FTP 都僅監聽回環位址。Mac 需要秋哥助手已安裝的 Node 依賴。另一份核對結果位於 `~/.local/share/qiu-test/evidence/<工作 UUID>.lan.json`。

## 介面和部署

CLI 和 stdio MCP 共用 `127.0.0.1:7422` 的本機 REST API，必須持有本機權杖。MCP 提供 `list_devices`、`get_device_status`、`create_snapshot`、`run_test`、`get_job_status`、`get_test_report`、`get_failure_evidence`、`cancel_job`、`retry_test`。用戶端可執行 Node 24 加上本倉庫 `mcp-server/index.ts` 的絕對路徑。用戶端自己的工作區信任與工具審批仍有效。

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

變更 Windows 原生工具後重新執行 `deployment/native.py`。秋哥助手 lockfile 有變動時，執行 `.venv/bin/python deployment/electron.py` 重新準備依賴，接著重新載入 Buildbot 設定。Mac 只依 lockfile 安裝 Windows 相依套件且不執行 npm 生命週期腳本。Electron 及 Prisma 引擎均校驗 SHA-256。Windows 第一次執行會傳輸並解壓依賴。`deployment/runtime.py` 按快照提交準備專案鎖定的官方 Windows Codex 套件，先在 Mac 核對來源和檔案，再於 Windows 執行倉庫的 `--verify --qiuge-commit`。首次準備需要工作區仍在對應提交及能下載官方檔案；可事先執行 `.venv/bin/python deployment/runtime.py`。Windows 啟動及重啟時另透過 IPC 讀取允許的唯讀權限設定，不傳送 AI 提示或複製個人登入資料。原生測試使用 Windows 內建 .NET Framework 4.8，不需要額外安裝 .NET SDK。

三個用戶端完成登記後，執行 `.venv/bin/python deployment/clients.py`，從各自登記的啟動命令列出工具及兩台節點。此檢查不呼叫模型。Gemini 信任範圍僅針對兩個專案資料夾。已獲 Windows 測試建置授權時，以 `QIUTEST_DESKTOP=1 QIUTEST_SNAPSHOT=<快照ID> npx playwright test e2e/desktop.spec.ts` 依序執行原生、雙機同步和 Electron 測試。

Mac 的設定、憑證、SQLite、工作、快照及證據位於 `~/.local/share/qiu-test`。以 `.venv/bin/python deployment/services.py stop` 停止並移除三個登入項，保留資料。重新啟用用 `start`。Windows 的檔案位於 `%LOCALAPPDATA%\QiuTest`，停用時移除使用者啟動資料夾內的 `QiuTest Worker.lnk`，只結束該目錄下執行 `start.py` 的 pythonw.exe，或下次登出後生效。不必變更防火牆或關閉 RDP。

取消 CLI 整合時只移除指向本倉庫的 `~/.local/bin/qiu-test` 符號連結。MCP 分別使用 `codex mcp remove qiu-test`、`claude mcp remove qiu-test -s user`、`gemini mcp remove -s user qiu-test`。
