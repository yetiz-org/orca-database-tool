# Database Tools for Orca

An Orca plugin to browse, query and edit databases.

![Editing a table, with the explorer on the left](assets/screenshots/table.png)

## Install

Needs the Orca desktop app 1.4.291 or later. The plugin runs on the computer that runs the desktop app. In a workspace on another machine, connections go out from that machine, over SSH or a terminal of Orca (see below).

1. In Settings → Plugins, click **Turn on plugins**.
2. On that computer, run:

   ```sh
   orca plugin install yetiz-org/orca-database-tool
   ```

   The first run lists the access it asks for and prints a command with `--approve`; check it, then run that command. An update that asks for more, as version 0.14.0 does for desktop notifications, needs this once again. Orca downloads with that computer's own git sign-in. The repo includes the built files, so `npm install` is not needed.

To update, run `orca plugin update yetiz-org.database-tools`. This installs the newest version tag.

Installed from git, the plugin is `yetiz-org.database-tools`; loaded from a folder, it is `local.database-tools`. Orca treats them as two plugins, each with its own connections and passwords. Before moving from the folder to git, use **Copy URL** to keep the connections you need (SSH settings must be entered again), then run `orca plugin dev unload local.database-tools` so that only one is loaded.

## Use

| Where | What it does |
|---|---|
| **Database** in the right sidebar | The explorer. Tables and consoles open in the main area, in the workbench of the workspace; untick **⋯ → Open tabs in the main area** to have them in the sidebar. The buttons at its top connect or disconnect what is selected (a connection, a group, or the project by its name above the list) and open the settings, which are shown over the main area as well |
| The wide-view button of the explorer, or the command **Database: Open Workbench** | A wide workbench that keeps its open tabs and SQL, but no passwords. Each connection has a tab at the top, with its own tables and consoles in the row below. Its file is `.orca/database-tool/workbench.orcadb` in the workspace; that folder has a `.gitignore` of its own and never shows up in Git (a file of an earlier version moves there). In a workspace on another machine, the plugin makes the file there, in a folder of its own inside `.orca/database-tool`, the same way connections go; Orca saves it, so its tab can show unsaved changes |
| **+ → Database Workbench** in the tab bar | The same in a new `.orcadb` file. Orca always creates it at the root of the workspace. On this computer the plugin adds `/untitled*.orcadb` to `.git/info/exclude`, which is yours alone; on another computer, add it to an ignore file yourself. In a workspace on another machine, this is only needed where the plugin cannot make a file (a Windows machine, the home of a bot on a paired server, or one that cannot be reached); the sidebar then opens its tabs in this file |
| **Run SQL** view of a `.sql` file | Runs the file; a first line of `-- datasource: name` remembers the data source |
| **DB** in the status bar | Shows the number of connections and uncommitted transactions; click it to open the workbench |

- **Data sources**: connections per project and the databases each one lists (see below), paste a connection URL, copy the URL of a saved connection, import from `.env`, SSL, SSH tunnel, read-only mode, colors for connections and groups, groups, one page to manage all of them, and an order of your own (drag a connection, or press `Alt+↑` / `Alt+↓`)
- **Find objects**: `Ctrl+Shift+O` searches the selected database by name (system schemas excluded), without expanding it first
- **Explorer**: schemas, tables, views, functions, procedures, sequences, triggers and types; the context menu generates SQL, copies the DDL of an object or of a whole schema or opens it in a console, creates schemas and databases, renames, truncates, drops, finds usages, disables or enables triggers and constraints, recompiles, runs functions and procedures, and refreshes materialized views
- **Console**: syntax highlighting, completion from the actual schema and from others you name, with the conditions of a join taken from its foreign keys (`Tab` or `Enter` accepts), the time a query has been running and a desktop notification when one of 10 seconds or more ends out of sight, checks before running (missing tables or columns, updates or deletes without a condition, and more), a question before anything that inserts, updates or deletes rows (what a procedure does is not known), `F12` or `Ctrl+click` to go to a definition, multiple result tabs, parameters, manual transactions and isolation levels, cancel, execution plans (tree and flame graph), formatting, saving the text as a `.sql` file (closing a console asks first while its text is neither saved nor in the history), history, SQL snippets (type `sel`, `upd`, `cte` and so on, then pick one), and the structure of a table or column on hover
- **Results**: find (`Ctrl+F`, then `Enter` and `Shift+Enter`) in all rows that were read, also in tables (there, only in the first 2000 characters of a value; a `*` beside the count says so); load more rows of a query that reached its limit; bar or line charts, pin a result and compare it with another, sum and average of a selection
- **Table data**: 1000 rows at a time unless you choose another number, a stop button for queries that take long (Cassandra and Amazon Keyspaces may finish theirs in the background), edit, add, delete and undo, preview the SQL before submitting, WHERE / ORDER BY, follow foreign keys both ways, transpose, automatic refresh, a map view for spatial data, copy and export in the format you choose (see below), save a single value to a file or load it from one (up to 16 MB)
- **Structure**: view DDL, create and alter tables, diagrams (SVG, Mermaid), compare two schemas, or one table in both, and generate the SQL to synchronize them
- **Compare data**: compare two tables row by row, also across databases, and choose which inserts, updates and deletes to apply
- **Users and permissions**: list users, roles and permissions; create, drop, change passwords, grant and revoke
- **Agents**: an MCP server with which agents query the connections you open to them, read-only (see below)
- **Moving data**: export to CSV, TSV, Excel, JSON, SQL, Python (pandas), Markdown, HTML, XML, a text table or your own template; import CSV, TSV and JSON; SQL dump; run an SQL file; copy a table or a whole schema to another connection (see below); full-text search

