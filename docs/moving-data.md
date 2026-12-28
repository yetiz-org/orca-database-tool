# Move, export and compare data

**English** · [繁體中文](zh-TW/moving-data.md)

- [Export and copy in a format](#export-and-copy-in-a-format)
- [Import a file](#import-a-file)
- [Copy tables and schemas](#copy-tables-and-schemas)
- [SQL dump](#sql-dump)
- [Run an SQL file](#run-an-sql-file)
- [Compare data](#compare-data)
- [Compare structure](#compare-structure)
- [Columns that number themselves](#columns-that-number-themselves)

## Export and copy in a format

The button with the name of a format, above a table or a result, sets what `Ctrl+C` gives and what an export starts with: text with tabs, CSV, TSV, INSERT (many rows or one row each), UPDATE, a WHERE condition, a list of values, JSON, JSON Lines, XML, Python (pandas), Markdown, a text table, HTML or your own template. A single cell is copied as its bare value. **Copy as** in the context menu uses another format once. The same button has **Format options…** (separator, header, NULL, leaving out auto-numbered columns, the template) and **Export the selection…**, which can also write Excel files.

In a JSON export, `null` inside a JSON column and SQL NULL are written the same way; both import as SQL NULL.

## Import a file

**Import file…**, under **Move data** in the context menu of a table, reads CSV, TSV and JSON into that table; in the menu of a schema, it makes a new table from the file. You choose the column each field goes to. An import that empties the table first says so before it starts.

## Copy tables and schemas

**Copy to another database…** in the context menu of a table (under **Move data**) copies one table, into a new or an existing one. **Copy to another connection…** in the menu of a schema (in MySQL, a database) copies all tables or the ones you tick, with or without their rows, into a new or an existing schema. Neither replaces anything: if a table is there already, a schema is not copied at all.

Under **Also copy**, tick what goes along:

| From and to | What can go along |
|---|---|
| The same kind of database | Indexes, foreign keys, checks, triggers and views; for a whole schema also functions and procedures. For a table, the views are those that show it |
| PostgreSQL and its relatives among each other, or MySQL and MariaDB | Indexes, foreign keys and checks |
| Other relational databases | Indexes and foreign keys, written anew. The code of triggers, views and routines stays behind and is listed at the end |
| Anything else | Columns, primary keys and rows |

- **Columns**: each column gets the nearest type, and columns that number themselves go on doing so where the target can (MySQL and SQLite only number a key). In the list of columns you can change the name and the type of each, or leave it out. For an existing table, choose the column each one goes to. For a schema, do this table by table. A primary key goes along only if all its columns do. A number without a precision gets 10 decimals in SQL Server and 30 in MySQL and MariaDB. Defaults of columns are only copied within the same kind of database.
- What cannot be made, such as a foreign key to a table that is not there, or an index over a text without a length in MySQL, is listed with the reason. The tables and rows stay.
- What names a column that got another name or stayed behind is not copied and is listed. The same goes for a computed column, which becomes a plain one, and for checks and code that another kind of database could not read. Comments of more than 1,000 characters are cut there. A copy under another name, or beside the old table, gets its indexes and keys under names of their own, and no triggers or views.
- With everything ticked and the same kind of database, a copy uses the statements of the database itself, as an SQL dump does. This needs a schema of the same name, except in PostgreSQL, Greenplum, MySQL and MariaDB. PostgreSQL, Greenplum, SQL Server and SQLite then copy everything or nothing; elsewhere, what was copied before an error stays. What this does not include, such as owners, is listed at the top of a dump. In any other copy, settings such as the engine or the collation are those of the target.
- Permissions for accounts the target does not have are skipped and listed. MySQL views and routines belong to the account that copies them, not to their old `DEFINER`.
- Under another schema name, names in the code of views and routines are changed too, except where the code builds them from text.
- In copies between databases, times with a time zone are converted to UTC if the target column has none.

## SQL dump

A dump is an SQL file with the structure, the rows, or both, of a table or a whole schema.

### What the file does

- The SQL never drops a table. A file with **Structure** is for a place that does not have these tables yet; what it leaves out (owners and storage settings, for example) is listed at the top.
- **Empty the tables first** is for a place that already has the tables. It replaces only the rows, leaves tables, permissions and triggers alone, and takes effect only if everything succeeds, even in a client that continues after errors. There are two exceptions: `mysql --force` commits the part that succeeded, so do not use it; and SQLite ends the transaction itself when the disk is full or on `ON CONFLICT ROLLBACK`, and later statements are still written, so run the file with `sqlite3 -bail`.
- All tables are from the same point in time. SQL Server needs `ALLOW_SNAPSHOT_ISOLATION` for this; otherwise avoid writes during the export. ClickHouse and JDBC connections do not have this guarantee.
- Columns that number themselves, and sequences that give a column its default, go on after the rows and never back. A sequence of its own is in the file of a whole schema; the file of single tables names it at the top, and it has to be there already. In Greenplum, a file of rows alone does not move any numbers.
- `GENERATED ALWAYS` columns get the numbers of the file. For a file of rows alone, CockroachDB and Oracle change the column to `BY DEFAULT` before the rows and back after them, which needs the right to alter the table; if the file stops in between, change it back yourself.
- SQLite virtual tables (full-text indexes, for example) are left out and listed at the top of the file.

### When an export is refused

- An export is refused, with the reason, when the result cannot be guaranteed: it would affect data outside the file (another MySQL table references it, for example), triggers cannot be paused (MySQL, Oracle, CockroachDB), or the MySQL storage engine cannot roll back (MyISAM, for example). Oracle tables with a `GENERATED ALWAYS` column cannot be emptied first either.
- An export is also refused when row-level security or column masking hides data from the account. Two cases cannot be detected: an Oracle account without permission to query the Data Redaction settings, and ClickHouse row policies. Export with an account that sees all the data.

### Running the file

- Files are UTF-8. If the client reads them in another encoding, SQL Server and Oracle files report an error at the start. Use `-f 65001 -x` with `sqlcmd` (`-x` keeps `$(name)` in code from being read as a variable), and set `NLS_LANG=.AL32UTF8` for SQL\*Plus.
- Before running an Oracle file in SQL\*Plus, set `SET DEFINE OFF`, `SET SQLBLANKLINES ON` and `WHENEVER SQLERROR EXIT FAILURE ROLLBACK`; otherwise it continues after errors and may create only part of the structure.
- A single value can be several MB. Above 8 MB, the `mysql` client needs `--max-allowed-packet=1G`, and the server's own limit must be large enough. Oracle values over 4000 bytes are written as PL/SQL blocks.
- If a MySQL, MariaDB, SQLite or SQL Server file fails partway in the console, connection settings such as foreign key checks, time zone and date format have not been restored. The error message says so; disconnect before going on.

### SQL Server text and types

- A SQL Server `varchar` column can only store characters in the code page of its collation. Copying, importing, editing and dumps report an error for any other character. INSERT and UPDATE exports of a single table do not check this, so make sure the target column has the same collation. When you change an `nvarchar` column to `varchar`, change a column to a user-defined type (which always uses the database's collation), or write your own SQL in the console, the database converts the text and turns such characters into `?`. If a `sql_variant` column holds different types, the exported file may not run.
- SQL Server types made with `CREATE TYPE … FROM` are written to the file. The target's type of the same name is used if its definition is the same; if it differs, the file stops and leaves nothing behind. Table types are not written. Columns of such types always use the target database's collation: if the code page differs and there is non-ASCII text, the restore stops and leaves nothing behind. **Copy table** uses the underlying built-in type instead.

## Run an SQL file

**Run SQL file…**, under **Move data** in the context menu of a schema or a connection, runs a file of up to 1 GB, one statement after another, on a connection of its own. It stops at the first error and shows the line, or goes on and lists the errors. A transaction that the file opens and never commits is undone; that counts as an error, except on MySQL and MariaDB, where it goes unnoticed. It takes files of this plugin, `mysqldump` and `pg_dump` (plain format, including `COPY … FROM stdin`), and scripts with `GO` or `DELIMITER`. Files are UTF-8, or UTF-16 with a byte order mark.

## Compare data

**⋯ → Compare structure** has a tab **Data**, which compares two tables row by row, also across databases, and you choose which inserts, updates and deletes to apply.

- The target is read again before applying, and nothing is applied if it changed after the comparison. A very short gap remains between that read and the write, in which someone else's change to the same row would be overwritten. If two rows swap unique values, or the primary key is a PostgreSQL `GENERATED ALWAYS AS IDENTITY`, the changes cannot be applied and nothing is written.
- Tables without a primary key can be compared by columns you choose, but not changed. When Oracle is involved, an empty string counts as NULL.

## Compare structure

**⋯ → Compare structure** compares two schemas, or one table in both, and generates the SQL that makes one like the other.

- Compares columns, primary keys, indexes, foreign keys and check constraints, plus comments in PostgreSQL, Oracle, MySQL and MariaDB. Views, procedures, triggers, partitions and permissions are not compared.
- What could not be read of a table is not compared. When such a table is missing on the other side, it is not selected at first, and its SQL says at the top what it may lack.

## Columns that number themselves

When a copy, an import or a new table row supplies its own number, an auto-number column keeps that number and later rows continue from it. In these cases it does not continue, so later inserts must supply a number or may hit a duplicate:
- Copying to a new table in a different kind of database: the column becomes an ordinary one. PostgreSQL ↔ CockroachDB and MySQL ↔ MariaDB keep auto-numbering, but a PostgreSQL `serial` copied to CockroachDB uses the large numbers CockroachDB generates.
- PostgreSQL columns that default to a sequence but are not `smallint`, `integer` or `bigint` (a domain, `numeric` or text, for example) have no default in the new table.
- The sequence does not move forward if a PostgreSQL or CockroachDB account cannot update it, or a PostgreSQL account cannot read the column; if the account sees only some rows, only those count. If a CockroachDB account cannot read the table, writes with given numbers fail as a whole and nothing is written.
- In SQL Server, MariaDB and Oracle, a separate sequence used as a column default does not move forward.
- An Oracle `IDENTITY` sequence does not move forward when rows go into an existing table; run `ALTER TABLE … MODIFY (… GENERATED … AS IDENTITY (START WITH LIMIT VALUE))` yourself. Copying to a new table handles this.

`GENERATED ALWAYS` columns in CockroachDB and Oracle do not accept given numbers; skip them when importing. An [SQL dump](#sql-dump) takes care of them.
