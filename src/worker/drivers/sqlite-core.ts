import type { Cell, Column, Written } from '../../shared/types.ts'
import { kindOfType, literal } from '../../shared/dialects.ts'
import { DbError, type RunInfo, type RunOptions, type Sink, exactNumber, hex, unhex, quoted } from './base.ts'

interface Stmt {
  columns: { name: string; type: string | null }[]
  iterate(params: unknown[]): Iterator<unknown[]>
  run(params: unknown[]): number
}
interface Engine {
  prepare(sql: string): Stmt
  close(): void
  /** Unknown before Node 22.16. */ inTx(): boolean | undefined
}

/** Node (and Electron) carry node:sqlite, Bun carries bun:sqlite; neither needs a native add-on. */
async function openEngine(file: string, readOnly: boolean): Promise<Engine> {
  const node = await import('node:sqlite').catch(() => null)
  if (node?.DatabaseSync) {
    const db = new node.DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true, timeout: 5000 } as any)
    return {
      prepare(sql) {
        const s: any = db.prepare(sql)
        s.setReadBigInts(true)
        const columns = (typeof s.columns === 'function' ? s.columns() : []) as { name: string; type: string | null }[]
        const arrays = typeof s.setReturnArrays === 'function'
        if (arrays) s.setReturnArrays(true)
        return {
          columns,
          iterate: (p) => {
            const it = s.iterate(...p)
            return arrays
              ? it
              : (function* () {
                  for (const r of it) yield Object.values(r as object)
                })()
          },
          run: (p) => Number(s.run(...p).changes)
        }
      },
      close: () => db.close(),
      inTx: () => (db as any).isTransaction
    }
  }
  const bunName = 'bun:sqlite'
  const bun: any = await import(bunName).catch(() => null)
  if (!bun?.Database) throw new DbError('This Orca runtime has no SQLite engine')
  const db = new bun.Database(file, { readonly: readOnly, readwrite: !readOnly, create: !readOnly, safeIntegers: true })
  db.run('PRAGMA foreign_keys = ON')
  db.run('PRAGMA busy_timeout = 5000')
  return {
    prepare(sql) {
      const s = db.prepare(sql)
      const names = s.columnNames as string[]
      let types: (string | null)[] = []
      try {
        types = s.declaredTypes ?? []
      } catch {
        /* known only after a first run */
      }
      return {
        columns: names.map((name, i) => ({ name, type: types[i] ?? null })),
        iterate: (p) => (s.values(...p) as unknown[][])[Symbol.iterator](),
        run: (p) => Number(s.run(...p).changes)
      }
    },
    close: () => db.close(),
    inTx: () => db.inTransaction
  }
}

