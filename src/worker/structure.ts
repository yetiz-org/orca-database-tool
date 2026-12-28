import { createHash, randomUUID } from 'node:crypto'
import { access, constants, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DataSource, TableInfo } from '../shared/types.ts'
import { within } from './drivers/base.ts'

/** So long what was read counts as what there is. */
const FRESH = 5 * 60_000
/** Nobody asked for it for so long. */
const GONE = 90 * 24 * 60 * 60_000
const VERSION = 2
const hash = (o: unknown) => createHash('sha256').update(JSON.stringify(o)).digest('hex').slice(0, 24)

/** A schema, and how one gets to it: behind another address, or from another machine, is another database. */
export interface Where {
  /** Of the connection, without the machine. */ id: string
  ds: string
  source: Partial<DataSource>
  /** What it is reached over; nothing while that is not known. */ way: string | undefined
  catalog: string | undefined
  schema: string
}
/** A read, by when it began. */
export interface Turn {
  of: number | undefined
  at: number
  turn: number
  /** That of the schema when it began. To be waited for before the database is asked, or it may be a later one. */ mark: Promise<
    string | null | undefined
  >
}
export interface KeptStructure {
  tables: TableInfo[]
  /** When it began to be read. */ at: number
  /** It has to be read again: it is from a file, was read too long ago, or somebody asked for that. */ old: boolean
  /** Somebody did. */ asked: boolean
}
/** A type without the values it allows. What does not end properly is left out. */
const bare = (type: string): string => {
  const values = /\b(?:enum\d*|set)\s*(?=\()/gi
  let out = '',
    from = 0
  for (; values.exec(type); values.lastIndex = from) {
    out += type.slice(from, values.lastIndex).trimEnd()
    let depth = 0,
      i = values.lastIndex
    do {
      const c = type[i++]
      if (c === '(') depth++
      else if (c === ')') depth--
      else if (c === "'") while (i < type.length && type[i++] !== "'") if (type[i - 1] === '\\') i++
    } while (depth && i < type.length)
    from = i
  }
  return out + type.slice(from)
}
/** What completion needs. Defaults, comments and conditions are free text, in which anything may stand, so they are not written down. */
const plain = (t: TableInfo): TableInfo => ({
  ...(t.schema ? { schema: t.schema } : {}),
  name: t.name,
  kind: t.kind,
  columns: t.columns.map(({ name, type, nullable }) => ({ name, type: bare(type), nullable })),
  indexes: [],
  foreignKeys: t.foreignKeys.map(({ name, columns, refSchema, refTable, refColumns }) => ({
    name,
    columns,
    ...(refSchema ? { refSchema } : {}),
    refTable,
    refColumns
  })),
  ...(t.primaryKey ? { primaryKey: { columns: t.primaryKey.columns } } : {})
})
export interface Notes {
  get(name: string): Promise<unknown>
  set(name: string, mark: string): Promise<void>
  delete(name: string): Promise<void>
}
/** Of a schema, whichever way it is reached: by its folder and the begin of its files. */
const markOf = (folder: string, file: string) => `structureMark.${folder}.${file.slice(0, 24)}`
const FILE = /^[0-9a-f]{24}-[0-9a-f]{8}\.json/
/** The tables and columns of schemas as they were read last: whole for some minutes, and their names, types and keys in files of this computer. */
export class Structures {
  /** Counts what is begun and what is asked for, as two may fall into one moment. */
  private order = 0
  private clock = 0
  private readonly outdated = new Map<string, number>()
  /** The latest one that was taken, by schema. */
  private readonly latest = new Map<string, number>()
  private readonly recent = new Map<string, { id: string; at: number; mark: Turn['mark']; tables: TableInfo[]; timer: NodeJS.Timeout }>()
  /** Goes up when a connection is changed or deleted: what was asked for before is about something else. */
  private readonly turns = new Map<string, number>()
  /** What is written and removed for a connection, one after the other. */
  private readonly queue = new Map<string, Promise<void>>()
  /** Schemas the database does not tell of any more, though a file may still do. */
  private readonly no = new Set<string>()
  /** Connections whose files are on their way out. */
  private readonly leaving = new Map<string, number>()
  /** Refusals that could not be put down yet, by schema. It is tried again until they are. */
  private readonly owed = new Map<string, () => Promise<void>>()
  private again: NodeJS.Timeout | undefined
  /** Marks that are on their way, however long it takes. */
  private readonly flying = new Map<string, number>()
  /** Marks that no file tells of, by connection. */
  private readonly loose = new Map<string, Set<string>>()
  /** Until then nobody waits for the marks again, as they gave no answer. */
  private hangs = 0
  private stopped = false
  constructor(
    private readonly dir: string | undefined,
    /** Keeps the marks, and not in that folder. */ private readonly notes?: Notes,
    /** So long an answer may take, in ms. */ private readonly patience = 1000,
    /** After so long it is tried again, in ms. */ private readonly rest = 30_000
  ) {}
  /** A database is read meanwhile, and must not wait for ever. */
  private async soon<T>(ask: (n: Notes) => Promise<T>): Promise<T> {
    if (!this.notes || Date.now() < this.hangs) throw new Error('no answer')
    let t: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        ask(this.notes),
        new Promise<never>((_, no) => {
          t = setTimeout(() => {
            this.hangs = Date.now() + 60 * this.patience
            no(new Error('no answer'))
          }, this.patience)
        })
      ])
    } finally {
      clearTimeout(t)
    }
  }
  /** What was kept of a schema counts as long as this is the same as when it was read. Every refusal gives it one that there never was, so it does not matter which of several windows is the last to say so. Undefined where nobody knows. */
  private async mark(w: Where): Promise<string | null | undefined> {
    if (!this.notes) return null
    try {
      const x = await this.soon((n) => n.get(markOf(hash(w.id), this.key(w))))
      return typeof x === 'string' ? x : null
    } catch {
      return undefined
    }
  }
  /** `there`: whether what tells of the mark still is. */
  private async change(name: string, there: () => Promise<boolean>): Promise<void> {
    if (!this.notes) return
    const count = (n: number) => this.flying.set(name, (this.flying.get(name) ?? 0) + n)
    await this.soon((n) => {
      count(1)
      return n
        .set(name, randomUUID())
        .then(async () => {
          // Another window deleted the connection while this was on its way.
          if (!(await there())) await n.delete(name)
        })
        .finally(() => count(-1))
    })
  }
  /** Removes a file. An empty one stays while there is a mark, as nobody would find that without it. `good`: nobody needs the mark any more. */
  private async drop(folder: string, f: string, good: boolean): Promise<void> {
    const file = join(this.dir!, folder, f),
      name = markOf(folder, f)
    // At once, whatever becomes of the mark.
    await writeFile(file, '').catch(() => {})
    if (this.notes && (await this.soon((n) => n.get(name))) != null) {
      if (!good) return
      await this.soon((n) => n.delete(name))
    }
    // One that is still on its way would come after that.
    if (!this.flying.get(name)) await rm(file, { force: true })
  }
  private owe(key: string, f: () => Promise<void>): void {
    if (this.stopped) return
    this.owed.set(key, f)
    if (this.again) return
    this.again = setTimeout(async () => {
      this.again = undefined
      for (const [key, f] of [...this.owed]) {
        this.owed.delete(key)
        await f().catch(() => this.owed.has(key) || this.owe(key, f))
      }
    }, this.rest)
    this.again.unref?.()
  }
  private folder(id: string): string {
    return join(this.dir!, hash(id))
  }
  key(w: Where): string {
    return `${hash([w.ds, w.source, w.catalog ?? '', w.schema])}-${hash([w.way]).slice(0, 8)}`
  }
  /** Whether somebody asked to read it again since; `turn` is its place in the order. */
  asked(w: Where, turn: number): boolean {
    return turn < Math.max(this.outdated.get(hash([w.ds])) ?? 0, this.outdated.get(hash([w.ds, w.catalog ?? '', w.schema])) ?? 0)
  }
  async get(w: Where): Promise<KeptStructure | undefined> {
    const key = this.key(w),
      gone = () => !this.dir || this.no.has(key) || this.leaving.has(w.id),
      state = () => `${this.latest.get(key)} ${this.turns.get(w.id)}`,
      last = state(),
      now = this.recent.get(key)
    if (!now && gone()) return undefined
    let x: { v: number; at: number; mark: string | null; tables: TableInfo[] } | undefined
    if (!now)
      try {
        const file = join(this.folder(w.id), `${key}.json`)
        // One that could neither be removed nor emptied may have been refused, and there may have been no way to say so.
        await Promise.any([file, this.folder(w.id)].map((f) => access(f, constants.W_OK)))
        x = JSON.parse(await readFile(file, 'utf8'))
      } catch {
        return undefined
      }
    const was = now ? await now.mark : x!.mark,
      // Asked last, as another window may have been refused just now.
      mark = await this.mark(w)
    // Something newer came meanwhile.
    if (state() !== last) return this.get(w)
    // One of an earlier start comes before all.
    const asked = this.asked(w, this.latest.get(key) ?? 0)
    // Without an answer nobody knows whether it still holds, and the database is asked.
    if (mark === undefined || was !== mark) return undefined
    if (now) return { tables: now.tables, at: now.at, old: asked || Date.now() - now.at > FRESH, asked }
    return !gone() && x!.v === VERSION && Array.isArray(x!.tables) ? { tables: x!.tables, at: x!.at, old: true, asked } : undefined
  }
  /** To be called before a schema is read. */
  begin(w: Where): Turn {
    // Its time tells one from another, so no two have the same.
    return { of: this.turns.get(w.id), at: (this.clock = Math.max(Date.now(), this.clock + 1)), turn: ++this.order, mark: this.mark(w) }
  }
  /** Whether nothing that began later was taken, and the connection is still the same. */
  private valid(w: Where, key: string, { of, turn }: Turn): boolean {
    return !this.stopped && this.turns.get(w.id) === of && (this.latest.get(key) ?? 0) <= turn
  }
  /** Takes what was read. */
  async keep(w: Where, turn: Turn, tables: TableInfo[]): Promise<void> {
    const key = this.key(w),
      { at } = turn
    if (!this.valid(w, key, turn)) return
    this.latest.set(key, turn.turn)
    clearTimeout(this.recent.get(key)?.timer)
    const timer = setTimeout(() => this.recent.delete(key), FRESH)
    timer.unref?.()
    this.recent.set(key, { id: w.id, at, mark: turn.mark, tables, timer })
    await this.next(w.id, async () => {
      if (!this.dir || !this.valid(w, key, turn)) return
      const mark = await turn.mark
      // It could not be told from one that was refused.
      if (mark === undefined) return
      const file = join(this.folder(w.id), `${key}.json`),
        part = `${file}.${randomUUID()}`
      try {
        await mkdir(this.folder(w.id), { recursive: true, mode: 0o700 })
        await writeFile(part, JSON.stringify({ v: VERSION, at, mark, tables: tables.map(plain) }), { mode: 0o600 })
        await rename(part, file)
        // Unless it was refused while this was written.
        if (this.valid(w, key, turn)) this.no.delete(key)
      } catch {
        // It only saves time.
        await rm(part, { force: true }).catch(() => {})
      }
    })
  }
  /** The database does not tell any more, so what it said before is not to be shown either. Whether there is something that may be shown just now. */
  async refused(w: Where, turn: Turn): Promise<boolean> {
    const key = this.key(w)
    if (!this.valid(w, key, turn)) return false
    const recent = this.recent.get(key),
      known = this.no.has(key)
    this.latest.set(key, turn.turn)
    clearTimeout(recent?.timer)
    this.recent.delete(key)
    this.no.add(key)
    let there = false,
      named = false
    const folder = hash(w.id),
      file = this.dir && join(this.folder(w.id), `${key}.json`),
      gone = () =>
        this.next(w.id, async () => {
          // Unless it was read anew, or belongs to nobody any more.
          if (this.latest.get(key) !== turn.turn || this.turns.get(w.id) !== turn.of) return
          if (file) {
            there ||= await stat(file).then(
              (x) => x.size > 0,
              (e) => e.code !== 'ENOENT'
            )
            // Its name stays, so that the mark is found when the connection goes.
            named = await mkdir(this.folder(w.id), { recursive: true, mode: 0o700 })
              .then(() => writeFile(file, '', { mode: 0o600 }))
              .then(
                () => true,
                () => false
              )
            if (!named) await rm(file, { force: true }).catch(() => {})
          }
          // That holds for a file that is still there, for what other windows know, and for what they are reading.
          // Without a name in the folder only this window knows of the mark.
          if (!named) this.loose.set(w.id, (this.loose.get(w.id) ?? new Set()).add(markOf(folder, key)))
          await this.change(markOf(folder, key), async () =>
            named
              ? stat(file as string).then(
                  () => true,
                  (e) => e.code !== 'ENOENT'
                )
              : this.turns.get(w.id) === turn.of
          )
        })
    this.owed.delete(key)
    await gone().catch(() => this.owe(key, gone))
    return !!recent || (!known && there)
  }
  private next(id: string, f: () => Promise<void>): Promise<void> {
    const all = (this.queue.get(id) ?? Promise.resolve()).then(f, f).finally(() => {
      if (this.queue.get(id) === all) this.queue.delete(id)
    })
    this.queue.set(id, all)
    return all
  }
  /** All that is known of a connection, or one schema of it. */
  outdate(ds: string, one?: { catalog?: string | undefined; schema: string }): void {
    this.outdated.set(hash(one ? [ds, one.catalog ?? '', one.schema] : [ds]), ++this.order)
  }
  /** The connection leads elsewhere, or is gone for good. */
  async forget(id: string, good = false): Promise<void> {
    this.turns.set(id, (this.turns.get(id) ?? 0) + 1)
    for (const [k, x] of this.recent)
      if (x.id === id) {
        clearTimeout(x.timer)
        this.recent.delete(k)
      }
    if (good) {
      // Also while nobody waits for an answer: this needs none.
      for (const name of this.loose.get(id) ?? []) if (this.notes) await within(this.notes.delete(name), this.patience)
      this.loose.delete(id)
    }
    if (!this.dir) return
    this.leaving.set(id, (this.leaving.get(id) ?? 0) + 1)
    await this.next(id, async () => {
      const folder = hash(id)
      for (const f of await readdir(this.folder(id)).catch(() => [])) await this.drop(folder, f, good).catch(() => {})
      await rmdir(this.folder(id)).catch(() => {})
      const n = this.leaving.get(id)! - 1
      if (n) this.leaving.set(id, n)
      else this.leaving.delete(id)
    })
  }
  stop(): void {
    this.stopped = true
    clearTimeout(this.again)
    for (const x of this.recent.values()) clearTimeout(x.timer)
    this.recent.clear()
  }
  /** Removes what nobody read for a long time, and what is left of connections that are gone. */
  async sweep(ids: string[]): Promise<void> {
    if (!this.dir) return
    const known = new Set(ids.map(hash))
    for (const d of await readdir(this.dir).catch(() => []))
      if (/^[0-9a-f]{24}$/.test(d))
        try {
          const at = join(this.dir, d)
          for (const f of await readdir(at)) {
            const { size, mtimeMs } = await stat(join(at, f))
            if (FILE.test(f) && (size ? Date.now() - mtimeMs > GONE : !known.has(d))) await this.drop(d, f, !known.has(d))
          }
          // Only once it is empty.
          await rmdir(at)
        } catch {
          // There is something left in it.
        }
  }
}
