import { Connection as TdsConnection, Request, TYPES } from 'tedious'
import type { Cell, Column, ObjInfo } from '../../shared/types.ts'
import { kindOfType, literal, prettyRef, quoteId } from '../../shared/dialects.ts'
import {
  aliasType,
  sized,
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
  pad,
  planTree,
  query
} from './base.ts'

function typeName(m: any): string {
  const n = String(m.type?.name ?? '').toLowerCase()
  const map: Record<string, string> = {
    intn: { 1: 'tinyint', 2: 'smallint', 4: 'int', 8: 'bigint' }[m.dataLength as 1] ?? 'int',
    bitn: 'bit',
    floatn: m.dataLength === 4 ? 'real' : 'float',
    moneyn: m.dataLength === 4 ? 'smallmoney' : 'money',
    datetimen: m.dataLength === 4 ? 'smalldatetime' : 'datetime',
    decimaln: 'decimal',
    numericn: 'numeric'
  }
  const base = map[n] ?? n
  if (base === 'decimal' || base === 'numeric') return `${base}(${m.precision},${m.scale})`
  if (/^n?(var)?char$|^varbinary$|^binary$/.test(base)) {
    const l = m.dataLength
    return `${base}(${l === 65535 || l === undefined ? 'max' : base.startsWith('n') ? l / 2 : l})`
  }
  return base
}
function convert(v: any, type: string): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'boolean' || typeof v === 'number') return v
  if (v instanceof Uint8Array) return hex(v)
  if (v instanceof Date) {
    const date = `${pad(v.getUTCFullYear(), 4)}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`,
      time = `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}:${pad(v.getUTCSeconds())}`
    // tedious keeps what milliseconds cannot hold in nanosecondDelta (seconds).
    const ticks = Math.round(v.getUTCMilliseconds() * 1e4 + ((v as any).nanosecondsDelta ?? 0) * 1e7)
    const frac = ticks ? '.' + pad(ticks, 7).replace(/0+$/, '') : ''
    if (type === 'date') return date
    if (type === 'time') return time + frac
    return `${date} ${time}${frac}${type === 'datetimeoffset' ? ' +00:00' : ''}`
  }
  if (type === 'bigint') return exactNumber(String(v))
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

