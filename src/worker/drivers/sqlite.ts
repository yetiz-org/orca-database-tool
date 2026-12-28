import { fork } from 'node:child_process'
import { basename } from 'node:path'
import type { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { Cell, TableInfo } from '../../shared/types.ts'
import { quoteId } from '../../shared/dialects.ts'
import {
  DbError,
  LOST,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  planTree,
  query,
  tryQuery,
  within
} from './base.ts'
import { Line } from '../line.ts'
import type { FromLite, ToLite } from './sqlite-process.ts'

/** Where SQLite runs: never in the worker itself, as a long query would hold up every other database. */
interface Side {
  send(m: ToLite): void
  stop(on: boolean): void
  /** Ends it at once; false where that cannot be done. */ kill(): boolean
  /** Milliseconds it may take to hear of a stop. */ patience?: number
  /** Batches of rows it may send before the first is answered. */ ahead?: number
  end(): Promise<unknown>
}
type Hear = { message(m: FromLite): void; gone(e: Error): void }
const lost = () => new DbError(LOST, { code: 'LOST' })

/** Only a plain Node or Bun, or an Electron told to act as Node, runs a script. Any other program would start itself a second time. */
const canFork = () =>
  process.versions['electron'] ? process.env['ELECTRON_RUN_AS_NODE'] === '1' : /^(node|bun)(\.exe)?$/i.test(basename(process.execPath))
/** SQLite cannot be interrupted from outside, but a process can be ended: the file is let go and an unfinished write is taken back by SQLite's journal. */
function inProcess(h: Hear): Promise<Side | undefined> {
  return new Promise((ok) => {
    let up = false
    const p = fork(fileURLToPath(new URL('./sqlite-process.mjs', import.meta.url)), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: process.execArgv.filter((a) => !a.startsWith('--inspect'))
    })
    const timer = setTimeout(() => {
      p.kill('SIGKILL')
      ok(undefined)
    }, 5000)
    const down = () => {
      clearTimeout(timer)
      if (up) h.gone(lost())
      else ok(undefined)
    }
    p.on('error', down)
    p.on('exit', down)
    p.on('message', (m: FromLite) => {
      if (!('ready' in m)) {
        h.message(m)
        return
      }
      up = true
      clearTimeout(timer)
      ok({
        send: (x) => {
          if (p.connected) p.send(x, () => {})
        },
        stop: (on) => {
          if (on && p.connected) p.send({ do: 'stop' } satisfies ToLite, () => {})
        },
        kill: () => p.kill('SIGKILL'),
        end: () =>
          new Promise((done) => {
            if (p.exitCode !== null || p.signalCode !== null) done(0)
            else {
              p.once('exit', done)
              p.kill('SIGKILL')
            }
          })
      })
    })
  })
}
function inThread(h: Hear): Side {
  const flag = new Int32Array(new SharedArrayBuffer(4)),
    w = new Worker(new URL('./sqlite-process.mjs', import.meta.url), { workerData: { stop: flag } })
  w.on('message', (m: FromLite) => {
    if (!('ready' in m)) h.message(m)
  })
  w.on('error', (e) => h.gone(e as Error))
  w.on('exit', () => h.gone(lost()))
  // A thread is left to finish, take its write back and let go of the file.
  return {
    send: (m) => w.postMessage(m),
    stop: (on) => {
      Atomics.store(flag, 0, on ? 1 : 0)
    },
    kill: () => {
      w.postMessage({ do: 'close' } satisfies ToLite)
      w.unref()
      return false
    },
    end: () => w.terminate()
  }
}

/** On another machine: each message is a line of JSON. */
async function far(open: () => Promise<Duplex>, h: Hear): Promise<Side> {
  const s = await open(),
    decoder = new StringDecoder()
  let rest: string[] = []
  s.on('data', (b: Buffer) => {
    const l = decoder.write(b).split('\n')
    rest.push(l[0]!)
    for (const next of l.slice(1)) {
      h.message(JSON.parse(rest.join('')))
      rest = [next]
    }
  })
  s.on('close', () => h.gone(lost()))
  return {
    send: (m) => {
      if (!s.destroyed) s.write(`${JSON.stringify(m)}\n`)
    },
    stop: (on) => {
      if (on && !s.destroyed) s.write(`${JSON.stringify({ do: 'stop' } satisfies ToLite)}\n`)
    },
    kill: () => {
      s.destroy()
      return true
    },
    patience: 3000,
    ahead: 3,
    end: async () => s.destroy()
  }
}

