import { literal, qualify, quoteId } from '../../shared/dialects.ts'
import { type Connection, type TableSet, keyed, list, query } from './base.ts'

// Read from the catalog over JDBC as well: its drivers tell neither a condition nor an expression, and few a direction.

/** Primary keys too. */
export async function sqlserverIndexes(c: Connection, set: TableSet, schema: string, table?: string): Promise<void> {
  const text = (s: string) => literal('sqlserver', s),
    more = new Map<string, { t: string; name: string; keys: string[]; extra: string[]; filter: string | null }>()
  for (const r of await query(
    c,
    `SELECT o.name AS t, i.name, c.name AS col, i.is_unique AS uq, i.is_primary_key AS pk, i.is_unique_constraint AS uc, i.type_desc AS ty, i.filter_definition AS flt, ic.is_descending_key AS dsc, ic.is_included_column AS inc FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id WHERE o.schema_id = SCHEMA_ID(${text(schema)})${table === undefined ? '' : ` AND o.name = ${text(table)}`} AND o.type = 'U' AND i.name IS NOT NULL ORDER BY o.name, i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id`
  )) {
    const store = /COLUMNSTORE/.test(r['ty'])
    if (!store && !r['pk']) {
      const id = `${r['t']}\0${r['name']}`,
        x = more.get(id) ?? { t: r['t'], name: r['name'], keys: [], extra: [], filter: r['flt'] }
      more.set(id, x)
      ;(r['inc'] ? x.extra : x.keys).push(quoteId('sqlserver', r['col']) + (r['dsc'] && !r['inc'] ? ' DESC' : ''))
    }
    if (r['inc'] && !store) continue
    if (r['pk']) {
      const t = set.find(r['t'])
      if (t) keyed(t, r['col'], !!r['dsc'], r['name'])
    } else set.index(r['t'], r['name'], r['col'], !!r['uq'], r['ty'], r['uc'] ? r['name'] : undefined)
  }
  for (const x of more.values())
    if (x.filter || x.extra.length || x.keys.some((k) => k.endsWith(' DESC'))) {
      const i = set.find(x.t)?.indexes.find((y) => y.name === x.name)
      if (i)
        i.body = `(${x.keys.join(', ')})${x.extra.length ? ` INCLUDE (${x.extra.join(', ')})` : ''}${x.filter ? ` WHERE ${x.filter}` : ''}`
    }
}

const ID = '(?:"(?:[^"]|"")+"|[\\p{L}_][\\p{L}\\p{N}_$]*)',
  /** One of which its columns say everything. */
  PLAIN = new RegExp(`^CREATE (?:UNIQUE )?INDEX .+ USING (?:btree|prefix) \\(${ID}(?: ASC)?(?:, ${ID}(?: ASC)?)*\\)$`, 'su')
