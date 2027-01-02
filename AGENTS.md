# QiuTest 協作規則

- Codex、Claude Code 與 Gemini CLI 均依 [README](README.md) 主動測試。修改 QiuTest 本身時先檢查分支、差異和正在執行的工作。登記的測試專案是秋哥助手；不得用秋哥助手的工作樹命令編輯 QiuTest。
- 秋哥助手實作前先 `qiu-test start` 或 `start_session`，每項任務獨立工作樹與會話身分。所有編輯、快照、派送、核對、重試及回收都綁定同一份 `workspaceRoot`。不回退共用目錄，不借用其他會話的快照或結果。
- Windows Electron 自動測試與專項操作一律透過本會話快照的 QiuTest `electron` 套件，預設自動重用經驗證的快取。專項案例放在 `e2e/qiutest/<name>.spec.ts`。不另傳原始碼、不用 SSH 執行 `npm ci` 或自建測試建置、不共用可寫目錄。 依 [快取與專項案例](README.md#windows-自動測試快取) 核對命中、來源、實際斷言與回收。
- 主動確認實機結果、來源與資源回收。只接受同一會話當前原始碼的 `PASSED` 和 `CURRENT`。改動後重新取樣，修復後重跑。合併後用 `finish` 觸發整合驗證；其他合併流程由合併者用 `integrate` 補驗。禁止自行合併、發布或打包。
- 針對 QiuTest 變更執行 `npx tsc --noEmit`、`npm test` 與受影響的 Playwright 案例。修改會話隔離時依 README 執行 Windows 雙會話演練。列出實際工作編號、缺測項目和保留的工作樹，不把探針當產品驗收。
- 維護者提到 Windows 手測、人工測試、手測資料為空或補模擬資料時，先依 [QiuTest 人工測試](README.md#人工測試與模擬資料) 執行 `qiu-test manual current --json`。即使未提 QiuTest 或沒有改程式也要主動識別。先保留現有視窗與資料，僅在明確要求且確認範圍後填充。
- 只有維護者明確要求手測才啟動 `manual`。預設使用 `qiu-test manual latest` 或 MCP `start_manual_latest`，核對 `manual.storage=persistent`。不得清除長期資料或在使用中自動重啟。僅指定預覽未提交內容時使用拋棄式 `run --suite manual`。依 [人工測試](README.md#人工測試) 核對來源、視窗、到期時間後交付並保留桌面。不得中斷他人的人工工作或把 `READY`、`CLOSED` 當成自動驗收通過。
- 共用測試機每次一項工作。只有專用 Windows 隔離環境獲准執行秋哥助手 Electron 測試建置。不得重新啟動執行中任務使用的服務、操作其他會話的程序或分支、使用 stash、強制清理或擴大信任範圍。權杖、會話憑證、個人設定和證據留在本機。
