import type { CheckInfo, DbKind, TableInfo, Unread } from './types.ts'
import { isMy, isPg, qualify, written } from './dialects.ts'
import { action, addForeignKeys, alterTable, createTable, dropObject, indexSort } from './sqlgen.ts'

/** What could not be read of a table, in words. */
export const UNREAD: Record<Unread, string> = {
  indexes: 'its indexes',
  'primary key': 'its primary key',
  direction: 'which columns of its primary key run downwards',
  'foreign keys': 'its foreign keys',
  checks: 'its checks',
  partitions: 'how it is divided'
}
export const unreadOf = (t: TableInfo): string => (t.unknown ?? []).map((x) => UNREAD[x]).join(', ')

export interface TableDiff {
  name: string
  status: 'added' | 'removed' | 'changed' | 'same'
  notes: string[]
  sql: string[]
  /** Foreign keys, which need every table in place first. */ after: string[]
  /** Tables this one refers to. */ refs: string[]
  error?: string
  /** What could not be read on one side, so it is not compared. */ unknown?: Unread[]
}

/** One script for several differences, in an order the database accepts. */
export function diffScript(list: TableDiff[]): string[] {
  const gone = list.filter((d) => d.status === 'removed'),
    drops: TableDiff[] = []
  // A table goes before the ones it refers to; in a circle any order is as good.
  while (gone.length) {
    const i = gone.findIndex((d) => !gone.some((x) => x !== d && x.refs.includes(d.name)))
    drops.push(...gone.splice(Math.max(0, i), 1))
  }
  return [
    ...list.filter((d) => d.status !== 'removed').flatMap((d) => d.sql),
    ...drops.flatMap((d) => d.sql),
    ...list.flatMap((d) => d.after)
  ]
}

const key = (o: unknown) => JSON.stringify(o)
const NAME = '(?:"(?:[^"]|"")*"|[^\\s".(]+)',
  INDEX_ON = new RegExp(
    `^(CREATE\\s+(?:UNIQUE\\s+)?(?:INVERTED\\s+)?INDEX\\s+(?:IF NOT EXISTS\\s+)?${NAME}\\s+ON\\s+)(?:ONLY\\s+)?${NAME}(?:\\.${NAME}){0,2}`,
    'i'
  )
