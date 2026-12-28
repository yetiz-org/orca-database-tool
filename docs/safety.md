# Safety

**English** · [繁體中文](zh-TW/safety.md)

## Before something changes

- The console asks before anything that inserts, updates or deletes rows, or drops something. What a procedure does is not known, so calling one is not asked about.
- Edits of a table or a result are shown as SQL before they are submitted.
- `Enter` confirms inserts and updates. Where something is deleted, emptied or dropped, or every row is updated, the focus is on **Cancel**.

## Connections that need care

Tick **Needs care** in the advanced settings of a production database:

- New consoles begin with manual commits, unless all of them share one session.
- `Enter` confirms no change.
- Whatever deletes or empties, or runs an SQL file, asks you to type the name of the connection.

Edits of a table are final once they are submitted, as elsewhere.

## Read-only mode

Read-only mode blocks statements that write, but a SELECT can still call a function in the database that writes. For important databases, use an account that can only read.

## Passwords and history

Without a system key store, passwords stay in memory only and must be entered again after a restart. The history skips statements that seem to contain a password (`CREATE USER`, `AUTH` or `crypt(…)`, for example) and keeps only their first word. This goes by how the statement is written and may miss some; clear the history after running anything sensitive.

For completion, the names and types of tables and columns and their keys are kept in the cache folder of your account, readable only by you. Rows, defaults, comments and conditions are not written there. Deleting a connection or changing its address removes them. So does a refusal of the database to tell them. Only where neither that folder nor the storage of Orca could be written as long as Orca was running can the names of before show for a moment after the next start, until the database is asked.

## SSH host keys

SSH host keys are first checked against `~/.ssh/known_hosts`, and a mismatch is refused. If the file only has keys of another type, the plugin asks the host for that type and refuses if the host cannot provide it. An unknown host is trusted on the first connection and remembered (in the plugin; `known_hosts` is not changed), and refused if its key changes later, so make the first connection on a network you trust.

## Agents

No connection is open to agents until you open it. What they may do, and what the rules cannot promise, is under [Let agents query](agents.md).
