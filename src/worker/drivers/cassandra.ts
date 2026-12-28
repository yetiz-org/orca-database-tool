import cassandraDriver from 'cassandra-driver'
// @ts-expect-error internal module without types
import Line from 'cassandra-driver/lib/connection.js'
import type { Cell, Column, ObjInfo, ObjRef, TableInfo } from '../../shared/types.ts'
import { kindOfType, quoteId } from '../../shared/dialects.ts'
import {
  DbError,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  TableSet,
  exactNumber,
  hex,
  utcText,
  quoted
} from './base.ts'

const { Client, types, auth, policies } = cassandraDriver as any
/** A line that breaks before the sign-in is over is left as it is (4.10.0): what waits for its answer would wait for ever. */
const { close } = Line.prototype
Line.prototype.close = function (done?: () => void) {
  if (!this.connected && !this.isSocketOpen) this.clearAndInvokePending()
  return close.call(this, done)
}
const q = (s: string) => `'${s.replaceAll("'", "''")}'`

/** Values as CQL literals, so a collection cell can be edited and sent back. */
export function cql(v: any, nested = false): Cell {
  if (v === null || v === undefined) return null
  if (v instanceof Uint8Array) return hex(v)
  if (typeof v === 'boolean') return nested ? String(v) : v
  if (typeof v === 'number') return nested || !Number.isFinite(v) ? String(v) : v
  if (v instanceof Date) return nested ? q(utcText(v)) : utcText(v)
  if (typeof v === 'string') return nested ? q(v) : v
  if (Array.isArray(v)) return `[${v.map((x) => cql(x, true)).join(', ')}]`
  if (v instanceof Set) return `{${[...v].map((x) => cql(x, true)).join(', ')}}`
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${cql(k, true)}: ${cql(x, true)}`).join(', ')}}`
  const name = v.constructor?.name
  if (name === 'Tuple') return `(${v.elements.map((x: any) => cql(x, true)).join(', ')})`
  if (name === 'Vector') return `[${[...v].map((x) => cql(x, true)).join(', ')}]`
  if (name === 'Long' || name === 'Integer' || name === 'BigDecimal') return nested ? v.toString() : exactNumber(v.toString())
  if (name === 'InetAddress' || name === 'LocalDate' || name === 'LocalTime') return nested ? q(v.toString()) : v.toString()
  if (name === 'Object')
    return `{${Object.entries(v)
      .map(([k, x]) => `${/^[a-z_][a-z0-9_]*$/.test(k) ? k : id(k)}: ${cql(x, true)}`)
      .join(', ')}}`
  return v.toString()
}
const id = (s: string) => quoteId('cassandra', s)
/** One name can stand for several addresses. What the server itself said tells more than an address nobody answers at. */
const reason = (e: any): string => {
  const l = Object.values(e.innerErrors ?? {}) as any[]
  return (
    (l.find((x) => !/^(ECONN|EHOST|ENET|ETIMEDOUT|EAI|EADDR)/.test(x?.code ?? '') && !/connect E|timeout/i.test(x?.message ?? '')) ?? l[0])
      ?.message ?? e.message
  )
}
/** Nobody answered, or the server did not hear from enough of its nodes in time. */
const noAnswer = (e: any): boolean =>
  (e.isSocketError && !e.requestNotWritten) ||
  e.name === 'OperationTimedOutError' ||
  [types.responseErrorCodes.writeTimeout, types.responseErrorCodes.writeFailure].includes(e.code)
/** Newer types travel under the name of a class of the server. */
const typeName = (t: any): string =>
  (typeof t.info === 'string' ? /\.(\w+)Type\b/.exec(t.info)?.[1]?.toLowerCase() : undefined) ?? String(types.getDataTypeNameByCode(t))
type Row = Record<string, any>

