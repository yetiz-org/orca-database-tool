import type { Cell, Column, ObjRef, RowChange } from '../shared/types.ts'
import { DbError } from './drivers/base.ts'

export type DiffStatus = 'added' | 'changed' | 'removed'
export interface DiffRow {
  status: DiffStatus
  /** As it is in the source, and in the target. */ a?: Cell[]
  b?: Cell[]
  /** Columns that differ. */ at?: number[]
}
export interface DataDiff {
  ds: string
  ref: ObjRef
  where?: string
  columns: Column[]
  key: string[]
  rows: DiffRow[]
  same: number
}

const MAX_TEXT = 300e6,
  MAX_ROWS = 100_000
/** JSON without the spaces between its parts. */
function bare(s: string): string {
  let out = '',
    from = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 34) {
      for (i++; i < s.length && s.charCodeAt(i) !== 34; i++) if (s.charCodeAt(i) === 92) i++
    } else if (c === 32 || (c >= 9 && c <= 13)) {
      out += s.slice(from, i)
      from = i + 1
    }
  }
  return out + s.slice(from)
}
/** The same value has several spellings: 1.50 and 1.5, a fraction of zeros, spaces in JSON. */
export function canon(v: Cell, kind: Column['kind']): Cell {
  if (v === null) return null
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (kind === 'bool' && typeof v === 'string' && /^(true|false|t|f|0|1)$/i.test(v)) return /^(true|t|1)$/i.test(v) ? '1' : '0'
  const s = String(v)
  if (kind === 'number') {
    const m = /^([+-]?)0*(\d*)(?:\.(\d*?)0*)?$/.exec(s)
    if (m) {
      const n = `${m[2] || '0'}${m[3] ? `.${m[3]}` : ''}`
      return m[1] === '-' && n !== '0' ? `-${n}` : n
    }
    const f = Number(s)
    return Number.isFinite(f) ? String(f) : s
  }
  if (kind === 'date')
    return s
      .replace('T', ' ')
      .replace(/(\.\d*?)0+(?=\D|$)/, '$1')
      .replace(/\.(?=\D|$)/, '')
      .replace(/(\d\d:\d\d:\d\d)(Z$|[+-]\d\d(:?00)?$)/, (_, at: string, z: string) => at + (z === 'Z' ? '+00' : z.slice(0, 3)))
      .replace(/^(\d{4,}-\d\d-\d\d) 00:00:00$/, '$1')
  if (kind === 'json') return bare(s)
  if (kind === 'binary') return s.toLowerCase()
  return s
}

/** Collects the target's rows, then meets them with the source's, in any order. */
export class DataDiffer {
  private readonly target = new Map<string, string>()
  private readonly keys: number[]
  private size = 0
  readonly rows: DiffRow[] = []
  same = 0
  /** Oracle keeps no empty text: it is NULL there. */
  constructor(
    private readonly columns: Column[],
    key: string[],
    private readonly emptyIsNull = false
  ) {
    this.keys = key.map((k) => columns.findIndex((c) => c.name === k))
  }
  private id(r: Cell[]): string {
    return JSON.stringify(
      this.keys.map((i) => {
        const v = this.canon(r[i]!, this.columns[i]!.kind)
        return v === null ? null : String(v)
      })
    )
  }
  private canon(v: Cell, kind: Column['kind']): Cell {
    return this.emptyIsNull && v === '' ? null : canon(v, kind)
  }
  addTarget(rows: Cell[][]): void {
    for (const r of rows) {
      const id = this.id(r),
        text = JSON.stringify(r)
      if (this.target.has(id)) throw new DbError(`The chosen key is not unique in the target: ${id}`)
      this.target.set(id, text)
      this.size += text.length
      if (this.size > MAX_TEXT) throw new DbError('The target table is too large to compare at once; use a filter')
    }
  }
  private readonly met = new Set<string>()
  addSource(rows: Cell[][]): void {
    for (const a of rows) {
      const id = this.id(a),
        text = this.target.get(id)
      if (this.met.has(id)) throw new DbError(`The chosen key is not unique in the source: ${id}`)
      this.met.add(id)
      if (text === undefined) {
        this.keep({ status: 'added', a })
        continue
      }
      const b = JSON.parse(text) as Cell[],
        at = this.columns
          .map((c, i) => (this.canon(a[i]!, c.kind) === this.canon(b[i]!, c.kind) ? -1 : i))
          .filter((i) => i >= 0 && !this.keys.includes(i))
      this.target.delete(id)
      if (at.length) this.keep({ status: 'changed', a, b, at })
      else this.same++
    }
  }
  finish(): void {
    for (const text of this.target.values()) this.keep({ status: 'removed', b: JSON.parse(text) as Cell[] })
    this.target.clear()
    this.met.clear()
  }
  private keep(r: DiffRow): void {
    if (this.rows.length >= MAX_ROWS) throw new DbError('More than 100,000 rows differ; use a filter, or copy the table')
    this.rows.push(r)
  }
}
/** Throws if a row that is about to change is no longer what was compared. Give it the target's rows, then call the result. */
export function stillSame(d: DataDiff, only: DiffStatus[]): { add(rows: Cell[][]): void; end(): void } {
  const at = d.key.map((k) => d.columns.findIndex((c) => c.name === k)),
    id = (r: Cell[]) => JSON.stringify(at.map((i) => r[i])),
    want = new Map(d.rows.filter((r) => r.b && only.includes(r.status)).map((r) => [id(r.b!), JSON.stringify(r.b)]))
  const stop = () => {
    throw new DbError('The target changed after the comparison. Nothing was saved; compare again.', { code: 'STALE' })
  }
  return {
    add: (rows) => {
      for (const r of rows) {
        const k = id(r),
          w = want.get(k)
        if (w === undefined) continue
        if (w !== JSON.stringify(r)) stop()
        want.delete(k)
      }
    },
    end: () => {
      if (want.size) stop()
    }
  }
}
/** The edits that make the target like the source. Deletes come first, so a unique value is free before it is used again. */
export function diffChanges(d: DataDiff, only: DiffStatus[]): RowChange[] {
  const at = new Map(d.columns.map((c, i) => [c.name, i])),
    key = (r: Cell[]) => Object.fromEntries(d.key.map((k) => [k, r[at.get(k)!]!])),
    pick = (s: DiffStatus) => (only.includes(s) ? d.rows.filter((r) => r.status === s) : [])
  return [
    ...pick('removed').map((r): RowChange => ({ type: 'delete', key: key(r.b!) })),
    ...pick('changed').map((r): RowChange => ({
      type: 'update',
      key: key(r.b!),
      values: Object.fromEntries(r.at!.map((i) => [d.columns[i]!.name, r.a![i]!]))
    })),
    ...pick('added').map((r): RowChange => ({ type: 'insert', values: Object.fromEntries(d.columns.map((c, i) => [c.name, r.a![i]!])) }))
  ]
}
