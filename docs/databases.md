# Databases

**English** · [繁體中文](zh-TW/databases.md)

What was tested with each database, and what is special about it.

## What was tested

| Database | What was tested |
|---|---|
| PostgreSQL 17, MySQL 8.4, MariaDB 10.11, SQL Server 2022, Oracle 23, SQLite, CockroachDB 24.3 | Everything: structure, table editing, transactions, cancel, import and export, compare structure, read-only |
| ClickHouse 24.8, H2 (JDBC; needs JDK 11 or later, a JRE is not enough) | Most features, except what the database itself lacks |
| MySQL and MariaDB through their own JDBC drivers (custom JDBC) | As with the built-in driver |
| SQL Server, Oracle and PostgreSQL through their own JDBC drivers (custom JDBC) | Console with blocks and batches, SQL files, transactions, stop, filters, table editing, structure changes, copies, SQL dump of tables. Of the structure you see what the driver tells: no checks, triggers or source of views. The built-in driver knows more |
| Apache Cassandra 3.11, 4.1, 5.0 | Most features: structure (with user-defined types, views and functions), editing of all types, import and export, SQL dump, roles and permissions, read-only. No full-text search or data comparison |
| Amazon Keyspaces (for Apache Cassandra) | As above, except what the service lacks. **Not tested on real AWS tables** |
| MongoDB 7 | Console, table editing, import and export, search, read-only |
| Amazon DynamoDB | PartiQL console, table editing (with lists, maps and sets), import and export, copy table, row count, read-only. **Tested with DynamoDB Local, not on real AWS tables** |
| Redis 7, Couchbase 7.6 | Basics: connect, browse, query and edit (no table editing for Redis) |
| Redshift, Greenplum, Azure SQL | Use the same protocols; not tested |
| HSQLDB, Derby, Db2, Snowflake, Vertica, Exasol, Sybase, custom JDBC | Through JDBC; not tested |
| Hive, BigQuery | No preset; custom JDBC may work |

Except for Amazon Keyspaces and DynamoDB, these were tested with real databases and the real plugin files; the interface ran in Chromium on a test host that imitates Orca's contract.

The plugin was also used in the **Orca desktop app 1.4.319 for Linux**: sidebar, workbench, `.sql` view, status bar and commands, live theme switching, an SSH tunnel with a `~/.ssh/config` host and an ed25519 key, editing and submitting data, file dialogs for import and export, the clipboard, passwords kept in the system key store after a restart, the connection list following the project, copying a connection URL, and a project that is also on paired Orca servers and on a host added over SSH, going out from there over SSH, or without SSH over a terminal of Orca, without choosing anything. Every database above with a built-in driver (except Redshift, Greenplum and Keyspaces) and JDBC (H2) connected from there too. **macOS, Windows and older Orca versions have not been tested.**

## Without a transaction or a key

- ClickHouse tables only accept new rows, as do tables without a primary key or a non-null unique index (SQLite uses the rowid).
- MongoDB, Cassandra, Keyspaces, ClickHouse, DynamoDB and Couchbase are used without transactions: if a batch fails partway, the earlier changes stay, and the message says so.

## When the line breaks

- If the answer to a save is lost, nobody knows whether it was done. The message then asks you to check the data before you do it again; only what the database itself refused is called not saved.
- While something is being saved for longer than a moment, a notice shows **Stop**. If the server does not react to it, or a commit is on its way, **Disconnect** ends the connection.
- A server that can no longer be reached is noticed after about 20 to 60 seconds. One that is there and stays silent may only be busy, so you decide how long to wait. With JDBC the Java driver has the line: if the network was gone before the first 20 seconds of a request were over, only stopping ends it.

## SQL Server, Oracle and SQLite

- SQLite and Cassandra cannot change a column's type in place. In the SQL Server console, decimals with more than 15 significant digits lose precision; the table view and exports are exact.
- Oracle time zones stored as region names are shown in UTC: the instant is the same, but the region name is lost.
- SQL Server does not tell whether a statement that was stopped had just finished. You are therefore asked to check the data after stopping one that writes; in an open transaction you can also roll back. After stopping a procedure or a block that may commit on its way you are asked on every database, and there a rollback need not take everything back.
- SQLite runs in its own process, and stopping a query ends that process: the file is released at once, and unfinished writes and manual transactions are rolled back. A write that was just done at that moment stays, so check the data. If Orca's runtime does not allow another process, a thread is used instead. A stopped statement then finishes in the background before the file is released (writes may get `database is locked` meanwhile), and a query that never ends needs a restart of the plugin.

