# Use the plugin

**English** · [繁體中文](zh-TW/using.md)

- [Where things are](#where-things-are)
- [Language](#language)
- [Explorer](#explorer)
- [Find an object](#find-an-object)
- [Console](#console)
- [Results](#results)
- [Tables](#tables)
- [Structure and permissions](#structure-and-permissions)
- [Shortcuts](#shortcuts)

## Where things are

| Where | What it does |
|---|---|
| **Database** in the right sidebar | The explorer: your connections and what is in them |
| The workbench in the main area | Tables and consoles. Each connection has a tab at the top, with its own tables and consoles in the row below |
| **Run SQL** view of a `.sql` file | Runs the file; a first line of `-- datasource: name` remembers the data source |
| **DB** in the status bar | The number of connections and uncommitted transactions; click it to open the workbench |

**The workbench** opens by itself when you open a table or a console, with the wide-view button of the explorer, or with the command **Database: Open Workbench**. To have tables and consoles in the sidebar instead, untick **⋯ → Open tabs in the main area**.

It keeps its open tabs and SQL, but no passwords. Its file is `.orca/database-tool/workbench.orcadb` in the workspace; that folder has a `.gitignore` of its own and never shows up in Git (a file of an earlier version moves there). In a workspace on another machine, the plugin makes the file there, in a folder of its own inside `.orca/database-tool`, the same way connections go; Orca saves it, so its tab can show unsaved changes.

**Another workbench**: **+ → Database Workbench** in the tab bar makes a new `.orcadb` file. Orca always creates it at the root of the workspace. On this computer the plugin adds `/untitled*.orcadb` to `.git/info/exclude`, which is yours alone; on another computer, add it to an ignore file yourself. In a workspace on another machine, this is only needed where the plugin cannot make a file (a Windows machine, the home of a bot on a paired server, or one that cannot be reached); the sidebar then opens its tabs in this file.

Light or dark mode, colors and fonts follow Orca's settings. Open views change at once when you switch themes in Orca.

## Language

The interface speaks all languages of Orca: English, 简体中文, 繁體中文（台灣）, 한국어, 日本語, Español, Français, Português (Brasil), Русский, Türkçe and Deutsch.

- It follows the language set in Orca, and is English when Orca uses another one. After a change in Orca, open the panel again.
- To use another language than Orca, choose it under **⋯ → Language** in the explorer. All open views change at once; results, edits that are not submitted and SQL you typed stay. **Same as Orca** goes back.
- The choice stays on this computer.
- What a database says itself is shown as it is. Names that Orca shows, such as **Database Workbench**, **Run SQL** and the status bar, are always English.

## Explorer

It shows schemas, tables, views, functions, procedures, sequences, triggers and types. The buttons at its top connect or disconnect what is selected (a connection, a group, or the project by its name above the list) and open the settings.

The context menu of an object can:

- generate SQL, or copy the DDL of an object or of a whole schema, or open it in a console
- create schemas and databases, rename, truncate and drop
- find usages
- disable or enable triggers and constraints, recompile, run functions and procedures, and refresh materialized views
- **Pin** a table, which then stands first under its connection

## Find an object

`Ctrl+Shift+O` finds tables, views, routines and saved queries by name, without expanding anything first. It searches the selected database, or all connections of the project: those that are connected at once, the others when you ask for it. System schemas are left out. With nothing typed, it lists the tables you pinned and those opened lately.

To look for a text in the rows of a whole schema, use **Search data…** in the context menu of the schema.

## Console

![A query in the console with its result below](../assets/screenshots/console.png)

**Write**

- Completion comes from the actual schema and from others you name, with the conditions of a join taken from its foreign keys. After `SELECT`, `WHERE`, `ON`, `SET` and `ORDER BY` the columns of the tables in the statement come first, after `FROM` and `JOIN` the tables. `Tab` or `Enter` accepts.
- The structure of a database (names, types and keys of tables and columns; no rows) is read when you first connect and list its schemas, and kept on this computer, so completion is there at once the next time. **Refresh** on a connection reads it again, and so does a change you make in the console. At most 50 schemas of a connection wait to be read at a time, without those of the system unless it is the one at hand, and on another machine only one, the one at hand if there is such. The others, and all with JDBC, DynamoDB, Couchbase and a connection whose windows share one session, are read when a console first needs them.
- Checks before running: missing tables or columns, updates or deletes without a condition, and more.
- SQL snippets: type `sel`, `upd`, `cte` and so on, then pick one.
- `F12` or `Ctrl+click` goes to a definition. The structure of a table or column shows on hover.

**Run**

- Parameters, several statements with a result tab for each, and cancel.
- Before anything that inserts, updates or deletes rows, you are [asked](safety.md#before-something-changes).
- Manual transactions and isolation levels.
- The time a query has been running, and a desktop notification when one of 10 seconds or more ends out of sight.
- Execution plans, as a tree and as a flame graph.

**Keep**

- **⋯ → Save the query…** gives it a name. **Saved queries…**, there and in the explorer, opens, renames and deletes them. They stay on this computer.
- The text can be saved as a `.sql` file. Closing a console asks first while its text is neither saved nor in the history.
- **⋯ → Query history** in the explorer has what was run.

## Results

- **Find** (`Ctrl+F`, then `Enter` and `Shift+Enter`) looks through all rows that were read.
- **Load more rows** of a query that reached its limit.
- **Edit and delete rows** of a plain query on one table right there, when it brought the primary key, in the transaction of the console. This works on PostgreSQL, CockroachDB, MySQL, MariaDB, SQL Server, Oracle and SQLite.
- Bar and line charts, and the sum and average of a selection.
- Pin a result and compare it with another.

![A bar chart drawn from a query result](../assets/screenshots/chart.png)

## Tables

**Look**

- A table shows 1000 rows at a time unless you choose another number. A query that takes long can be stopped (Cassandra and Amazon Keyspaces may finish theirs in the background).
- **Filter** by operator, by the values of a column, or with WHERE and ORDER BY; `↓` lists the filters used before.
- The columns of the table are offered while you type in WHERE and ORDER BY, and the fields in the filter and sort of MongoDB. `Tab` takes the first, a click takes any, and `↓` and `↑` choose one for `Tab` or `Enter` to take. `Esc` closes the list, and `Ctrl+Space` opens it without typing. As long as you have not chosen one with the arrows, `Enter` runs the query exactly as you typed it.
- What you type there is checked: quotes and brackets that are not closed, comparisons with NULL, and columns the table does not have. Mistakes are underlined and explained, and `Enter` still runs the query. MongoDB, DynamoDB and Couchbase are not checked, and columns are not where the kind of a JDBC database is unknown.
- The menu on a column header sorts, filters, freezes, hides and sets the width. How you leave a table is kept on this computer.
- Follow foreign keys both ways, transpose, refresh automatically, and see spatial data on a map.
- `Ctrl+F` finds in the rows that were read. In tables it looks only at the first 2000 characters of a value; a `*` beside the count says so.

**Edit**

- Enumerations and booleans have a list of values, dates a calendar. To give several cells one value, select them and type.
- **The panel beside the table** (`F4`) shows the whole value of the cell that is picked, which can be edited there, and its row field by field. It is there for results, too.
- A single value can be saved to a file or loaded from one (up to 16 MB).

**Submit**

Edits are collected and marked until you submit them. They go in one transaction where the database has transactions, and if one fails, none is saved.

1. `Ctrl+Enter` (`⌘+Enter`) submits, also while you type in a cell.
2. The SQL is shown first. `Enter` confirms it; when rows are deleted, press **Submit**.
3. The rows are read again.

Closing the tab, or the workbench in Orca, asks first while edits are not submitted. They are still there when you come back from another editor tab, and when you open the workbench again after **Do not save**, until you undo or submit them; not after Orca restarts.

Copying and exporting rows is under [Move, export and compare data](moving-data.md#export-and-copy-in-a-format).

## Structure and permissions

- View DDL, create and alter tables, and draw diagrams, which can be saved as SVG or copied as Mermaid.
- [Compare](moving-data.md#compare-structure) two schemas, or one table in both, and generate the SQL to synchronize them.
- **Users and permissions**: list users, roles and permissions; create, drop, change passwords, grant and revoke.

![A diagram of five tables and their foreign keys](../assets/screenshots/diagram.png)

## Shortcuts

On a Mac, `⌘` stands for `Ctrl`.

| Keys | What they do |
|---|---|
| `Ctrl+Enter` | Run the current statement, or submit changes |
| `Ctrl+Shift+Enter` | Run everything |
| `Ctrl+Shift+O` | Find an object |
| `Ctrl+F` | Find in a table or a result |
| `F4` | Panel with the value and its row |
| `F12`, `Ctrl+click` | Go to the definition |
| `Shift+Alt+F` | Format the SQL |
| `Ctrl+Z`, `Ctrl+Y` or `Ctrl+Shift+Z` (`⌘⇧Z` on a Mac) | Undo and redo an edit |
| `Ctrl+R` | Read the table again |
| `Alt+↑`, `Alt+↓` | Move a connection in the explorer |
