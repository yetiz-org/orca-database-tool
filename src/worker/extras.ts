import { isMy, isPg, numbered, qualify, quoteId, written } from '../shared/dialects.ts'
import { type Part, addForeignKeys, copyParts, indexDdl, indexSort } from '../shared/sqlgen.ts'
import { UNREAD } from '../shared/diff.ts'
import type { CheckInfo, ColumnMap, DbKind, ForeignKeyInfo, IndexInfo, ObjInfo, ObjRef, TableInfo } from '../shared/types.ts'
import type { Connection, Driver } from './drivers/base.ts'
import { mentions, sourceText } from './dump.ts'
import { moved, unowned } from './script.ts'
import { numbersAt, quiet, rowNumber } from './transfer.ts'

interface Place {
  conn: Connection
  driver: Driver
  source: { kind: DbKind }
}
/** A table that is being copied. */
export interface Copied {
  table: TableInfo
  to: ObjRef
  map?: ColumnMap[] | undefined
}
interface Relations {
  indexes: IndexInfo[]
  foreignKeys: ForeignKeyInfo[]
  checks: CheckInfo[]
  /** What the other table cannot have. */
  left: string[]
}

export const KINDS: Record<'views' | 'routines', ObjInfo['kind'][]> = {
  views: ['view', 'matview'],
  routines: ['function', 'aggregate', 'procedure', 'package', 'synonym']
}
/** In these an index has its name to itself in the whole schema, not only in its table. */
const ONE_NAME: DbKind[] = ['postgres', 'cockroachdb', 'greenplum', 'redshift', 'oracle', 'sqlite']
const asIs = (x: Copied) =>
  x.to.name === x.table.name && (!x.map || x.table.columns.every((c) => x.map!.some((m) => m.from === c.name && m.to === c.name)))

/** Indexes, keys and checks of a table, written for its copy. `beside`: the copy is made next to it, in the same schema. */
export function relations(x: Copied, all: Copied[], a: DbKind, b: DbKind, parts: Part[], beside: boolean): Relations {
  const { table: t, to } = x,
    able = copyParts(a, b),
    can = able.filter((p) => parts.includes(p)),
    out: Relations = { indexes: [], foreignKeys: [], checks: [], left: [] },
    there = (y: Copied | undefined, names: string[]) => {
      const l = names.map((n) => (y?.map ? y.map.find((m) => m.from === n)?.to : n))
      return l.includes(undefined) ? undefined : (l as string[])
    },
    // Two of one name cannot be in a schema.
    apart = beside || to.name !== t.name,
    own = (n: string) => `${to.name}_${n}`.slice(0, 60),
    name = (n: string) => (apart ? own(n) : n),
    index = (n: string) =>
      apart || (ONE_NAME.includes(b) && !ONE_NAME.includes(a) && !n.toLowerCase().includes(t.name.toLowerCase())) ? own(n) : n,
    lose = (what: string) => out.left.push(`${t.name}.${what}`)
  const key = t.primaryKey?.columns ?? [],
    whole = there(x, key)
  if (!whole) lose('PRIMARY KEY')
  for (const c of t.columns)
    if (numbered(c) && there(x, [c.name]) && (a !== b || isMy(b)) && !numbersAt(b, whole ? key : [], c.name))
      lose(`${c.name} AUTO_INCREMENT`)
  for (const c of t.columns)
    if (c.generated && there(x, [c.name]) && !(a === b && rowNumber(a, c)))
      lose(`${c.name} ${c.default ? `= ${c.default.slice(0, 80)}` : c.type}`)
  for (const x of t.unknown ?? [])
    if (!/^(indexes|foreign keys|checks)$/.test(x) || can.includes(x === 'foreign keys' ? 'foreignKeys' : (x as Part)))
      lose(`${UNREAD[x]} (could not be read)`)
  if (can.includes('indexes'))
    for (const i of t.indexes) {
      const columns = there(x, i.columns),
        // PostgreSQL's own words, from the method on.
        rest = /^(postgres|greenplum)$/.test(written(a)) ? / (USING .*)$/s.exec(i.constraint ? '' : (i.def ?? ''))?.[1] : undefined,
        body = i.body ?? rest
      if (body || i.def ? a === b && asIs({ ...x, to: { ...to, name: t.name } }) && body : columns && (a === b || !indexSort(i)))
        out.indexes.push({
          name: index(i.name),
          columns: columns ?? i.columns,
          unique: i.unique,
          ...(a === b && i.type ? { type: i.type } : {}),
          ...(body ? { body } : {}),
          ...(a === b && i.constraint ? { constraint: index(i.constraint) } : {})
        })
      else lose(i.name)
    }
  if (can.includes('foreignKeys'))
    for (const f of t.foreignKeys) {
      const mine = (f.refSchema ?? t.schema) === t.schema,
        other = mine ? all.find((y) => y.table.name === f.refTable) : undefined,
        columns = there(x, f.columns),
        refColumns = there(other, f.refColumns)
      if (!columns || !refColumns || (!mine && a !== b)) lose(f.name)
      else
        out.foreignKeys.push({
          ...f,
          name: f.name && name(f.name),
          columns,
          refTable: other?.to.name ?? f.refTable,
          refColumns,
          ...(mine && f.refSchema ? { refSchema: to.schema ?? f.refSchema } : {})
        })
    }
  if (can.includes('checks'))
    for (const c of t.checks ?? [])
      if (asIs({ ...x, to: { ...to, name: t.name } })) out.checks.push({ ...c, name: c.name && name(c.name) })
      else lose(c.name)
  else if (!able.includes('checks')) for (const c of t.checks ?? []) lose(c.name || c.expression.slice(0, 80))
  return out
}

