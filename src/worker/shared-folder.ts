import { randomUUID } from 'node:crypto'
import { type FSWatcher, watch } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { DataSource, OddFile } from '../shared/types.ts'
import { DbError } from './drivers/base.ts'
import { expandHome } from './ssh-config.ts'

const NAME = 'orca-database-tool',
  /** Without it the folder is not there yet, or not mounted: that must not look as if every connection were gone. */
  MARK = 'database-tool.json',
  FORMAT = 1,
  /** What an id must be to name a file, which must not end up elsewhere. */
  ID = /^[\w-]{1,64}$/
const PATIENCE = 10_000
const noAnswer = () => new DbError('The folder does not answer')
/** Gives up on a drive that does not answer. */
export async function answered<T>(p: Promise<T>): Promise<T> {
  let late: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, no) => {
        late = setTimeout(() => no(noAnswer()), PATIENCE)
      })
    ])
  } finally {
    clearTimeout(late)
  }
}
interface Task {
  since: number
  done: Promise<unknown>
  trying: boolean
}
const busy = new Map<string, Task>()
/** What hangs keeps one of the four threads Node has for files and names of hosts, and must not take them all. So there is one task at a time for each path, whoever asks, and two in all for what the connections in use do not depend on. */
export async function alone<T>(path: string, trying: boolean, f: () => Promise<T>): Promise<T> {
  const asked = Date.now()
  for (;;) {
    const own = busy.get(path),
      tried = [...busy.values()].filter((b) => b.trying),
      first = own ? [own] : trying && tried.length >= 2 ? tried : []
    if (!first.length) break
    // The rest are not going to end either, or whoever asked has given up.
    const left = Math.min(Math.max(...first.map((b) => b.since)), asked) + PATIENCE - Date.now()
    if (left <= 0) throw noAnswer()
    let late: NodeJS.Timeout | undefined
    await Promise.race([...first.map((b) => b.done), new Promise((ok) => (late = setTimeout(ok, left)))])
    clearTimeout(late)
  }
  const p = f(),
    free = () => busy.delete(path)
  busy.set(path, { since: Date.now(), done: p.then(free, free), trying })
  return p
}