/** Those of primary keys come with their table. */
export async function postgresIndexes(c: Connection, set: TableSet, schema: string, table?: string): Promise<void> {
  const text = (s: string) => literal('postgres', s)
  for (const r of await query(
    c,
    `SELECT c.relname AS t, ic.relname AS name, i.indisunique AS uq, am.amname AS am, pg_get_indexdef(i.indexrelid) AS def,
        to_json(ARRAY(SELECT COALESCE(a.attname::text, pg_get_indexdef(i.indexrelid, k.o::int, true)) FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(n, o) LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n AND k.n > 0 ORDER BY k.o))::text AS cols,
        con.conname AS cn, con.contype::text AS ct, CASE WHEN con.oid IS NOT NULL THEN pg_get_constraintdef(con.oid) END AS cdef
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_am am ON am.oid = ic.relam LEFT JOIN pg_constraint con ON con.conindid = ic.oid AND con.contype IN ('u','x') AND con.conrelid = c.oid
      WHERE n.nspname = ${text(schema)}${table === undefined ? '' : ` AND c.relname = ${text(table)}`} AND NOT i.indisprimary ORDER BY c.relname, ic.relname`
  )) {
    // An exclusion, or a key that is checked later or that treats NULLs as equal, says more than its columns.
    const key =
      r['cn'] && (r['ct'] === 'x' || !/^UNIQUE \((?:[^()"]|"(?:[^"]|"")*")*\)$/.test(r['cdef']))
        ? `ALTER TABLE ${qualify('postgres', { schema, name: r['t'] })} ADD CONSTRAINT ${quoteId('postgres', r['cn'])} ${r['cdef']}`
        : undefined
    set.find(r['t'])?.indexes.push({
      name: r['name'],
      columns: list<string>(r['cols']),
      unique: r['uq'] === true,
      type: r['am'] ?? '',
      ...((key ?? (!PLAIN.test(r['def']) && !r['cn'])) ? { def: key ?? r['def'] } : {}),
      ...(r['cn'] ? { constraint: r['cn'] } : {})
    })
  }
}

/** `keys`: the primary and unique keys, whose indexes come with their table. */
export async function oracleIndexes(
  c: Connection,
  set: TableSet,
  schema: string,
  table?: string,
  keys?: Record<string, any>[]
): Promise<void> {
  const text = (s: string) => literal('oracle', s),
    only = (at: string) => (table === undefined ? '' : ` AND ${at} = ${text(table)}`),
    backing = new Set<string>(),
    unique = new Map<string, string>()
  keys ??= await query(
    c,
    `SELECT constraint_name AS name, constraint_type AS ty, index_name AS ix FROM all_constraints WHERE owner = ${text(schema)}${only('table_name')} AND constraint_type IN ('P','U')`
  )
  for (const k of keys)
    if (k['ty'] === 'P') backing.add(k['ix'])
    else if (k['ty'] === 'U') unique.set(k['ix'], k['name'])
  const expr = new Map(
      (
        await query(
          c,
          `SELECT index_name AS name, column_position AS pos, column_expression AS x FROM all_ind_expressions WHERE table_owner = ${text(schema)}${only('table_name')}`
        )
      ).map((r) => [`${r['name']}\0${r['pos']}`, String(r['x']).trim()])
    ),
    special = new Set<string>(),
    reverse = new Set<string>(),
    parts = new Map<string, string[]>()
  for (const r of await query(
    c,
    `SELECT i.table_name AS t, i.index_name AS name, i.uniqueness AS u, i.index_type AS ty, c.column_name AS col, c.column_position AS pos, c.descend AS dsc FROM all_indexes i JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name WHERE i.table_owner = ${text(schema)}${only('i.table_name')} AND i.index_type NOT IN ('LOB') ORDER BY i.table_name, i.index_name, c.column_position`
  )) {
    if (backing.has(r['name'])) continue
    // An expression, and a descending column too, is kept as a hidden column with a made-up name.
    const made = expr.get(`${r['name']}\0${r['pos']}`),
      plain = /^"([^"]+)"$/.exec(made ?? '')?.[1],
      desc = r['dsc'] === 'DESC'
    set.index(
      r['t'],
      r['name'],
      plain ?? made ?? r['col'],
      r['u'] === 'UNIQUE' || unique.has(r['name']),
      /BITMAP/.test(r['ty']) ? 'BITMAP' : r['ty'],
      unique.get(r['name'])
    )
    if (made || desc) special.add(r['name'])
    if (/\/REV$/.test(r['ty'])) reverse.add(r['name'])
    parts.set(r['name'], [...(parts.get(r['name']) ?? []), `${made ?? quoteId('oracle', r['col'])}${desc ? ' DESC' : ''}`])
  }
  for (const t of set.all())
    for (const i of t.indexes)
      if (special.has(i.name) || reverse.has(i.name)) i.body = `(${parts.get(i.name)!.join(', ')})${reverse.has(i.name) ? ' REVERSE' : ''}`
}