export class CqlConnection implements Connection {
  version = ''
  open = true
  /** Before 4 there is no DESCRIBE, and there are no virtual tables. */
  major = 3
  private consistency: number | undefined
  again: string | undefined
  private stop: (() => void) | undefined
  constructor(readonly client: any) {
    // The library tries again every few seconds; a new connection works as soon as the server does.
    client.on('hostDown', () => {
      if (client.hosts.values().some((h: any) => h.isUp())) return
      this.open = false
      client.shutdown().catch(() => {})
    })
  }
  /** `more` is what one kind of server needs beyond the usual. */
  static async connect(
    cfg: ConnectConfig,
    more: Record<string, unknown> = {},
    Kind: new (client: any) => CqlConnection = CqlConnection
  ): Promise<CqlConnection> {
    const hosts = cfg.host.split(',').map((h) => `${h.trim()}:${cfg.port}`),
      o = cfg.options
    const base = o['datacenter']
      ? new policies.loadBalancing.DCAwareRoundRobinPolicy(o['datacenter'])
      : new policies.loadBalancing.RoundRobinPolicy()
    const client = new Client({
      contactPoints: hosts,
      ...(cfg.database ? { keyspace: cfg.database.replace(/^"(.*)"$/, '$1') } : {}),
      ...(cfg.user ? { authProvider: new auth.PlainTextAuthProvider(cfg.user, cfg.password ?? '') } : {}),
      ...(cfg.tls ? { sslOptions: cfg.tls } : {}),
      // Behind a tunnel only the contact point answers; other nodes' addresses lead nowhere.
      policies: {
        loadBalancing: cfg.tunneled ? new policies.loadBalancing.AllowListPolicy(base, hosts) : base,
        reconnection: new policies.reconnection.ConstantReconnectionPolicy(5000)
      },
      ...(o['consistency'] ? { queryOptions: { consistency: level(o['consistency']) } } : {}),
      socketOptions: { connectTimeout: cfg.timeoutMs, readTimeout: 0 },
      pooling: { coreConnectionsPerHost: { 0: 1, 1: 1 } },
      encoding: { map: Map, set: Set },
      ...more
    })
    client.on('log', () => {})
    // When no node is left, the library begins anew by itself, with twice as many listeners each time, each of which does the same
    // the next time (4.10.0). So it may begin once; with other nodes left it goes on with those.
    const control = client.controlConnection,
      begin = control._initializeConnection
    control._initializeConnection = () => {
      control._initializeConnection = async () => {
        throw new Error('No node is left')
      }
      return begin.call(control)
    }
    try {
      await client.connect()
    } catch (e: any) {
      // Without a connection `shutdown` does nothing, and the library would go on in the background, trying again without an end.
      control.shutdown()
      await client.shutdown().catch(() => {})
      const [x, ...others] = Object.values(e.innerErrors ?? {}) as any[]
      throw new DbError(
        x?.isSocketError && !x.code && !others.length ? 'The server closed the connection before the sign-in was over' : reason(e)
      )
    }
    const c = new Kind(client)
    try {
      const v = String((await c.all('SELECT release_version FROM system.local'))[0]?.['release_version'] ?? '')
      c.major = parseInt(v) || 3
      c.version = `Cassandra ${v}`
    } catch (e) {
      await c.close()
      throw e
    }
    return c
  }
  /** Every row of a catalog query, with collections as they are. */
  async all(sql: string): Promise<Row[]> {
    const out: Row[] = []
    let pageState: string | undefined
    do {
      const r = await this.client.execute(sql, undefined, { fetchSize: 2000, ...(pageState ? { pageState } : {}) })
      out.push(...((r.rows ?? []) as any[]).map((x) => Object.fromEntries(x.keys().map((k: string) => [k, x.get(k)]))))
      pageState = r.pageState
    } while (pageState)
    return out
  }
  /** A table of the catalog that this version may not have. */
  async some(sql: string): Promise<Row[]> {
    try {
      return await this.all(sql)
    } catch {
      return []
    }
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    // A command of cqlsh rather than of the server, but the one everybody needs.
    const c = /^\s*consistency(?:\s+(\w+))?\s*;?\s*$/i.exec(sql)
    if (c) {
      if (c[1]) {
        this.consistency = level(c[1])
        this.again = sql
      }
      const now = this.consistency ?? this.client.options.queryOptions?.consistency ?? types.consistencies.localOne
      sink.columns([{ name: 'consistency', type: 'text', kind: 'text' }])
      await sink.rows([[LEVELS.find((n) => level(n) === now) ?? String(now)]])
      return {}
    }
    let left = o.maxRows ?? Infinity,
      pageState: string | undefined,
      cols: Column[] | undefined
    // The server has no way to stop a statement, but nobody has to wait for rows that are not wanted any more. A write is different: whether it happened must be known.
    const read = /^\s*(--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*select\b/i.test(sql),
      stopped = new Promise<never>((_, no) => {
        if (read) this.stop = () => no(new DbError('Cancelled'))
      })
    stopped.catch(() => {})
    try {
      for (;;) {
        const sent = this.client.execute(sql.replace(/;\s*$/, ''), undefined, {
          fetchSize: Math.min(500, left),
          ...(this.consistency !== undefined ? { consistency: this.consistency } : {}),
          ...(pageState ? { pageState } : {})
        })
        sent.catch(() => {})
        const r = (await Promise.race([sent, stopped])) as any
        if (!r.columns?.length) return {}
        if (!cols) {
          cols = (r.columns as any[]).map((x) => {
            const type = typeName(x.type)
            return {
              name: x.name,
              type,
              kind: /^(list|set|map|tuple|udt|frozen|vector)/.test(type) || x.type.code === types.dataTypes.udt ? 'text' : kindOfType(type)
            }
          })
          sink.columns(cols)
        }
        // Not row.get(): a column may be called get.
        const rows = ((r.rows ?? []) as any[]).map((row) => cols!.map((x) => cql(row[x.name])))
        left -= rows.length
        if (rows.length && !(await sink.rows(rows))) return {}
        pageState = r.pageState
        if (!pageState || left <= 0) return {}
      }
    } catch (e: any) {
      if (e instanceof DbError) throw e
      const at = /line (\d+):(\d+)/.exec(e.message)
      throw new DbError(reason(e), {
        ...quoted(e, reason(e)),
        code: e.code ? String(e.code) : '',
        lost: noAnswer(e),
        pos: at
          ? sql
              .split('\n')
              .slice(0, Number(at[1]) - 1)
              .reduce((n, l) => n + l.length + 1, 0) +
            Number(at[2]) +
            1
          : 0
      })
    } finally {
      this.stop = undefined
    }
  }
  async cancel(): Promise<void> {
    if (!this.stop) throw new DbError('Cassandra cannot cancel a running statement')
    this.stop()
  }
  async close(): Promise<void> {
    this.open = false
    await this.client.shutdown().catch(() => {})
  }
  async use(schema: string): Promise<void> {
    await this.client.execute(`USE ${id(schema)}`)
  }
}
const LEVELS = ['ANY', 'ONE', 'TWO', 'THREE', 'QUORUM', 'ALL', 'LOCAL_QUORUM', 'EACH_QUORUM', 'SERIAL', 'LOCAL_SERIAL', 'LOCAL_ONE']
export function level(name: string): number {
  const v =
    types.consistencies[
      name
        .trim()
        .toLowerCase()
        .replace(/_(\w)/g, (_, c: string) => c.toUpperCase())
    ]
  if (typeof v !== 'number') throw new DbError(`${name} is not a consistency level; use one of ${LEVELS.join(', ')}`)
  return v
}

/** Where the catalog keeps a keyspace: those made up by the server itself have a catalog of their own. */
const catalog = (c: CqlConnection, schema: string) =>
  c.major >= 4 && /^system_(views|virtual_schema|metrics)$/.test(schema) ? 'system_virtual_schema' : 'system_schema'
const entries = (m: unknown): [string, string][] => (m instanceof Map ? [...m] : Object.entries((m as Record<string, string>) ?? {}))
const map = (m: unknown) =>
  `{${entries(m)
    .map(([k, v]) => `${q(k)}: ${q(String(v))}`)
    .join(', ')}}`
const args = (r: Row) => ((r['argument_types'] ?? []) as string[]).join(', ')

/** Structure of tables and views, without what only some servers have. */
export async function describeCql(
  c: CqlConnection,
  schema: string,
  table?: string
): Promise<{ set: TableSet; rows: Row[]; tables: Row[] }> {
  const set = new TableSet(schema),
    at = catalog(c, schema),
    and = table === undefined ? '' : ` AND table_name = ${q(table)}`
  const rows = await c.all(`SELECT * FROM ${at}.columns WHERE keyspace_name = ${q(schema)}${and}`),
    tables = await c.all(`SELECT * FROM ${at}.tables WHERE keyspace_name = ${q(schema)}${and}`)
  const rank = { partition_key: 0, clustering: 1, static: 2, regular: 3 } as Record<string, number>
  rows.sort(
    (a, b) =>
      String(a['table_name']).localeCompare(b['table_name']) ||
      rank[a['kind']]! - rank[b['kind']]! ||
      a['position'] - b['position'] ||
      String(a['column_name']).localeCompare(b['column_name'])
  )
  const real = new Set(tables.map((t) => t['table_name'])),
    order = new Map<TableInfo, string[]>()
  for (const r of rows) {
    const t = set.get(r['table_name'], real.has(r['table_name']) ? 'table' : 'matview'),
      key = r['kind'] === 'partition_key' || r['kind'] === 'clustering'
    t.columns.push({ name: r['column_name'], type: r['type'] + (r['kind'] === 'static' ? ' static' : ''), nullable: !key })
    if (key) (t.primaryKey ??= { columns: [] }).columns.push(r['column_name'])
    if (r['kind'] === 'partition_key') t.partition = (t.partition ?? 0) + 1
    if (r['kind'] === 'clustering') {
      const l = order.get(t) ?? []
      l.push(`${id(r['column_name'])} ${String(r['clustering_order']).toUpperCase()}`)
      order.set(t, l)
    }
  }
  for (const [t, l] of order) if (l.some((x) => x.endsWith(' DESC'))) t.clustering = l.join(', ')
  for (const r of tables) {
    const t = set.find(r['table_name'])
    if (!t) continue
    if (r['comment']) t.comment = r['comment']
    if (r['default_time_to_live']) t.suffix = `default_time_to_live = ${r['default_time_to_live']}`
  }
  return { set, rows, tables }
}
/** Types that others are made of come first. */
export async function listTypes(c: CqlConnection, schema: string): Promise<ObjInfo[]> {
  const of = new Map(
      (await c.all(`SELECT type_name, field_types FROM system_schema.types WHERE keyspace_name = ${q(schema)}`)).map((r) => [
        r['type_name'] as string,
        ((r['field_types'] ?? []) as string[]).join(' ')
      ])
    ),
    out = new Set<string>()
  const add = (name: string): void => {
    if (out.has(name)) return
    for (const m of of.get(name)!.matchAll(/"((?:[^"]|"")+)"|\w+/g)) {
      const n = m[1]?.replaceAll('""', '"') ?? m[0]
      if (n !== name && of.has(n)) add(n)
    }
    out.add(name)
  }
  for (const name of of.keys()) add(name)
  return [...out].map((name) => ({ name, kind: 'type' as const }))
}
export async function typeDdl(c: CqlConnection, ref: ObjRef): Promise<string | undefined> {
  const r = (await c.all(`SELECT * FROM system_schema.types WHERE keyspace_name = ${q(ref.schema!)} AND type_name = ${q(ref.name)}`))[0]
  return (
    r &&
    `CREATE TYPE ${id(ref.schema!)}.${id(ref.name)} (\n${(r['field_names'] as string[]).map((n, i) => `  ${id(n)} ${(r['field_types'] as string[])[i]}`).join(',\n')}\n);`
  )
}
export const schemasOf = (c: CqlConnection, names: string[]) =>
  names
    .map((name) => ({ name, current: name === String(c.client.keyspace ?? '').replace(/^"(.*)"$/, '$1') }))
    .sort((a, b) => a.name.localeCompare(b.name))