### Connections per project

A new connection belongs to the current project, and can be given to more. When you switch projects in Orca, the list and the sidebar tabs switch too; worktrees of the same repo share one set, also on other machines, and a bot has one of its own, like a project with its name. Unsubmitted edits and console text are still there when you switch back.

- Under **Belongs to** on the **Advanced** tab of the settings, tick the projects a connection belongs to, or **All projects**.
- The context menu can **Move to project** (the current one, and leave the others), **Remove from project** or **Share with all projects**.
- The explorer lists only the connections of the current project and those shared with all projects. To use one of another project, choose **⋯ → Add from another project…** at the top right.
- Connections are stored in Orca on this computer, or also in a folder you pick (see below); never in the project folder, and they are not shared with the repo. A project that is removed from Orca and added again may count as a new one; bring its old connections back with **Add from another project…**.

### Workspaces on other machines

In a workspace on an SSH host or a paired Orca server, connections go out from that machine: `localhost` is that machine, and it has to reach the database. A SQLite file is one on that machine, and `~/…` is the home folder there. DynamoDB is always reached from this computer.

- There is nothing to choose: the plugin asks Orca's own `orca` command which machine the workspace is on, and goes there over SSH from the computer Orca runs on. The line below the project says **Via …**. Sign-in works as described under [Connect through SSH](#connect-through-ssh), and the machine must allow TCP forwarding. Nothing is installed there; the only thing left there is the file of the workbench.
- **Without SSH**, or when the SSH host cannot be reached, a terminal that Orca opens on that machine carries the connections instead. It shows as a tab named **Database** in a workspace there; closing it ends them, and it closes by itself a minute after the last one. What goes through it is encrypted, as Orca keeps what terminals show. It is slower: about 0.3 seconds for each question and answer. Later connections try SSH again.
- The workbench in the main area, SQLite files, and connections over a terminal need a Node.js on that machine: the one Orca brings along, the desktop app, or your own, 22.13 or newer for SQLite. Windows machines are reached over SSH only, and not for SQLite files or the workbench.
- For a paired server it tries the hosts in `~/.ssh/config` with the name or the address it has in Orca, and the address itself with your user name, port 22 and the usual keys. A host counts only when it proves to be that machine: signed in, it has to answer with the computer name its Orca reports. So the account must be allowed to run commands. This is done once; then it is remembered. If the machine was given another name in Orca's settings, or several machines have that name, no host counts until you choose one. Of two with the same computer name, one that cannot be signed in to at that moment is not noticed, and the other is taken: give each machine its own name, or choose the host. A paired server on this same computer needs no SSH.
- A host added to Orca over SSH is found in `~/.ssh/config` by the name it has in Orca. If the two names differ, choose it to use SSH. Where Orca reports no computer name for it, that name alone decides, so do not give a host in Orca the name of another one in that file.
- When nothing works, the explorer names the machine and the reason, and **Pick a machine…** lets you choose a host or enter the SSH password. Click **Via …** to choose another way, which is then the only one tried; **Automatic** goes back. A choice counts for everything on that machine; one made with version 0.8.0, or before Orca could tell which machine it is, only for that project.
- Until a machine is found or chosen, or when it cannot be reached, nothing connects. The plugin never goes out from this computer instead, unless you choose **Not that machine: connect from this computer**, or tick **Always connect from this computer** for one connection on its **SSL / SSH** tab, or on the **General** tab for a SQLite file.
- **One list**: a project on several machines has the same connections and groups on all of them. Plugins are not told which projects belong together, so this goes by the name of the project, or of its folder on a paired server. If two that only share a name are taken for one, choose **Separate from “…” on other machines** in the context menu of the project name above the list, while the one on the other machine is in view. Two projects of one name on this computer or on one SSH host are not joined. On a paired server they cannot be told apart, so separate them there.
- Sessions, transactions and sidebar tabs belong to the machine they were opened on.
- **Passwords stay on this computer.** For `localhost` and other loopback addresses, each machine has a password of its own, as each is another server; for any other address, one password is used from everywhere. An SSH host set in the connection itself comes after the machine, and its keys stay on this computer too.
- Which machine a workspace uses is kept only on this computer, not in a synced folder.
- The traffic passes through that machine. For production, set SSL of the connection to **Encrypt and verify the certificate**, so that a compromised machine can neither read it nor pose as the database.