const KEY_ON = new RegExp(`^ALTER TABLE ${NAME}(?:\\.${NAME}){0,2} ADD`),
  SKIP_ON = /^ALTER TABLE `(?:[^`\\]|\\.|``)*`\.`(?:[^`\\]|\\.|``)*`/
/** An index definition names its table and schema; this points it at another one. */
const indexFor = (kind: DbKind, def: string, t: { schema?: string; name: string }) =>
  isPg(written(kind))
    ? def
        .replace(INDEX_ON, (_, head: string) => head + qualify(kind, t))
        .replace(KEY_ON, `ALTER TABLE ${qualify(kind, t).replaceAll('$', '$$$$')} ADD`)
    : kind === 'clickhouse'
      ? def.replace(SKIP_ON, () => `ALTER TABLE ${qualify(kind, t)}`)
      : def
const text = (s: string) => s.replace(/\s+/g, ' ').trim()
/** What must change in `target` for it to match `source`. */
export function diffSchemas(kind: DbKind, source: TableInfo[], target: TableInfo[], targetSchema?: string): TableDiff[] {
  const out: TableDiff[] = []
  const onlyTables = (l: TableInfo[]) => new Map(l.filter((t) => t.kind === 'table').map((t) => [t.name, t]))
  const s = onlyTables(source),
    t = onlyTables(target)
  const notable = isPg(kind) || isMy(kind) || kind === 'oracle'
  const move = (x: TableInfo): TableInfo => ({
    ...x,
    ...(targetSchema ? { schema: targetSchema } : {}),
    ...(x.childOf && targetSchema && x.childOf.schema === x.schema ? { childOf: { ...x.childOf, schema: targetSchema } } : {}),
    indexes: x.indexes.map((i) =>
      i.def
        ? {
            ...i,
            def: indexFor(kind, i.def, { ...((targetSchema ?? x.schema) ? { schema: targetSchema ?? x.schema! } : {}), name: x.name })
          }
        : i
    ),
    foreignKeys: x.foreignKeys.map((f) => ({
      ...f,
      ...(targetSchema && (!f.refSchema || f.refSchema === x.schema) ? { refSchema: targetSchema } : {})
    }))
  })
  for (const [name, a] of s) {
    const b = t.get(name),
      // Nobody knows which of them are missing, or too many.
      unknown = [...new Set([...(a.unknown ?? []), ...(b?.unknown ?? [])])],
      off = (x: Unread) => unknown.includes(x),
      mark = unknown.length ? { unknown } : {},
      moved = move(a),
      // A key of the same columns is the same one there.
      sameKey = off('primary key') || (off('direction') && key(a.primaryKey?.columns ?? []) === key(b?.primaryKey?.columns ?? [])),
      { primaryKey: its, ...rest } = moved,
      theirs = b?.primaryKey,
      want: TableInfo = !b
        ? moved
        : {
            ...rest,
            ...(sameKey ? (theirs ? { primaryKey: theirs } : {}) : its ? { primaryKey: its } : {}),
            ...(off('indexes') ? { indexes: [] } : {}),
            ...(off('foreign keys') ? { foreignKeys: b.foreignKeys } : {}),
            ...(off('checks') ? { checks: b.checks ?? [] } : {})
          },
      refs = want.foreignKeys.map((f) => f.refTable),
      keys = new Set(addForeignKeys(kind, want))
    if (!b) {
      // Some servers never tell, so it can be made all the same, and whoever does it is told what may be missing.
      const lacking = a.unknown ? [`Could not be read: ${unreadOf(a)}`] : [],
        [first, ...more] = createTable(kind, want, { foreignKeys: kind === 'sqlite' })
      out.push({
        name,
        status: 'added',
        notes: [`${a.columns.length} columns`, ...lacking],
        sql: [[...lacking.map((x) => `-- ${x}.`), first].join('\n'), ...more],
        after: [...keys],
        refs,
        ...mark
      })
      continue
    }
    const notes: string[] = []
    // Written the same way as the source's, so that only real differences are left.
    const have = { ...b, indexes: (off('indexes') ? [] : b.indexes).map((i) => (i.def ? { ...i, def: indexFor(kind, i.def, b) } : i)) }
    const bc = new Map(b.columns.map((c) => [c.name, c]))
    // A sequence belongs to its own table and schema: `nextval('here…')` and `nextval('there…')` mean the same, and
    // copying one over would make both tables count on a single sequence.
    const seq = (d?: string | null) => /^nextval\(/i.test(d ?? ''),
      def = (c: { default?: string | null }, d: { default?: string | null }) => (seq(c.default) ? d.default : c.default) ?? null
    for (const c of a.columns) {
      const d = bc.get(c.name)
      if (!d) notes.push(`+ ${c.name} ${c.type}`)
      else {
        if (d.type !== c.type) notes.push(`~ ${c.name}: ${d.type} → ${c.type}`)
        if (d.nullable !== c.nullable) notes.push(`~ ${c.name}: ${c.nullable ? 'NULL' : 'NOT NULL'}`)
        if (seq(c.default) && !seq(d.default)) notes.push(`~ ${c.name}: uses a sequence in the source; add one by hand`)
        else if ((d.default ?? '') !== (def(c, d) ?? '')) notes.push(`~ ${c.name}: default ${d.default ?? '—'} → ${c.default ?? '—'}`)
        if (notable && (d.comment ?? '') !== (c.comment ?? '')) notes.push(`~ ${c.name}: comment`)
      }
    }
    for (const c of b.columns) if (!a.columns.some((x) => x.name === c.name)) notes.push(`- ${c.name}`)
    const pk = (l: TableInfo) => key([l.primaryKey?.columns ?? [], l.primaryKey?.desc ?? []])
    if (pk(want) !== pk(b)) notes.push('~ primary key')
    const idx = (l: TableInfo) =>
      key(l.indexes.map((i) => [i.name, i.columns, i.unique, text(i.def ?? i.body ?? ''), indexSort(i), !!i.constraint]).sort())
    if (idx(want) !== idx(have)) notes.push('~ indexes')
    const fk = (l: TableInfo) =>
      key(l.foreignKeys.map((f) => [f.name, f.columns, f.refTable, f.refColumns, action(f.onDelete), action(f.onUpdate)]).sort())
    if (fk(off('foreign keys') ? b : a) !== fk(b)) notes.push('~ foreign keys')
    const checks = (l: TableInfo) => (l.checks ?? []).map((c) => text(c.expression)).sort()
    if (key(checks(want)) !== key(checks(b))) notes.push('~ checks')
    if (notable && (a.comment ?? '') !== (b.comment ?? '')) notes.push('~ comment')
    if (!notes.length) {
      out.push({ name, status: 'same', notes, sql: [], after: [], refs, ...mark })
      continue
    }
    try {
      if (off('direction') && pk(want) !== pk(b))
        throw new Error('The direction of the primary key could not be read, so it cannot be changed')
      // Keep the target's constraint names, so a differently generated name is no change.
      const named = (c: CheckInfo) => b.checks?.find((x) => text(x.expression) === text(c.expression)) ?? c
      const edit = {
        ...want,
        checks: (want.checks ?? []).map(named),
        ...(b.primaryKey && want.primaryKey && pk(b) === pk(want) ? { primaryKey: b.primaryKey } : {}),
        comment: (notable ? a : b).comment ?? '',
        columns: want.columns.map((c) => ({
          ...c,
          comment: (notable ? c.comment : (bc.get(c.name)?.comment ?? c.comment)) ?? '',
          ...(bc.has(c.name) ? { was: c.name, default: def(c, bc.get(c.name)!) } : {})
        }))
      }
      const sql = alterTable(kind, have, edit)
      out.push({
        name,
        status: 'changed',
        notes,
        sql: sql.filter((s) => !keys.has(s)),
        after: sql.filter((s) => keys.has(s)),
        refs,
        ...mark
      })
    } catch (error) {
      out.push({ name, status: 'changed', notes, sql: [], after: [], refs, error: (error as Error).message, ...mark })
    }
  }
  for (const [name, b] of t)
    if (!s.has(name))
      out.push({
        name,
        status: 'removed',
        notes: [],
        sql: [dropObject(kind, { ...(b.schema ? { schema: b.schema } : {}), name, kind: 'table' })],
        after: [],
        refs: b.foreignKeys.map((f) => f.refTable)
      })
  out.sort((a, b) => a.name.localeCompare(b.name))
  // A partition needs its parent first.
  const depth = (n: string, k = 0): number => {
    const p = s.get(n)?.childOf
    return p && k < 20 && s.has(p.name) ? 1 + depth(p.name, k + 1) : 0
  }
  return out.some((d) => depth(d.name)) ? out.sort((a, b) => depth(a.name) - depth(b.name)) : out
}