class LiteConnection implements Connection {
  version = ''
  open = true
  private side!: Side
  private tx: boolean | undefined
  /** No more rows are wanted of what runs now. */ private enough = false
  /** Messages are dealt with one after the other. */ private turn: Promise<void> = Promise.resolve()
  private waiting: { sink?: Sink; ok: (i: RunInfo) => void; fail: (e: Error) => void } | undefined
  private constructor() {}
  static async connect(cfg: ConnectConfig): Promise<LiteConnection> {
    const { file } = cfg.source
    if (!file) throw new DbError('Choose a database file')
    const c = new LiteConnection(),
      hear: Hear = {
        message: (m) => {
          c.turn = c.turn.then(() => c.on(m))
        },
        gone: (e) => c.gone(e)
      }
    c.side = cfg.far ? await far(cfg.far.lite, hear) : ((canFork() ? await inProcess(hear) : undefined) ?? inThread(hear))
    Line.here?.also(() => {
      c.side.kill()
      c.gone(new DbError('The connection is closed'))
    })
    try {
      await c.ask({
        do: 'open',
        file,
        readOnly: !!cfg.source.readOnly,
        create: cfg.options['create'] === 'true',
        ...(cfg.far ? { on: cfg.far.name } : {})
      })
      c.version = `SQLite ${(await query(c, 'SELECT sqlite_version() AS v'))[0]!['v']}`
    } catch (e) {
      await c.close()
      throw e
    }
    return c
  }
  private async on(m: FromLite): Promise<void> {
    const w = this.waiting
    if (!w || 'ready' in m) return
    if ('columns' in m) {
      w.sink?.columns(m.columns)
      return
    }
    if ('rows' in m) {
      if (this.enough) return
      try {
        this.enough = !(await w.sink?.rows(m.rows as Cell[][]))
      } catch (e) {
        this.enough = true
        w.fail(e as Error)
      }
      this.side.send({ do: 'more', more: !this.enough })
      return
    }
    this.waiting = undefined
    this.tx = m.tx
    if ('error' in m) w.fail(new DbError(m.error.message, m.error))
    else w.ok(m.done)
  }
  private gone(e: Error): void {
    this.open = false
    const w = this.waiting
    this.waiting = undefined
    w?.fail(e)
  }
  private ask(m: ToLite, sink?: Sink): Promise<RunInfo> {
    if (!this.open) return Promise.reject(lost())
    this.side.stop(false)
    return new Promise((ok, fail) => {
      this.waiting = { ...(sink ? { sink } : {}), ok, fail }
      this.side.send(m)
    })
  }
  run(sql: string, sink: Sink, options: RunOptions = {}): Promise<RunInfo> {
    this.enough = false
    return this.ask({ do: 'run', sql, options, ...(this.side.ahead ? { ahead: this.side.ahead } : {}) }, sink)
  }
  async cancel(): Promise<void> {
    if (!this.waiting) return
    this.side.stop(true)
    for (let n = 0; n < (this.side.patience ?? 400) / 20 && this.waiting; n++) await new Promise((ok) => setTimeout(ok, 20))
    if (this.waiting) {
      this.side.kill()
      // What it was writing is taken back with the journal, unless it had just been done.
      this.gone(new DbError('Cancelled'))
    }
  }
  async close(): Promise<void> {
    if (!this.open) return
    if (this.waiting) {
      await this.cancel()
      if (!this.open) return
    }
    const done = this.ask({ do: 'close' })
    this.open = false
    await within(done, 1000)
    await within(this.side.end(), 1000)
  }
  /** A failed statement may have ended it. */
  inTx(): boolean | undefined {
    return this.tx
  }
  async begin(): Promise<void> {
    await this.ask({ do: 'exec', sql: 'BEGIN' })
  }
  async commit(): Promise<void> {
    await this.ask({ do: 'exec', sql: 'COMMIT' })
  }
  async rollback(): Promise<void> {
    await this.ask({ do: 'exec', sql: 'ROLLBACK' })
  }
}