### The same connections on several computers

**⋯ → Where connections are kept…**, or the last button above the list in the settings, is one setting for the connections of all projects. It takes the path of a folder that a program such as Syncthing, Dropbox or iCloud Drive keeps in sync. The connections go to `orca-database-tool` inside it. Pick the same folder on the other computers: what is there is loaded, and the connections of that computer are added.

- **What goes there**: settings, groups, order and projects, one file for each connection, as plain text. Hosts, user names, startup SQL and the Git remotes of projects (without their user name and password) are in it. **Passwords, the query history and remembered SSH host keys stay on each computer**, so enter each password once on every one.
- Pick a folder only you can write to. Whoever can change these files can choose the SQL, jar or Java that a connection starts with. A connection that was sent to another server asks for its password again.
- Use the same version of the plugin on every computer: an earlier one drops settings it does not know, such as the color of a group.
- Changes of other computers show up by themselves. If a transaction is open here on a connection that was changed or removed there, that waits until it ends.
- If two computers change the same connection before the folder is synced, the sync program leaves a second file. The explorer then says so and shows both versions; you choose. Nothing is removed without asking. A file that cannot be read is named too, and its connection stays as it was.
- While the folder is not there (a drive that is not mounted, for example) or cannot be read within 10 seconds, the connections stay as they were last, but cannot be changed.
- **Projects** are matched by the Git remote. For one without a remote, the explorer asks once when another computer has a project of the same name. It also asks when several projects here have that remote and none of them has that name.
- Paths of keys, certificates, SQLite files and jars are used as they are written. `~/…` fits every computer.
- **Keep in Orca only** goes back to this computer alone; the files stay for the others. The password of a connection that another computer removed stays in the key store of this one.

### Groups and the page of all connections

A group is a level above connections, for example all those that end in `_PRD`. Choose **Group → New group…** in the context menu of a connection: the name is taken from its ending, and the others with the same ending are ticked already. Dragging a connection onto a group puts it in. **Edit group…** changes its name, color and connections. A group shows only while it has connections.

- With a group or the project selected, the plug button connects everything in it, or disconnects it while anything there is connected or still connecting; **Connect all** and **Disconnect all** are in the context menu too. A connection that fails is named and does not stop the others. If a transaction is still open, you are asked before it is lost.
- The gear opens the settings with a list of the connections of all projects beside them, by project and group. Pick another connection to see its settings; what you typed for the previous one is kept and marked with `*`. **Apply** and **Save** save all that is marked.
- Drag connections or groups in that list to reorder them, or to put them into another group or project. `Ctrl` (`⌘`) and `Shift` select several. Dropping one on the name of a project takes it out of its group. Dragging to another project takes a connection out of the project it was dragged from; tick both under **Belongs to** to have it in both. Moves apply at once, without **Save**.

### Edit rows and submit

