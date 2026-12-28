import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Project } from '../shared/types.ts'
import { type RpcReply, type RpcRequest, splitParts } from '../shared/rpc.ts'
import { theirsOf } from './drivers/base.ts'
import { cacheDir } from './drivers/jdbc.ts'
import { machineOf } from './machine.ts'
import { type Host, Service } from './service.ts'
import { sweep } from './transfer.ts'

let service: Service | undefined

// Node 20 lacks this; the SQL Server driver uses it.
;(Promise as any).withResolvers ??= () => {
  let resolve, reject
  const promise = new Promise((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const host: Host = {
    storage: { get: (k) => orca.storage.get(k), set: (k, v) => orca.storage.set(k, v), delete: (k) => orca.storage.delete(k) },
    secrets: {
      available: async () => (await orca.host.call('secrets.protection')).status === 'os-keyring',
      get: (k) => orca.secrets.get(k),
      set: (k, v) => orca.secrets.set(k, v),
      delete: (k) => orca.secrets.delete(k)
    },
    post: (event, payload) => {
      try {
        orca.panels.post(event, payload)
      } catch {
        /* no panel is open */
      }
    },
    status: (text, tone) => {
      orca.host.call('statusBar.update', { id: 'connections', text, tone }).catch(() => {})
    },
    log: (m) => orca.log(m),
    // Tests have a home of their own.
    structures: join(process.env['ODBT_HOME'] || cacheDir(), 'structure'),
    notify: (title, body) => {
      orca.host.call('notifications.show', { title, body }).catch(() => {})
    },
    async workspaces() {
      const [listed, now] = await Promise.all([
          orca.host.call('workspace.list').then(
            (r) => r.workspaces,
            () => undefined
          ),
          orca.host.call('workspace.readContext')
        ]),
        all = listed ?? [],
        id = now?.workspaceId
      const list = all.map((w) => ({
        id: w.id,
        path: w.path,
        name: w.name,
        local: !w.hostId || w.hostId === 'local',
        // Without an identity of its own, the workspace in focus is named by project and path.
        focused: !!id && [w.id, `${w.projectId}::${w.path}`].includes(id),
        place: placeOf(w.hostId),
        project: projectOf(w) as Project | undefined
      }))
      if (!id || list.some((w) => w.focused)) return list
      // Orca never lists a workspace of a paired server, but names it by project and path as well.
      const [, projectId, path = ''] = /^([^:]+)::(.+?)(?:::workspace:[0-9a-f-]{36})?$/.exec(id) ?? [],
        at = { id, path, name: now.displayName, local: false, focused: true }
      // The home of a bot is a folder, which is a project by itself; Orca lists those of this computer only.
      if (!projectId) {
        const bot = listed && id.startsWith('folder:')
        return [
          ...list,
          {
            ...at,
            project: bot ? { key: id, name: now.displayName } : undefined,
            place: bot ? id : /^identity:\w+:local:/.test(id) ? '' : undefined
          }
        ]
      }
      const beside = all.find((w) => w.projectId === projectId),
        known = beside
          ? undefined
          : (await orca.host.call('project.list').catch(() => undefined))?.projects.find((x) => x.id === projectId),
        there = beside ?? known
      return [
        ...list,
        {
          ...at,
          project: { key: projectId, name: beside?.project || known?.name || repoFolder(path) || now.displayName },
          // Orca does not say which paired server it is on, so this goes by the project there; `machineOf` finds out.
          place: there ? placeOf(there.hostId) : listed && projectId
        }
      ]
    },
    machineOf,
    openFile: async (workspaceId, path) => {
      await orca.host.call('editor.open', { workspaceId, path })
    }
  }
  // A driver's background task that fails must not end every other session with it.
  process.on('unhandledRejection', (e) => orca.log(`Background error: ${(e as Error)?.message ?? e}`))
  const s = (service = new Service(host))
  void sweep().catch(() => {})
  const ready = s.start()
  ready.then(
    () => s.agents.start(),
    () => {}
  )
  ready.catch((e: Error) => orca.log(`Could not read saved data sources: ${e.message}`))
  const handle = createRpc(s, ready, (m) => orca.log(m))
  orca.panels.handle('rpc', (input) => handle(input as unknown as RpcRequest) as Promise<any>)
  orca.commands.register('open-workbench', async () => {
    await ready
    const r = await s.methods['workbench.open']({})
    if (r.opened) return 'Database workbench opened'
    return r.reason === 'remote'
      ? `This workspace is on another machine: use + → Database Workbench in its tab bar${r.why ? ` (${r.why})` : ''}`
      : 'Open a workspace first'
  })
}
/** Empty for this computer. */
const placeOf = (hostId: string | null): string => (!hostId || hostId === 'local' ? '' : hostId)
/** The name a repository goes by on another machine, from the path of its folder or of a worktree where Orca and others put those. */
export const repoFolder = (path: string): string | undefined =>
  (/[\\/]workspaces[\\/]([^\\/]+)[\\/][^\\/]+$/.exec(path) ?? /([^\\/]+)[\\/]\.worktrees[\\/][^\\/]+$/.exec(path))?.[1] ??
  path.split(/[\\/]/).findLast(Boolean)
/** Worktrees of one repository belong together; a folder that is in no project is one by itself. */
export function projectOf(w: {
  name: string
  path: string
  hostId: string | null
  project?: string | null
  projectId?: string | null
}): Project {
  return { key: w.projectId || `${w.hostId ?? 'local'}|path:${w.path}`, name: w.project || w.name }
}
export async function deactivate(): Promise<void> {
  await service?.stop()
  service = undefined
}

/** Answers one envelope at a time; long parameters and answers arrive in parts. */
export function createRpc(
  s: Service,
  ready: Promise<void>,
  log: (m: string) => void,
  /** Orca gives up a request after two minutes, and a save can wait longer than that for the lock of another. */ patience = 50_000
): (r: RpcRequest) => Promise<RpcReply> {
  const inbox = new Map<string, { parts: string[]; at: number }>(),
    outbox = new Map<string, { parts: string[]; at: number }>(),
    late = new Map<string, Promise<RpcReply>>()
  const expire = (m: typeof inbox) => {
    for (const [k, v] of m) if (Date.now() - v.at > 5 * 60_000) m.delete(k)
  }
  /** The answer, or the name to ask for it by. */
  const soon = async (id: string, work: Promise<RpcReply>): Promise<RpcReply> => {
    let t: NodeJS.Timeout | undefined
    const r = await Promise.race([
      work,
      new Promise<void>((ok) => {
        t = setTimeout(ok, patience)
      })
    ])
    clearTimeout(t)
    if (r) return r
    if (!late.has(id)) {
      late.set(id, work)
      void work.then(() => setTimeout(() => late.delete(id), 5 * 60_000).unref())
    }
    return { wait: id }
  }
  return async (r) => {
    if (r.wait) {
      const work = late.get(r.wait)
      return work ? soon(r.wait, work) : { error: { message: 'This answer has expired' } }
    }
    return soon(randomUUID(), answer(r))
  }
  async function answer(r: RpcRequest): Promise<RpcReply> {
    try {
      if (r.put) {
        expire(inbox)
        if ((!inbox.has(r.put.id) && inbox.size >= 50) || r.put.i >= 1000) throw new Error('Too much data in one request')
        const e = inbox.get(r.put.id) ?? { parts: [], at: 0 }
        e.parts[r.put.i] = r.put.s
        e.at = Date.now()
        inbox.set(r.put.id, e)
        return {}
      }
      if (r.get) {
        const e = outbox.get(r.get.id),
          part = e?.parts[r.get.i]
        if (part === undefined) throw new Error('This answer has expired')
        if (r.get.i === e!.parts.length - 1) outbox.delete(r.get.id)
        return { s: part }
      }
      const method = Object.hasOwn(s.methods, r.m ?? '') ? (s.methods as Record<string, (p: any) => Promise<unknown>>)[r.m!] : undefined
      if (!method) throw new Error(`Unknown request ${r.m}`)
      let text = r.p ?? '{}'
      if (r.pc) {
        text = inbox.get(r.pc)?.parts.join('') ?? '{}'
        inbox.delete(r.pc)
      }
      await ready
      const parts = splitParts(JSON.stringify((await method(JSON.parse(text))) ?? null))
      if (parts.length === 1) return { s: parts[0]! }
      expire(outbox)
      const id = randomUUID()
      outbox.set(id, { parts, at: Date.now() })
      return { s: parts[0]!, more: { id, n: parts.length } }
    } catch (e: any) {
      if (!(e instanceof Error)) e = new Error(String(e))
      if (e.name === 'TypeError' || e.name === 'ReferenceError') log(e.stack ?? e.message)
      return {
        error: {
          message: e.message || String(e.code ?? 'Unknown error'),
          ...(e.code ? { code: String(e.code) } : {}),
          ...(e.pos ? { pos: e.pos } : {}),
          ...(theirsOf(e) ? { theirs: theirsOf(e) } : {})
        }
      }
    }
  }
}