class TdsConn implements Connection {
  version = ''
  open = true
  private messages: string[] = []
  private current: Request | undefined
  private constructor(readonly conn: TdsConnection) {}
  static async connect(cfg: ConnectConfig): Promise<TdsConn> {
    const [host, instance] = cfg.host.split('\\')
    const conn = new TdsConnection({
      server: host!,
      authentication: cfg.options['domain']
        ? { type: 'ntlm', options: { userName: cfg.user ?? '', password: cfg.password ?? '', domain: cfg.options['domain'] } }
        : { type: 'default', options: { userName: cfg.user ?? '', password: cfg.password ?? '' } },
      options: {
        ...(instance ? { instanceName: instance } : { port: cfg.port }),
        database: cfg.database || 'master',
        encrypt: !!cfg.tls,
        trustServerCertificate: !cfg.tls?.rejectUnauthorized,
        ...(cfg.tls?.ca ? { cryptoCredentialsDetails: { ca: cfg.tls.ca } } : {}),
        ...(cfg.tls?.servername ? { serverName: cfg.tls.servername } : {}),
        connectTimeout: cfg.timeoutMs,
        requestTimeout: 0,
        appName: 'orca-database-tool',
        useUTC: true,
        enableArithAbort: true,
        ...(cfg.source.readOnly ? { readOnlyIntent: true } : {})
      }
    } as any)
    const c = new TdsConn(conn)
    conn.on('end', () => {
      c.open = false
    })
    conn.on('error', () => {
      c.open = false
    })
    conn.on('infoMessage', (m: any) => {
      if (m.number !== 5701 && m.number !== 5703 && c.messages.length < 200) c.messages.push(m.message)
    })
    await new Promise<void>((ok, fail) => conn.connect((e) => (e ? fail(new DbError(e.message, { code: (e as any).code })) : ok())))
    c.version = String((await query(c, "SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(50)) AS v"))[0]!['v'])
    return c
  }
  run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    this.messages = []
    return new Promise<RunInfo>((ok, fail) => {
      let cols: Column[] = [],
        types: string[] = [],
        batch: Cell[][] = [],
        left = o.maxRows ?? Infinity,
        stop = false,
        busy: Promise<void> = Promise.resolve(),
        failed: unknown,
        stopped = false
      let errors: any[] = []
      const req = new Request(sql, (e: any, rowCount: any) => {
        flush()
        this.current = undefined
        this.conn.off('errorMessage', onError)
        busy.then(() => {
          if (failed) return fail(failed)
          if (e && !(stopped && e.code === 'ECANCEL')) {
            // From severity 20 on the server ends the connection, a moment after it said so.
            if (e.code === 'ESOCKET' || errors.some((x) => x.class >= 20)) void this.close()
            const first = errors[0] ?? e,
              line = first.lineNumber ?? 0
            const pos =
              line > 1
                ? sql
                    .split('\n')
                    .slice(0, line - 1)
                    .join('\n').length + 2
                : line === 1
                  ? 1
                  : 0
            const text = errors.map((x) => x.message).join('\n')
            return fail(
              new DbError(text || e.message, {
                theirs: text,
                code: String(first.number ?? e.code ?? ''),
                pos
              })
            )
          }
          ok({ ...(cols.length ? {} : { affected: rowCount ?? 0 }), ...(this.messages.length ? { messages: this.messages } : {}) })
        }, fail)
      })
      const onError = (m: any) => {
        errors.push(m)
      }
      this.conn.on('errorMessage', onError)
      const halt = () => {
        if (!stopped) {
          stopped = true
          stop = true
          this.conn.cancel()
        }
      }
      const flush = () => {
        const rows = batch
        batch = []
        if (!rows.length || stop) return
        req.pause()
        busy = busy
          .then(async () => {
            if (!stop && !failed && !(await sink.rows(rows))) halt()
          })
          .catch((e) => {
            failed = e
            halt()
          })
          .then(() => {
            req.resume()
          })
      }
      req.on('columnMetadata', (m: any) => {
        flush()
        types = (m as any[]).map(typeName)
        cols = (m as any[]).map((x, i) => ({ name: x.colName, type: types[i]!, kind: kindOfType(types[i]!) }))
        left = o.maxRows ?? Infinity
        const now = cols
        busy = busy.then(() => sink.columns(now))
      })
      req.on('row', (r: any) => {
        if (stop || left <= 0) return
        left--
        batch.push((r as any[]).map((x, i) => convert(x.value, types[i]!)))
        if (batch.length >= 500 || left <= 0) flush()
        if (left <= 0) busy = busy.then(halt)
      })
      this.current = req
      if (o.params?.length) {
        o.params.forEach((p, i) =>
          req.addParameter(
            `p${i + 1}`,
            TYPES.NVarChar,
            p.value === null ? null : p.kind === 'bool' ? (/^(true|1)$/i.test(String(p.value)) ? '1' : '0') : String(p.value)
          )
        )
        this.conn.execSql(req)
      } else this.conn.execSqlBatch(req)
    })
  }
  async cancel(): Promise<void> {
    if (this.current) this.conn.cancel()
  }
  inTx(): boolean {
    return this.open && !!(this.conn as any).inTransaction
  }
  async close(): Promise<void> {
    this.open = false
    this.conn.close()
  }
  private async plain(sql: string): Promise<void> {
    await this.run(sql, { columns() {}, rows: () => true })
  }
  async begin(isolation?: string): Promise<void> {
    if (isolation) await this.plain(`SET TRANSACTION ISOLATION LEVEL ${isolation}`)
    await this.plain('BEGIN TRANSACTION')
  }
  commit(): Promise<void> {
    return this.plain('IF @@TRANCOUNT > 0 COMMIT')
  }
  rollback(): Promise<void> {
    return this.plain('IF @@TRANCOUNT > 0 ROLLBACK')
  }
}