Edits are collected and marked until you submit them: all of them go in one transaction where the database has transactions, and if one fails, none is saved. `Ctrl+Enter` (`⌘+Enter`) submits, also while you type in a cell: the SQL is shown first, and `Enter` confirms it (when rows are deleted, press **Submit**); the rows are then read again. Closing the tab, or the workbench in Orca, asks first while edits are not submitted. They are still there when you come back from another editor tab, and when you open the workbench again after **Do not save**, until you undo or submit them; not after Orca restarts.

### Choose a format

The button with the name of a format, above a table or a result, sets what `Ctrl+C` gives and what an export starts with: text with tabs, CSV, TSV, INSERT (many rows or one row each), UPDATE, a WHERE condition, a list of values, JSON, JSON Lines, XML, Python (pandas), Markdown, a text table, HTML or your own template. A single cell is copied as its bare value. **Copy as** in the context menu uses another format once. The same button has **Format options…** (separator, header, NULL, leaving out auto-numbered columns, the template) and **Export the selection…**, which can also write Excel files.

### Sessions of a connection

The **Advanced** tab of the settings has:

- **Session**: one for each console (the default), or one for everything. With one, consoles, tables and the explorer see the same temporary tables and open transaction, and run one query at a time; rows you submit join a transaction that a console has open. Exports, copies and SQL files still use connections of their own, and so does each database of a server such as PostgreSQL, where a connection sees only one.
- **Close when idle**: after 10 minutes by default; 0 for never. An open transaction is never closed this way.
- **Keep alive**: asks the server something small at this interval, for networks that drop quiet connections. Off by default.
- **Run first**: SQL such as `SET …` for every new connection. A read-only connection accepts only settings of its own session here.

Changing the name, color, group or projects of a connection leaves it connected. Other changes disconnect it, and ask first if a transaction is open.

### Choose the databases of a connection

**Choose databases…**, in the settings or the connection's context menu, connects and lists every database the account can see. Tick those to show; with none ticked, all are shown. The explorer, the console and the other pickers then list only these, plus the default database of the connection. For Oracle the list holds schemas, for Cassandra and Keyspaces keyspaces.

This only shortens the lists. It is not a permission: SQL in the console can still name any database the account can reach.

### Copy tables and schemas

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

### Run an SQL file

**Run SQL file…**, under **Move data** in the context menu of a schema or a connection, runs a file of up to 1 GB, one statement after another, on a connection of its own. It stops at the first error and shows the line, or goes on and lists the errors. A transaction that the file opens and never commits is undone; that counts as an error, except on MySQL and MariaDB, where it goes unnoticed. It takes files of this plugin, `mysqldump` and `pg_dump` (plain format, including `COPY … FROM stdin`), and scripts with `GO` or `DELIMITER`. Files are UTF-8, or UTF-16 with a byte order mark.

### Let agents query

The plugin is also an MCP server, so that an agent such as Claude Code or Codex can look into a database by itself. No connection is open to agents until you open it: **⋯ → Let agents query…** in the explorer, or the context menu of a connection. The choice stays on this computer, also when connections are kept in a shared folder. Passwords never reach the agent, but what it reads becomes part of its conversation, and so goes to the model it uses.

| Tool | What it does |
|---|---|
| `list_connections` | The connections open to agents: those of the project the agent works in, and those for all projects. An agent in a folder Orca does not know sees all that are open |
| `search_objects` | Finds databases, schemas, tables, columns, indexes and routines by name, with columns and keys on request |
| `execute_query` | Runs statements that only read, up to 1000 rows and 30 seconds each time |
| `explain_query` | Shows the plan of a query without running it |

