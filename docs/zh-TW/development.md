# 開發

[English](../development.md) · **繁體中文**

```sh
npm install --ignore-scripts
npm run build        # 產生 dist；每次修改都要重新建置並一起提交
npm run typecheck
npm test             # 單元測試
./scripts/dbs.sh up  # 用 Docker 啟動測試資料庫（15 個容器，很吃記憶體；用 down 移除）
npm run test:db      # 加上名稱就只執行指定的項目：npm run test:db -- postgres mysql
npm run test:ui      # 需要 Playwright 的 Chromium
orca plugin validate .
orca plugin dev load .
```

`src/shared` 負責產生與切割 SQL、轉換格式，不依賴執行環境；`src/worker` 管理連線與工作；`src/ui` 是介面。每種資料庫在 `src/worker/drivers` 都有一個轉接器。面板與 worker 之間以分段的 JSON 字串交換資料，以符合 Orca 每次回應 1 MiB 與 10,000 個物件的限制。

## 翻譯

介面文字寫在使用的地方，繁體中文與英文並列：`t('在 {0} 執行？', 'Run on {0}?', name)`。其他語言在 `src/ui/lang` 裡各有一個檔案，以英文對應；同一個英文字有多種意思時，加上中文區分，例如 `Key | 主鍵`。

```sh
node scripts/texts.ts de   # 列出德文還缺少的文字；不加語言則列出全部
```

單元測試會確認每種語言都有完整的文字，而且代入的值相同。說明文件的英文版在 `docs`，繁體中文版在 `docs/zh-TW`。

## 沒有做的功能

- 重新命名時改寫現有的 SQL；程序的偵錯工具
- 執行 `pg_dump`、`mysqldump` 等原生工具（有內建的 SQL 傾印）；對應 DDL 檔案
- 自訂匯出使用指令碼（只支援範本）
- SQL 重構（擷取 CTE 或函式、加上別名）
- 選擇要顯示 PostgreSQL 或 SQL Server 資料庫的哪些 schema（系統 schema 只能全部顯示或全部隱藏）
- 把 CSV 檔當成資料表編輯（可以匯入資料表）；主控台的筆記本模式
- 在編輯器裡顯示結果；追蹤物件原始碼的本機變更；指令碼的執行設定；tSQLt 與 utPLSQL 測試
- 內省層級、連結伺服器對應、資料表取樣、個別儲存格的語言、完整的 SQL 記錄（只有查詢歷史）、驅動程式診斷
