# Let agents query

**English** · [繁體中文](zh-TW/agents.md)

The plugin is also an MCP server, so that an agent such as Claude Code or Codex can look into a database by itself. No connection is open to agents until you open it: **⋯ → MCP settings…** in the explorer, or the context menu of a connection. The choice stays on this computer, also when connections are kept in a shared folder. Passwords never reach the agent, but what it reads becomes part of its conversation, and so goes to the model it uses.

| Tool | What it does |
|---|---|
| `list_connections` | The connections open to agents: those of the project the agent works in, and those for all projects. An agent in a folder Orca does not know sees all that are open |
| `search_objects` | Finds databases, schemas, tables, columns, indexes and routines by name, and shows tables and views with their columns, keys and indexes on request |
| `execute_query` | Runs statements that only read, up to 1000 rows and 30 seconds each time |
| `explain_query` | Shows the plan of a query without running it |

## Set it up

- Agents started by Orca on this computer have the server by themselves (Settings → MCP servers → `database-tools`); it needs `node` 18 or later on the `PATH`. For other programs, the same dialog has a setup to copy. The plugin has to be running. Agents on other machines cannot reach it.
- With two copies of the plugin running on one computer, agents reach the one that started first.

## Limits and safety

- Everything not known to only read is refused, and so are functions that reach files or other servers, act on the server, run SQL given to them as a text, leave a lock or a setting behind, or tell passwords; the agent is told which one and why. Where the database has transactions, each query also runs in one that is read-only and rolled back. This is a guardrail and no boundary: a function of your own may still do more, so use an account that can only read for important databases.
- What agents ran is in the query history, marked with `agent`.
- The server listens on a socket in `~/.orca-database-tools` (a named pipe on Windows, which is not tested), open to your account only. Any program that runs under your account can use it, as it could read your files.
