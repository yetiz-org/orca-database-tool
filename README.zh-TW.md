# Orca 資料庫工具

[English](README.md) · **繁體中文**

在 [Orca](https://github.com/stablyai/orca) 裡瀏覽、查詢與編輯資料庫，就在你的程式碼和 agent 旁邊。

![資料表裡有等待送出的修改，左側是總管](assets/screenshots/table.png)

- **瀏覽**：在側邊欄看連線、schema、資料表與程序，也能用名稱直接找到任何物件
- **查詢**：主控台依你的 schema 自動補全、執行前檢查、顯示執行計畫，並能儲存查詢
- **編輯**：在資料表或查詢結果裡直接改資料，送出前先看到 SQL
- **調整結構**：建立與修改資料表、畫關聯圖、比較 schema 並產生兩邊之間的 SQL
- **搬資料**：匯入、匯出、傾印，在不同資料庫之間複製資料表或整個 schema
- **連到任何伺服器**：支援 SSL、`~/.ssh/config` 裡的 SSH 主機，以及其他主機上的工作區
- **讓 agent 查詢**：內建只能讀取的 MCP 伺服器，而且只能用你開放的連線

介面支援 Orca 的所有語言，預設跟隨 Orca，也可以[另外指定](docs/zh-TW/using.md#語言)。

## 安裝

需要 Orca 桌面版 1.4.291 以上版本。

1. 在 Orca 開啟「設定 → 外掛」，啟用外掛功能（**Turn on plugins**）。
2. 在執行桌面版的那台電腦上執行：

   ```sh
   orca plugin install yetiz-org/orca-database-tool
   ```

3. 第一次執行會列出外掛需要的權限，並印出加上 `--approve` 的同一行指令。確認清單後，再執行那一行。

Orca 會用那台電腦的 git 登入身分下載。建置好的檔案已經包含在內，不需要編譯。

**更新**到最新版本：`orca plugin update yetiz-org.database-tools`。如果新版本要求更多權限（例如 0.14.0），需要再加一次 `--approve`。

<details>
<summary>之前是從資料夾載入外掛嗎？</summary>

從 git 安裝的外掛是 `yetiz-org.database-tools`，從資料夾載入的是 `local.database-tools`。Orca 把它們當成兩個外掛，連線和密碼各自獨立。從資料夾改用 git 之前，先用 **複製連線網址** 留下需要的連線（SSH 設定要重新輸入），再執行 `orca plugin dev unload local.database-tools`，只留一個。

</details>

## 開始使用

1. 在右側邊欄開啟 **Database**，按 **+**。
2. 選擇資料庫類型，填寫欄位或貼上連線網址。按 **測試連線** 確認能不能連上。
3. 雙擊資料表就能開啟，或在連線的右鍵選單選 **新增主控台**。

正式環境的資料庫，請在 **進階** 分頁勾選 **正式環境**：主控台會改成手動提交，刪除資料或物件、清空資料，或執行 SQL 檔時，要輸入連線名稱才能繼續。

## 支援的資料庫

| | |
|---|---|
| **全部功能** | PostgreSQL、MySQL、MariaDB、SQL Server、Oracle、SQLite、CockroachDB |
| **大部分功能** | ClickHouse、Cassandra、Amazon Keyspaces、H2 |
| **瀏覽、查詢與編輯** | MongoDB、Amazon DynamoDB、Couchbase；Redis 不支援在表格中編輯 |
| **應該可用，但沒有測試過** | Redshift、Greenplum、Azure SQL，以及透過 JDBC 連線的 Snowflake、Db2 等 |

Keyspaces 與 DynamoDB 沒有在真正的 AWS 資料表上試過。測試過的版本與各資料庫的特性請看[資料庫](docs/zh-TW/databases.md)。

## 使用前請留意

- 外掛在 **Linux** 上實際使用過，macOS 與 Windows 還沒有測試。
- 密碼存在你電腦的金鑰儲存區；沒有的話只留在記憶體。密碼不會出現在專案資料夾或同步資料夾裡。
- 唯讀模式和 agent 的規則只是防護欄。重要的資料庫請使用只能讀取的帳號。

更多說明請看[安全性](docs/zh-TW/safety.md)。

## 文件

| | |
|---|---|
| [使用外掛](docs/zh-TW/using.md) | 總管、主控台、結果、資料表、語言、快速鍵 |
| [連線](docs/zh-TW/connections.md) | 專案、群組、SSH、連線方式、在多台電腦使用相同的連線 |
| [其他主機上的工作區](docs/zh-TW/remote-workspaces.md) | 如何從 SSH 主機或配對的伺服器連出去 |
| [搬移、匯出與比較資料](docs/zh-TW/moving-data.md) | 格式、匯入、複製、SQL 傾印、SQL 檔、比較 |
| [讓 agent 查詢](docs/zh-TW/agents.md) | MCP 伺服器、提供的工具，以及會拒絕什麼 |
| [資料庫](docs/zh-TW/databases.md) | 測試過什麼，以及各資料庫的限制 |
| [安全性](docs/zh-TW/safety.md) | 變更前的確認、正式環境、密碼、主機金鑰 |
| [開發](docs/zh-TW/development.md) | 建置、測試、程式架構、翻譯，以及沒有做的功能 |

## 授權

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。隨附的第三方軟體列在 [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt)。