/** Types someone made, which columns of these tables have; those that are there already stay. */
export async function addTypes(src: Place, dst: Place, all: Copied[], o: { schema: string; to: string }): Promise<void> {
  const { kind } = src.source
  if (kind !== dst.source.kind || !isPg(kind)) return
  const used = (n: string) =>
      all.some((x) => x.table.columns.some((c) => new RegExp(`(^|[."])${n.replace(/\W/g, '\\$&')}($|["\\[])`).test(c.type))),
    types = (await src.driver.objects(src.conn, o.schema)).filter((x) => x.kind === 'type' && used(x.name))
  if (!types.length) return
  const there = new Set((await dst.driver.objects(dst.conn, o.to)).map((x) => x.name))
  for (const x of types)
    if (!there.has(x.name))
      await dst.conn.run(moved(await sourceText(src.conn, src.driver, kind, o.schema, x), kind, o.schema, o.to), quiet)
}
/** Adds what goes with tables that were copied. Nothing here undoes the copy: what fails is told. */
export async function addExtras(
  src: Place,
  dst: Place,
  all: Copied[],
  parts: Part[],
  o: {
    schema: string
    to: string
    beside: boolean
    /** Of a whole schema also what belongs to no table. */ whole: boolean
    /** The tables have all that is theirs already. */ made?: boolean
  },
  step: (s: string) => void
): Promise<{ left: string[]; failed: string[] }> {
  const a = src.source.kind,
    b = dst.source.kind,
    left: string[] = [],
    todo: { name: string; sql: string[] }[] = [],
    able = copyParts(a, b),
    can = able.filter((p) => parts.includes(p)),
    // What cannot go along is looked for too, to be told.
    look = (p: Part) => can.includes(p) || !able.includes(p)
  for (const x of o.made ? [] : all) {
    const r = relations(x, all, a, b, parts, o.beside),
      to = { ...x.to, indexes: r.indexes, foreignKeys: r.foreignKeys, checks: r.checks, columns: [], kind: 'table' as const }
    left.push(...r.left)
    for (const i of r.indexes) todo.push({ name: i.name, sql: [indexDdl(b, to, i)] })
    // SQLite has them from the start, as nothing can be added there.
    if (b === 'sqlite') continue
    for (const c of r.checks)
      todo.push({
        name: c.name,
        sql: [`ALTER TABLE ${qualify(b, x.to)} ADD ${c.name ? `CONSTRAINT ${quoteId(b, c.name)} ` : ''}CHECK (${c.expression})`]
      })
    for (const f of r.foreignKeys) todo.push({ name: f.name, sql: addForeignKeys(b, { ...to, foreignKeys: [f] }) })
  }
  const objects = await src.driver.objects(src.conn, o.schema),
    same = new Set(all.filter(asIs).map((x) => x.table.name)),
    ours = new Set(all.map((x) => x.table.name)),
    wanted: ObjInfo[] = []
  if (a === b) {
    if (isMy(b) && o.to) await dst.conn.run(`USE ${quoteId(b, o.to)}`, quiet)
    // Names are then written out in full, and can be told from others.
    if (a === 'postgres' || a === 'greenplum') {
      await src.conn.run("SELECT pg_catalog.set_config('search_path', 'pg_catalog', false)", quiet)
      await dst.conn.run('SET check_function_bodies = false', quiet)
    }
  }
  const texts = new Map<ObjInfo, string>(),
    read = async (x: ObjInfo) => texts.get(x) ?? texts.set(x, await sourceText(src.conn, src.driver, a, o.schema, x)).get(x)!
  if (look('routines') && o.whole) wanted.push(...objects.filter((x) => KINDS.routines.includes(x.kind)))
  const triggers = objects.filter((x) => x.kind === 'trigger' && x.detail !== undefined && ours.has(x.detail))
  if (look('triggers') && !o.made) {
    // In PostgreSQL they are nothing without their function.
    if (a === b && isPg(a) && triggers.length) {
      const there = new Set((await dst.driver.objects(dst.conn, o.to)).map((x) => x.name.toLowerCase())),
        used = new Set<string>()
      for (const x of triggers) for (const m of mentions(await read(x), o.schema)) if (!there.has(m)) used.add(m)
      wanted.push(...objects.filter((x) => x.kind === 'function' && used.has(x.name.toLowerCase()) && !wanted.includes(x)))
    }
    wanted.push(...triggers)
  }
  if (look('views')) {
    // Those that show one of the tables, also through another view.
    const views = objects.filter((x) => KINDS.views.includes(x.kind)),
      near = new Set([...ours].map((n) => n.toLowerCase()))
    for (let n = -1; n !== near.size;) {
      n = near.size
      for (const v of views) if (o.whole || [...mentions(await read(v), o.schema)].some((m) => near.has(m))) near.add(v.name.toLowerCase())
    }
    wanted.push(...views.filter((v) => near.has(v.name.toLowerCase())))
  }
  const changed = [...ours].filter((n) => !same.has(n)).map((n) => n.toLowerCase())
  for (const x of wanted) {
    const text = await read(x),
      about = changed.length ? mentions(text, o.schema) : undefined
    // Its code names what is called something else now, or is here already.
    if (
      !able.includes('views') ||
      !text ||
      text.startsWith('-- ') ||
      o.beside ||
      (x.detail !== undefined && x.kind === 'trigger' && !same.has(x.detail)) ||
      changed.some((n) => about!.has(n))
    )
      left.push(x.name)
    else {
      const l = a === 'oracle' ? text.split(/\n\/[ \t]*(?:\n|$)/).filter((s) => s.trim()) : [text]
      todo.push({
        name: x.name,
        sql: l.map((s) => unowned(/^(function|procedure|trigger|package)$/.test(x.kind) ? s : s.trim().replace(/;$/, ''), b))
      })
    }
  }
  if (o.whole)
    left.push(
      ...objects
        .filter((x) => !/^(table|collection|sequence|type)$/.test(x.kind) && !wanted.includes(x) && !(o.made && triggers.includes(x)))
        .map((x) => x.name)
    )
  // One may need another, so those that fail are tried again while that helps.
  const failed: string[] = []
  for (let list = todo; list.length;) {
    const again: { x: (typeof todo)[number]; why: string }[] = []
    for (const [i, x] of list.entries()) {
      step(`${i + 1}/${list.length} ${x.name}`)
      try {
        while (x.sql.length) {
          await dst.conn.run(a === b ? moved(x.sql[0]!, b, o.schema, o.to) : x.sql[0]!, quiet)
          x.sql.shift()
        }
      } catch (e: any) {
        again.push({ x, why: e.message })
      }
    }
    if (again.length === list.length) {
      failed.push(...again.map(({ x, why }) => `${x.sql[0]!.slice(0, 2000)}\n-- ${why.replace(/\s+/g, ' ')}`))
      break
    }
    list = again.map((y) => y.x)
  }
  return { left, failed }
}
