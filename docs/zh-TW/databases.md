# 資料庫

[English](../databases.md) · **繁體中文**

各資料庫測試過的項目，以及特別需要知道的地方。

## 測試過的項目

| 資料庫 | 測試過的項目 |
|---|---|
| PostgreSQL 17、MySQL 8.4、MariaDB 10.11、SQL Server 2022、Oracle 23、SQLite、CockroachDB 24.3 | 全部功能：結構、在表格中編輯、交易、取消、匯入與匯出、比較結構、唯讀 |
| ClickHouse 24.8、H2（JDBC；需要 JDK 11 以上版本，只有 JRE 不夠） | 大部分功能，資料庫本身沒有的除外 |
| MySQL、MariaDB 使用各自的 JDBC 驅動程式（自訂 JDBC） | 與內建驅動程式相同 |
| SQL Server、Oracle、PostgreSQL 使用各自的 JDBC 驅動程式（自訂 JDBC） | 主控台（包含區塊與批次）、SQL 檔、交易、停止、篩選、在表格中編輯、修改結構、複製、資料表的 SQL 傾印。結構只顯示驅動程式提供的內容，沒有檢查條件、觸發程序與檢視表的原始碼；內建驅動程式知道的更多 |
| Apache Cassandra 3.11、4.1、5.0 | 大部分功能：結構（包含使用者定義型別、檢視表與函式）、編輯所有型別、匯入與匯出、SQL 傾印、角色與權限、唯讀。不支援全文搜尋與資料比較 |
| Amazon Keyspaces（for Apache Cassandra） | 與上面相同，服務本身沒有的除外。**沒有在真正的 AWS 資料表上測試** |
| MongoDB 7 | 主控台、在表格中編輯、匯入與匯出、搜尋、唯讀 |
| Amazon DynamoDB | PartiQL 主控台、在表格中編輯（包含 list、map 與 set）、匯入與匯出、複製資料表、計算列數、唯讀。**以 DynamoDB Local 測試，沒有在真正的 AWS 資料表上測試** |
| Redis 7、Couchbase 7.6 | 基本功能：連線、瀏覽、查詢與編輯（Redis 不支援在表格中編輯） |
| Redshift、Greenplum、Azure SQL | 使用相同的通訊協定，沒有測試 |
| HSQLDB、Derby、Db2、Snowflake、Vertica、Exasol、Sybase、自訂 JDBC | 透過 JDBC，沒有測試 |
| Hive、BigQuery | 沒有預設選項，自訂 JDBC 或許可以使用 |

除了 Amazon Keyspaces 與 DynamoDB，以上都用真正的資料庫與實際的外掛檔案測試；介面則在 Chromium 裡，用模擬 Orca 行為的測試環境執行。

外掛也在 **Linux 的 Orca 桌面版 1.4.319** 上實際使用過：側邊欄、工作台、`.sql` 檢視、狀態列與指令、即時切換佈景主題、用 `~/.ssh/config` 主機與 ed25519 金鑰建立 SSH tunnel、編輯與送出資料、匯入與匯出的檔案對話框、剪貼簿、重新啟動後仍保留在系統金鑰儲存區的密碼、跟隨專案的連線清單、複製連線網址，以及同時存在於配對的 Orca 伺服器與透過 SSH 加入的主機上的專案：不做任何選擇，就能從那裡經由 SSH 連出去，沒有 SSH 時則經由 Orca 的終端機。上面所有內建驅動程式的資料庫（Redshift、Greenplum 與 Keyspaces 除外）與 JDBC（H2）也都從那裡連線過。**macOS、Windows 與較舊的 Orca 版本還沒有測試。**

## 沒有交易或沒有鍵的情況

- ClickHouse 的資料表只能新增資料列；沒有主鍵也沒有非 NULL 唯一索引的資料表也一樣（SQLite 會使用 rowid）。
- MongoDB、Cassandra、Keyspaces、ClickHouse、DynamoDB 與 Couchbase 不使用交易：一批變更執行到一半失敗時，之前的變更會保留，訊息裡會說明。

## 連線中斷時

- 儲存的回應如果遺失，就沒有人知道究竟存了沒有。這時訊息會請你先確認資料再重做；只有資料庫自己拒絕的，才會說沒有儲存。
- 儲存需要一點時間時，會出現附有**停止**的通知。如果伺服器對停止沒有反應，或正在提交，**中斷連線**會直接結束這條連線。
- 連不上的伺服器大約 20 到 60 秒會被發現。連得上卻一直沒有回應的伺服器，可能只是忙碌，要等多久由你決定。使用 JDBC 時，連線由 Java 驅動程式掌握：如果網路在一個請求的前 20 秒內就斷了，只有按停止才會結束。

## SQL Server、Oracle 與 SQLite

- SQLite 與 Cassandra 不能直接修改欄位的型別。在 SQL Server 的主控台裡，超過 15 位有效數字的小數會失去精確度；資料表檢視與匯出則完全精確。
- Oracle 以地區名稱儲存的時區會顯示為 UTC：時間點相同，但地區名稱會遺失。
- SQL Server 不會告知被停止的敘述是否剛好已經完成。所以停止會寫入的敘述後，會請你確認資料；交易還開著時，也可以直接回復。停止可能會自行提交的程序或區塊時，不論哪一種資料庫都會請你確認，而且這時回復不一定能全部收回。
- SQLite 在獨立的行程裡執行，停止查詢就會結束那個行程：檔案會立刻釋放，未完成的寫入與手動交易會復原。那一刻剛好完成的寫入會保留，所以請確認資料。如果 Orca 的執行環境不允許建立行程，會改用執行緒；這時停止的敘述會在背景執行完才釋放檔案（期間寫入可能會出現 `database is locked`），永遠不會結束的查詢則需要重新啟動外掛。

