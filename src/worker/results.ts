import { randomUUID } from 'node:crypto'
import type { Cell, Column } from '../shared/types.ts'

const MAX_BYTES = 256 * 1024 * 1024
/** Longest cell text sent to a grid; the full value is fetched on demand. */
const CELL_LIMIT = 2000
const PAGE_BYTES = 700_000

interface StoredResult {
  id: string
  columns: Column[]
  rows: Cell[][]
  bytes: number
  truncated: boolean
}

/** Query results kept for paging, oldest dropped first. */
export class Results {
  private readonly map = new Map<string, StoredResult>()
  private bytes = 0
  create(columns: Column[]): StoredResult {
    const r: StoredResult = { id: randomUUID(), columns, rows: [], bytes: 0, truncated: false }
    this.map.set(r.id, r)
    return r
  }
  /** False once this result alone fills the store. */
  push(r: StoredResult, rows: Cell[][]): boolean {
    for (const row of rows) {
      let n = 40
      for (const c of row) n += typeof c === 'string' ? c.length * 2 + 16 : 8
      r.bytes += n
      this.bytes += n
      r.rows.push(row)
    }
    for (const [id, old] of this.map) {
      if (this.bytes <= MAX_BYTES) break
      if (old !== r) this.drop(id)
    }
    return this.bytes <= MAX_BYTES
  }
  get(id: string): StoredResult {
    const r = this.map.get(id)
    if (!r) throw new Error('This result is no longer in memory; run the query again')
    this.map.delete(id)
    this.map.set(id, r)
    return r
  }
  drop(id: string): void {
    const r = this.map.get(id)
    if (r) {
      this.bytes -= r.bytes
      this.map.delete(id)
    }
  }
}

/** Rows cut to what one answer can carry. */
export function trimPage(rows: Cell[][], offset = 0): { rows: Cell[][]; cut: string[]; full: boolean } {
  const out: Cell[][] = [],
    cut: string[] = []
  let size = 0
  for (const [r, row] of rows.entries()) {
    const line = row.map((c, i): Cell => {
      if (typeof c === 'string' && c.length > CELL_LIMIT) {
        cut.push(`${offset + r},${i}`)
        return c.slice(0, CELL_LIMIT)
      }
      return c
    })
    size += line.reduce<number>((n, c) => n + (typeof c === 'string' ? c.length + 3 : 6), 4)
    if (out.length && size > PAGE_BYTES) return { rows: out, cut, full: false }
    out.push(line)
  }
  return { rows: out, cut, full: true }
}