/** One open file. Every call blocks its thread while SQLite works, so this lives in a process of its own (sqlite-process.ts). */
export class LiteCore {
  private constructor(
    private readonly db: Engine,
    private readonly stopped: () => boolean
  ) {}
  static async open(file: string, readOnly: boolean, stopped: () => boolean): Promise<LiteCore> {
    let db = await openEngine(file, readOnly)
    // A write that was cut off is taken back by the next one to open the file, which a read-only connection may not do.
    if (readOnly)
      try {
        db.prepare('SELECT count(*) FROM sqlite_master').iterate([]).next()
      } catch (e) {
        db.close()
        if (!/readonly/i.test((e as Error).message)) throw new DbError((e as Error).message, quoted(e))
        const rw = await openEngine(file, false)
        try {
          rw.prepare('SELECT count(*) FROM sqlite_master').iterate([]).next()
        } finally {
          rw.close()
        }
        db = await openEngine(file, true)
      }
    return new LiteCore(db, stopped)
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const params = (o.params ?? []).map((p) =>
      p.value === null
        ? null
        : typeof p.value === 'boolean'
          ? Number(p.value)
          : p.kind === 'binary'
            ? new Uint8Array(unhex(String(p.value)))
            : p.kind === 'number' && typeof p.value === 'string' && /^-?\d+$/.test(p.value)
              ? BigInt(p.value)
              : p.kind === 'number' && Number.isFinite(Number(p.value))
                ? Number(p.value)
                : p.value
    )
    let own = false
    const halt = () => {
      if (this.stopped()) throw new DbError('Cancelled')
    }
    try {
      const s = this.db.prepare(sql)
      // A stop is noticed only after SQLite returns. In a transaction the write can still be taken back then.
      if (/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(insert|update|delete|replace|with|create|alter|drop|reindex)\b/i.test(sql)) {
        try {
          this.exec('BEGIN')
          own = true
        } catch {
          /* already in one */
        }
      }
      const info = s.columns.length ? await this.rows(s, params, sink, o, halt) : { affected: s.run(params) }
      halt()
      if (own) {
        this.exec('COMMIT')
        own = false
      }
      return info
    } catch (e: any) {
      if (own) {
        try {
          this.exec('ROLLBACK')
        } catch {
          /* SQLite ended it itself */
        }
      }
      throw e instanceof DbError
        ? e
        : new DbError(e.message, { code: e.errcode ? String(e.errcode) : (e.code ?? ''), pos: near(sql, e.message), ...quoted(e) })
    }
  }
  private async rows(s: Stmt, params: unknown[], sink: Sink, o: RunOptions, halt: () => void): Promise<RunInfo> {
    const it = s.iterate(params)
    try {
      let first = it.next()
      halt()
      const columns = s.columns.map((c, i): Column => {
        const v = first.done ? null : first.value[i]
        const kind = c.type
          ? kindOfType(c.type)
          : v instanceof Uint8Array
            ? 'binary'
            : typeof v === 'number' || typeof v === 'bigint'
              ? 'number'
              : 'text'
        // Types are advice in SQLite, so a boolean column still holds 0 and 1.
        return {
          name: c.name,
          type:
            c.type ??
            (v === null
              ? ''
              : v instanceof Uint8Array
                ? 'BLOB'
                : typeof v === 'bigint'
                  ? 'INTEGER'
                  : typeof v === 'number'
                    ? 'REAL'
                    : 'TEXT'),
          kind: kind === 'bool' ? 'number' : kind
        }
      })
      sink.columns(columns)
      let left = o.maxRows ?? Infinity,
        batch: Cell[][] = []
      while (!first.done && left > 0) {
        batch.push(first.value.map<unknown>(o.written ? written : convert) as Cell[])
        left--
        if (batch.length >= 500) {
          const more = await sink.rows(batch)
          batch = []
          if (!more) break
          halt()
        }
        if (left > 0) first = it.next()
      }
      if (batch.length) await sink.rows(batch)
      return {}
    } finally {
      it.return?.()
    }
  }
  exec(sql: string): void {
    this.db.prepare(sql).run([])
  }
  close(): void {
    this.db.close()
  }
  inTx(): boolean | undefined {
    return this.db.inTx()
  }
}
function near(sql: string, message: string): number {
  const t = /near "([^"]+)"/.exec(message)?.[1]
  return t ? sql.indexOf(t) + 1 : 0
}
function written(v: unknown): Written | null {
  if (v === null || v === undefined) return null
  if (v instanceof Uint8Array) return { sql: `X'${hex(v).slice(2)}'` }
  // A real without a point would become an integer.
  if (typeof v === 'number')
    return {
      sql: Number.isFinite(v) ? (Object.is(v, -0) ? '-0.0' : /[.e]/.test(String(v)) ? String(v) : `${v}.0`) : v > 0 ? '9e999' : '-9e999'
    }
  return { sql: typeof v === 'bigint' ? String(v) : literal('sqlite', v as string, 'TEXT', 'text') }
}
function convert(v: unknown): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'bigint') return exactNumber(v.toString())
  if (v instanceof Uint8Array) return hex(v)
  // Neither messages nor JSON have an infinity.
  return typeof v === 'number' && !Number.isFinite(v) ? String(v) : (v as Cell)
}
