import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { type Host, Service } from '../src/worker/service.ts'

/** Orca's side of the worker, kept in memory. */
export function fakeHost(
  o: { secrets?: boolean; workspaces?: Awaited<ReturnType<Host['workspaces']>>; machineOf?: Host['machineOf'] } = {}
): Host & {
  data: Map<string, unknown>
  secretData: Map<string, string>
  posts: { event: string; payload: unknown }[]
  opened: string[]
  state: string[]
  told: string[]
} {
  const data = new Map<string, unknown>(),
    secretData = new Map<string, string>(),
    posts: { event: string; payload: unknown }[] = [],
    opened: string[] = [],
    state: string[] = [],
    told: string[] = []
  return {
    data,
    secretData,
    posts,
    opened,
    state,
    told,
    storage: {
      get: async (k) => structuredClone(data.get(k) ?? null),
      set: async (k, v) => {
        data.set(k, JSON.parse(JSON.stringify(v)))
      },
      delete: async (k) => {
        data.delete(k)
      }
    },
    secrets: {
      available: async () => o.secrets !== false,
      get: async (k) => secretData.get(k) ?? null,
      set: async (k, v) => {
        if (o.secrets === false) throw new Error('unavailable')
        secretData.set(k, v)
      },
      delete: async (k) => {
        secretData.delete(k)
      }
    },
    post: (event, payload) => {
      posts.push({ event, payload })
    },
    status: (t) => {
      state.push(t)
    },
    log: () => {},
    // Within what the test run removes at its end.
    structures: mkdtempSync(join(tmpdir(), 'odbt-structure-')),
    notify: (title, body) => {
      told.push(`${title} | ${body}`)
    },
    workspaces: async () => (o.workspaces ?? []).map((w) => ({ place: w.local ? '' : w.project?.key, ...w })), // Orca refuses any path but one relative to the workspace.
    machineOf: o.machineOf ?? (async () => undefined),
    openFile: async (_w, p) => {
      if (isAbsolute(p) || p.split(/[\\/]/).includes('..')) throw new Error('path: path must be relative and inside the workspace')
      opened.push(p)
    }
  }
}
export async function start(o?: Parameters<typeof fakeHost>[0]) {
  const host = fakeHost(o),
    service = new Service(host)
  await service.start()
  const wait = async (id: string) => {
    for (;;) {
      const s = await service.methods['job.wait']({ id })
      if (s.done) return s
    }
  }
  return { host, service, m: service.methods, wait }
}
export type Harness = Awaited<ReturnType<typeof start>>
