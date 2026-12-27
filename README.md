# Database Tools for Orca

**English** · [繁體中文](README.zh-TW.md)

Browse, query and edit databases inside [Orca](https://github.com/stablyai/orca), next to your code and your agents.

![A table with edits that wait to be submitted, and the explorer on the left](assets/screenshots/table.png)

- **Browse** connections, schemas, tables and routines in the sidebar; find any object by name
- **Query** in a console with completion from your schema, checks before running, execution plans and saved queries
- **Edit** rows in a table or in the result of a query, and see the SQL before it is submitted
- **Change structure**: create and alter tables, draw diagrams, compare schemas and generate the SQL between them
- **Move data**: import, export, dump, and copy tables or whole schemas between databases
- **Reach any server**: SSL, SSH hosts from your `~/.ssh/config`, and workspaces on other machines
- **Let agents query**: a built-in MCP server that only reads, and only from connections you open to it

The interface speaks all languages of Orca. It follows the one set there, unless you [choose another](docs/using.md#language).

## Install

You need the Orca desktop app 1.4.291 or later.

1. In Orca, open Settings → Plugins and click **Turn on plugins**.
2. On the computer that runs the desktop app, run:

   ```sh
   orca plugin install yetiz-org/orca-database-tool
   ```

3. The first run lists the access the plugin asks for and prints the same command with `--approve`. Check the list, then run that command.

Orca downloads with the git sign-in of that computer. The built files are included, so there is nothing to compile.

**Update** to the newest version with `orca plugin update yetiz-org.database-tools`. When a version asks for more access, as 0.14.0 does, it needs `--approve` once again.

<details>
<summary>You loaded the plugin from a folder before?</summary>

Installed from git, the plugin is `yetiz-org.database-tools`; loaded from a folder, it is `local.database-tools`. Orca treats them as two plugins, each with its own connections and passwords. Before moving from the folder to git, use **Copy URL** to keep the connections you need (SSH settings must be entered again), then run `orca plugin dev unload local.database-tools` so that only one is loaded.

</details>

## First steps

1. Open **Database** in the right sidebar and click **+**.
2. Pick the type of database, then fill in the fields or paste a connection URL. **Test** tells whether it works.
3. Double-click a table to open it, or choose **New console** in the context menu of the connection.

On a production database, tick **Needs care** on the **Advanced** tab: consoles then begin with manual commits, and deleting, or running an SQL file, asks for the name of the connection.

## Databases

| | |
|---|---|
| **Everything works** | PostgreSQL, MySQL, MariaDB, SQL Server, Oracle, SQLite, CockroachDB |
| **Most features** | ClickHouse, Cassandra, Amazon Keyspaces, H2 |
| **Browse, query and edit** | MongoDB, Amazon DynamoDB, Couchbase; Redis without table editing |
| **Should work, not tested** | Redshift, Greenplum, Azure SQL, and others over JDBC such as Snowflake or Db2 |

Keyspaces and DynamoDB were not tried on real AWS tables. The versions that were tested, and what is special about each database, are in [Databases](docs/databases.md).

## Good to know

- The plugin was used on **Linux**. macOS and Windows have not been tested.
- Passwords stay in the key store of your computer, or in memory only where it has none. They are never in the project folder or in a synced one.
- Read-only mode and the rules for agents are guardrails. For important databases, use an account that can only read.

More about this is in [Safety](docs/safety.md).

## Documentation

| | |
|---|---|
| [Use the plugin](docs/using.md) | Explorer, console, results, tables, language, shortcuts |
| [Connections](docs/connections.md) | Projects, groups, SSH, sessions, the same connections on several computers |
| [Workspaces on other machines](docs/remote-workspaces.md) | How connections go out from an SSH host or a paired server |
| [Move, export and compare data](docs/moving-data.md) | Formats, import, copies, SQL dumps, SQL files, comparisons |
| [Let agents query](docs/agents.md) | The MCP server, its tools, and what it refuses |
| [Databases](docs/databases.md) | What was tested, and the limits of each database |
| [Safety](docs/safety.md) | Questions before changes, production databases, passwords, host keys |
| [Development](docs/development.md) | Build, test, how the code is laid out, translations, what is not implemented |

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Bundled third-party software is listed in [THIRD-PARTY-LICENSES.txt](THIRD-PARTY-LICENSES.txt).