## MariaDB，以及透過 JDBC 的 PostgreSQL

- MariaDB：直接寫在欄位上的檢查條件（`b int check (b > 5)`）不會列在結構頁，也不會比較或複製到另一張資料表；伺服器提供的建表定義裡仍然有。10.5.10 以前的版本，和欄位同名的資料表層級檢查條件也是如此。
- PostgreSQL 透過 JDBC：驅動程式不會說明哪些資料表是別張表的分割區，或以 `INHERITS` 繼承自別張表。這些資料表一起匯出時（例如匯出整個 schema 的資料列），同一列可能在檔案裡出現不只一次。這種情況請用內建驅動程式。

## ClickHouse

帳號不能讀取 `system.data_skipping_indices` 時，看到的資料表不含跳數索引。[比較結構](moving-data.md#比較結構)時，兩邊的索引都不比較，視窗會說明。

如果 ClickHouse 的敘述自行設定 `http_write_exception_in_output_format=1`，執行期間的錯誤會出現在結果裡，而不會回報為錯誤。

## MongoDB 與 Redis

- 請在主控台修改 Redis 的值。MongoDB 的主控台接受常用的 shell 語法，但不會執行任意的 JavaScript。
- 如果兩份 MongoDB 文件的 `_id` 看起來相同但型別不同，表格會拒絕編輯，請使用主控台。

## Cassandra

- 在 Cassandra 與 Keyspaces 上篩選會加上 `ALLOW FILTERING`，資料量大時會很慢。它們沒有 OFFSET，所以後面的頁面都要從頭讀取。預設的一致性等級在 Cassandra 是 `LOCAL_ONE`，在 Keyspaces 是 `LOCAL_QUORUM`；可以在驅動程式選項用 `consistency=…`，或在主控台用 `CONSISTENCY …` 修改。停止查詢只是不再等待，伺服器會繼續執行到它自己的逾時時間；寫入無法停止。
- Cassandra 的 counter 欄位只能增加或減少。SQL 匯出、匯入與複製都是把值加上去，所以同一份資料寫入兩次就會變成兩倍。

## Amazon Keyspaces

資料庫類型選 **Amazon Keyspaces** 並輸入 AWS 區域，主機會自動填入，連接埠是 9142。連線一律加密並驗證憑證，不需要下載憑證檔。登入方式有三種：

- **IAM 存取金鑰**：輸入 access key ID 與 secret access key。使用暫時憑證時，在 **進階** 分頁的 **驅動程式選項** 填入 `sessionToken=…`；它會和密碼存在一起，不會存在純文字的設定裡。
- **這台電腦的 AWS 設定**：使用 `~/.aws` 裡的設定檔、SSO 或環境變數，也可以指定設定檔名稱。使用 SSO 時請先執行 `aws sso login`。
- **IAM 為 Keyspaces 產生的帳號密碼**。

使用 VPC 端點時請修改主機。從主機名稱看不出區域時，請在驅動程式選項加上 `region=…`。

測試過的項目：第一種與最後一種登入方式，對公開的 AWS 端點進行加密連線與交握（使用不存在的帳號，伺服器正確地拒絕）。其他項目都用依照 AWS 文件撰寫的替代伺服器測試，後端是真正的 Cassandra 3.11。

Amazon Keyspaces 會在背景建立、修改與刪除資料表，外掛會等到完成。它沒有 `TRUNCATE`、次要索引、檢視表、函式與 `COUNT`，也不能刪除欄位或修改欄位名稱。**計算總列數** 會讀取整張資料表，AWS 會依讀取量收費。

## Amazon DynamoDB

資料庫類型選 **Amazon DynamoDB** 並輸入 AWS 區域。登入方式和上面一樣，使用 IAM 存取金鑰或這台電腦的 AWS 設定。使用 DynamoDB Local 時，在 **進階** 分頁的 **驅動程式選項** 加上 `endpoint=http://localhost:8000`。

- 主控台使用 AWS PartiQL，不能建立、修改或刪除資料表，請改用 AWS 主控台或 CLI。
- list、map 與 set 會以 JSON 顯示與編輯。JSON 沒有的型別會帶有標記，編輯時請保留：`{"$set": [1, 2]}`、`{"$number": "12345678901234567890"}`、`{"$binary": "0x00ff"}`。在混合型別的欄位裡，`778` 是數字、`false` 是布林值；看起來像數字、布林值或 JSON 的文字會標示為 `{"$string": "778"}`。CSV 與 JSON 匯出使用相同的標記，匯入到混合型別的欄位時也用相同的方式讀取。只有一個鍵、而且鍵名是 `$string`、`$number`、`$binary` 或 `$set` 的 map 會被當成標記，請在主控台編輯。
- 欄位取自已讀取的資料列，因為 DynamoDB 只定義鍵與索引的欄位。
- **計算總列數**、沒有用到主鍵的篩選，以及匯出，都會讀取整張資料表，AWS 會依讀取量收費。
- PartiQL 無法直接寫入二進位值，所以含有二進位欄位的 SQL 匯出檔無法執行。編輯與複製資料表不受影響。
- 儲存為 NULL 的屬性與不存在的屬性，在表格裡看起來相同；匯出與複製都會略過。