export const sqlite: Driver = {
  params: 'question',
  connect: (cfg) => LiteConnection.connect(cfg),
  async schemas(c) {
    return (await query(c, 'PRAGMA database_list')).map((r) => ({ name: r['name'], current: r['name'] === 'main' }))
  },
  async objects(c, schema) {
    return (
      await query(
        c,
        `SELECT name, type, tbl_name FROM ${quoteId('sqlite', schema)}.sqlite_master WHERE type IN ('table','view','trigger') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name`
      )
    ).map((r) => ({ name: r['name'], kind: r['type'], ...(r['type'] === 'trigger' ? { detail: r['tbl_name'] } : {}) }))
  },
  async describe(c, schema, table) {
    const s = quoteId('sqlite', schema),
      out: TableInfo[] = []
    for (const o of await query(
      c,
      `SELECT name, type, sql FROM ${s}.sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'${table === undefined ? '' : ' AND name = ?'} ORDER BY name`,
      table === undefined ? [] : [table]
    )) {
      const n = quoteId('sqlite', o['name']),
        t: TableInfo = { schema, name: o['name'], kind: o['type'], columns: [], indexes: [], foreignKeys: [] }
      const pk: { at: number; name: string }[] = []
      for (const r of await query(c, `PRAGMA ${s}.table_xinfo(${n})`)) {
        if (r['hidden'] === 1) continue
        if (r['pk']) pk.push({ at: Number(r['pk']), name: r['name'] })
        t.columns.push({
          name: r['name'],
          type: r['type'] ?? '',
          nullable: !r['notnull'] && !r['pk'],
          default: r['dflt_value'],
          ...(r['hidden'] >= 2 ? { generated: true } : {})
        })
      }
      if (pk.length) t.primaryKey = { columns: pk.sort((a, b) => a.at - b.at).map((x) => x.name) }
      if (pk.length === 1 && /\bautoincrement\b/i.test(o['sql'] ?? '')) t.columns.find((x) => x.name === pk[0]!.name)!.auto = true
      if (/\bwithout\s+rowid\s*(,|$)/i.test(o['sql'] ?? '')) t.suffix = 'WITHOUT ROWID'
      if (t.kind === 'table') {
        for (const i of await query(c, `PRAGMA ${s}.index_list(${n})`)) {
          if (i['origin'] === 'pk') continue
          const cols = (await query(c, `PRAGMA ${s}.index_info(${quoteId('sqlite', i['name'])})`)).map((r) => r['name'] as string | null)
          const def = (await query(c, `SELECT sql FROM ${s}.sqlite_master WHERE type = 'index' AND name = ?`, [i['name']]))[0]?.['sql']
          t.indexes.push({
            name: i['name'],
            columns: cols.map((x) => x ?? '(expression)'),
            unique: !!i['unique'],
            ...(i['origin'] === 'u' ? { constraint: i['name'] } : {}),
            ...(def && (i['partial'] || cols.includes(null)) ? { def } : {})
          })
        }
        for (const r of await query(c, `PRAGMA ${s}.foreign_key_list(${n})`)) {
          const name = `fk_${o['name']}_${r['id']}`
          let k = t.foreignKeys.find((x) => x.name === name)
          if (!k)
            t.foreignKeys.push(
              (k = { name, columns: [], refTable: r['table'], refColumns: [], onDelete: r['on_delete'], onUpdate: r['on_update'] })
            )
          k.columns.push(r['from'])
          if (r['to']) k.refColumns.push(r['to'])
        }
      }
      out.push(t)
    }
    // A foreign key without target columns points at the primary key.
    for (const t of out)
      for (const f of t.foreignKeys)
        if (!f.refColumns.length)
          f.refColumns =
            out.find((x) => x.name === f.refTable)?.primaryKey?.columns ??
            (await tryQuery(c, `PRAGMA ${s}.table_info(${quoteId('sqlite', f.refTable)})`)).filter((r) => r['pk']).map((r) => r['name'])
    return out
  },
  async ddl(c, ref) {
    const rows = await query(
      c,
      `SELECT sql FROM ${quoteId('sqlite', ref.schema ?? 'main')}.sqlite_master WHERE sql IS NOT NULL AND (name = ?1 AND type = ?2 OR (?2 = 'table' AND tbl_name = ?1 AND type IN ('index','trigger'))) ORDER BY type <> ?2, type, name`
        .replaceAll('?1', '?')
        .replaceAll('?2', '?'),
      [ref.name, ref.kind, ref.kind, ref.name, ref.kind]
    )
    return rows.map((r) => `${r['sql']};`).join('\n\n') || undefined
  },
  async explain(c, sql) {
    return planTree(
      await query(c, `EXPLAIN QUERY PLAN ${sql}`),
      (r) => r['id'],
      (r) => r['parent'],
      (r) => ({ label: r['detail'], children: [] })
    )
  }
}