export const sqlserver: Driver = {
  params: 'at',
  connect: (cfg) => TdsConn.connect(cfg),
  async catalogs(c) {
    return (
      await query(
        c,
        'SELECT name, CASE WHEN database_id = DB_ID() THEN 1 ELSE 0 END AS cur FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name'
      )
    ).map((r) => ({ name: r['name'], current: r['cur'] === 1 }))
  },
  async schemas(c) {
    return (await query(c, 'SELECT name, CASE WHEN name = SCHEMA_NAME() THEN 1 ELSE 0 END AS cur FROM sys.schemas ORDER BY name')).map(
      (r) => ({ name: r['name'], current: r['cur'] === 1 })
    )
  },
  async objects(c, schema) {
    const KIND: Record<string, ObjInfo['kind']> = {
      U: 'table',
      V: 'view',
      P: 'procedure',
      PC: 'procedure',
      FN: 'function',
      IF: 'function',
      TF: 'function',
      FS: 'function',
      FT: 'function',
      SO: 'sequence',
      SN: 'synonym',
      TR: 'trigger'
    }
    const out: ObjInfo[] = (
      await query(
        c,
        `SELECT o.name, RTRIM(o.type) AS k, OBJECT_NAME(NULLIF(o.parent_object_id, 0)) AS parent, CAST(e.value AS nvarchar(4000)) AS comment FROM sys.objects o
      LEFT JOIN sys.extended_properties e ON e.major_id = o.object_id AND e.minor_id = 0 AND e.class = 1 AND e.name = 'MS_Description'
      WHERE o.schema_id = SCHEMA_ID(@p1) AND o.is_ms_shipped = 0 AND o.type IN ('U','V','P','PC','FN','IF','TF','FS','FT','SO','SN','TR') ORDER BY o.name`,
        [schema]
      )
    ).map((r) => ({
      name: r['name'],
      kind: KIND[r['k']]!,
      ...(r['parent'] ? { detail: r['parent'] } : {}),
      ...(r['comment'] ? { comment: r['comment'] } : {})
    }))
    for (const r of await query(c, 'SELECT name FROM sys.types WHERE is_user_defined = 1 AND schema_id = SCHEMA_ID(@p1) ORDER BY name', [
      schema
    ]))
      out.push({ name: r['name'], kind: 'type' })
    return out
  },
  async describe(c, schema, table) {
    const set = new TableSet(schema),
      p: Cell[] = table === undefined ? [schema] : [schema, table]
    const f = `o.schema_id = SCHEMA_ID(@p1)${table === undefined ? '' : ' AND o.name = @p2'}`
    for (const r of await query(
      c,
      `SELECT o.name AS t, RTRIM(o.type) AS k, c.name, TYPE_NAME(c.user_type_id) AS ty, c.max_length AS len, c.precision AS pr, c.scale AS sc, CASE WHEN y.is_user_defined = 1 AND y.is_assembly_type = 0 THEN TYPE_NAME(c.system_type_id) END AS base, SCHEMA_NAME(y.schema_id) AS ts, CASE WHEN c.collation_name <> CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation')) THEN c.collation_name END AS co, c.is_nullable AS n, c.is_identity AS ident, c.is_computed AS comp, dc.definition AS def, cc.definition AS cdef, CAST(e.value AS nvarchar(4000)) AS comment
      FROM sys.objects o JOIN sys.columns c ON c.object_id = o.object_id JOIN sys.types y ON y.user_type_id = c.user_type_id LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
      LEFT JOIN sys.extended_properties e ON e.major_id = o.object_id AND e.minor_id = c.column_id AND e.class = 1 AND e.name = 'MS_Description' WHERE ${f} AND o.type IN ('U','V') ORDER BY o.name, c.column_id`,
      p
    )) {
      const ty = String(r['ty']),
        base = r['base'] ? sized({ ...r, ty: r['base'] }) : undefined
      set
        .get(r['t'], r['k'] === 'V' ? 'view' : 'table')
        .columns.push({
          name: r['name'],
          type: base ? prettyRef('sqlserver', { schema: r['ts'], name: ty }) : sized(r),
          ...(base ? { base } : {}),
          ...(r['co'] ? { collation: r['co'] } : {}),
          nullable: !!r['n'],
          default: r['cdef'] ?? r['def'] ?? null,
          ...(r['comment'] ? { comment: r['comment'] } : {}),
          ...(r['ident'] ? { auto: true } : {}),
          ...(r['comp'] || /^(timestamp|rowversion)$/.test(ty) ? { generated: true } : {})
        })
    }
    const more = new Map<string, { t: string; name: string; keys: string[]; extra: string[]; filter: string | null }>()
    for (const r of await query(
      c,
      `SELECT o.name AS t, i.name, c.name AS col, i.is_unique AS uq, i.is_primary_key AS pk, i.is_unique_constraint AS uc, i.type_desc AS ty, i.filter_definition AS flt, ic.is_descending_key AS dsc, ic.is_included_column AS inc FROM sys.indexes i JOIN sys.objects o ON o.object_id = i.object_id JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
      JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id WHERE ${f} AND o.type = 'U' AND i.name IS NOT NULL ORDER BY o.name, i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id`,
      p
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
        if (t) (t.primaryKey ??= { name: r['name'] as string, columns: [] as string[] }).columns.push(r['col'])
      } else set.index(r['t'], r['name'], r['col'], !!r['uq'], r['ty'], r['uc'] ? r['name'] : undefined)
    }
    for (const x of more.values())
      if (x.filter || x.extra.length || x.keys.some((k) => k.endsWith(' DESC'))) {
        const i = set.find(x.t)?.indexes.find((y) => y.name === x.name)
        if (i)
          i.body = `(${x.keys.join(', ')})${x.extra.length ? ` INCLUDE (${x.extra.join(', ')})` : ''}${x.filter ? ` WHERE ${x.filter}` : ''}`
      }
    for (const r of await query(
      c,
      `SELECT o.name AS t, fk.name, pc.name AS col, SCHEMA_NAME(ro.schema_id) AS rs, ro.name AS rt, rc.name AS rcol, fk.delete_referential_action_desc AS del, fk.update_referential_action_desc AS upd FROM sys.foreign_keys fk JOIN sys.objects o ON o.object_id = fk.parent_object_id
      JOIN sys.foreign_key_columns k ON k.constraint_object_id = fk.object_id JOIN sys.columns pc ON pc.object_id = k.parent_object_id AND pc.column_id = k.parent_column_id JOIN sys.objects ro ON ro.object_id = fk.referenced_object_id
      JOIN sys.columns rc ON rc.object_id = k.referenced_object_id AND rc.column_id = k.referenced_column_id WHERE ${f} ORDER BY o.name, fk.name, k.constraint_column_id`,
      p
    ))
      set.foreignKey(r['t'], r['name'], {
        column: r['col'],
        refSchema: r['rs'],
        refTable: r['rt'],
        refColumn: r['rcol'],
        onDelete: String(r['del']).replaceAll('_', ' '),
        onUpdate: String(r['upd']).replaceAll('_', ' ')
      })
    for (const r of await query(
      c,
      `SELECT o.name AS t, k.name, k.definition AS def FROM sys.check_constraints k JOIN sys.objects o ON o.object_id = k.parent_object_id WHERE ${f} ORDER BY k.name`,
      p
    )) {
      const t = set.find(r['t'])
      if (t) (t.checks ??= []).push({ name: r['name'], expression: r['def'] })
    }
    return set.all()
  },
  async ddl(c, ref) {
    if (ref.kind === 'table') return undefined
    const full = `${ref.schema ? `[${ref.schema.replaceAll(']', ']]')}].` : ''}[${ref.name.replaceAll(']', ']]')}]`
    if (ref.kind === 'type') {
      const a = await aliasType(c, full)
      return a && `CREATE TYPE ${full} FROM ${a.base}${a.nullable ? '' : ' NOT NULL'}`
    }
    if (ref.kind === 'sequence') {
      const r = (
        await query(
          c,
          'SELECT TYPE_NAME(user_type_id) AS t, CAST(start_value AS varchar(40)) AS s, CAST(increment AS varchar(40)) AS i FROM sys.sequences WHERE object_id = OBJECT_ID(@p1)',
          [full]
        )
      )[0]
      return r && `CREATE SEQUENCE ${full} AS ${r['t']} START WITH ${r['s']} INCREMENT BY ${r['i']}`
    }
    if (ref.kind === 'synonym') {
      const r = (await query(c, 'SELECT base_object_name AS b FROM sys.synonyms WHERE object_id = OBJECT_ID(@p1)', [full]))[0]
      return r && `CREATE SYNONYM ${full} FOR ${r['b']}`
    }
    return (
      (await query(c, `SELECT OBJECT_DEFINITION(OBJECT_ID(${literal('sqlserver', full)})) AS d`))[0]?.['d'] ??
      '-- The current user may not read this definition'
    )
  },
  async explain(c, sql) {
    const quiet: Sink = { columns() {}, rows: () => true }
    await c.run('SET SHOWPLAN_ALL ON', quiet)
    try {
      const rows = await query(c, sql)
      return planTree<Record<string, any>>(
        rows,
        (r) => r['nodeid'],
        (r) => r['parent'],
        (r) => ({
          label: r['logicalop']
            ? `${r['physicalop']}${r['logicalop'] !== r['physicalop'] ? ` (${r['logicalop']})` : ''}`
            : String(r['stmttext']).trim(),
          ...(r['argument'] ? { detail: String(r['argument']) } : {}),
          ...(r['totalsubtreecost'] != null ? { cost: Number(r['totalsubtreecost']) } : {}),
          ...(r['estimaterows'] != null ? { rows: Number(r['estimaterows']) } : {}),
          children: []
        })
      )
    } finally {
      await c.run('SET SHOWPLAN_ALL OFF', quiet)
    }
  }
}
