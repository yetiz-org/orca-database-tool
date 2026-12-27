# Connections

**English** · [繁體中文](zh-TW/connections.md)

How to add connections, sort them and share them between your computers. Connecting from a workspace on another machine has [a page of its own](remote-workspaces.md); passwords, host keys and read-only mode are under [Safety](safety.md).

- [Add a connection](#add-a-connection)
- [Projects](#projects)
- [Groups and the page of all connections](#groups-and-the-page-of-all-connections)
- [SSH](#ssh)
- [Choose the databases to show](#choose-the-databases-to-show)
- [Sessions](#sessions)
- [Copy a connection URL](#copy-a-connection-url)
- [The same connections on several computers](#the-same-connections-on-several-computers)

## Add a connection

Click **+** in the explorer. Fill in the fields, or paste a connection URL and let it fill them in. **⋯ → Import from .env…** reads connections from the `.env` files of the project.

SSL and SSH are on the **SSL / SSH** tab. The **Advanced** tab has the rest: read-only mode, [Needs care](safety.md#connections-that-need-care), color, group, projects, sessions and driver options.

## Projects

A new connection belongs to the current project, and can be given to more. When you switch projects in Orca, the list and the sidebar tabs switch too; worktrees of the same repo share one set, also on other machines, and a bot has one of its own, like a project with its name. Unsubmitted edits and console text are still there when you switch back.

- Under **Belongs to** on the **Advanced** tab of the settings, tick the projects a connection belongs to, or **All projects**.
- The context menu can **Move to project** (the current one, and leave the others), **Remove from project** or **Share with all projects**.
- The explorer lists only the connections of the current project and those shared with all projects. To use one of another project, choose **⋯ → Add from another project…** at the top right.
- Connections are stored in Orca on this computer, or also in [a folder you pick](#the-same-connections-on-several-computers); never in the project folder, and they are not shared with the repo. A project that is removed from Orca and added again may count as a new one; bring its old connections back with **Add from another project…**.

## Groups and the page of all connections

![The connections of all projects in groups, beside the settings of one](../assets/screenshots/connection.png)

A group is a level above connections, for example all those that end in `_PRD`. Choose **Group → New group…** in the context menu of a connection: the name is taken from its ending, and the others with the same ending are ticked already. Dragging a connection onto a group puts it in. **Edit group…** changes its name, color and connections. A group shows only while it has connections.

- With a group or the project selected, the plug button connects everything in it, or disconnects it while anything there is connected or still connecting; **Connect all** and **Disconnect all** are in the context menu too. A connection that fails is named and does not stop the others. If a transaction is still open, you are asked before it is lost.
- The gear opens the settings with a list of the connections of all projects beside them, by project and group. Pick another connection to see its settings; what you typed for the previous one is kept and marked with `*`. **Apply** and **Save** save all that is marked.
- Drag connections or groups in that list to reorder them, or to put them into another group or project. `Ctrl` (`⌘`) and `Shift` select several. Dropping one on the name of a project takes it out of its group. Dragging to another project takes a connection out of the project it was dragged from; tick both under **Belongs to** to have it in both. Moves apply at once, without **Save**.

In the explorer, connections keep an order of your own: drag one, or press `Alt+↑` / `Alt+↓`.

## SSH

The **SSH** menu in the data source settings lists the hosts in this computer's `~/.ssh/config`. Pick one, and the host, port, user, private key, SSH agent and jump hosts (ProxyJump) come from the config. Later changes to the config apply on the next connection.

- Sign-in tries, in order: the private keys named in the config (or else `id_ed25519`, `id_ecdsa` and `id_rsa` in `~/.ssh`), the SSH agent, then the password.
- If a private key has a passphrase and is not in the agent, enter the passphrase on the **SSL / SSH** tab.
- For a host that is not listed, choose **Enter an SSH host…** and sign in with a private key (`~/.ssh/id_ed25519` by default), the SSH agent or a password.

For test machines whose host key changes often, the **SSL / SSH** tab has **Ignore host key checking**. The keys of the SSH host and its jump hosts are then neither checked nor recorded, so an impostor cannot be detected; do not use it in production. It is ticked automatically for a host with `StrictHostKeyChecking no` in the config, and goes back to checking when you pick another host. Keys marked as revoked in `known_hosts` are always refused.

The database host on the **General** tab is the address as seen from the SSH host, such as `localhost` or an internal name. For JDBC, write both the host and the port in the JDBC URL. SQLite (a file) and DynamoDB (an AWS web service) do not have this option.

More about it:

- `~/.ssh/config` support covers Include, wildcards, `Match` with host, originalhost, user and all, IdentityFile, IdentitiesOnly, IdentityAgent, HostKeyAlias and ProxyJump. `Match` is evaluated from top to bottom, so it does not see a `HostName` or `User` that comes after it. Jump hosts and the final host share one key passphrase; if theirs differ, use the SSH agent. ProxyCommand, `Match exec` and certificate sign-in are not supported: hosts with ProxyCommand are marked as unsupported, and other `Match` conditions never match.
- Over SSH, only the given database host is used; other nodes of a cluster are not. A MongoDB replica set is reached as the one server that is given, so give the primary to write. When a server such as an Oracle listener or Azure SQL sends the plugin on to another address, that is reached over the same SSH host. From a workspace on another machine, a JDBC driver can reach the one server its URL names first and nothing else, not even when that server sends it on. This needs Java 11 to 23: later versions cannot confine a driver, so there the plugin refuses, and the connection has to go out from this computer or use another Java.

How host keys are checked is under [Safety](safety.md#ssh-host-keys).

## Choose the databases to show

**Choose databases…**, in the settings or the connection's context menu, connects and lists every database the account can see. Tick those to show; with none ticked, all are shown. The explorer, the console and the other pickers then list only these, plus the default database of the connection. For Oracle the list holds schemas, for Cassandra and Keyspaces keyspaces.

This only shortens the lists. It is not a permission: SQL in the console can still name any database the account can reach.

## Sessions

The **Advanced** tab of the settings has:

- **Session**: one for each console (the default), or one for everything. With one, consoles, tables and the explorer see the same temporary tables and open transaction, and run one query at a time; rows you submit join a transaction that a console has open. Exports, copies and SQL files still use connections of their own, and so does each database of a server such as PostgreSQL, where a connection sees only one.
- **Close when idle**: after 10 minutes by default; 0 for never. An open transaction is never closed this way.
- **Keep alive**: asks the server something small at this interval, for networks that drop quiet connections. Off by default.
- **Run first**: SQL such as `SET …` for every new connection. A read-only connection accepts only settings of its own session here.

Changing the name, color, group or projects of a connection, or whether it needs care, leaves it connected. Other changes disconnect it, and ask first if a transaction is open.

## Copy a connection URL

The settings of a saved connection start with its URL, which follows the fields as you edit them. **Copy**, and **Copy URL** in the explorer's context menu, leave out the password, SSH settings, certificate files, and secret options such as a session token. A saved password cannot be shown or copied, only replaced. It is used only for the server it was entered for: after a change of the host, the port, the SSH host or the JDBC URL, enter it again. A host of `~/.ssh/config` goes by its name there, so leading that name to another machine is not noticed. Pasting another URL into the field updates the settings.

## The same connections on several computers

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
