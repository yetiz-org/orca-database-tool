/**
 * What the worker says in English, to be said in the language of the interface: how it is known, in Chinese, and in the
 * English that the other languages are translated from. What a database says itself stays as it is.
 */
export const SAID: [said: RegExp, chinese: string, english: string][] = [
  [/This data source is read-only/, '這個資料來源是唯讀的', 'This data source is read-only'],
  [/The target data source is read-only/, '目標資料來源是唯讀的', 'The target data source is read-only'],
  [/\nNothing was saved\./, '\n沒有任何變更被儲存。', '\nNothing was saved.'],
  [
    /\nIt is not known whether this was saved\. Check the data before doing it again\./,
    '\n無法確定是否已經儲存，請先確認資料再重做。',
    '\nIt is not known whether this was saved. Check the data before doing it again.'
  ],
  [/\nThe first (\d+) change\(s\) were saved\./, '\n前 $1 個變更已儲存。', '\nThe first $1 changes were saved.'],
  [/\n(\d+) rows before this were saved\./, '\n在此之前的 $1 列已儲存。', '\n$1 rows before this were saved.'],
  [/The other computer cannot be reached any more/, '已經連不上對方的電腦', 'The other computer cannot be reached any more'],
  [/(?<=^(?:.{1,200}: )?)Cancelled(?=\n|$)/, '已取消', 'Cancelled'],
  [/\nThe (\d+) statements before this were run\./, '\n在此之前的 $1 個敘述已經執行。', '\nThe $1 statements before this were run.'],
  [/^The connection to the database was lost/, '資料庫連線中斷', 'The connection to the database was lost'],
  [/^This session was closed/, '這個連線已關閉', 'This session was closed'],
  [
    /^The query did not stop, so its connection was closed, and what was not committed is gone\. If it was saving something, check the data before doing it again\./,
    '查詢沒有停止，因此已關閉它的連線，未提交的變更也已失效。如果它正在儲存，請先確認資料再重做。',
    'The query did not stop, so its connection was closed, and what was not committed is gone. If it was saving something, check the data before doing it again.'
  ],
  [
    /^To use an SSH tunnel, write the host and the port in the JDBC URL/,
    '要使用 SSH tunnel，請在 JDBC URL 寫明主機與連接埠',
    'To use an SSH tunnel, write the host and the port in the JDBC URL'
  ],
  [
    /^An SSH tunnel cannot be used with the option connectString; fill in host, port and service/,
    'SSH tunnel 不能搭配 connectString 選項，請改填主機、連接埠與 service',
    'An SSH tunnel cannot be used with the option connectString; fill in host, port and service'
  ],
  [/^Enter the SSH host and the SSH user/, '請填寫 SSH 主機與 SSH 使用者', 'Enter the SSH host and the SSH user'],
  [
    /^SSH (\S+): All configured authentication methods failed/,
    'SSH 主機 $1 拒絕登入，請檢查使用者、密碼或私鑰',
    'SSH host $1 refused the sign-in. Check the user, the password or the private key'
  ],
  [/(\S+) was not found(?=[;)]|$)/g, '找不到 $1', '$1 was not found'],
  [/(\S+) needs a(nother)? passphrase/g, '$1 需要正確的私鑰密碼', '$1 needs the right passphrase'],
  [
    /No key was found and no SSH agent is running/,
    '沒有找到私鑰，也沒有執行中的 SSH agent',
    'No key was found and no SSH agent is running'
  ],
  [/^SSH (\S+): no way to sign in\. /, 'SSH 主機 $1 沒有可用的登入方式：', 'SSH host $1 has no way to sign in that can be used: '],
  [
    /^SSH (\S+): ProxyCommand is not supported; use ProxyJump/,
    'SSH 主機 $1 使用 ProxyCommand，目前不支援，請改用 ProxyJump',
    'SSH host $1 uses ProxyCommand, which is not supported; use ProxyJump'
  ],
  [/^SSH (\S+): ProxyJump goes in a circle/, 'SSH 主機 $1 的 ProxyJump 互相循環', 'The ProxyJump of SSH host $1 goes in a circle'],
  [
    /^The target changed after the comparison.*/,
    '比較之後目標的資料又被改過，所以沒有套用任何變更，請重新比較',
    'The data of the target was changed after the comparison, so nothing was applied. Compare again'
  ],
  [
    /^The SSH host cannot reach the database at (\S+): .*/,
    'SSH 主機連不到資料庫 $1，請確認主機名稱與連接埠是從 SSH 主機看出去的位址',
    'The SSH host cannot reach the database at $1. Check that the host name and the port are the address as seen from the SSH host'
  ],
  [/^SSH (\S+) cannot reach (\S+): /, 'SSH 主機 $1 連不到 $2：', 'SSH host $1 cannot reach $2: '],
  [
    /^The SSH host key of (\S+) does not match ~\/\.ssh\/known_hosts \((\S+)\)\..*/,
    '$1 的 SSH 主機金鑰與 ~/.ssh/known_hosts 不符（現在是 $2）。若確定是正常變更，請用 ssh-keygen -R 移除舊紀錄。',
    'The SSH host key of $1 does not match ~/.ssh/known_hosts (it is $2 now). If this change is expected, remove the old entry with ssh-keygen -R.'
  ],
  [/^SSH (\S+): (?=.*(ENOTFOUND|ECONNREFUSED|EAI_AGAIN|Timed out))/, '連不到 SSH 主機 $1：', 'SSH host $1 cannot be reached: '],
  [
    /^SSH: .*(passphrase|bad decrypt|integrity).*/i,
    '私鑰需要密碼，或密碼不正確',
    'The private key needs a passphrase, or the passphrase is wrong'
  ],
  [/^SSH key file: /, '讀不到 SSH 私鑰檔：', 'The SSH private key file cannot be read: '],
  [/^The template uses (.+), which is not a column/, '範本用到的「$1」不是欄位', 'The template uses “$1”, which is not a column'],
  [
    /^Unknown filter (.+): use json, sql, csv or html/,
    '不支援的格式 $1，可用 json、sql、csv、html',
    'Format $1 is not supported; use json, sql, csv or html'
  ],
  [
    /^The chosen key is not unique in the (target|source): (.+)/,
    '比對欄位的值重複，無法對應資料列：$2',
    'Values of the matching columns occur more than once, so rows cannot be matched: $2'
  ],
  [
    /^These tables have no key; name the columns that identify a row/,
    '兩張資料表都沒有主鍵，請填寫能識別一列的比對欄位',
    'Neither table has a primary key; enter the matching columns that identify a row'
  ],
  [/^Column (.+) is not in both tables/, '欄位 $1 並非兩邊都有', 'Column $1 is not in both tables'],
  [
    /^The target table is too large to compare at once; use a filter/,
    '資料表太大，無法一次比較，請加上 WHERE',
    'The table is too large to compare at once; add a WHERE'
  ],
  [
    /^More than 100,000 rows differ; use a filter, or copy the table/,
    '超過 10 萬列不同，請加上 WHERE，或改用複製資料表',
    'More than 100,000 rows differ; add a WHERE, or copy the table instead'
  ],
  [/^(.+): data cannot be compared here/, '$1 不支援資料比較', '$1 does not support comparing data'],
  [/^(.+): users are not available here/, '$1 不支援使用者管理', '$1 does not support managing users'],
  [/^No SSH agent is running/, '沒有執行中的 SSH agent', 'No SSH agent is running'],
  [
    /^Enter the option (\S+) again in the data source settings/,
    '請到資料來源設定重新輸入選項 $1',
    'Enter the option $1 again in the data source settings'
  ],
  [
    /^Two documents show the _id (.+), with different types\. Use the console for these\./,
    '有兩份文件的 _id 都顯示為 $1，但型別不同，請改用主控台處理',
    'Two documents show the _id $1 with different types; use the console for these'
  ],
  [/^This change matched no document: /, '找不到要變更的文件：', 'This change matched no document: '],
  [/^(.+) cannot change a check in place/, '$1 不能就地修改檢查條件', '$1 cannot change a check in place'],
  [
    /\nThe statements before changed settings of this session.*Disconnect before you go on\./,
    '\n前面的敘述改過連線設定（例如外鍵檢查、時區），中途停止所以還沒恢復。請先中斷連線再繼續。',
    '\nThe statements before changed settings of this connection (such as foreign key checks or the time zone), and stopping halfway left them so. Disconnect before you go on.'
  ],
  [
    /Column (.+) \((\S+)\) cannot hold these characters: /,
    '欄位 $1 的定序是 $2，存不下這些字：',
    'Column $1 has the collation $2, which cannot hold these characters: '
  ],
  [/The row was changed or deleted by someone else: /, '這一列已被其他人修改或刪除：', 'This row was changed or deleted by someone else: '],
  [/This would change (\d+) rows: /, '這會影響 $1 列：', 'This would change $1 rows: '],
  [
    /^The connection was lost, and what was not committed with it\. If a commit was running, check the data before doing it again\./,
    '連線中斷，未提交的變更也已失效。如果當時正在提交，請先確認資料再重做。',
    'The connection was lost, and what was not committed with it. If a commit was running, check the data before doing it again.'
  ],
  [
    /^A statement in this transaction had failed, so the database rolled everything back/,
    '交易中有敘述失敗，資料庫已全部回復',
    'A statement in this transaction had failed, so the database rolled everything back'
  ],
  [
    /^This result is no longer in memory; run the query again/,
    '這個結果已不在記憶體中，請重新執行查詢',
    'This result is no longer in memory; run the query again'
  ],
  [/^A filter cannot contain ;/, '篩選條件不能包含 ;', 'A filter cannot contain ;'],
  [/^A filter cannot contain comments/, '篩選條件不能包含註解', 'A filter cannot contain comments'],
  [/^Unclosed quote or comment in the filter/, '篩選條件的引號或註解沒有結尾', 'Unclosed quote or comment in the filter'],
  [/^Unbalanced \) in the filter/, '篩選條件的括號不成對', 'Unbalanced parentheses in the filter'],
  [
    /^The server closed the connection before the sign-in was over/,
    '伺服器在登入完成前就關閉了連線，請確認連接埠是否正確',
    'The server closed the connection before the sign-in was over. Check the port'
  ],
  [/^The server did not answer in time$/, '伺服器接受了連線，但一直沒有回應', 'The server accepted the connection but does not answer'],
  [
    /^(.+) is not a consistency level; use one of (.+)$/,
    '沒有 $1 這種一致性等級，可用的有 $2',
    'There is no consistency level $1; use one of $2'
  ],
  [/^Cassandra cannot cancel a running statement$/, 'Cassandra 無法中止執行中的敘述', 'Cassandra cannot cancel a running statement'],
  [
    /^Amazon Keyspaces only accepts encrypted connections;.*/,
    'Amazon Keyspaces 只接受加密連線，請在 SSL / SSH 分頁選擇一種',
    'Amazon Keyspaces only accepts encrypted connections; choose one on the tab SSL / SSH'
  ],
  [
    /^Enter the user name and password that IAM made for Amazon Keyspaces$/,
    '請填 IAM 為 Amazon Keyspaces 產生的使用者名稱與密碼',
    'Enter the user name and password that IAM made for Amazon Keyspaces'
  ],
  [
    /^Enter the access key ID and the secret access key$/,
    '請填 Access key ID 與 Secret access key',
    'Enter the access key ID and the secret access key'
  ],
  [
    /^The AWS region cannot be read from the host name;.*/,
    '從主機名稱看不出 AWS 區域，請在進階的驅動程式選項加上 region=…',
    'The AWS region cannot be read from the host name; add region=… to the driver options under Advanced'
  ],
  [
    /^Stopped waiting\. Amazon Keyspaces goes on with (.+) in the background\.$/,
    '已停止等待，Amazon Keyspaces 會在背景繼續處理 $1',
    'Stopped waiting; Amazon Keyspaces goes on with $1 in the background'
  ],
  [
    /^Amazon Keyspaces is still working on (.+?)( \(\w+\))?\. Refresh later.*/,
    'Amazon Keyspaces 還在處理 $1$2，請稍後重新整理',
    'Amazon Keyspaces is still working on $1$2; refresh later'
  ],
  [/^Amazon Keyspaces has no secondary indexes$/, 'Amazon Keyspaces 沒有次要索引', 'Amazon Keyspaces has no secondary indexes'],
  [
    /^Amazon Keyspaces can add columns, but not drop or rename them$/,
    'Amazon Keyspaces 只能新增欄位，不能刪除或改名',
    'Amazon Keyspaces can add columns, but not drop or rename them'
  ],
  [
    /^Amazon Keyspaces cannot empty a table;.*/,
    'Amazon Keyspaces 不能清空資料表，請刪除後重建',
    'Amazon Keyspaces cannot empty a table; drop it and create it again'
  ],
  [
    /^The answer ended (in the middle of a row|early)$/,
    '伺服器的回應沒有傳完就中斷了',
    'The answer of the server ended before it was complete'
  ],
  [/^This server asks for a password and none is set$/, '這台伺服器需要密碼，但還沒有填', 'This server needs a password, and none is set'],
  [
    /^This Java can only run finished programs\..*/,
    '這個 Java 只有執行環境（JRE），請改裝 JDK 11 以上版本',
    'This Java can only run programs (JRE); install JDK 11 or later'
  ],
  [
    /^File not found on (.+?): (.+?)\. Set the option create = true to make a new database\./,
    '$1 上找不到檔案：$2。檔案在這台電腦時，請在資料來源設定勾選「一律從這台電腦連線」；要在 $1 建立新資料庫，請在進階的驅動程式選項加上 create=true',
    'File not found on $1: $2. If the file is on this computer, select “Always connect from this computer” in the data source settings. To make a new database on $1, add create=true to the driver options under Advanced'
  ],
  [
    /^File not found: (.+?)\. Set the option create = true to make a new database\./,
    '找不到檔案：$1。若要建立新資料庫，請在進階的驅動程式選項加上 create=true',
    'File not found: $1. To make a new database, add create=true to the driver options under Advanced'
  ],
  [
    /^(.+) has no Node\.js that could open databases there;.*/,
    '$1 上沒有可以用來開啟資料庫的 Node.js，請在那台主機安裝 Node.js 22.13 以上版本',
    '$1 has no Node.js that could open databases; install Node.js 22.13 or later on that machine'
  ],
  [
    /^Orca does not say where the folder of this workspace is$/,
    'Orca 沒有說這個工作區的資料夾在哪裡',
    'Orca does not say where the folder of this workspace is'
  ],
  [
    /^Orca does not say which machine this workspace is on$/,
    'Orca 沒有說這個工作區在哪一台主機',
    'Orca does not say which machine this workspace is on'
  ],
  [
    /^The file is there, but Orca has not loaded it yet;.*/,
    '檔案已經在那裡，但 Orca 還沒載入；如果中間的分頁顯示錯誤，請在那裡按「重試」',
    'The file is there, but Orca has not loaded it yet; if the tab in the main area shows an error, press Retry there'
  ],
  [
    /^It was set that connections of this workspace go out from this computer,.*/,
    '這個工作區設定為從這台電腦連線，所以沒有通往那台主機的路',
    'This workspace is set to connect from this computer, so there is no way to that machine'
  ],
  [
    /^(.+) has no workspace that Orca could open a terminal in/,
    '$1 上沒有可以讓 Orca 開終端機的工作區',
    '$1 has no workspace that Orca could open a terminal in'
  ],
  [
    /^The server of this connection was changed;.*/,
    '這個連線的伺服器已變更，請到資料來源設定重新輸入密碼',
    'The server of this connection was changed; enter the password again in the data source settings'
  ],
  [
    /^The SSH host of this connection was changed;.*/,
    '這個連線的 SSH 主機已變更，請到資料來源設定重新輸入 SSH 密碼',
    'The SSH host of this connection was changed; enter the SSH password again in the data source settings'
  ],
  [/The connection to the other machine was lost$/, '與另一台主機的連線中斷了', 'The connection to the other machine was lost'],
  [
    /The terminal on the other machine was closed$/,
    '另一台主機上的 Orca 終端機已關閉',
    'The Orca terminal on the other machine was closed'
  ],
  [
    /A part of what the other machine sent was lost$/,
    '另一台主機傳來的資料有遺漏，已中斷連線',
    'A part of what the other machine sent was lost, so the connection was closed'
  ],
  [
    /^Java was not found\..*/,
    '找不到 Java，請安裝 JDK 11 以上版本，或在資料來源中設定 java 的路徑',
    'Java was not found; install JDK 11 or later, or set the path of java in the data source'
  ],
  [/^Download the driver files first/, '請先下載驅動程式', 'Download the driver files first'],
  [/^Choose a database file/, '請指定資料庫檔案', 'Choose a database file'],
  [
    /^Put the password in the password field, not in the URL/,
    '請把密碼填在密碼欄位，不要放在網址裡',
    'Put the password in the password field, not in the URL'
  ],
  [
    /^(.+?) refers to (\S+) and is not in this file, so its rows would be changed or left behind\./,
    '$1 參照 $2 但不在這份檔案裡，清空後它的資料會被連帶改動或失去對應。請改為匯出整個 schema，或連同它一起匯出。',
    '$1 refers to $2 but is not in this file, so its rows would be changed or left behind when the table is emptied. Export the whole schema, or export both together.'
  ],
  [
    /^(.+) and (\S+) refer to each other\./,
    '$1 與 $2 互相參照，這種資料庫無法一次換掉兩邊的資料。',
    '$1 and $2 refer to each other, and this database cannot replace the data of both at once.'
  ],
  [
    /^(.+) cannot switch off the trigger (\S+) on (\S+) for the time being\./,
    '$3 有觸發程序 $2，$1 無法暫時停用它，寫入的資料可能被改掉。',
    '$3 has the trigger $2, which $1 cannot switch off for the time being, so it may change what is written.'
  ],
  [
    /^The rule (\S+) on (\S+) would change what is written\./,
    '$2 有規則（RULE）$1，寫入的資料會被改掉。',
    '$2 has the rule $1, which would change what is written.'
  ],
  [
    /^(\S+) takes no values of its own \(GENERATED ALWAYS\)\./,
    '$1 是 GENERATED ALWAYS，不接受指定的值。',
    '$1 is GENERATED ALWAYS and takes no values of its own.'
  ],
  [
    /^(.+): (?:row-level security (hides|may hide) rows from this account|the values of (.+) are masked for this account)\. The file would be incomplete; use an account that sees everything\./,
    '$1 有資料列安全政策或欄位遮罩，這個帳號看不到完整的資料，匯出的檔案會有缺漏。請改用看得到全部資料的帳號。',
    '$1 has row-level security or masked columns, so this account does not see all of its data and the file would be incomplete. Use an account that sees everything.'
  ],
  [
    /^(\S+) uses (\S+), which cannot take rows back when a later one fails\./,
    '$1 使用 $2 引擎，中途失敗時無法還原資料列。',
    '$1 uses the engine $2, which cannot take rows back when a later one fails.'
  ],
  [/^(.+) cannot replace rows as one step\./, '$1 無法一次換掉整批資料。', '$1 cannot replace all rows in one step.'],
  [
    / ?Export the data without emptying the tables first\./,
    '可以改成不勾選「先清空既有資料列」。',
    'You can clear “Empty the tables first” instead.'
  ],
  [
    /^(\S+) is a partition of (\S+) that this file cannot hold/,
    '$1 是 $2 的分割區，但在別的 schema，無法放進這份檔案',
    '$1 is a partition of $2 in another schema, so this file cannot hold it'
  ],
  [
    /^The SSH host key of (\S+) changed \((\S+), was (\S+)\)\..*/,
    '$1 的 SSH 主機金鑰已改變（現在是 $2，之前是 $3）。若確定是正常變更，請忘記舊金鑰後再試，或勾選「忽略主機金鑰檢查」。',
    'The SSH host key of $1 changed (it is $2 now and was $3). If this change is expected, forget the old key and try again, or select “Ignore host key checking”.'
  ],
  [
    /^The SSH host key of (\S+) is revoked in .*/,
    '$1 的 SSH 主機金鑰在 ~/.ssh/known_hosts 裡標示為已撤銷，拒絕連線',
    'The SSH host key of $1 is marked as revoked in ~/.ssh/known_hosts, so the connection was refused'
  ],
  [/^This table has no key that names a single row/, '這張資料表沒有能識別單一資料列的鍵', 'This table has no key that names a single row'],
  [
    /^This would run the statement for real; use Explain Plan/,
    '這會真的執行該敘述，請改用執行計畫',
    'This would run the statement for real; use the execution plan'
  ],
  [/^(.+) has no plan to show here/, '$1 不支援執行計畫', '$1 does not support execution plans'],
  [/^(.+): search is not available/, '$1 不支援全文搜尋', '$1 does not support full-text search'],
  [/^Commit or roll back( first| before.*)$/, '請先提交或回復目前的交易', 'Commit or roll back the open transaction first'],
  [/^(\w+) cannot cancel a running statement/, '$1 無法取消執行中的敘述', '$1 cannot cancel a running statement'],
  [
    /^Already in (.+): (.+)\. Nothing was copied\./,
    '$1 裡已經有這些資料表：$2。沒有複製任何東西。',
    'Already in $1: $2. Nothing was copied.'
  ],
  [
    /\nThe (\d+) tables before it were copied and stay\./,
    '\n在它之前的 $1 張資料表已經複製完成，會保留。',
    '\nThe $1 tables before it were copied and stay.'
  ],
  [/^Line (\d+): only psql knows (\S+)/, '第 $1 行：$2 是 psql 專用的指令', 'Line $1: $2 is a command of psql only'],
  [
    /^Line (\d+): COPY … FROM stdin works here without options only/,
    '第 $1 行：不支援帶選項的 COPY … FROM stdin',
    'Line $1: COPY … FROM stdin with options is not supported'
  ],
  [
    /^Line (\d+): the rows of COPY do not end/,
    '第 $1 行：COPY 的資料沒有結尾，檔案可能不完整',
    'Line $1: the rows of COPY do not end; the file may be incomplete'
  ],
  [/^Line (\d+): /, '第 $1 行：', 'Line $1: '],
  [
    /^The folder with the connections is not there/,
    '找不到存放連線的資料夾，可能還沒掛載或還沒同步完',
    'The folder with the connections is not there; it may not be mounted or synced yet'
  ],
  [/^The folder does not answer/, '資料夾沒有回應', 'The folder does not answer'],
  [/^The folder cannot be read: /, '讀不到這個資料夾：', 'The folder cannot be read: '],
  [/^The folder cannot be made: /, '無法建立這個資料夾：', 'The folder cannot be made: '],
  [
    /^A newer version of the plugin keeps connections in this folder;.*/,
    '這個資料夾由較新版本的外掛使用，請先更新外掛',
    'A newer version of the plugin uses this folder; update the plugin first'
  ],
  [/^Enter the whole path of the folder.*/, '請輸入完整路徑，或以 ~/ 開頭', 'Enter the whole path, or start with ~/'],
  [
    /^The file (\S+) in the folder with the connections cannot be read/,
    '讀不懂存放連線的資料夾裡的 $1，請先修好或移除它',
    '$1 in the folder with the connections cannot be read; repair or remove it first'
  ],
  [/^iCloud has not downloaded it yet$/, 'iCloud 還沒下載這個檔案', 'iCloud has not downloaded it yet'],
  [/^Its id cannot name a file$/, '裡面的 id 不能當檔名', 'The id in it cannot be a file name'],
  [/database-tool\.json is damaged/, 'database-tool.json 已損毀', 'database-tool.json is damaged'],
  [/There is no connection in it$/, '裡面沒有連線', 'There is no connection in it'],
  [/^This file is no longer there/, '這個檔案已經不在了', 'This file is no longer there'],
  [
    /^This computer does not have the password of this connection yet;.*/,
    '這台電腦還沒有這個連線的密碼，請到資料來源設定輸入一次',
    'This computer does not have the password of this connection yet; enter it once in the data source settings'
  ],
  [
    /^This workspace is on another machine; choose in the explorer.*/,
    '這個工作區在另一台主機，請先在總管選擇要經由哪台主機連線',
    'This workspace is on another machine; first choose in the explorer which machine to connect through'
  ],
  [/^The orca command gave no answer/, 'orca 指令沒有回應', 'The orca command gave no answer'],
  [/^Several machines are called (.+): (.+)$/, '有好幾台主機都叫 $1：$2', 'Several machines are called $1: $2'],
  [/^(.+) does not answer Orca$/, 'Orca 目前連不到 $1', 'Orca cannot reach $1 now'],
  [
    /^SSH (\S+): Unable to exec$/,
    'SSH 主機 $1 不能執行指令，無法確認是哪一台',
    'SSH host $1 cannot run commands, so it is not certain which machine it is'
  ],
  [/^SSH (\S+): no answer$/, 'SSH 主機 $1 沒有回應', 'SSH host $1 does not answer'],
  [/^SSH (\S+) leads to (.+), not to (.+)$/, 'SSH 主機 $1 連到的是 $2，不是 $3', 'SSH host $1 leads to $2, not to $3'],
  [
    /^The SSH host (.+) is no longer in ~\/\.ssh\/config/,
    'SSH 主機 $1 已經不在 ~/.ssh/config 裡',
    'The SSH host $1 is no longer in ~/.ssh/config'
  ],
  [
    /From another machine only one server can be reached with JDBC, and not (\S+)/,
    '從另一台主機連線時，JDBC 只能連到一台伺服器，不能再連到 $1',
    'From another machine, JDBC can only reach one server, and not $1 as well'
  ],
  [
    /^Java (\d+) cannot keep a JDBC driver on the way over another machine\..*/,
    'Java $1 無法限制 JDBC 驅動程式只經過另一台主機。請在資料來源設定改用 Java 11 到 23，或勾選「一律從這台電腦連線」',
    'Java $1 cannot keep a JDBC driver on the way over another machine. Use Java 11 to 23 in the data source settings, or select “Always connect from this computer”'
  ],
  [
    /^The way to this machine was changed meanwhile.*/,
    '連線途中改了主機設定，請再試一次',
    'The machine settings were changed while connecting; try again'
  ],
  [
    /^Orca does not say yet which machine.*/,
    'Orca 還沒回報這個工作區在哪台主機，請稍後再試',
    'Orca has not told yet which machine this workspace is on; try again later'
  ],
  [
    /^On (.+), localhost is another server.*/,
    '在 $1 上，localhost 是另一台資料庫伺服器，請到資料來源設定輸入它的密碼',
    'On $1, localhost is another database server; enter its password in the data source settings'
  ],
  [
    /\. To connect from this computer instead, set that in the data source settings/,
    '。也可以在資料來源設定勾選「一律從這台電腦連線」',
    '. You can also select “Always connect from this computer” in the data source settings'
  ],
  [
    /^This connection was changed on another computer;.*/,
    '這個連線在另一台電腦上改過了，請先結束這裡的交易',
    'This connection was changed on another computer; end the transaction here first'
  ],
  [/^The file is not UTF-8 text/, '檔案不是 UTF-8 文字檔', 'The file is not UTF-8 text'],
  [/^Oracle passwords cannot contain "/, 'Oracle 的密碼不能包含 "', 'Oracle passwords cannot contain "'],
  [/^Not available for this database$/, '這種資料庫不支援', 'Not available for this database'],
  [/^Oracle names cannot contain "/, 'Oracle 的名稱不能包含 "', 'Oracle names cannot contain "'],
  [
    /^This format holds all rows in memory and takes at most 200,000/,
    '這種格式會把所有資料列放在記憶體裡，最多 200,000 列',
    'This format holds all rows in memory and takes at most 200,000'
  ],
  [/^UPDATE statements need a primary key/, 'UPDATE 敘述需要主鍵', 'UPDATE statements need a primary key'],
  [/^Unclosed quote in row (.+)/, '第 $1 列的引號沒有結尾', 'Unclosed quote in row $1'],
  [/^Expected a JSON array of objects/, '內容必須是由物件組成的 JSON 陣列', 'Expected a JSON array of objects'],
  [/^Enter at least one value for the new row/, '新的資料列至少要填一個值', 'Enter at least one value for the new row'],
  [
    /^SQLite cannot drop or change a foreign key in place; recreate the table/,
    'SQLite 不能就地刪除或修改外鍵，請重建資料表',
    'SQLite cannot drop or change a foreign key in place; recreate the table'
  ],
  [
    /^SQLite cannot change a UNIQUE constraint in place; recreate the table/,
    'SQLite 不能就地修改 UNIQUE 條件約束，請重建資料表',
    'SQLite cannot change a UNIQUE constraint in place; recreate the table'
  ],
  [
    /^SQLite cannot add a foreign key to an existing table; recreate the table/,
    'SQLite 不能在現有的資料表加上外鍵，請重建資料表',
    'SQLite cannot add a foreign key to an existing table; recreate the table'
  ],
  [/^(.+?) cannot change a primary key in place/, '$1 不能就地修改主鍵', '$1 cannot change a primary key in place'],
  [
    /^(.+?) cannot change a column's type, default or NOT NULL in place/,
    '$1 不能就地修改欄位的型別、預設值或 NOT NULL',
    "$1 cannot change a column's type, default or NOT NULL in place"
  ],
  [
    /^Column comments on SQL Server are extended properties and are not supported here/,
    'SQL Server 的欄位註解是擴充屬性，這裡不支援',
    'Column comments on SQL Server are extended properties and are not supported here'
  ],
  [
    /^Adding or removing identity on an existing column is not supported/,
    '不支援在現有欄位加上或移除自動編號',
    'Adding or removing identity on an existing column is not supported'
  ],
  [/^(.+?): column comments are not supported here/, '$1 不支援欄位註解', '$1: column comments are not supported here'],
  [/^(.+?): table comments are not supported here/, '$1 不支援資料表註解', '$1: table comments are not supported here'],
  [/^Rename this object by editing its DDL/, '請修改這個物件的 DDL 來重新命名', 'Rename this object by editing its DDL'],
  [/^SQLite can rename tables only/, 'SQLite 只能重新命名資料表', 'SQLite can rename tables only'],
  [/^Cassandra cannot rename tables/, 'Cassandra 不能重新命名資料表', 'Cassandra cannot rename tables'],
  [/^This check has no name to drop it by: (.+)/, '這個檢查條件沒有名稱，無法刪除：$1', 'This check has no name to drop it by: $1'],
  [
    /^Binary values are written as 0x and hexadecimal digits: (.+)/,
    '二進位值要寫成 0x 加上十六進位數字：$1',
    'Binary values are written as 0x and hexadecimal digits: $1'
  ],
  [/^DynamoDB has no empty sets/, 'DynamoDB 不能有空的集合', 'DynamoDB has no empty sets'],
  [/^Maven Central answered (.+?) for (.+)/, 'Maven Central 對 $2 回應 $1', 'Maven Central answered $1 for $2'],
  [
    /^The downloaded file does not match its checksum: (.+)/,
    '下載的檔案與檢查碼不符：$1',
    'The downloaded file does not match its checksum: $1'
  ],
  [/^Enter a JDBC URL/, '請填寫 JDBC URL', 'Enter a JDBC URL'],
  [/^Driver file not found: (.+)/, '找不到驅動程式檔案：$1', 'Driver file not found: $1'],
  [
    /^Add the path of the JDBC driver file \(\.jar\)/,
    '請填寫 JDBC 驅動程式檔（.jar）的路徑',
    'Add the path of the JDBC driver file (.jar)'
  ],
  [
    /^COPY with STDIN or STDOUT is not available here; use Import or Export/,
    '這裡不支援使用 STDIN 或 STDOUT 的 COPY，請改用匯入或匯出',
    'COPY with STDIN or STDOUT is not available here; use Import or Export'
  ],
  [/^This key no longer exists/, '這個鍵已經不存在', 'This key no longer exists'],
  [
    /^Keys of type (.+?) are not shown; use the console/,
    '不會顯示 $1 型別的鍵，請使用主控台',
    'Keys of type $1 are not shown; use the console'
  ],
  [/^This Orca runtime has no SQLite engine/, '這個 Orca 執行環境沒有 SQLite 引擎', 'This Orca runtime has no SQLite engine'],
  [/^There is no table to write/, '沒有可以寫入的資料表', 'There is no table to write'],
  [/^SQLite could not be started there/, '無法在那台主機上啟動 SQLite', 'SQLite could not be started there'],
  [/^The other machine closed the connection/, '另一台主機關閉了連線', 'The other machine closed the connection'],
  [/^(.+?) is not a folder/, '$1 不是資料夾', '$1 is not a folder'],
  [/^Connection to (.+?) timed out/, '連線到 $1 逾時', 'Connection to $1 timed out'],
  [/^This data source no longer exists/, '這個資料來源已經不存在', 'This data source no longer exists'],
  [/^A transaction is still open$/, '還有未結束的交易', 'A transaction is still open'],
  [
    /^This job is unknown; the database worker may have restarted/,
    '找不到這項工作，資料庫程序可能已重新啟動',
    'This job is unknown; the database worker may have restarted'
  ],
  [/^The values of this column cannot be counted/, '無法統計這個欄位的值', 'The values of this column cannot be counted'],
  [/^This import has ended/, '這次匯入已經結束', 'This import has ended'],
  [/^(.+?) cannot make a schema from a name alone/, '$1 只有名稱無法建立 schema', '$1 cannot make a schema from a name alone'],
  [/^Enter a name$/, '請填寫名稱', 'Enter a name'],
  [
    /^This comparison is no longer in memory; run it again/,
    '這次比較的結果已不在記憶體中，請重新比較',
    'This comparison is no longer in memory; run it again'
  ],
  [/\nWhat was copied before this stays\./, '\n在這之前已複製的內容會保留。', '\nWhat was copied before this stays.'],
  [/^Startup SQL: /, '連上後先執行的 SQL：', 'Startup SQL: '],
  [/^This export has expired; run it again/, '這次匯出已過期，請重新匯出', 'This export has expired; run it again'],
  [/^No free file name in Downloads/, '下載資料夾裡沒有可用的檔名', 'No free file name in Downloads'],
  [/^Export one result at a time/, '一次只能匯出一個結果', 'Export one result at a time'],
  [/^SSH (.+?): the server closed the connection/, 'SSH 主機 $1 關閉了連線', 'SSH $1: the server closed the connection'],
  [
    /^An Excel sheet holds at most (.+?) rows; export as CSV instead/,
    'Excel 工作表最多 $1 列，請改匯出成 CSV',
    'An Excel sheet holds at most $1 rows; export as CSV instead'
  ],
  [
    /^The file ends in the middle of a transaction, so nothing after its BEGIN was kept/,
    '檔案在交易中途結束，所以 BEGIN 之後的內容都沒有保留',
    'The file ends in the middle of a transaction, so nothing after its BEGIN was kept'
  ],
  [/^(.+?) has a name that no file can have/, '$1 的名稱不能當檔名', '$1 has a name that no file can have'],
  [/^Too much data in one request/, '一次傳送的資料太多', 'Too much data in one request'],
  [
    /^Emptying the tables first goes with their rows only, not with their structure/,
    '先清空資料表只能搭配匯出資料列，不能搭配結構',
    'Emptying the tables first goes with their rows only, not with their structure'
  ],
  [/^Explain needs a find\(\) or aggregate\(\)/, '執行計畫需要 find() 或 aggregate()', 'Explain needs a find() or aggregate()'],
  [/^Row (\d+): /, '第 $1 列：', 'Row $1: '],
  [/^Rows (\d+)–(\d+): /, '第 $1–$2 列：', 'Rows $1–$2: '],
  [/^Open a workspace first/, '請先開啟一個工作區', 'Open a workspace first']
]
