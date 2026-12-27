# Workspaces on other machines

**English** · [繁體中文](zh-TW/remote-workspaces.md)

In a workspace on an SSH host or a paired Orca server, connections go out from that machine: `localhost` is that machine, and it has to reach the database. A SQLite file is one on that machine, and `~/…` is the home folder there. DynamoDB is always reached from this computer.

## How the plugin gets there

- There is nothing to choose: the plugin asks Orca's own `orca` command which machine the workspace is on, and goes there over SSH from the computer Orca runs on. The line below the project says **Via …**. Sign-in works as described under [Connect through SSH](connections.md#ssh), and the machine must allow TCP forwarding. Nothing is installed there; the only thing left there is the file of the workbench.
- **Without SSH**, or when the SSH host cannot be reached, a terminal that Orca opens on that machine carries the connections instead. It shows as a tab named **Database** in a workspace there; closing it ends them, and it closes by itself a minute after the last one. What goes through it is encrypted, as Orca keeps what terminals show. It is slower: about 0.3 seconds for each question and answer. Later connections try SSH again.
- The workbench in the main area, SQLite files, and connections over a terminal need a Node.js on that machine: the one Orca brings along, the desktop app, or your own, 22.13 or newer for SQLite. Windows machines are reached over SSH only, and not for SQLite files or the workbench.
- Until a machine is found or chosen, or when it cannot be reached, nothing connects. The plugin never goes out from this computer instead, unless you choose **Not that machine: connect from this computer**, or tick **Always connect from this computer** for one connection on its **SSL / SSH** tab, or on the **General** tab for a SQLite file.

## Which SSH host is taken

- For a paired server it tries the hosts in `~/.ssh/config` with the name or the address it has in Orca, and the address itself with your user name, port 22 and the usual keys. A host counts only when it proves to be that machine: signed in, it has to answer with the computer name its Orca reports. So the account must be allowed to run commands. This is done once; then it is remembered. If the machine was given another name in Orca's settings, or several machines have that name, no host counts until you choose one. Of two with the same computer name, one that cannot be signed in to at that moment is not noticed, and the other is taken: give each machine its own name, or choose the host. A paired server on this same computer needs no SSH.
- A host added to Orca over SSH is found in `~/.ssh/config` by the name it has in Orca. If the two names differ, choose it to use SSH. Where Orca reports no computer name for it, that name alone decides, so do not give a host in Orca the name of another one in that file.
- When nothing works, the explorer names the machine and the reason, and **Pick a machine…** lets you choose a host or enter the SSH password. Click **Via …** to choose another way, which is then the only one tried; **Automatic** goes back. A choice counts for everything on that machine; one made with version 0.8.0, or before Orca could tell which machine it is, only for that project.

## Connections, passwords and sessions

- **One list**: a project on several machines has the same connections and groups on all of them. Plugins are not told which projects belong together, so this goes by the name of the project, or of its folder on a paired server. If two that only share a name are taken for one, choose **Separate from “…” on other machines** in the context menu of the project name above the list, while the one on the other machine is in view. Two projects of one name on this computer or on one SSH host are not joined. On a paired server they cannot be told apart, so separate them there.
- Sessions, transactions and sidebar tabs belong to the machine they were opened on.
- **Passwords stay on this computer.** For `localhost` and other loopback addresses, each machine has a password of its own, as each is another server; for any other address, one password is used from everywhere. An SSH host set in the connection itself comes after the machine, and its keys stay on this computer too.
- Which machine a workspace uses is kept only on this computer, not in a synced folder.
- The traffic passes through that machine. For production, set SSL of the connection to **Encrypt and verify the certificate**, so that a compromised machine can neither read it nor pose as the database.
