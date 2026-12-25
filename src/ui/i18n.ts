const locale = (() => {
  try {
    return (globalThis as any).orca?.locale || navigator.language
  } catch {
    return 'en'
  }
})()
const zh = /^zh/i.test(locale)
/** Both languages sit side by side at the place of use, so neither can go missing. */
/** What the worker says in English, for the rest of the interface to say in Chinese. Database messages stay as they are. */
const SAID: [RegExp, string][] = [
  [/This data source is read-only/, '這個資料來源是唯讀的'],
  [/The target data source is read-only/, '目標資料來源是唯讀的'],
  [/\nNothing was saved\./, '\n沒有任何變更被儲存。'],
  [/\nThe first (\d+) change\(s\) were saved\./, '\n前 $1 個變更已儲存。'],
  [/\n(\d+) rows before this were saved\./, '\n在此之前的 $1 列已儲存。'],
  [/^Cancelled$/, '已取消'],
  [/^The connection to the database was lost/, '資料庫連線中斷'],
  [/^This session was closed/, '這個連線已關閉'],
  [
    /^The query did not stop, so its connection was closed; an open transaction was not saved/,
    '查詢沒有停止，已關閉它的連線；未提交的交易沒有儲存'
  ],
  [/^To use an SSH tunnel, write the host and the port in the JDBC URL/, '要使用 SSH tunnel，請在 JDBC URL 寫明主機與連接埠'],
  [
    /^An SSH tunnel cannot be used with the option connectString; fill in host, port and service/,
    'SSH tunnel 不能搭配 connectString 選項，請改填主機、連接埠與 service'
  ],
  [/^Enter the SSH host and the SSH user/, '請填寫 SSH 主機與 SSH 使用者'],
  [/^SSH (\S+): All configured authentication methods failed/, 'SSH 主機 $1 拒絕登入，請檢查使用者、密碼或私鑰'],
  [/(\S+) was not found(?=[;)]|$)/g, '找不到 $1'],
  [/(\S+) needs a(nother)? passphrase/g, '$1 需要正確的私鑰密碼'],
  [/No key was found and no SSH agent is running/, '沒有找到私鑰，也沒有執行中的 SSH agent'],
  [/^SSH (\S+): no way to sign in\. /, 'SSH 主機 $1 沒有可用的登入方式：'],
  [/^SSH (\S+): ProxyCommand is not supported; use ProxyJump/, 'SSH 主機 $1 使用 ProxyCommand，目前不支援，請改用 ProxyJump'],
  [/^SSH (\S+): ProxyJump goes in a circle/, 'SSH 主機 $1 的 ProxyJump 互相循環'],
  [/^The target changed after the comparison.*/, '比較之後目標的資料又被改過，所以沒有套用任何變更，請重新比較'],
  [/^The SSH host cannot reach the database at (\S+): .*/, 'SSH 主機連不到資料庫 $1，請確認主機名稱與連接埠是從 SSH 主機看出去的位址'],
  [/^SSH (\S+) cannot reach (\S+): /, 'SSH 主機 $1 連不到 $2：'],
  [
    /^The SSH host key of (\S+) does not match ~\/\.ssh\/known_hosts \((\S+)\)\..*/,
    '$1 的 SSH 主機金鑰與 ~/.ssh/known_hosts 不符（現在是 $2）。若確定是正常變更，請用 ssh-keygen -R 移除舊紀錄。'
  ],
  [/^SSH (\S+): (?=.*(ENOTFOUND|ECONNREFUSED|EAI_AGAIN|Timed out))/, '連不到 SSH 主機 $1：'],
  [/^SSH: .*(passphrase|bad decrypt|integrity).*/i, '私鑰需要密碼，或密碼不正確'],
  [/^SSH key file: /, '讀不到 SSH 私鑰檔：'],
  [/^The template uses (.+), which is not a column/, '範本用到的「$1」不是欄位'],
  [/^Unknown filter (.+): use json, sql, csv or html/, '不支援的格式 $1，可用 json、sql、csv、html'],
  [/^The chosen key is not unique in the (target|source): (.+)/, '比對欄位的值重複，無法對應資料列：$2'],
  [/^These tables have no key; name the columns that identify a row/, '兩張資料表都沒有主鍵，請填寫能識別一列的比對欄位'],
  [/^Column (.+) is not in both tables/, '欄位 $1 並非兩邊都有'],
  [/^The target table is too large to compare at once; use a filter/, '資料表太大，無法一次比較，請加上 WHERE'],
  [/^More than 100,000 rows differ; use a filter, or copy the table/, '超過 10 萬列不同，請加上 WHERE，或改用複製資料表'],
  [/^(.+): data cannot be compared here/, '$1 不支援資料比較'],
  [/^(.+): users are not available here/, '$1 不支援使用者管理'],
  [/^No SSH agent is running/, '沒有執行中的 SSH agent'],
  [/^Enter the option (\S+) again in the data source settings/, '請到資料來源設定重新輸入選項 $1'],
  [
    /^Two documents show the _id (.+), with different types\. Use the console for these\./,
    '有兩份文件的 _id 都顯示為 $1，但型別不同，請改用主控台處理'
  ],
  [/^This change matched no document: /, '找不到要變更的文件：'],
  [/^(.+) cannot change a check in place/, '$1 不能就地修改檢查條件'],
  [
    /\nThe statements before changed settings of this session.*Disconnect before you go on\./,
    '\n前面的敘述改過連線設定（例如外鍵檢查、時區），中途停止所以還沒恢復。請先中斷連線再繼續。'
  ],
  [/Column (.+) \((\S+)\) cannot hold these characters: /, '欄位 $1 的定序是 $2，存不下這些字：'],
  [/The row was changed or deleted by someone else: /, '這一列已被其他人修改或刪除：'],
  [/This would change (\d+) rows: /, '這會影響 $1 列：'],
  [
    /^The connection was lost, and the open transaction with it\. Nothing in it was saved\./,
    '連線中斷，未提交的交易也已失效，其中的變更都沒有儲存。'
  ],
  [/^A statement in this transaction had failed, so the database rolled everything back/, '交易中有敘述失敗，資料庫已全部回復'],
  [/^This result is no longer in memory; run the query again/, '這個結果已不在記憶體中，請重新執行查詢'],
  [/^A filter cannot contain ;/, '篩選條件不能包含 ;'],
  [/^A filter cannot contain comments/, '篩選條件不能包含註解'],
  [/^Unclosed quote or comment in the filter/, '篩選條件的引號或註解沒有結尾'],
  [/^Unbalanced \) in the filter/, '篩選條件的括號不成對'],
  [/^The server did not answer in time$/, '伺服器接受了連線，但一直沒有回應'],
  [/^(.+) is not a consistency level; use one of (.+)$/, '沒有 $1 這種一致性等級，可用的有 $2'],
  [/^Cassandra cannot cancel a running statement$/, 'Cassandra 無法中止執行中的敘述'],
  [/^Amazon Keyspaces only accepts encrypted connections;.*/, 'Amazon Keyspaces 只接受加密連線，請在 SSL / SSH 分頁選擇一種'],
  [/^Enter the user name and password that IAM made for Amazon Keyspaces$/, '請填 IAM 為 Amazon Keyspaces 產生的使用者名稱與密碼'],
  [/^Enter the access key ID and the secret access key$/, '請填 Access key ID 與 Secret access key'],
  [/^The AWS region cannot be read from the host name;.*/, '從主機名稱看不出 AWS 區域，請在進階的驅動程式選項加上 region=…'],
  [/^Stopped waiting\. Amazon Keyspaces goes on with (.+) in the background\.$/, '已停止等待，Amazon Keyspaces 會在背景繼續處理 $1'],
  [/^Amazon Keyspaces is still working on (.+?)( \(\w+\))?\. Refresh later.*/, 'Amazon Keyspaces 還在處理 $1$2，請稍後重新整理'],
  [/^Amazon Keyspaces has no secondary indexes$/, 'Amazon Keyspaces 沒有次要索引'],
  [/^Amazon Keyspaces can add columns, but not drop or rename them$/, 'Amazon Keyspaces 只能新增欄位，不能刪除或改名'],
  [/^Amazon Keyspaces cannot empty a table;.*/, 'Amazon Keyspaces 不能清空資料表，請刪除後重建'],
  [/^The answer ended (in the middle of a row|early)$/, '伺服器的回應沒有傳完就中斷了'],
  [/^This server asks for a password and none is set$/, '這台伺服器需要密碼，但還沒有填'],
  [/^This Java can only run finished programs\..*/, '這個 Java 只有執行環境（JRE），請改裝 JDK 11 以上版本'],
  [
    /^File not found on (.+?): (.+?)\. Set the option create = true to make a new database\./,
    '$1 上找不到檔案：$2。檔案在這台電腦時，請在資料來源設定勾選「一律從這台電腦連線」；要在 $1 建立新資料庫，請在進階的驅動程式選項加上 create=true'
  ],
  [
    /^File not found: (.+?)\. Set the option create = true to make a new database\./,
    '找不到檔案：$1。若要建立新資料庫，請在進階的驅動程式選項加上 create=true'
  ],
  [
    /^(.+) has no Node\.js that could open databases there;.*/,
    '$1 上沒有可以用來開啟資料庫的 Node.js，請在那台主機安裝 Node.js 22.13 以上版本'
  ],
  [/^Orca does not say where the folder of this workspace is$/, 'Orca 沒有說這個工作區的資料夾在哪裡'],
  [/^Orca does not say which machine this workspace is on$/, 'Orca 沒有說這個工作區在哪一台主機'],
  [/^The file is there, but Orca has not loaded it yet;.*/, '檔案已經在那裡，但 Orca 還沒載入；如果中間的分頁顯示錯誤，請在那裡按「重試」'],
  [
    /^It was set that connections of this workspace go out from this computer,.*/,
    '這個工作區設定為從這台電腦連線，所以沒有通往那台主機的路'
  ],
  [/^(.+) has no workspace that Orca could open a terminal in/, '$1 上沒有可以讓 Orca 開終端機的工作區'],
  [/^The server of this connection was changed;.*/, '這個連線的伺服器已變更，請到資料來源設定重新輸入密碼'],
  [/^The SSH host of this connection was changed;.*/, '這個連線的 SSH 主機已變更，請到資料來源設定重新輸入 SSH 密碼'],
  [/The connection to the other machine was lost$/, '與另一台主機的連線中斷了'],
  [/The terminal on the other machine was closed$/, '另一台主機上的 Orca 終端機已關閉'],
  [/A part of what the other machine sent was lost$/, '另一台主機傳來的資料有遺漏，已中斷連線'],
  [/^Java was not found\..*/, '找不到 Java，請安裝 JDK 11 以上版本，或在資料來源中設定 java 的路徑'],
  [/^Download the driver files first/, '請先下載驅動程式'],
  [/^Choose a database file/, '請指定資料庫檔案'],
  [/^Put the password in the password field, not in the URL/, '請把密碼填在密碼欄位，不要放在網址裡'],
  [
    /^(.+?) refers to (\S+) and is not in this file, so its rows would be changed or left behind\./,
    '$1 參照 $2 但不在這份檔案裡，清空後它的資料會被連帶改動或失去對應。請改為匯出整個 schema，或連同它一起匯出。'
  ],
  [/^(.+) and (\S+) refer to each other\./, '$1 與 $2 互相參照，這種資料庫無法一次換掉兩邊的資料。'],
  [
    /^(.+) cannot switch off the trigger (\S+) on (\S+) for the time being\./,
    '$3 有觸發程序 $2，$1 無法暫時停用它，寫入的資料可能被改掉。'
  ],
  [/^The rule (\S+) on (\S+) would change what is written\./, '$2 有規則（RULE）$1，寫入的資料會被改掉。'],
  [/^(\S+) takes no values of its own \(GENERATED ALWAYS\)\./, '$1 是 GENERATED ALWAYS，不接受指定的值。'],
  [
    /^(.+): (?:row-level security (hides|may hide) rows from this account|the values of (.+) are masked for this account)\. The file would be incomplete; use an account that sees everything\./,
    '$1 有資料列安全政策或欄位遮罩，這個帳號看不到完整的資料，匯出的檔案會有缺漏。請改用看得到全部資料的帳號。'
  ],
  [/^(\S+) uses (\S+), which cannot take rows back when a later one fails\./, '$1 使用 $2 引擎，中途失敗時無法還原資料列。'],
  [/^(.+) cannot replace rows as one step\./, '$1 無法一次換掉整批資料。'],
  [/ ?Export the data without emptying the tables first\./, '可以改成不勾選「先清空既有資料列」。'],
  [/^(\S+) is a partition of (\S+) that this file cannot hold/, '$1 是 $2 的分割區，但在別的 schema，無法放進這份檔案'],
  [
    /^The SSH host key of (\S+) changed \((\S+), was (\S+)\)\..*/,
    '$1 的 SSH 主機金鑰已改變（現在是 $2，之前是 $3）。若確定是正常變更，請忘記舊金鑰後再試，或勾選「忽略主機金鑰檢查」。'
  ],
  [/^The SSH host key of (\S+) is revoked in .*/, '$1 的 SSH 主機金鑰在 ~/.ssh/known_hosts 裡標示為已撤銷，拒絕連線'],
  [/^This table has no key that names a single row/, '這張資料表沒有能識別單一資料列的鍵'],
  [/^This would run the statement for real; use Explain Plan/, '這會真的執行該敘述，請改用執行計畫'],
  [/^(.+) has no plan to show here/, '$1 不支援執行計畫'],
  [/^(.+): search is not available/, '$1 不支援全文搜尋'],
  [/^Commit or roll back( first| before.*)$/, '請先提交或回復目前的交易'],
  [/^(\w+) cannot cancel a running statement/, '$1 無法取消執行中的敘述'],
  [/^Already in (.+): (.+)\. Nothing was copied\./, '$1 裡已經有這些資料表：$2。沒有複製任何東西。'],
  [/\nThe (\d+) tables before it were copied and stay\./, '\n在它之前的 $1 張資料表已經複製完成，會保留。'],
  [/^Line (\d+): only psql knows (\S+)/, '第 $1 行：$2 是 psql 專用的指令'],
  [/^Line (\d+): COPY … FROM stdin works here without options only/, '第 $1 行：不支援帶選項的 COPY … FROM stdin'],
  [/^Line (\d+): the rows of COPY do not end/, '第 $1 行：COPY 的資料沒有結尾，檔案可能不完整'],
  [/^Line (\d+): /, '第 $1 行：'],
  [/^The folder with the connections is not there/, '找不到存放連線的資料夾，可能還沒掛載或還沒同步完'],
  [/^The folder does not answer/, '資料夾沒有回應'],
  [/^The folder cannot be read: /, '讀不到這個資料夾：'],
  [/^The folder cannot be made: /, '無法建立這個資料夾：'],
  [/^A newer version of the plugin keeps connections in this folder;.*/, '這個資料夾由較新版本的外掛使用，請先更新外掛'],
  [/^Enter the whole path of the folder.*/, '請輸入完整路徑，或以 ~/ 開頭'],
  [/^The file (\S+) in the folder with the connections cannot be read/, '讀不懂存放連線的資料夾裡的 $1，請先修好或移除它'],
  [/^iCloud has not downloaded it yet$/, 'iCloud 還沒下載這個檔案'],
  [/^Its id cannot name a file$/, '裡面的 id 不能當檔名'],
  [/database-tool\.json is damaged/, 'database-tool.json 已損毀'],
  [/There is no connection in it$/, '裡面沒有連線'],
  [/^This file is no longer there/, '這個檔案已經不在了'],
  [/^This computer does not have the password of this connection yet;.*/, '這台電腦還沒有這個連線的密碼，請到資料來源設定輸入一次'],
  [/^This workspace is on another machine; choose in the explorer.*/, '這個工作區在另一台主機，請先在總管選擇要經由哪台主機連線'],
  [/^The orca command gave no answer/, 'orca 指令沒有回應'],
  [/^Several machines are called (.+): (.+)$/, '有好幾台主機都叫 $1：$2'],
  [/^(.+) does not answer Orca$/, 'Orca 目前連不到 $1'],
  [/^SSH (\S+): Unable to exec$/, 'SSH 主機 $1 不能執行指令，無法確認是哪一台'],
  [/^SSH (\S+): no answer$/, 'SSH 主機 $1 沒有回應'],
  [/^SSH (\S+) leads to (.+), not to (.+)$/, 'SSH 主機 $1 連到的是 $2，不是 $3'],
  [/^The SSH host (.+) is no longer in ~\/\.ssh\/config/, 'SSH 主機 $1 已經不在 ~/.ssh/config 裡'],
  [
    /From another machine only one server can be reached with JDBC, and not (\S+)/,
    '從另一台主機連線時，JDBC 只能連到一台伺服器，不能再連到 $1'
  ],
  [
    /^Java (\d+) cannot keep a JDBC driver on the way over another machine\..*/,
    'Java $1 無法限制 JDBC 驅動程式只經過另一台主機。請在資料來源設定改用 Java 11 到 23，或勾選「一律從這台電腦連線」'
  ],
  [/^The way to this machine was changed meanwhile.*/, '連線途中改了主機設定，請再試一次'],
  [/^Orca does not say yet which machine.*/, 'Orca 還沒回報這個工作區在哪台主機，請稍後再試'],
  [/^On (.+), localhost is another server.*/, '在 $1 上，localhost 是另一台資料庫伺服器，請到資料來源設定輸入它的密碼'],
  [/\. To connect from this computer instead, set that in the data source settings/, '。也可以在資料來源設定勾選「一律從這台電腦連線」'],
  [/^This connection was changed on another computer;.*/, '這個連線在另一台電腦上改過了，請先結束這裡的交易'],
  [/^The file is not UTF-8 text/, '檔案不是 UTF-8 文字檔']
]
export const said = (m: string): string => (zh ? SAID.reduce((s, [a, b]) => s.replace(a, b), m) : m)
export const t = (chinese: string, english: string): string => (zh ? chinese : english)
/** `2,000 列`, `1 row`, `2,000 rows`. */
export const nRows = (n: number): string => `${n.toLocaleString()} ${t('列', n === 1 ? 'row' : 'rows')}`
