import net from 'node:net'
import pgModule from 'pg'
import Cursor from 'pg-cursor'
import type { Cell, Column, ObjInfo, PlanNode, TableInfo } from '../../shared/types.ts'
import { kindOfType, qualify, quoteId } from '../../shared/dialects.ts'
import {
  Breaker,
  DbError,
  LOST,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  TableSet,
  exactNumber,
  list,
  planFromText,
  query,
  tryQuery,
  quoted
} from './base.ts'

const { Client } = pgModule
/** Catalog names shown the way SQL spells them. */
const NAMES: Record<string, string> = {
  int4: 'integer',
  int8: 'bigint',
  int2: 'smallint',
  float4: 'real',
  float8: 'double precision',
  bool: 'boolean',
  bpchar: 'char',
  timestamptz: 'timestamptz'
}
const raw = (v: string) => v

class PgConnection implements Connection {
  version = ''
  open = true
  private types = new Map<number, string>()
  private notices: string[] = []
  private tx = false
  private constructor(
    readonly client: InstanceType<typeof Client>,
    private readonly config: { host: string; port: number }
  ) {}

  static async connect(cfg: ConnectConfig): Promise<PgConnection> {
    const config = {
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password ?? '',
      database: cfg.database || (cfg.source.kind === 'cockroachdb' ? 'defaultdb' : 'postgres'),
      ssl: cfg.tls ?? false,
      connectionTimeoutMillis: cfg.timeoutMs,
      keepAlive: true,
      application_name: 'orca-database-tool',
      ...(cfg.options['options'] ? { options: cfg.options['options'] } : {})
    }
    const client = new Client(config)
    const c = new PgConnection(client, config)
    client.on('error', () => {
      c.open = false
    })
    client.on('end', () => {
      c.open = false
    })
    client.on('notice', (n) => {
      if (n.message && c.notices.length < 200) c.notices.push(`${n.severity ?? 'NOTICE'}: ${n.message}`)
    })
    // After every statement the server says whether a transaction is open.
    ;(client as any).connection.on('readyForQuery', (m: { status: string }) => {
      c.tx = m.status !== 'I'
    })
    await client.connect().catch((e: Error) => {
      // A login that failed half way would otherwise stay open until the server gives up on it.
      ;(client as any).connection?.stream?.destroy()
      throw /client password must be a/.test(e.message) ? new DbError('This server asks for a password and none is set') : e
    })
    if (cfg.source.readOnly) await client.query('SET default_transaction_read_only = on')
    const v = await client.query('SELECT version()')
    c.version = String(v.rows[0].version)
    await c.loadTypes()
    return c
  }
  private async loadTypes(): Promise<void> {
    const r = await this.client.query({ text: 'SELECT oid::bigint::text, typname FROM pg_type', rowMode: 'array' })
    for (const [oid, name] of r.rows as [string, string][]) this.types.set(Number(oid), name)
  }
  private column(f: { name: string; dataTypeID: number; dataTypeModifier: number }): Column {
    const n = this.types.get(f.dataTypeID) ?? 'text'
    const m = f.dataTypeModifier
    const type = n.startsWith('_')
      ? `${NAMES[n.slice(1)] ?? n.slice(1)}[]`
      : n === 'numeric' && m > 4
        ? `numeric(${((m - 4) >> 16) & 0xffff},${(m - 4) & 0x7ff})`
        : (n === 'varchar' || n === 'bpchar') && m > 4
          ? `${NAMES[n] ?? n}(${m - 4})`
          : (NAMES[n] ?? n)
    // Array text is PostgreSQL's own '{a,b}' form, not JSON.
    return { name: f.name, type, kind: n.startsWith('_') ? 'text' : kindOfType(type) }
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    if (/^\s*copy\b[^;]*\b(from\s+stdin|to\s+stdout)/i.test(sql))
      throw new DbError('COPY with STDIN or STDOUT is not available here; use Import or Export')
    this.notices = []
    const cursor = this.client.query(
      new Cursor(
        sql,
        o.params?.map((p) => (p.value === null ? null : p.kind === 'binary' ? String(p.value).replace(/^0x/i, '\\x') : String(p.value))) ??
          [],
        { rowMode: 'array', types: { getTypeParser: () => raw } } as any
      )
    )
    // The cursor stops listening once its rows are in, so it misses what comes later: a constraint checked at the
    // commit, or the end of the connection.
    const breaker = new Breaker(),
      wire = (this.client as any).connection as NodeJS.EventEmitter
    const late = (e: Error & { severity?: string }) => {
        if ((cursor as any).state !== 'done') return
        // Whether the transaction is over comes after its error, unless the connection is.
        if (/^(FATAL|PANIC)$/.test(e.severity ?? '')) breaker.trip(e)
        else wire.once('readyForQuery', () => breaker.trip(e))
      },
      lost = () => {
        this.open = false
        breaker.trip(new DbError(LOST, { code: 'LOST' }))
      }
    wire.on('errorMessage', late)
    this.client.once('end', lost)
    const read = (n: number) =>
      breaker.wait<{ rows: any[][]; result: any }>((ok, fail) =>
        cursor.read(n, (e: any, rows: any, result: any) => (e ? fail(e) : ok({ rows, result })))
      )
    const close = () => breaker.wait<void>((ok, fail) => cursor.close((e: any) => (e ? fail(e) : ok())))
    try {
      let left = o.maxRows ?? Infinity,
        columns: Column[] | undefined,
        affected: number | undefined,
        command = ''
      for (;;) {
        const n = Math.min(500, left)
        const { rows, result } = await read(n)
        command = result?.command ?? command
        if (!columns && result?.fields?.length) {
          if (result.fields.some((f: any) => !this.types.has(f.dataTypeID))) this.stale = true
          columns = (result.fields as any[]).map((f) => this.column(f))
          sink.columns(columns)
        }
        if (typeof result?.rowCount === 'number') affected = result.rowCount
        if (rows.length && columns) {
          const cols = columns
          const more = await sink.rows(rows.map((r) => r.map((v: string | null, i) => convert(v, cols[i]!))))
          left -= rows.length
          if (!more || left <= 0) break
        }
        if (rows.length < n) break
      }
      await close()
      return {
        ...(affected !== undefined && !/^(SELECT|SHOW|EXPLAIN|FETCH)$/.test(command) ? { affected } : {}),
        ...(this.notices.length ? { messages: this.notices } : {})
      }
    } catch (e: any) {
      await close().catch(() => {})
      const hint = [e.detail, e.hint && `Hint: ${e.hint}`].filter(Boolean).join('\n')
      const text = e.message + (hint ? `\n${hint}` : '')
      throw new DbError(text, { code: e.code, pos: Number(e.position) || 0, ...quoted(e, text) })
    } finally {
      wire.off('errorMessage', late)
      this.client.off('end', lost)
      if (this.stale && this.open) {
        this.stale = false
        await this.loadTypes().catch(() => {})
      }
    }
  }
  private stale = false
  async cancel(): Promise<void> {
    // The protocol's own cancel request: every PostgreSQL relative knows it, and it needs no login.
    const { processID, secretKey } = this.client as any
    const secret = Buffer.isBuffer(secretKey)
      ? secretKey
      : (() => {
          const b = Buffer.alloc(4)
          b.writeInt32BE(secretKey)
          return b
        })()
    const m = Buffer.alloc(12)
    m.writeInt32BE(12 + secret.length, 0)
    m.writeInt32BE(80877102, 4)
    m.writeInt32BE(processID, 8)
    await new Promise<void>((ok, fail) => {
      const s = net.connect(this.config.port, this.config.host, () => {
        s.end(Buffer.concat([m, secret]))
      })
      s.setTimeout(5000, () => s.destroy())
      s.on('error', fail)
      s.on('close', () => ok())
      s.resume()
    })
  }
  async close(): Promise<void> {
    this.open = false
    await this.client.end().catch(() => {})
  }
  inTx(): boolean {
    return this.tx
  }
  async begin(isolation?: string): Promise<void> {
    await this.client.query(`BEGIN${isolation ? ` ISOLATION LEVEL ${isolation}` : ''}`)
  }
  async commit(): Promise<void> {
    // Ended in either case; the server says so a moment after its error.
    const r = await this.client.query('COMMIT').finally(() => {
      this.tx = false
    })
    // PostgreSQL answers ROLLBACK to a COMMIT of a failed transaction, without an error.
    if (r.command === 'ROLLBACK') throw new DbError('A statement in this transaction had failed, so the database rolled everything back')
  }
  async rollback(): Promise<void> {
    await this.client.query('ROLLBACK')
  }
  async use(schema: string): Promise<void> {
    await this.client.query(`SET search_path TO ${quoteId('postgres', schema)}${schema === 'public' ? '' : ', public'}`)
  }
}
function convert(v: string | null, c: Column): Cell {
  if (v === null) return null
  if (c.kind === 'number' && c.type !== 'money')
    return c.type === 'real' || c.type === 'double precision' ? (Number.isFinite(Number(v)) ? Number(v) : v) : exactNumber(v)
  if (c.type === 'boolean') return v === 't'
  if (c.type === 'bytea') return v.startsWith('\\x') ? '0x' + v.slice(2) : v
  return v
}

