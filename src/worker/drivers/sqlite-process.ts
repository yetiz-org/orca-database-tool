import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import type { Column } from '../../shared/types.ts'
import { type RunInfo, type RunOptions, theirsOf } from './base.ts'
import { LiteCore } from './sqlite-core.ts'

export type ToLite =
  | {
      do: 'open'
      file: string
      readOnly: boolean
      /** Makes a new one. */ create: boolean
      /** The name of another machine. */ on?: string
    }
  | { do: 'run'; sql: string; options: RunOptions; /** Batches to send before the first of them is answered. */ ahead?: number }
  | { do: 'exec'; sql: string }
  | { do: 'more'; more: boolean }
  | { do: 'stop' }
  | { do: 'close' }
export type FromLite =
  | { ready: true }
  | { done: RunInfo; tx?: boolean }
  | { error: { message: string; code?: string; pos?: number; theirs?: string }; tx?: boolean }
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
  say({
    error: {
      message: e.message,
      ...(e.code ? { code: String(e.code) } : {}),
      ...(e.pos ? { pos: e.pos } : {}),
      ...(theirsOf(e) ? { theirs: theirsOf(e)! } : {})
    },
    ...tx()
  })
let db: LiteCore | undefined,
  stop = false,
  more: ((v: boolean) => void) | undefined,
  /** Batches that may go out unasked, or none are wanted any more. */ credit = 0,
  enough = false
const on = async (m: ToLite): Promise<void> => {
  try {
    if (m.do === 'more') {
      if (more) more(m.more)
      else if (m.more) credit++
      else enough = true
      more = undefined
    } else if (m.do === 'stop') stop = true
    else if (m.do === 'open') {
      const file = m.file.replace(/^~(?=[/\\])/, homedir())
      if (file !== ':memory:' && !m.create && !existsSync(file))
        throw new Error(`File not found${m.on ? ` on ${m.on}` : ''}: ${file}. Set the option create = true to make a new database.`)
      db = await LiteCore.open(file, m.readOnly, () => stop || (!!flag && Atomics.load(flag, 0) === 1))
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
      stop = enough = false
      credit = m.ahead ?? 0
      more = undefined
      say({
        done: await db!.run(
          m.sql,
          {
            columns: (columns) => say({ columns }),
            rows: (rows) =>
              new Promise<boolean>((ok) => {
                say({ rows })
                if (enough) ok(false)
                else if (!credit) more = ok
                else {
                  credit--
                  // What has come meanwhile is heard first.
                  setImmediate(() => ok(!enough))
                }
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
