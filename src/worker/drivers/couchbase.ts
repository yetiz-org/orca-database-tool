import { randomUUID } from 'node:crypto'
import type { Cell, Column, TableInfo } from '../../shared/types.ts'
import { quoteId } from '../../shared/dialects.ts'
import { httpRequest, readAll } from '../http.ts'
import {
  DbError,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  kindFromJs,
  planFromJson
} from './base.ts'

class CbConnection implements Connection {
  version = ''
  open = true
  private running: { id: string; abort: AbortController } | undefined
  constructor(private readonly cfg: ConnectConfig) {}
  private headers() {
    return {
      'content-type': 'application/json',
      authorization: `Basic ${Buffer.from(`${this.cfg.user ?? ''}:${this.cfg.password ?? ''}`).toString('base64')}`
    }
  }
  async raw(statement: string, args: unknown[] = []): Promise<any> {
    const id = randomUUID(),
      abort = new AbortController()
    this.running = { id, abort }
    try {
      const r = await httpRequest(this.cfg, '/query/service', {
        headers: this.headers(),
        signal: abort.signal,
        body: JSON.stringify({
          statement,
          args,
          client_context_id: id,
          readonly: !!this.cfg.source.readOnly,
          ...(this.cfg.options['query_context'] ? { query_context: this.cfg.options['query_context'] } : {}),
          scan_consistency: 'request_plus'
        })
      })
      const text = await readAll(r.stream)
      let j: any
      try {
        j = JSON.parse(text)
      } catch {
        j = undefined
      }
      // Something in between may answer for it, also in JSON; the query service gives each request a name.
      if (!j?.requestID) throw new DbError(`HTTP ${r.status}: ${text.slice(0, 500) || 'no answer from the query service'}`, { lost: true })
      if (j.errors?.length || !/^(success|completed)$/.test(j.status)) {
        const text = j.errors?.map((e: any) => e.msg).join('\n') || String(j.status)
        // One that was ended halfway may have changed something.
        throw new DbError(text, {
          code: String(j.errors?.[0].code ?? ''),
          theirs: text,
          lost: j.status !== 'errors' && j.status !== 'fatal'
        })
      }
      return j
    } catch (e: any) {
      if (abort.signal.aborted) throw new DbError('Cancelled', { lost: e.lost })
      throw e
    } finally {
      this.running = undefined
    }
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    const j = await this.raw(
      sql,
      (o.params ?? []).map((p) => p.value)
    )
    const results = (j.results ?? []) as unknown[]
    if (!results.length && j.metrics?.mutationCount !== undefined) return { affected: j.metrics.mutationCount }
    if (!results.length && !/^\s*(select|with|infer|explain)/i.test(sql)) return { messages: [j.status] }
    const { columns, rows } = tabulate(results.slice(0, o.maxRows ?? Infinity))
    sink.columns(columns.length ? columns : [{ name: 'result', type: '', kind: 'text' }])
    for (let i = 0; i < rows.length && columns.length; i += 500) if (!(await sink.rows(rows.slice(i, i + 500)))) break
    return {}
  }
  async cancel(): Promise<void> {
    const r = this.running
    if (!r) return
    r.abort.abort()
    await httpRequest(this.cfg, `/admin/active_requests/${r.id}`, { method: 'DELETE', headers: this.headers() })
      .then((x) => readAll(x.stream))
      .catch(() => {})
  }
  async close(): Promise<void> {
    this.open = false
  }
}
function tabulate(results: unknown[]): { columns: Column[]; rows: Cell[][] } {
  // SELECT * wraps each document in its collection's name.
  const docs = results.map((r) =>
    r !== null && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : { value: r }
  )
  const kinds = new Map<string, Set<Column['kind']>>()
  for (const d of docs)
    for (const [k, v] of Object.entries(d)) {
      if (!kinds.has(k)) kinds.set(k, new Set())
      if (v !== null) kinds.get(k)!.add(kindFromJs(v))
    }
  const names = [...kinds.keys()]
  return {
    columns: names.map((name) => {
      const k = [...kinds.get(name)!]
      return {
        name,
        type: k.map((x) => (x === 'bool' ? 'boolean' : x === 'text' ? 'string' : x)).join(' | ') || 'null',
        kind: k.length === 1 ? k[0]! : 'text'
      }
    }),
    rows: docs.map((d) =>
      names.map((n) => {
        const v = (d as Record<string, unknown>)[n]
        return v === undefined || v === null ? null : typeof v === 'object' ? JSON.stringify(v) : (v as Cell)
      })
    )
  }
}
const q = (s: string) => quoteId('couchbase', s)
/** Schemas are `bucket.scope`. */
const split = (schema: string): [string, string] => {
  const i = schema.lastIndexOf('.')
  return i < 0 ? [schema, '_default'] : [schema.slice(0, i), schema.slice(i + 1)]
}