interface Entry {
  source: DataSource
  /** Its place in the list. */
  order: number
  /** Whether it has a password, which each computer keeps for itself. */
  password?: boolean
}
const text = (e: Entry) => JSON.stringify(e, null, 2) + '\n'
/** In one step, and under a name no reader takes for a connection until then. */
async function put(path: string, data: string): Promise<void> {
  const tmp = `${path}.${randomUUID().slice(0, 8)}.tmp`
  try {
    await writeFile(tmp, data, { mode: 0o600 })
    await rename(tmp, path)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}
/** One level deep, so that a difference can be named. */
const flat = (s: object): Map<string, string> =>
  new Map(
    Object.entries(s).flatMap(([k, v]) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.entries(v).map(([k2, v2]) => [`${k}.${k2}`, JSON.stringify(v2)] as [string, string])
        : [[k, JSON.stringify(k === 'projects' ? (v as { name: string }[]).map((p) => p.name) : v)] as [string, string]]
    )
  )
function differences(a: DataSource, b: DataSource): [string, string, string][] {
  const x = flat(a),
    y = flat(b)
  return [...new Set([...x.keys(), ...y.keys()])]
    .filter((k) => k !== 'id' && x.get(k) !== y.get(k))
    .map((k) => [k, x.get(k) ?? '', y.get(k) ?? ''])
}

/** Connections in a folder that a sync program carries between computers. Each has a file of its own, so changes to two of them never meet. */
export class SharedFolder {
  private entries = new Map<string, Entry>()
  private copies = new Map<string, Entry>()
  /** Connections whose own file cannot be read. */
  private lost = new Set<string>()
  private inode = 0
  private watched = 0
  /** Until it is the one in use. */
  trying = true
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  /** `check` returns what is known of a data source, or throws. */
  constructor(
    readonly dir: string,
    private readonly check: (s: DataSource) => DataSource
  ) {}
  /** The folder of its own inside the one that was picked. */
  static at(picked: string): string {
    const p = expandHome(picked.trim()).replace(/(?<=[^/\\:])[/\\]+$/, '')
    if (!isAbsolute(p)) throw new DbError('Enter the whole path of the folder, or one that starts with ~/')
    return basename(p) === NAME ? p : join(p, NAME)
  }

  /** Whether it is one already. Fails when that cannot be told, or when a version made it that keeps things in another way. */
  exists(): Promise<boolean> {
    return alone(this.dir, this.trying, () => this.marked())
  }
  private async marked(): Promise<boolean> {
    const mark = await readFile(join(this.dir, MARK), 'utf8').catch((e) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return
      throw new DbError(`The folder cannot be read: ${e.message}`)
    })
    if (mark === undefined) return false
    let format: unknown
    try {
      format = JSON.parse(mark).format
    } catch {
      throw new DbError(`The folder cannot be read: ${MARK} is damaged`)
    }
    if (format !== FORMAT) throw new DbError('A newer version of the plugin keeps connections in this folder; update the plugin')
    return true
  }
  create(): Promise<void> {
    return alone(this.dir, this.trying, () => this.make())
  }
  private async make(): Promise<void> {
    if (await this.marked()) return
    await mkdir(this.dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== 'EEXIST') throw new DbError(`The folder cannot be made: ${e.message}`)
    })
    await put(join(this.dir, MARK), JSON.stringify({ format: FORMAT }) + '\n')
  }
  /** What is there now, in order. `odd`: files that need a look; `lost`: the connections whose own file cannot be read. */
  read(): Promise<{ sources: DataSource[]; odd: OddFile[]; lost: Set<string> }> {
    return alone(this.dir, this.trying, () => this.scan())
  }
  private async scan() {
    if (!(await this.marked())) throw new DbError('The folder with the connections is not there', { code: 'NO_FOLDER' })
    const entries = new Map<string, Entry>(),
      copies = new Map<string, Entry>(),
      odd: OddFile[] = [],
      lost = new Set<string>()
    this.inode = (await stat(this.dir)).ino
    // One by one: a drive that hangs must not take every thread there is for files.
    for (const file of await readdir(this.dir)) {
      // iCloud leaves this in place of one it has not fetched.
      const away = /^\.(.+)\.json\.icloud$/.exec(file)
      if (away) {
        lost.add(away[1]!)
        odd.push({ file, reason: 'iCloud has not downloaded it yet' })
      }
      if (!file.endsWith('.json') || file.startsWith('.') || file === MARK) continue
      const id = file.slice(0, -5)
      try {
        const x = JSON.parse(await readFile(join(this.dir, file), 'utf8'))
        // Another copy of the mark.
        if (x?.format !== undefined) continue
        if (!x?.source) throw new Error('There is no connection in it')
        const source = this.check(x.source)
        if (!ID.test(source.id)) throw new Error('Its id cannot name a file')
        const e: Entry = { source, order: Number(x.order) || 0, ...(x.password === true ? { password: true } : {}) }
        ;(source.id === id ? entries : copies).set(source.id === id ? id : file, e)
      } catch (e: any) {
        // Gone since the list was read.
        if (e.code === 'ENOENT') continue
        odd.push({ file, reason: e.message })
        lost.add(id)
      }
    }
    for (const [file, { source }] of copies) {
      const own = entries.get(source.id)?.source,
        differs = own && differences(own, source)
      if (differs?.length !== 0) odd.push({ file, name: source.name, ...(differs ? { differs } : {}) })
    }
    this.entries = entries
    this.copies = copies
    this.lost = lost
    return {
      sources: [...entries.values()].sort((a, b) => a.order - b.order || (a.source.id < b.source.id ? -1 : 1)).map((e) => e.source),
      odd: odd.sort((a, b) => (a.file < b.file ? -1 : 1)),
      lost
    }
  }
  hasPassword(id: string): boolean {
    return !!this.entries.get(id)?.password
  }
  /** `list`: all connections as they shall be; only the files of `changed` are written, and those of `gone` removed. */
  write(list: DataSource[], changed: Map<string, { password?: boolean }>, gone: string[]): Promise<void> {
    return alone(this.dir, this.trying, () => this.save(list, changed, gone))
  }
  private async save(list: DataSource[], changed: Map<string, { password?: boolean }>, gone: string[]): Promise<void> {
    const at = (i: number) => (list[i] && !changed.has(list[i]!.id) ? this.entries.get(list[i]!.id)?.order : undefined)
    const stuck = [...changed.keys()].find((id) => this.lost.has(id))
    if (stuck) throw new DbError(`The file ${stuck}.json in the folder with the connections cannot be read`)
    let orders = new Map<string, number>(),
      last = -Infinity
    for (const [i, s] of list.entries()) {
      let own = at(i),
        next: number | undefined
      const stays = own !== undefined
      if (own === undefined) {
        for (let k = i + 1; k < list.length && next === undefined; k++) next = at(k)
        const was = this.entries.get(s.id)?.order
        own =
          was !== undefined && was > last && (next === undefined || was < next)
            ? was
            : next === undefined
              ? (last === -Infinity ? 0 : last) + 1
              : last === -Infinity
                ? next - 1
                : (last + next) / 2
      }
      // No room left between two of them.
      if (stays ? own < last : own <= last || own >= (next ?? Infinity)) {
        orders = new Map(list.map((x, n) => [x.id, n + 1]))
        break
      }
      orders.set(s.id, (last = own))
    }
    for (const s of list) {
      const was = this.entries.get(s.id),
        c = changed.get(s.id),
        order = orders.get(s.id)!
      // One whose file cannot be read stays as it is.
      if (!c && (!was || was.order === order)) continue
      if (!ID.test(s.id)) throw new DbError(`${s.name} has a name that no file can have`)
      const password = c?.password ?? was?.password,
        e: Entry = { source: c ? s : was!.source, order, ...(password ? { password } : {}) }
      if (was && text(was) === text(e)) continue
      await put(join(this.dir, `${s.id}.json`), text(e))
      this.entries.set(s.id, e)
    }
    for (const id of gone) {
      await rm(join(this.dir, `${id}.json`), { force: true })
      this.entries.delete(id)
    }
  }
  /** Puts another version of one that is there beside it, for the person to choose. */
  async putBeside(source: DataSource): Promise<void> {
    await put(join(this.dir, `${source.id}.${randomUUID().slice(0, 8)}.json`), text({ source, order: 0 }))
  }
  /** Whether it is there just so; `shown` gives the projects the names they have here. Undefined when it is not there at all. */
  same(s: DataSource, shown: (s: DataSource) => DataSource): boolean | undefined {
    const own = this.entries.get(s.id)?.source
    return own && !differences(shown(own), shown(s)).length
  }
  /** Ends a conflict: `use` puts the copy in place of the connection. The copy goes either way. */
  async settle(file: string, use: boolean): Promise<void> {
    await this.read()
    const copy = this.copies.get(file)
    if (!copy) throw new DbError('This file is no longer there')
    if (use) {
      const was = this.entries.get(copy.source.id)
      await put(join(this.dir, `${copy.source.id}.json`), text(was ? { ...was, source: copy.source } : copy))
    }
    await rm(join(this.dir, file), { force: true })
  }
  /** Tells of changes, shortly after the last of several. */
  follow(changed: () => void): void {
    if (this.watcher && this.watched === this.inode) return
    // The folder was replaced by another of its name.
    this.unfollow()
    this.watched = this.inode
    try {
      this.watcher = watch(this.dir, { persistent: false }, () => {
        clearTimeout(this.timer)
        this.timer = setTimeout(changed, 300)
      })
      this.watcher.on('error', () => this.unfollow())
    } catch {
      // Some network drives cannot tell; it is read again when a window asks.
    }
  }
  unfollow(): void {
    clearTimeout(this.timer)
    this.watcher?.close()
    this.watcher = undefined
  }
}
/** The folders to go on with from what was typed so far. */
export async function foldersFrom(typed: string): Promise<string[]> {
  const cut = Math.max(typed.lastIndexOf('/'), typed.lastIndexOf('\\')) + 1,
    parent = typed.slice(0, cut)
  if (!isAbsolute(expandHome(parent))) return []
  const l = await alone(expandHome(parent), true, () => readdir(expandHome(parent), { withFileTypes: true }).catch(() => []))
  return l
    .filter((x) => !x.name.startsWith('.') && x.name.toLowerCase().startsWith(typed.slice(cut).toLowerCase()) && x.isDirectory())
    .map((x) => parent + x.name)
    .sort()
    .slice(0, 50)
}
export const isFolder = (p: string): Promise<boolean> =>
  stat(p).then(
    (s) => s.isDirectory(),
    () => false
  )