const ACTION: Record<string, string> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }
const RELKIND: Record<string, TableInfo['kind']> = { r: 'table', p: 'table', f: 'table', v: 'view', m: 'matview' }

export const postgres: Driver = {
  params: 'dollar',
  connect: (cfg) => PgConnection.connect(cfg),
  async catalogs(c) {
    return (
      await query(
        c,
        'SELECT datname AS name, datname = current_database() AS cur FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY 1'
      )
    ).map((r) => ({ name: r['name'], current: r['cur'] === true }))
  },
  async schemas(c) {
    return (
      await query(
        c,
        "SELECT nspname AS name, nspname = current_schema() AS cur FROM pg_namespace WHERE nspname !~ '^pg_(toast|temp)' ORDER BY 1"
      )
    ).map((r) => ({ name: r['name'], current: r['cur'] === true }))
  },
  async objects(c, schema) {
    const out: ObjInfo[] = []
    const rel = await query(
      c,
      `SELECT c.relname AS name, c.relkind::text AS kind, obj_description(c.oid, 'pg_class') AS comment FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r','p','f','v','m','S') ORDER BY c.relname`,
      [schema]
    )
    for (const r of rel)
      out.push({
        name: r['name'],
        kind: r['kind'] === 'S' ? 'sequence' : RELKIND[r['kind']]!,
        ...(r['comment'] ? { comment: r['comment'] } : {})
      })
    const from =
      "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')"
    let fn: Record<string, any>[]
    try {
      fn = await query(
        c,
        `SELECT p.proname AS name, p.prokind::text AS kind, pg_get_function_identity_arguments(p.oid) AS args ${from} AND p.prokind IN ('f','p','w') ORDER BY 1, 3`,
        [schema]
      )
    } catch {
      fn = await tryQuery(
        c,
        `SELECT p.proname AS name, 'f' AS kind, pg_get_function_identity_arguments(p.oid) AS args ${from} AND NOT p.proisagg ORDER BY 1, 3`,
        [schema]
      )
    }
    for (const r of fn) out.push({ name: r['name'], kind: r['kind'] === 'p' ? 'procedure' : 'function', detail: r['args'] ?? '' })
    for (const r of await tryQuery(
      c,
      'SELECT t.tgname AS name, c.relname AS tbl FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND NOT t.tgisinternal ORDER BY 1',
      [schema]
    ))
      out.push({ name: r['name'], kind: 'trigger', detail: r['tbl'] })
    for (const r of await tryQuery(
      c,
      `SELECT t.typname AS name, t.typtype::text AS k FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_class c ON c.oid = t.typrelid
      WHERE n.nspname = $1 AND (t.typtype IN ('e','d') OR (t.typtype = 'c' AND c.relkind = 'c')) ORDER BY 1`,
      [schema]
    ))
      out.push({ name: r['name'], kind: 'type', detail: { e: 'enum', d: 'domain', c: 'composite' }[r['k'] as string] ?? '' })
    return out
  },
  async describe(c, schema, table) {
    // CockroachDB leaves the schema out of the names of types.
    const set = new TableSet(schema),
      p = [schema, table ?? null],
      crdb = /cockroach/i.test(c.version)
    const filter = 'n.nspname = $1 AND ($2::text IS NULL OR c.relname = $2::text)'
    const col = (
      extra: string
    ) => `SELECT c.relname AS t, c.relkind::text AS k, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS nn, pg_get_expr(d.adbin, d.adrelid) AS def,
        col_description(c.oid, a.attnum) AS comment, ${extra}, (SELECT z.nspname FROM pg_type y JOIN pg_namespace z ON z.oid = y.typnamespace WHERE y.oid = a.atttypid AND y.typtype = 'e') AS tns, obj_description(c.oid, 'pg_class') AS tc
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum WHERE ${filter} AND c.relkind IN ('r','p','f','v','m') ORDER BY c.relname, a.attnum`
    let rows: Record<string, any>[]
    try {
      rows = await query(c, col('a.attidentity::text AS ident, a.attgenerated::text AS gen'), p)
    } catch {
      rows = await query(c, col("'' AS ident, '' AS gen"), p)
    }
    for (const r of rows) {
      const t = set.get(r['t'], RELKIND[r['k']] ?? 'table')
      if (r['tc']) t.comment = r['tc']
      t.columns.push({
        name: r['name'],
        type: crdb && r['tns'] && r['tns'] !== 'public' ? qualify('postgres', { schema: r['tns'], name: r['type'] }) : shortType(r['type']),
        nullable: !r['nn'],
        default: r['def'] ?? null,
        ...(r['comment'] ? { comment: r['comment'] } : {}),
        ...(r['ident'] ? { auto: true } : {}),
        ...(r['gen'] ? { generated: true } : {})
      })
    }
    // Its own rowid is hidden too; it is made anew for every row.
    if (crdb)
      for (const r of await query(
        c,
        "SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND ($2::text IS NULL OR table_name = $2::text) AND is_hidden = 'YES'",
        p
      )) {
        const x = set.find(r['t'])?.columns.find((z) => z.name === r['c'])
        if (x && !/^unique_rowid\(\)$/.test(x.default ?? '')) x.invisible = true
      }
    const names = (key: string, rel: string) =>
      `to_json(ARRAY(SELECT a.attname::text FROM unnest(${key}) WITH ORDINALITY k(n, o) JOIN pg_attribute a ON a.attrelid = ${rel} AND a.attnum = k.n ORDER BY k.o))::text`
    for (const r of await tryQuery(
      c,
      `SELECT c.relname AS t, con.conname AS name, con.contype::text AS k, ${names('con.conkey', 'con.conrelid')} AS cols, CASE WHEN con.contype = 'f' THEN ${names('con.confkey', 'con.confrelid')} END AS rcols,
        rn.nspname AS rs, rc.relname AS rt, con.confdeltype::text AS del, con.confupdtype::text AS upd, CASE WHEN con.contype = 'c' THEN pg_get_constraintdef(con.oid) END AS def
      FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_class rc ON rc.oid = con.confrelid LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE ${filter} AND con.contype IN ('p','f','c') ORDER BY c.relname, con.conname`,
      p
    )) {
      const t = set.find(r['t'])
      if (!t) continue
      if (r['k'] === 'p') t.primaryKey = { name: r['name'], columns: list<string>(r['cols']) }
      else if (r['k'] === 'c')
        (t.checks ??= []).push({
          name: r['name'],
          expression: String(r['def'])
            .replace(/^CHECK\s*\(+?/i, '')
            .replace(/\)(\s+NOT VALID)?$/i, '')
        })
      else
        t.foreignKeys.push({
          name: r['name'],
          columns: list<string>(r['cols']),
          refSchema: r['rs'],
          refTable: r['rt'],
          refColumns: list<string>(r['rcols']),
          onDelete: ACTION[r['del']] ?? '',
          onUpdate: ACTION[r['upd']] ?? ''
        })
    }
    for (const r of await tryQuery(
      c,
      `SELECT c.relname AS t, ic.relname AS name, i.indisunique AS uq, am.amname AS am, i.indpred IS NOT NULL AS part, i.indnatts AS natts, pg_get_indexdef(i.indexrelid) AS def,
        to_json(ARRAY(SELECT COALESCE(a.attname::text, pg_get_indexdef(i.indexrelid, k.o::int, true)) FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(n, o) LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n AND k.n > 0 ORDER BY k.o))::text AS cols,
        0 = ANY(i.indkey::int2[]) AS expr, con.conname AS cn, con.contype::text AS ct, CASE WHEN con.oid IS NOT NULL THEN pg_get_constraintdef(con.oid) END AS cdef
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_am am ON am.oid = ic.relam LEFT JOIN pg_constraint con ON con.conindid = ic.oid AND con.contype IN ('u','x') AND con.conrelid = c.oid
      WHERE ${filter} AND NOT i.indisprimary ORDER BY c.relname, ic.relname`,
      p
    )) {
      const special =
        r['part'] || r['expr'] || !/^(btree|prefix)$/.test(r['am'] ?? 'btree') || /\b(DESC|INCLUDE|NULLS|STORING)\b/.test(r['def'])
      // An exclusion, or a key that is checked later or that treats NULLs as equal, says more than its columns.
      const key =
        r['cn'] && (r['ct'] === 'x' || !/^UNIQUE \((?:[^()"]|"(?:[^"]|"")*")*\)$/.test(r['cdef']))
          ? `ALTER TABLE ${qualify('postgres', { schema, name: r['t'] })} ADD CONSTRAINT ${quoteId('postgres', r['cn'])} ${r['cdef']}`
          : undefined
      set
        .find(r['t'])
        ?.indexes.push({
          name: r['name'],
          columns: list<string>(r['cols']),
          unique: r['uq'] === true,
          type: r['am'] ?? '',
          ...((key ?? (special && !r['cn'])) ? { def: key ?? r['def'] } : {}),
          ...(r['cn'] ? { constraint: r['cn'] } : {})
        })
    }
    // Partitions and children of other tables. CockroachDB and Redshift have none of these.
    if (!/cockroach|redshift/i.test(c.version))
      for (const r of await tryQuery(
        c,
        `SELECT c.relname AS t, c.relkind::text AS k, CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS key, CASE WHEN c.relispartition THEN pg_get_expr(c.relpartbound, c.oid) END AS bound,
        (SELECT json_agg(json_build_array(pn.nspname, pc.relname) ORDER BY i.inhseqno) FROM pg_inherits i JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = pc.relnamespace WHERE i.inhrelid = c.oid)::text AS up,
        (SELECT json_agg(x.n) FROM (SELECT ic.relname::text AS n FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = c.oid AND NOT ic.relispartition UNION SELECT k.conname::text FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype IN ('f','c') AND k.conislocal AND k.coninhcount = 0) x)::text AS own
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${filter} AND c.relkind IN ('r','p','f') AND (c.relkind <> 'r' OR c.relispartition OR EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid))`,
        p
      )) {
        const t = set.find(r['t']),
          up = r['up'] ? (JSON.parse(r['up']) as [string, string][]) : []
        if (!t) continue
        if (r['k'] === 'f') t.external = true
        if (r['key']) t.suffix = `PARTITION BY ${r['key']}`
        if (r['bound'] && up[0])
          t.childOf = { schema: up[0][0], name: up[0][1], bound: r['bound'], own: r['own'] ? (JSON.parse(r['own']) as string[]) : [] }
        else if (up.length) t.suffix = `INHERITS (${up.map(([s, name]) => qualify('postgres', { schema: s, name })).join(', ')})`
      }
    return set.all()
  },
  async ddl(c, ref) {
    const p = [ref.schema ?? 'public', ref.name]
    const one = async (sql: string, params: Cell[] = p) => {
      const r = (await query(c, sql, params))[0]
      return r ? String(Object.values(r)[0]) : undefined
    }
    const q = `${quoteId('postgres', ref.schema ?? 'public')}.${quoteId('postgres', ref.name)}`
    const at = 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2'
    switch (ref.kind) {
      case 'view':
        return `CREATE OR REPLACE VIEW ${q}${/cockroach/i.test(c.version) ? '' : ((x) => (x ? ` WITH (${x})` : ''))(await one(`SELECT array_to_string(c.reloptions, ', ') ${at}`).then((x) => (x === 'null' ? '' : x)))} AS\n${await one(`SELECT pg_get_viewdef(c.oid, true) ${at}`)}`
      case 'matview':
        return `CREATE MATERIALIZED VIEW ${q} AS\n${await one(`SELECT pg_get_viewdef(c.oid, true) ${at}`)}`
      case 'function':
      case 'procedure':
        return one(
          'SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2 AND pg_get_function_identity_arguments(p.oid) = $3',
          [...p, ref.detail ?? '']
        )
      case 'trigger':
        return one(
          'SELECT pg_get_triggerdef(t.oid, true) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND t.tgname = $2 AND c.relname = $3',
          [...p, ref.detail ?? '']
        )
      case 'sequence': {
        if (/cockroach/i.test(c.version)) return one(`SELECT create_statement FROM [SHOW CREATE SEQUENCE ${q}]`, [])
        const r = (
          await tryQuery(
            c,
            'SELECT data_type::text AS t, start_value AS s, increment_by AS i, min_value AS mi, max_value AS ma, cycle AS cy FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2',
            p
          )
        )[0]
        return `CREATE SEQUENCE ${q}${r ? ` AS ${r['t']} START WITH ${r['s']} INCREMENT BY ${r['i']} MINVALUE ${r['mi']} MAXVALUE ${r['ma']}${r['cy'] ? ' CYCLE' : ''}` : ''}`
      }
      case 'type': {
        const e = await query(
          c,
          'SELECT e.enumlabel AS l FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typname = $2 ORDER BY e.enumsortorder',
          p
        )
        if (e.length) return `CREATE TYPE ${q} AS ENUM (${e.map((x) => `'${String(x['l']).replaceAll("'", "''")}'`).join(', ')})`
        const d = (
          await query(
            c,
            "SELECT format_type(t.typbasetype, t.typtypmod) AS b, t.typnotnull AS nn, t.typdefault AS d, (SELECT string_agg(pg_get_constraintdef(x.oid), ' ') FROM pg_constraint x WHERE x.contypid = t.oid AND x.contype = 'c') AS ck FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typname = $2 AND t.typtype = 'd'",
            p
          )
        )[0]
        if (d)
          return `CREATE DOMAIN ${q} AS ${d['b']}${d['d'] ? ` DEFAULT ${d['d']}` : ''}${d['nn'] ? ' NOT NULL' : ''}${d['ck'] ? ` ${d['ck']}` : ''}`
        const a = await query(
          c,
          'SELECT a.attname AS n, format_type(a.atttypid, a.atttypmod) AS t FROM pg_type y JOIN pg_namespace n ON n.oid = y.typnamespace JOIN pg_attribute a ON a.attrelid = y.typrelid AND a.attnum > 0 WHERE n.nspname = $1 AND y.typname = $2 ORDER BY a.attnum',
          p
        )
        return `CREATE TYPE ${q} AS (${a.map((x) => `${quoteId('postgres', x['n'])} ${x['t']}`).join(', ')})`
      }
      default:
        return undefined
    }
  },
  async explain(c, sql, analyze) {
    if (/cockroach|redshift/i.test(c.version)) {
      const rows = await query(c, `EXPLAIN ${sql}`)
      return planFromText(rows.map((r) => String(Object.values(r)[0])).join('\n'))
    }
    const r = await query(c, `EXPLAIN (FORMAT JSON${analyze ? ', ANALYZE, BUFFERS' : ''}) ${sql}`)
    const top = JSON.parse(String(Object.values(r[0]!)[0])) as { Plan: PgPlan; 'Planning Time'?: number; 'Execution Time'?: number }[]
    return top.map((x) => node(x.Plan))
  }
}
interface PgPlan {
  [k: string]: any
  'Node Type': string
  Plans?: PgPlan[]
}
function node(p: PgPlan): PlanNode {
  const on = p['Relation Name'] ?? p['CTE Name'] ?? p['Function Name']
  const detail = [
    'Index Name',
    'Index Cond',
    'Hash Cond',
    'Merge Cond',
    'Join Filter',
    'Filter',
    'Sort Key',
    'Group Key',
    'Rows Removed by Filter',
    'Sort Method',
    'Shared Hit Blocks',
    'Shared Read Blocks'
  ]
    .filter((k) => p[k] !== undefined && p[k] !== 0)
    .map((k) => `${k}: ${Array.isArray(p[k]) ? p[k].join(', ') : p[k]}`)
    .join('; ')
  return {
    label: `${p['Join Type'] && p['Join Type'] !== 'Inner' ? `${p['Join Type']} ` : ''}${p['Node Type']}${on ? ` on ${on}${p['Alias'] && p['Alias'] !== on ? ` ${p['Alias']}` : ''}` : ''}`,
    ...(detail ? { detail } : {}),
    cost: p['Total Cost'],
    rows: p['Actual Rows'] ?? p['Plan Rows'],
    ...(p['Actual Total Time'] !== undefined ? { time: p['Actual Total Time'] * (p['Actual Loops'] ?? 1) } : {}),
    children: (p.Plans ?? []).map(node)
  }
}
const shortType = (t: string) =>
  t
    .replace(/^character varying/, 'varchar')
    .replace(/^character(?=\(|$)/, 'char')
    .replace(/^timestamp(\(\d+\))? with time zone/, (_, p) => `timestamptz${p ?? ''}`)
    .replace(/^timestamp(\(\d+\))? without time zone/, (_, p) => `timestamp${p ?? ''}`)
    .replace(/^time(\(\d+\))? without time zone/, (_, p) => `time${p ?? ''}`)