export const couchbase: Driver = {
  params: 'question',
  async connect(cfg) {
    const c = new CbConnection(cfg)
    c.version = `Couchbase ${(await c.raw('SELECT RAW ds_version()')).results[0]}`
    return c
  },
  async schemas(c) {
    const r = (
      await (c as CbConnection).raw(
        'SELECT DISTINCT RAW IFMISSINGORNULL(`bucket`, name) || "." || IFMISSINGORNULL(`scope`, "_default") FROM system:keyspaces'
      )
    ).results as string[]
    return r.sort().map((name) => ({ name, current: false }))
  },
  async objects(c, schema) {
    const [b, s] = split(schema)
    const r = (
      await (c as CbConnection).raw(
        'SELECT RAW CASE WHEN `bucket` IS MISSING THEN "_default" ELSE name END FROM system:keyspaces WHERE IFMISSINGORNULL(`bucket`, name) = ? AND IFMISSINGORNULL(`scope`, "_default") = ?',
        [b, s]
      )
    ).results as string[]
    return [...new Set(r)].sort().map((name) => ({ name, kind: 'collection' as const }))
  },
  async describe(c, schema, table) {
    const [b, s] = split(schema),
      out: TableInfo[] = []
    for (const name of table === undefined ? (await couchbase.objects(c, schema)).slice(0, 50).map((x) => x.name) : [table]) {
      const infer = await (c as CbConnection)
        .raw(`INFER ${q(b)}.${q(s)}.${q(name)} WITH {"sample_size": 100, "num_sample_values": 0}`)
        .catch(() => ({ results: [] }))
      const props = Object.assign({}, ...((infer.results?.[0] ?? []) as any[]).map((f) => f.properties ?? {})) as Record<string, any>
      const idx = (
        await (c as CbConnection)
          .raw(
            'SELECT name, index_key, is_primary FROM system:indexes WHERE IFMISSINGORNULL(bucket_id, keyspace_id) = ? AND CASE WHEN bucket_id IS MISSING THEN "_default" ELSE keyspace_id END = ?',
            [b, name]
          )
          .catch(() => ({ results: [] }))
      ).results as any[]
      out.push({
        schema,
        name,
        kind: 'collection',
        columns: Object.entries(props).map(([n, p]) => ({
          name: n,
          type: Array.isArray(p.type) ? p.type.join(' | ') : String(p.type),
          nullable: true
        })),
        foreignKeys: [],
        indexes: idx.map((i) => ({
          name: i.name,
          columns: (i.index_key ?? []).map((k: string) => k.replaceAll('`', '')),
          unique: false,
          ...(i.is_primary ? { type: 'primary' } : {})
        }))
      })
    }
    return out
  },
  async explain(c, sql) {
    return [planFromJson('plan', (await (c as CbConnection).raw(`EXPLAIN ${sql}`)).results[0]?.plan ?? {})]
  },
  async browse(c, ref, o) {
    const [b, s] = split(ref.schema ?? ''),
      at = `${q(b)}.${q(s)}.${q(ref.name)}`
    const statement = `SELECT META(d).id AS \`_id\`, d.* FROM ${at} AS d${o.where?.trim() ? ` WHERE ${o.where.trim()}` : ''}${o.orderBy?.trim() ? ` ORDER BY ${o.orderBy.trim()}` : ''} LIMIT ${o.limit + 1} OFFSET ${o.offset}`
    const { columns, rows } = tabulate((await (c as CbConnection).raw(statement)).results)
    const id = columns.findIndex((x) => x.name === '_id')
    const order = [id, ...columns.map((_, i) => i).filter((i) => i !== id)].filter((i) => i >= 0)
    return {
      columns: order.map((i) => columns[i]!),
      rows: rows.slice(0, o.limit).map((r) => order.map((i) => r[i]!)),
      hasMore: rows.length > o.limit,
      key: ['_id'],
      statement
    }
  },
  async applyChanges(c, ref, changes, dryRun) {
    const [b, s] = split(ref.schema ?? ''),
      at = `${q(b)}.${q(s)}.${q(ref.name)}`,
      out: string[] = []
    for (const ch of changes) {
      const v = Object.fromEntries(
        Object.entries(ch.values ?? {})
          .filter(([k, x]) => k !== '_id' && (x === null || typeof x !== 'object'))
          .map(([k, x]) => [k, typeof x === 'string' && /^\s*[[{]/.test(x) ? JSON.parse(x) : x])
      )
      const id = String(ch.type === 'insert' ? (ch.values?.['_id'] ?? randomUUID()) : ch.key!['_id'])
      const text =
        ch.type === 'insert'
          ? `INSERT INTO ${at} (KEY, VALUE) VALUES (${JSON.stringify(id)}, ${JSON.stringify(v)})`
          : ch.type === 'delete'
            ? `DELETE FROM ${at} AS d USE KEYS ${JSON.stringify(id)}`
            : `UPDATE ${at} AS d USE KEYS ${JSON.stringify(id)} SET ${Object.entries(v)
                .map(([k, x]) => `d.${q(k)} = ${JSON.stringify(x)}`)
                .join(', ')}`
      if (!dryRun) {
        const saved = out.length
        const r = await (c as CbConnection).raw(text).catch((e) => {
          throw new DbError(e.message, { code: e.code, saved, theirs: e.theirs, lost: e.lost })
        })
        if (r.metrics?.mutationCount !== 1) throw new DbError(`This change matched no document: ${text}`, { saved })
      }
      out.push(text)
    }
    return out
  }
}