export const cassandra: Driver = {
  params: 'inline',
  denied: /^8448$/,
  connect: (cfg) => CqlConnection.connect(cfg),
  async schemas(x) {
    const c = x as CqlConnection
    return schemasOf(
      c,
      [
        ...(await c.all('SELECT keyspace_name FROM system_schema.keyspaces')),
        ...(c.major >= 4 ? await c.some('SELECT keyspace_name FROM system_virtual_schema.keyspaces') : [])
      ].map((r) => r['keyspace_name'] as string)
    )
  },
  async objects(x, schema) {
    const c = x as CqlConnection,
      out: ObjInfo[] = [],
      where = `WHERE keyspace_name = ${q(schema)}`
    if (catalog(c, schema) !== 'system_schema')
      return (await c.all(`SELECT table_name, comment FROM system_virtual_schema.tables ${where}`)).map((r) => ({
        name: r['table_name'],
        kind: 'table',
        ...(r['comment'] ? { comment: r['comment'] } : {})
      }))
    for (const r of await c.all(`SELECT table_name, comment FROM system_schema.tables ${where}`))
      out.push({ name: r['table_name'], kind: 'table', ...(r['comment'] ? { comment: r['comment'] } : {}) })
    for (const r of await c.all(`SELECT view_name, comment FROM system_schema.views ${where}`))
      out.push({ name: r['view_name'], kind: 'matview', ...(r['comment'] ? { comment: r['comment'] } : {}) })
    out.push(...(await listTypes(c, schema)))
    for (const r of await c.all(`SELECT function_name, argument_types FROM system_schema.functions ${where}`))
      out.push({ name: r['function_name'], kind: 'function', detail: args(r) })
    for (const r of await c.all(`SELECT aggregate_name, argument_types FROM system_schema.aggregates ${where}`))
      out.push({ name: r['aggregate_name'], kind: 'aggregate', detail: args(r) })
    for (const r of await c.all(`SELECT trigger_name, table_name FROM system_schema.triggers ${where}`))
      out.push({ name: r['trigger_name'], kind: 'trigger', detail: r['table_name'] })
    return out
  },
  async describe(x, schema, table) {
    const c = x as CqlConnection,
      { set } = await describeCql(c, schema, table)
    if (catalog(c, schema) !== 'system_schema') return set.all()
    for (const r of await c.all(
      `SELECT * FROM system_schema.indexes WHERE keyspace_name = ${q(schema)}${table === undefined ? '' : ` AND table_name = ${q(table)}`}`
    )) {
      const t = set.find(r['table_name']),
        o = new Map(entries(r['options'])),
        target = o.get('target') ?? '?',
        plain = /^(?:\w+\()?(.*?)\)?$/
          .exec(target)![1]!
          .replace(/^"(.*)"$/, '$1')
          .replaceAll('""', '"'),
        cls = o.get('class_name'),
        rest = [...o].filter(([k]) => k !== 'target' && k !== 'class_name')
      if (!t) continue
      const whole = t.columns.some((k) => k.name === target)
      // More than a column: which half of a map it covers, or a kind of index of its own.
      const def =
        cls || (!whole && target !== id(plain))
          ? `CREATE ${cls ? 'CUSTOM ' : ''}INDEX ${id(r['index_name'])} ON ${id(schema)}.${id(r['table_name'])} (${whole ? id(target) : target})${cls ? ` USING ${q(cls)}${rest.length ? ` WITH OPTIONS = ${map(new Map(rest))}` : ''}` : ''}`
          : undefined
      t.indexes.push({
        name: r['index_name'],
        columns: [whole ? target : plain],
        unique: false,
        type: cls ? cls.split('.').pop()! : r['kind'],
        ...(def ? { def } : {})
      })
    }
    return set.all()
  },
  async ddl(x, ref) {
    const c = x as CqlConnection,
      at = `${id(ref.schema!)}.${id(ref.name)}`,
      where = `WHERE keyspace_name = ${q(ref.schema!)}`
    if (c.major >= 4 && ref.kind !== 'trigger') {
      const word = { table: 'TABLE', matview: 'MATERIALIZED VIEW', type: 'TYPE', function: 'FUNCTION', aggregate: 'AGGREGATE' }[
        ref.kind as string
      ]
      const l = word ? (await c.some(`DESCRIBE ${word} ${at}`)).map((r) => String(r['create_statement'])) : []
      // All that share a name come back; the arguments tell which one was meant.
      const mine =
        ref.detail !== undefined && l.length > 1
          ? (
              await c.all(
                `SELECT argument_types, argument_names FROM system_schema.${ref.kind}s ${where} AND ${ref.kind}_name = ${q(ref.name)}`
              )
            ).findIndex((r) => args(r) === ref.detail)
          : -1
      if (l.length) return mine >= 0 && l[mine] ? l[mine] : l.join('\n\n')
    }
    if (ref.kind === 'type') return typeDdl(c, ref)
    if (ref.kind === 'trigger') {
      const r = (
        await c.all(
          `SELECT * FROM system_schema.triggers ${where} AND table_name = ${q(ref.detail ?? '')} AND trigger_name = ${q(ref.name)}`
        )
      )[0]
      return (
        r &&
        `CREATE TRIGGER ${id(ref.name)} ON ${id(ref.schema!)}.${id(ref.detail!)} USING ${q(new Map(entries(r['options'])).get('class') ?? '')};`
      )
    }
    if (ref.kind === 'function')
      return (
        (await c.all(`SELECT * FROM system_schema.functions ${where} AND function_name = ${q(ref.name)}`))
          .filter((r) => ref.detail === undefined || args(r) === ref.detail)
          .map(
            (r) =>
              `CREATE FUNCTION ${at} (${((r['argument_names'] as string[]) ?? []).map((n, i) => `${id(n)} ${r['argument_types'][i]}`).join(', ')})\n  ${r['called_on_null_input'] ? 'CALLED' : 'RETURNS NULL'} ON NULL INPUT\n  RETURNS ${r['return_type']}\n  LANGUAGE ${r['language']}\n  AS $$${r['body']}$$;`
          )
          .join('\n\n') || undefined
      )
    if (ref.kind === 'aggregate')
      return (
        (await c.all(`SELECT * FROM system_schema.aggregates ${where} AND aggregate_name = ${q(ref.name)}`))
          .filter((r) => ref.detail === undefined || args(r) === ref.detail)
          .map(
            (r) =>
              `CREATE AGGREGATE ${at} (${args(r)})\n  SFUNC ${id(r['state_func'])}\n  STYPE ${r['state_type']}${r['final_func'] ? `\n  FINALFUNC ${id(r['final_func'])}` : ''}${r['initcond'] !== null && r['initcond'] !== undefined ? `\n  INITCOND ${r['initcond']}` : ''};`
          )
          .join('\n\n') || undefined
      )
    if (ref.kind === 'matview') {
      const r = (await c.all(`SELECT * FROM system_schema.views ${where} AND view_name = ${q(ref.name)}`))[0],
        t = (await describeCql(c, ref.schema!, ref.name)).set.find(ref.name)
      if (!r || !t) return undefined
      const pk = t.primaryKey!.columns.map(id),
        n = t.partition ?? 1
      return `CREATE MATERIALIZED VIEW ${at} AS\n  SELECT ${r['include_all_columns'] ? '*' : t.columns.map((k) => id(k.name)).join(', ')}\n  FROM ${id(ref.schema!)}.${id(r['base_table_name'])}\n  WHERE ${r['where_clause']}\n  PRIMARY KEY (${[n > 1 ? `(${pk.slice(0, n).join(', ')})` : pk[0], ...pk.slice(n)].join(', ')})${t.clustering ? `\n  WITH CLUSTERING ORDER BY (${t.clustering})` : ''};`
    }
    return undefined
  }
}
