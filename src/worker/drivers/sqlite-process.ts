import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import type { Column } from '../../shared/types.ts'
import type { RunInfo, RunOptions } from './base.ts'
import { LiteCore } from './sqlite-core.ts'

export type ToLite =
  | { do: 'open'; file: string; readOnly: boolean }
  | { do: 'run'; sql: string; options: RunOptions }
  | { do: 'exec'; sql: string }
  | { do: 'more'; more: boolean }
  | { do: 'stop' }
  | { do: 'close' }
export type FromLite =
  | { ready: true }
  | { done: RunInfo; tx?: boolean }
  | { error: { message: string; code?: string; pos?: number }; tx?: boolean }
  | { columns: Column[] }
  | { rows: unknown[][] }

// A process of its own where the runtime can start one, a thread of the worker otherwise (see sqlite.ts).
const flag = (workerData as { stop?: Int32Array } | null)?.stop
const say = (m: FromLite) => {
  if (isMainThread) process.send?.(m)
  else parentPort!.postMessage(m)
}
const end = () => {
  if (isMainThread) process.exit(0)
  else parentPort!.close()
}
const tx = (): { tx?: boolean } => {
  const v = db?.inTx()
  return v === undefined ? {} : { tx: v }
}
const fail = (e: any) =>
  say({ error: { message: e.message, ...(e.code ? { code: String(e.code) } : {}), ...(e.pos ? { pos: e.pos } : {}) }, ...tx() })
let db: LiteCore | undefined,
  stop = false,
  more: ((v: boolean) => void) | undefined
const on = async (m: ToLite): Promise<void> => {
  try {
    if (m.do === 'more') more?.(m.more)
    else if (m.do === 'stop') stop = true
    else if (m.do === 'open') {
      db = await LiteCore.open(m.file, m.readOnly, () => stop || (!!flag && Atomics.load(flag, 0) === 1))
      say({ done: {} })
    } else if (m.do === 'close') {
      try {
        db?.close()
      } catch {
        /* the file is let go with the process */
      }
      say({ done: {} })
      end()
    } else if (m.do === 'exec') {
      db!.exec(m.sql)
      say({ done: {}, ...tx() })
    } else {
      stop = false
      say({
        done: await db!.run(
          m.sql,
          {
            columns: (columns) => say({ columns }),
            rows: (rows) =>
              new Promise<boolean>((ok) => {
                more = ok
                say({ rows })
              })
          },
          m.options
        ),
        ...tx()
      })
    }
  } catch (e) {
    fail(e)
  }
}
if (isMainThread) {
  process.on('message', (m) => {
    void on(m as ToLite)
  })
  process.on('disconnect', () => process.exit(0))
  // While SQLite works this process hears nothing, not even that the plugin is gone. A thread keeps watch, or an endless query would outlive Orca.
  new Worker(
    `const parent = ${process.ppid}; setInterval(() => { try { process.kill(parent, 0) } catch (e) { if (e.code === 'ESRCH') process.kill(process.pid, 'SIGKILL') } }, 1000)`,
    { eval: true }
  ).unref()
} else
  parentPort!.on('message', (m: ToLite) => {
    void on(m)
  })
say({ ready: true })