## MariaDB, and PostgreSQL over JDBC

- MariaDB: a check that is written on a column itself (`b int check (b > 5)`) is not listed in the structure, nor compared, nor copied to another table. The definition of the table, as the server gives it, has it. Before 10.5.10 this also holds for a check of the table that has the name of a column.
- PostgreSQL over JDBC: the driver does not tell which tables are partitions of others, or inherit from them (`INHERITS`). When such tables are exported together, as with the rows of a whole schema, their rows can be in the file more than once. Use the built-in driver for those.

## ClickHouse

An account that may not read `system.data_skipping_indices` sees tables without their skipping indexes. When [structures are compared](moving-data.md#compare-structure), their indexes are then left out on both sides, and the window says so.

If a ClickHouse statement sets `http_write_exception_in_output_format=1` itself, an error during execution ends up in the result instead of being reported.

## MongoDB and Redis

- Change Redis values in the console. The MongoDB console accepts common shell syntax but does not run arbitrary JavaScript.
- If two MongoDB documents have an `_id` that looks the same but differs in type, the table refuses to edit them; use the console.

## Cassandra

- Filters on Cassandra and Keyspaces add `ALLOW FILTERING`, which is slow on large tables. They have no OFFSET, so later pages read from the start. The default consistency level is `LOCAL_ONE` for Cassandra and `LOCAL_QUORUM` for Keyspaces; change it with `consistency=…` in the driver options or `CONSISTENCY …` in the console. Stopping a query only stops waiting for it, and the server carries on until its own timeout; writes cannot be stopped.
- Cassandra counter columns can only go up or down by an amount. SQL exports, imports and copies all add the value, so writing the same data twice doubles it.

## Amazon Keyspaces

Choose **Amazon Keyspaces** as the database type and enter the AWS region; the host is filled in. The port is 9142. Connections are always encrypted and the certificate is verified, with no certificate file to download. There are three ways to sign in:

- **IAM access key**: enter the access key ID and the secret access key. For temporary credentials, put the session token in **Driver options** on the **Advanced** tab as `sessionToken=…`; it is stored with the password, not in the plain settings.
- **AWS settings of this computer**: uses the profiles in `~/.aws`, SSO or environment variables; you can name a profile. For SSO, run `aws sso login` first.
- **User name and password made by IAM for Keyspaces**.

For a VPC endpoint, change the host. If the region cannot be read from the host name, add `region=…` to the driver options.

What was tested: the encrypted connection and the handshake of the first and last sign-in methods against the public AWS endpoint (with an account that does not exist, which the server correctly refused). Everything else was tested against a stand-in server written from the AWS documentation, backed by a real Cassandra 3.11.

Amazon Keyspaces creates, alters and drops tables in the background; the plugin waits until it is done. It has no `TRUNCATE`, secondary indexes, views, functions or `COUNT`, and cannot drop or rename columns. **Count all rows** reads the whole table; AWS charges for what is read.

## Amazon DynamoDB

Choose **Amazon DynamoDB** as the database type and enter the AWS region. Sign in with an IAM access key or the AWS settings of this computer, as above. For DynamoDB Local, add `endpoint=http://localhost:8000` to **Driver options** on the **Advanced** tab.

- The console uses AWS PartiQL, which cannot create, alter or drop tables; use the AWS console or CLI for that.
- Lists, maps and sets are shown and edited as JSON. Types that JSON lacks carry a marker; keep it when editing: `{"$set": [1, 2]}`, `{"$number": "12345678901234567890"}`, `{"$binary": "0x00ff"}`. In a column of mixed types, `778` is a number and `false` a boolean; text that looks like a number, a boolean or JSON is marked as `{"$string": "778"}`. CSV and JSON exports carry the same markers, and imports into a mixed column read them the same way. A map whose only key is `$string`, `$number`, `$binary` or `$set` is taken for a marker; edit it in the console.
- Columns come from the rows that were read, because DynamoDB only defines the columns of keys and indexes.
- **Count all rows**, filters that do not use the primary key, and exports read the whole table; AWS charges for what is read.
- PartiQL cannot write binary values directly, so an SQL export with binary columns cannot be run. Table editing and copying tables are not affected.
- An attribute stored as NULL and a missing attribute look the same in the table; exports and copies leave both out.