- Agents started by Orca on this computer have the server by themselves (Settings → MCP servers → `database-tools`); it needs `node` 18 or later on the `PATH`. For other programs, the same dialog has a setup to copy. The plugin has to be running. Agents on other machines cannot reach it.
- Everything not known to only read is refused, and so are functions that reach files, the network or other servers. Where the database has transactions, each query also runs in one that is read-only and rolled back. This is a guardrail and no boundary: a function of your own may still do more, so use an account that can only read for important databases.
- What agents ran is in the query history, marked with `agent`.
- The tools and the list of refused functions follow [DBHub](https://github.com/bytebase/dbhub) (MIT).

### Copy a connection URL

The settings of a saved connection start with its URL, which follows the fields as you edit them. **Copy**, and **Copy URL** in the explorer's context menu, leave out the password, SSH settings, certificate files, and secret options such as a session token. A saved password cannot be shown or copied, only replaced. It is used only for the server it was entered for: after a change of the host, the port, the SSH host or the JDBC URL, enter it again. A host of `~/.ssh/config` goes by its name there, so leading that name to another machine is not noticed. Pasting another URL into the field updates the settings.

### Connect through SSH

The **SSH** menu in the data source settings lists the hosts in this computer's `~/.ssh/config`. Pick one, and the host, port, user, private key, SSH agent and jump hosts (ProxyJump) come from the config. Later changes to the config apply on the next connection.

- Sign-in tries, in order: the private keys named in the config (or else `id_ed25519`, `id_ecdsa` and `id_rsa` in `~/.ssh`), the SSH agent, then the password.
- If a private key has a passphrase and is not in the agent, enter the passphrase on the **SSL / SSH** tab.
- For a host that is not listed, choose **Enter an SSH host…** and sign in with a private key (`~/.ssh/id_ed25519` by default), the SSH agent or a password.

For test machines whose host key changes often, the **SSL / SSH** tab has **Ignore host key checking**. The keys of the SSH host and its jump hosts are then neither checked nor recorded, so an impostor cannot be detected; do not use it in production. It is ticked automatically for a host with `StrictHostKeyChecking no` in the config, and goes back to checking when you pick another host. Keys marked as revoked in `known_hosts` are always refused.

The database host on the **General** tab is the address as seen from the SSH host, such as `localhost` or an internal name. For JDBC, write both the host and the port in the JDBC URL. SQLite (a file) and DynamoDB (an AWS web service) do not have this option.

Light or dark mode, colors and fonts follow Orca's settings. Open views change at once when you switch themes in Orca.

Shortcuts (⌘ on a Mac): `Ctrl+Enter` runs the current statement or submits changes, `Ctrl+Shift+Enter` runs everything, `Shift+Alt+F` formats, `Ctrl+Z` undoes a table edit, `Ctrl+R` refreshes the table, `Ctrl+F` finds in a table or a result.

## Supported databases

| Database | What was tested |
|---|---|
| PostgreSQL 17, MySQL 8.4, MariaDB 10.11, SQL Server 2022, Oracle 23, SQLite, CockroachDB 24.3 | Everything: structure, table editing, transactions, cancel, import and export, compare structure, read-only |
| ClickHouse 24.8, H2 (JDBC; needs JDK 11 or later, a JRE is not enough) | Most features, except what the database itself lacks |
| Apache Cassandra 3.11, 4.1, 5.0 | Most features: structure (with user-defined types, views and functions), editing of all types, import and export, SQL dump, roles and permissions, read-only. No full-text search or data comparison |
| Amazon Keyspaces (for Apache Cassandra) | As above, except what the service lacks. **Not tested on real AWS tables**; see below |
| MongoDB 7 | Console, table editing, import and export, search, read-only |
| Amazon DynamoDB | PartiQL console, table editing (with lists, maps and sets), import and export, copy table, row count, read-only. **Tested with DynamoDB Local, not on real AWS tables**; see below |
| Redis 7, Couchbase 7.6 | Basics: connect, browse, query and edit (no table editing for Redis) |
| Redshift, Greenplum, Azure SQL | Use the same protocols; not tested |
| HSQLDB, Derby, Db2, Snowflake, Vertica, Exasol, Sybase, custom JDBC | Through JDBC; not tested |
| Hive, BigQuery | No preset; custom JDBC may work |

Except for Amazon Keyspaces and DynamoDB, these were tested with real databases and the real plugin files; the interface ran in Chromium on a test host that imitates Orca's contract.

The plugin was also used in the **Orca desktop app 1.4.319 for Linux**: sidebar, workbench, `.sql` view, status bar and commands, live theme switching, an SSH tunnel with a `~/.ssh/config` host and an ed25519 key, editing and submitting data, file dialogs for import and export, the clipboard, passwords kept in the system key store after a restart, the connection list following the project, copying a connection URL, and a project that is also on paired Orca servers and on a host added over SSH, going out from there over SSH, or without SSH over a terminal of Orca, without choosing anything. Every database above with a built-in driver (except Redshift, Greenplum and Keyspaces) and JDBC (H2) connected from there too. **macOS, Windows and older Orca versions have not been tested.**

### Amazon Keyspaces

Choose **Amazon Keyspaces** as the database type and enter the AWS region; the host is filled in. The port is 9142. Connections are always encrypted and the certificate is verified, with no certificate file to download. There are three ways to sign in:

- **IAM access key**: enter the access key ID and the secret access key. For temporary credentials, put the session token in **Driver options** on the **Advanced** tab as `sessionToken=…`; it is stored with the password, not in the plain settings.
- **AWS settings of this computer**: uses the profiles in `~/.aws`, SSO or environment variables; you can name a profile. For SSO, run `aws sso login` first.
- **User name and password made by IAM for Keyspaces**.

For a VPC endpoint, change the host. If the region cannot be read from the host name, add `region=…` to the driver options.

What was tested: the encrypted connection and the handshake of the first and last sign-in methods against the public AWS endpoint (with an account that does not exist, which the server correctly refused). Everything else was tested against a stand-in server written from the AWS documentation, backed by a real Cassandra 3.11.

### Amazon DynamoDB

Choose **Amazon DynamoDB** as the database type and enter the AWS region. Sign in with an IAM access key or the AWS settings of this computer, as above. For DynamoDB Local, add `endpoint=http://localhost:8000` to **Driver options** on the **Advanced** tab.

- The console uses AWS PartiQL, which cannot create, alter or drop tables; use the AWS console or CLI for that.
- Lists, maps and sets are shown and edited as JSON. Types that JSON lacks carry a marker; keep it when editing: `{"$set": [1, 2]}`, `{"$number": "12345678901234567890"}`, `{"$binary": "0x00ff"}`. In a column of mixed types, `778` is a number and `false` a boolean; text that looks like a number, a boolean or JSON is marked as `{"$string": "778"}`. CSV and JSON exports carry the same markers, and imports into a mixed column read them the same way. A map whose only key is `$string`, `$number`, `$binary` or `$set` is taken for a marker; edit it in the console.
- Columns come from the rows that were read, because DynamoDB only defines the columns of keys and indexes.
- **Count all rows**, filters that do not use the primary key, and exports read the whole table; AWS charges for what is read.
- PartiQL cannot write binary values directly, so an SQL export with binary columns cannot be run. Table editing and copying tables are not affected.
- An attribute stored as NULL and a missing attribute look the same in the table; exports and copies leave both out.

## Limits

**Data**

- ClickHouse tables only accept new rows, as do tables without a primary key or a non-null unique index (SQLite uses the rowid).
- Change Redis values in the console. The MongoDB console accepts common shell syntax but does not run arbitrary JavaScript.
- MongoDB, Cassandra, Keyspaces, ClickHouse, DynamoDB and Couchbase are used without transactions: if a batch fails partway, the earlier changes stay, and the message says so.
- If a ClickHouse statement sets `http_write_exception_in_output_format=1` itself, an error during execution ends up in the result instead of being reported.
- If two MongoDB documents have an `_id` that looks the same but differs in type, the table refuses to edit them; use the console.
- Filters on Cassandra and Keyspaces add `ALLOW FILTERING`, which is slow on large tables. They have no OFFSET, so later pages read from the start. The default consistency level is `LOCAL_ONE` for Cassandra and `LOCAL_QUORUM` for Keyspaces; change it with `consistency=…` in the driver options or `CONSISTENCY …` in the console. Stopping a query only stops waiting for it, and the server carries on until its own timeout; writes cannot be stopped.
- Amazon Keyspaces creates, alters and drops tables in the background; the plugin waits until it is done. It has no `TRUNCATE`, secondary indexes, views, functions or `COUNT`, and cannot drop or rename columns. **Count all rows** reads the whole table; AWS charges for what is read.
- Cassandra counter columns can only go up or down by an amount. SQL exports, imports and copies all add the value, so writing the same data twice doubles it.
- SQLite and Cassandra cannot change a column's type in place. In the SQL Server console, decimals with more than 15 significant digits lose precision; the table view and exports are exact.
- In a JSON export, `null` inside a JSON column and SQL NULL are written the same way; both import as SQL NULL.
- Oracle time zones stored as region names are shown in UTC: the instant is the same, but the region name is lost.
- When a copy, an import or a new table row supplies its own number, an auto-number column keeps that number and later rows continue from it. In these cases it does not continue, so later inserts must supply a number or may hit a duplicate:
  - Copying to a new table in a different kind of database: the column becomes an ordinary one. PostgreSQL ↔ CockroachDB and MySQL ↔ MariaDB keep auto-numbering, but a PostgreSQL `serial` copied to CockroachDB uses the large numbers CockroachDB generates.
  - PostgreSQL columns that default to a sequence but are not `smallint`, `integer` or `bigint` (a domain, `numeric` or text, for example) have no default in the new table.
  - The sequence does not move forward if a PostgreSQL or CockroachDB account cannot update it, or a PostgreSQL account cannot read the column; if the account sees only some rows, only those count. If a CockroachDB account cannot read the table, writes with given numbers fail as a whole and nothing is written.
  - In SQL Server, MariaDB and Oracle, a separate sequence used as a column default does not move forward.
  - An Oracle `IDENTITY` sequence does not move forward when rows go into an existing table; run `ALTER TABLE … MODIFY (… GENERATED … AS IDENTITY (START WITH LIMIT VALUE))` yourself. Copying to a new table handles this.
- `GENERATED ALWAYS` columns in CockroachDB and Oracle do not accept given numbers; skip them when importing.
- In copies between databases, times with a time zone are converted to UTC if the target column has none.

**Compare data**

- The target is read again before applying, and nothing is applied if it changed after the comparison. A very short gap remains between that read and the write, in which someone else's change to the same row would be overwritten. If two rows swap unique values, or the primary key is a PostgreSQL `GENERATED ALWAYS AS IDENTITY`, the changes cannot be applied and nothing is written.
- Tables without a primary key can be compared by columns you choose, but not changed. When Oracle is involved, an empty string counts as NULL.

**SQL dump**

- The SQL never drops a table. A file with **Structure** is for a place that does not have these tables yet; what it leaves out (owners and storage settings, for example) is listed at the top.
- **Empty the tables first** is for a place that already has the tables. It replaces only the rows, leaves tables, permissions and triggers alone, and takes effect only if everything succeeds, even in a client that continues after errors. There are two exceptions: `mysql --force` commits the part that succeeded, so do not use it; and SQLite ends the transaction itself when the disk is full or on `ON CONFLICT ROLLBACK`, and later statements are still written, so run the file with `sqlite3 -bail`.
- If a MySQL, MariaDB, SQLite or SQL Server file fails partway in the console, connection settings such as foreign key checks, time zone and date format have not been restored. The error message says so; disconnect before going on.
- An export is refused, with the reason, when the result cannot be guaranteed: it would affect data outside the file (another MySQL table references it, for example), triggers cannot be paused (MySQL, Oracle, CockroachDB), or the MySQL storage engine cannot roll back (MyISAM, for example).
- An export is also refused when row-level security or column masking hides data from the account. Two cases cannot be detected: an Oracle account without permission to query the Data Redaction settings, and ClickHouse row policies. Export with an account that sees all the data.
- All tables are from the same point in time. SQL Server needs `ALLOW_SNAPSHOT_ISOLATION` for this; otherwise avoid writes during the export. ClickHouse and JDBC connections do not have this guarantee.
- A single value can be several MB. Above 8 MB, the `mysql` client needs `--max-allowed-packet=1G`, and the server's own limit must be large enough. Oracle values over 4000 bytes are written as PL/SQL blocks.
- A SQL Server `varchar` column can only store characters in the code page of its collation. Copying, importing, editing and dumps report an error for any other character. INSERT and UPDATE exports of a single table do not check this, so make sure the target column has the same collation. When you change an `nvarchar` column to `varchar`, change a column to a user-defined type (which always uses the database's collation), or write your own SQL in the console, the database converts the text and turns such characters into `?`. If a `sql_variant` column holds different types, the exported file may not run.
- SQL Server types made with `CREATE TYPE … FROM` are written to the file. The target's type of the same name is used if its definition is the same; if it differs, the file stops and leaves nothing behind. Table types are not written. Columns of such types always use the target database's collation: if the code page differs and there is non-ASCII text, the restore stops and leaves nothing behind. **Copy table** uses the underlying built-in type instead.
- SQLite virtual tables (full-text indexes, for example) are left out and listed at the top of the file.
- Files are UTF-8. If the client reads them in another encoding, SQL Server and Oracle files report an error at the start. Use `-f 65001 -x` with `sqlcmd` (`-x` keeps `$(name)` in code from being read as a variable), and set `NLS_LANG=.AL32UTF8` for SQL\*Plus.
- Before running an Oracle file in SQL\*Plus, set `SET DEFINE OFF`, `SET SQLBLANKLINES ON` and `WHENEVER SQLERROR EXIT FAILURE ROLLBACK`; otherwise it continues after errors and may create only part of the structure.

**Compare structure**

- Compares columns, primary keys, indexes, foreign keys and check constraints, plus comments in PostgreSQL, Oracle, MySQL and MariaDB. Views, procedures, triggers, partitions and permissions are not compared.

**Connections and security**

- SSH host keys are first checked against `~/.ssh/known_hosts`, and a mismatch is refused. If the file only has keys of another type, the plugin asks the host for that type and refuses if the host cannot provide it. An unknown host is trusted on the first connection and remembered (in the plugin; `known_hosts` is not changed), and refused if its key changes later, so make the first connection on a network you trust.
- `~/.ssh/config` support covers Include, wildcards, `Match` with host, originalhost, user and all, IdentityFile, IdentitiesOnly, IdentityAgent, HostKeyAlias and ProxyJump. `Match` is evaluated from top to bottom, so it does not see a `HostName` or `User` that comes after it. Jump hosts and the final host share one key passphrase; if theirs differ, use the SSH agent. ProxyCommand, `Match exec` and certificate sign-in are not supported: hosts with ProxyCommand are marked as unsupported, and other `Match` conditions never match.
- Over SSH, only the given database host is used; other nodes of a cluster are not. A MongoDB replica set is reached as the one server that is given, so give the primary to write. When a server such as an Oracle listener or Azure SQL sends the plugin on to another address, that is reached over the same SSH host. From a workspace on another machine, a JDBC driver can reach the one server its URL names first and nothing else, not even when that server sends it on. This needs Java 11 to 23: later versions cannot confine a driver, so there the plugin refuses, and the connection has to go out from this computer or use another Java.
- Read-only mode blocks statements that write, but a SELECT can still call a function in the database that writes. For important databases, use an account that can only read.
- Without a system key store, passwords stay in memory only and must be entered again after a restart. The history skips statements that seem to contain a password (`CREATE USER`, `AUTH` or `crypt(…)`, for example) and keeps only their first word. This goes by how the statement is written and may miss some; clear the history after running anything sensitive.
- SQLite runs in its own process, and stopping a query ends that process: the file is released at once, and unfinished writes and manual transactions are rolled back. If Orca's runtime does not allow another process, a thread is used instead. A stopped statement then finishes in the background before the file is released (writes may get `database is locked` meanwhile), and a query that never ends needs a restart of the plugin.

**Agents**

- The server listens on a socket in `~/.orca-database-tools` (a named pipe on Windows, which is not tested), open to your account only. Any program that runs under your account can use it, as it could read your files.
- With two copies of the plugin running on one computer, agents reach the one that started first.

**Not implemented**

- Rewriting existing SQL when something is renamed; a procedure debugger
- Running native tools such as `pg_dump` and `mysqldump` (there is a built-in SQL dump); mapping DDL files
- Scripts in custom exports, which use templates only
- SQL refactoring (extract a CTE or function, add aliases)
- Choosing which schemas of one PostgreSQL or SQL Server database to show (system schemas can only be shown or hidden together)
- Editing a CSV file as a table (it can be imported into one); a notebook mode for the console
- Results inside the editor; tracking local changes to object source; run configurations for scripts; tSQLt and utPLSQL tests
- Introspection levels, linked server mapping, table sampling, per-cell language, a full SQL log (only query history), driver diagnostics

## Development

```sh
npm install --ignore-scripts
npm run build        # writes dist; rebuild and commit it with every change
npm run typecheck
npm test             # unit tests
./scripts/dbs.sh up  # starts the test databases in Docker (15 containers, a lot of memory; down removes them)
npm run test:db      # add names to run only some: npm run test:db -- postgres mysql
npm run test:ui      # needs Playwright's Chromium
orca plugin validate .
orca plugin dev load .
```

`src/shared` generates and splits SQL and converts formats, independent of the environment; `src/worker` holds the connections and jobs; `src/ui` is the interface. Each database has an adapter in `src/worker/drivers`. Panels and the worker exchange JSON strings in chunks, to stay within Orca's limits of 1 MiB and 10,000 objects per response.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Bundled third-party software is listed in [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt).
