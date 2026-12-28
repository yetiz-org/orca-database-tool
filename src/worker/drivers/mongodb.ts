import {
  BSON,
  Binary,
  Decimal128,
  Double,
  Int32,
  Long,
  MongoClient,
  MongoNetworkError,
  MongoServerSelectionError,
  MongoWriteConcernError,
  ObjectId,
  UUID,
  type Collection,
  type Db,
  type Document
} from 'mongodb'
import type { Cell, Column, RowChange, TableInfo, ValueKind } from '../../shared/types.ts'
import { isHex } from '../../shared/dialects.ts'
import { mongoColl } from '../../shared/sqlgen.ts'
import { Line } from '../line.ts'
import { type Call, parseShell, parseValue } from './mongo-shell.ts'
import {
  DbError,
  type ConnectConfig,
  type Connection,
  type Driver,
  type RunInfo,
  type RunOptions,
  type Sink,
  exactNumber,
  hex,
  planFromJson,
  theirsOf
} from './base.ts'

const { EJSON } = BSON
/** Nobody answered, not even when the library asked again, or the server wrote it without hearing from the others in time. */
function noAnswer(e: any): boolean {
  const why = e?.errorResponse instanceof Error ? e.errorResponse : e
  return (
    [MongoNetworkError, MongoServerSelectionError, MongoWriteConcernError].some((x) => why instanceof x) ||
    !!e?.result?.getWriteConcernError?.()
  )
}
const bsonType = (v: unknown): string =>
  v === null || v === undefined
    ? 'null'
    : v instanceof ObjectId
      ? 'objectId'
      : v instanceof Date
        ? 'date'
        : v instanceof UUID
          ? 'uuid'
          : v instanceof Binary
            ? 'binary'
            : v instanceof Decimal128
              ? 'decimal'
              : v instanceof Long || typeof v === 'bigint'
                ? 'long'
                : v instanceof Int32
                  ? 'int'
                  : v instanceof Double
                    ? 'double'
                    : Array.isArray(v)
                      ? 'array'
                      : typeof v === 'object'
                        ? 'object'
                        : typeof v === 'number'
                          ? 'number'
                          : typeof v === 'boolean'
                            ? 'bool'
                            : 'string'
const KIND: Record<string, ValueKind> = {
  decimal: 'number',
  long: 'number',
  int: 'number',
  double: 'number',
  number: 'number',
  bool: 'bool',
  date: 'date',
  array: 'json',
  object: 'json',
  binary: 'binary'
}

function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number')
    return typeof v === 'number' && !Number.isFinite(v) ? String(v) : v
  if (v instanceof ObjectId || v instanceof UUID) return v.toString()
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString()
  if (v instanceof Long || typeof v === 'bigint') return exactNumber(v.toString())
  if (v instanceof Int32 || v instanceof Double) return v.valueOf()
  if (v instanceof Decimal128) return v.toString()
  if (v instanceof Binary) return hex(v.buffer.subarray(0, v.position))
  return EJSON.stringify(v as Document, { relaxed: true })
}
/** Whether a pipeline writes, however its text was spelled. */
function writes(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(writes)
  return (
    v !== null &&
    typeof v === 'object' &&
    bsonType(v) === 'object' &&
    Object.entries(v).some(([k, x]) => k === '$out' || k === '$merge' || writes(x))
  )
}
/** Every value of `_id` that a grid cell with this text can stand for. */
function idsOf(v: Cell): unknown[] {
  if (v === null || typeof v !== 'string') return [v]
  const out: unknown[] = [v]
  if (/^[0-9a-f]{24}$/.test(v)) out.push(new ObjectId(v))
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v)) out.push(new UUID(v))
  if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v)) out.push(new Date(v))
  if (/^-?\d{16,19}$/.test(v)) out.push(Long.fromString(v))
  if (/^-?(\d+\.?\d*|\.\d+)(E[+-]?\d+)?$/i.test(v)) out.push(Decimal128.fromString(v))
  if (isHex(v)) out.push(new Binary(Buffer.from(v.slice(2), 'hex')))
  if (/^\s*[{[]/.test(v)) {
    try {
      out.push(EJSON.parse(v))
    } catch {
      /* plain text */
    }
  }
  return out
}
/** The `_id` as stored. Guessing its type could change another document than the one on screen. */
async function idOf(coll: Collection, v: Cell): Promise<unknown> {
  const all = idsOf(v),
    found = await coll
      .find({ _id: { $in: all } } as Document, { projection: { _id: 1 }, promoteLongs: false, promoteValues: false })
      .limit(2)
      .toArray()
  if (found.length > 1) throw new DbError(`Two documents show the _id ${v}, with different types. Use the console for these.`)
  return found[0] ? found[0]._id : all[0]
}
/** Documents as a table: the top-level fields, in the order they first appear. */
function tabulate(docs: unknown[]): { columns: Column[]; rows: Cell[][] } {
  const names: string[] = [],
    types = new Map<string, Set<string>>()
  const all = docs.map((d) =>
    d !== null && typeof d === 'object' && !Array.isArray(d) && bsonType(d) === 'object' ? (d as Record<string, unknown>) : { value: d }
  )
  for (const d of all)
    for (const [k, v] of Object.entries(d)) {
      if (!types.has(k)) {
        types.set(k, new Set())
        names.push(k)
      }
      if (v !== null && v !== undefined) types.get(k)!.add(bsonType(v))
    }
  const columns = names.map((name): Column => {
    const t = [...types.get(name)!],
      kinds = new Set(t.map((x) => KIND[x] ?? 'text'))
    return { name, type: t.join(' | ') || 'null', kind: kinds.size === 1 ? [...kinds][0]! : 'text' }
  })
  return { columns, rows: all.map((d) => names.map((n) => toCell((d as Record<string, unknown>)[n]))) }
}

class MongoConnection implements Connection {
  version = ''
  open = true
  private active: { close(): Promise<void> } | undefined
  private stopper = new AbortController()
  constructor(
    readonly client: MongoClient,
    public database: string,
    private readonly readOnly: boolean
  ) {}
  get db(): Db {
    return this.client.db(this.database)
  }
  /** For reads: closing a cursor waits until the first rows are there, but this ends them at once, on the server too. */
  get signal(): AbortSignal {
    return this.stopper.signal
  }
  async run(sql: string, sink: Sink, o: RunOptions = {}): Promise<RunInfo> {
    try {
      return await this.shell(sql, sink, o)
    } catch (e: any) {
      if (noAnswer(e)) e.lost = true
      throw e
    }
  }
  private async shell(sql: string, sink: Sink, o: RunOptions): Promise<RunInfo> {
    const s = parseShell(sql)
    const show = async (docs: unknown[]) => {
      const t = tabulate(docs)
      sink.columns(t.columns.length ? t.columns : [{ name: 'result', type: '', kind: 'text' }])
      if (t.columns.length && t.rows.length) await sink.rows(t.rows)
    }
    if (s.type === 'use') {
      this.database = s.database
      return { messages: [`switched to db ${s.database}`] }
    }
    if (s.type === 'show') {
      if (/^(dbs|databases)$/.test(s.what)) await show((await this.client.db('admin').admin().listDatabases()).databases)
      else if (/^(collections|tables)$/.test(s.what))
        await show((await this.db.listCollections().toArray()).map((c) => ({ name: c.name, type: c.type })))
      else if (s.what === 'users') await show((await this.db.command({ usersInfo: 1 }))['users'])
      else throw new DbError(`Unknown: show ${s.what}`)
      return {}
    }
    const [first, ...rest] = s.calls
    if (!first) {
      await show([{ database: this.database }])
      return {}
    }
    if (s.collection === undefined) return this.database_(first, show)
    const c = this.db.collection(s.collection),
      a = first.args as any[]
    const chain = async (cursor: any, all: Call[]): Promise<RunInfo> => {
      for (const m of all) {
        if (m.name === 'toArray' || m.name === 'pretty') continue
        if (m.name === 'explain') {
          await show([await cursor.explain(m.args[0] ?? 'executionStats')])
          return {}
        }
        if (m.name === 'count' || m.name === 'itcount' || m.name === 'size') {
          await show([{ count: m.name === 'itcount' ? (await cursor.toArray()).length : await c.countDocuments(a[0] ?? {}, { signal: this.signal }) }])
          return {}
        }
        if (
          !/^(sort|limit|skip|project|projection|hint|collation|maxTimeMS|batchSize|comment|min|max|allowDiskUse)$/.test(m.name) ||
          typeof cursor[m.name === 'projection' ? 'project' : m.name] !== 'function'
        )
          throw new DbError(`Unsupported cursor method ${m.name}`)
        cursor =
          m.name === 'comment' ? (cursor.addCursorFlag ? cursor : cursor) : cursor[m.name === 'projection' ? 'project' : m.name](...m.args)
      }
      this.active = cursor
      const docs: unknown[] = [],
        max = o.maxRows ?? Infinity
      try {
        for await (const d of cursor) {
          docs.push(d)
          if (docs.length >= max) break
        }
      } finally {
        this.active = undefined
        await cursor.close().catch(() => {})
      }
      await show(docs)
      return {}
    }
    const only = () => {
      if (rest.length) throw new DbError(`${first.name}() cannot be followed by ${rest[0]!.name}()`)
    }
    const { signal } = this,
      opts = { promoteValues: true, promoteLongs: false, signal }
    if (this.readOnly && s.calls.some((x) => writes(x.args))) throw new DbError('This data source is read-only')
    switch (first.name) {
      case 'find':
        return chain(c.find(a[0] ?? {}, { ...opts, ...(a[2] ?? {}), ...(a[1] ? { projection: a[1] } : {}) }), rest)
      case 'aggregate':
        return chain(c.aggregate(Array.isArray(a[0]) ? a[0] : a, { ...opts, ...(Array.isArray(a[0]) ? a[1] : {}) }), rest)
      case 'findOne': {
        only()
        const d = await c.findOne(a[0] ?? {}, { ...opts, ...(a[1] ? { projection: a[1] } : {}) })
        await show(d ? [d] : [])
        return {}
      }
      case 'countDocuments':
      case 'count':
        only()
        await show([{ count: await c.countDocuments(a[0] ?? {}, { ...a[1], signal }) }])
        return {}
      case 'estimatedDocumentCount':
        only()
        await show([{ count: await c.estimatedDocumentCount() }])
        return {}
      case 'distinct':
        only()
        await show((await c.distinct(a[0], a[1] ?? {})).map((value) => ({ value })))
        return {}
      case 'getIndexes':
      case 'indexes':
        only()
        await show(await c.indexes())
        return {}
      case 'stats':
        only()
        await show(await c.aggregate([{ $collStats: { storageStats: {}, count: {} } }]).toArray())
        return {}
      case 'explain': {
        const [next, ...more] = rest
        if (!next) throw new DbError('explain() needs a query')
        if (next.name === 'find' || next.name === 'aggregate')
          return chain(next.name === 'find' ? c.find((next.args[0] ?? {}) as Document) : c.aggregate(next.args[0] as Document[]), [
            ...more,
            { name: 'explain', args: a }
          ])
        throw new DbError(`explain() does not support ${next.name}`)
      }
    }
    if (this.readOnly) throw new DbError('This data source is read-only')
    only()
    const done = (n: number, r: unknown): RunInfo => ({ affected: n, messages: [EJSON.stringify(r as Document, { relaxed: true })] })
    switch (first.name) {
      case 'insertOne': {
        const r = await c.insertOne(a[0], a[1])
        return done(1, r)
      }
      case 'insertMany': {
        const r = await c.insertMany(a[0], a[1])
        return done(r.insertedCount, { insertedCount: r.insertedCount })
      }
      case 'insert': {
        const r = await c.insertMany(Array.isArray(a[0]) ? a[0] : [a[0]])
        return done(r.insertedCount, { insertedCount: r.insertedCount })
      }
      case 'updateOne': {
        const r = await c.updateOne(a[0], a[1], a[2])
        return done(r.modifiedCount + r.upsertedCount, r)
      }
      case 'updateMany': {
        const r = await c.updateMany(a[0], a[1], a[2])
        return done(r.modifiedCount + r.upsertedCount, r)
      }
      case 'replaceOne': {
        const r: any = await c.replaceOne(a[0], a[1], a[2])
        return done(r.modifiedCount + r.upsertedCount, r)
      }
      case 'deleteOne': {
        const r = await c.deleteOne(a[0] ?? {}, a[1])
        return done(r.deletedCount, r)
      }
      case 'deleteMany':
      case 'remove': {
        const r = await c.deleteMany(a[0] ?? {}, a[1])
        return done(r.deletedCount, r)
      }
      case 'findOneAndUpdate':
      case 'findOneAndReplace': {
        const r = await (c as any)[first.name](a[0], a[1], a[2] ?? {})
        await show(r ? [r] : [])
        return {}
      }
      case 'findOneAndDelete': {
        const r = await c.findOneAndDelete(a[0], a[1] ?? {})
        await show(r ? [r] : [])
        return {}
      }
      case 'bulkWrite': {
        const r = await c.bulkWrite(a[0], a[1])
        return done(r.modifiedCount + r.insertedCount + r.deletedCount + r.upsertedCount, { ok: r.ok })
      }
      case 'createIndex':
        return { messages: [`created ${await c.createIndex(a[0], a[1])}`] }
      case 'dropIndex':
        await c.dropIndex(a[0])
        return { messages: [`dropped ${a[0]}`] }
      case 'dropIndexes':
        await c.dropIndexes()
        return { messages: ['dropped all indexes'] }
      case 'drop':
        return { messages: [`${await c.drop()}`] }
      case 'renameCollection':
        await c.rename(a[0], { dropTarget: a[1] === true })
        return { messages: [`renamed to ${a[0]}`] }
    }
    throw new DbError(`Unsupported collection method ${first.name}`)
  }
  private async database_(call: Call, show: (d: unknown[]) => Promise<void>): Promise<RunInfo> {
    const a = call.args as any[]
    const write = () => {
      if (this.readOnly) throw new DbError('This data source is read-only')
    }
    switch (call.name) {
      case 'getCollectionNames':
        await show((await this.db.listCollections().toArray()).map((c) => ({ name: c.name })))
        return {}
      case 'getName':
        await show([{ database: this.database }])
        return {}
      case 'version':
        await show([{ version: this.version }])
        return {}
      case 'stats':
        await show([await this.db.command({ dbStats: 1 })])
        return {}
      case 'serverStatus':
      case 'hostInfo':
        await show([await this.db.command({ [call.name]: 1 })])
        return {}
      case 'aggregate':
        if (writes(a)) write()
        await show(await this.db.aggregate(a[0]).toArray())
        return {}
      case 'runCommand':
        write()
        await show([await this.db.command(typeof a[0] === 'string' ? { [a[0]]: 1 } : a[0])])
        return {}
      case 'adminCommand':
        write()
        await show([await this.client.db('admin').command(typeof a[0] === 'string' ? { [a[0]]: 1 } : a[0])])
        return {}
      case 'createCollection':
        write()
        await this.db.createCollection(a[0], a[1])
        return { messages: [`created ${a[0]}`] }
      case 'createView':
        write()
        await this.db.createCollection(a[0], { viewOn: a[1], pipeline: a[2] })
        return { messages: [`created ${a[0]}`] }
      case 'dropDatabase':
        write()
        await this.db.dropDatabase()
        return { messages: [`dropped ${this.database}`] }
    }
    throw new DbError(`Unsupported database method ${call.name}`)
  }
  async cancel(): Promise<void> {
    const now = this.stopper
    this.stopper = new AbortController()
    now.abort(new DbError('Cancelled'))
    await this.active?.close()
  }
  async close(): Promise<void> {
    this.open = false
    await this.client.close().catch(() => {})
  }
  async use(schema: string): Promise<void> {
    this.database = schema
  }
}

/** A cell's text as the BSON type the column holds. */
function toBson(v: Cell, type: string): unknown {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return type === 'double' && typeof v === 'number' ? new Double(v) : v
  if (type === 'objectId' && ObjectId.isValid(v)) return new ObjectId(v)
  if (type === 'uuid') return new UUID(v)
  if (type === 'date') {
    const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v.replace(' ', 'T') + (v.length > 10 ? 'Z' : ''))
    if (Number.isNaN(d.getTime())) throw new DbError(`Invalid date ${v}`)
    return d
  }
  if (type === 'decimal') return Decimal128.fromString(v)
  if (type === 'long') return Long.fromString(v)
  if (type === 'binary') return new Binary(Buffer.from(v.replace(/^0x/, ''), 'hex'))
  if (type === 'string') return v
  if (/number|int|double/.test(type) && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  if (/object|array/.test(type) || /^\s*[{[]/.test(v)) return parseValue(v)
  return v
}

export const mongodb: Driver = {
  params: 'inline',
  async connect(cfg: ConnectConfig) {
    const srv = cfg.options['srv'] === 'true' && !cfg.tunneled
    const { srv: _, ...options } = cfg.options
    const hosts = srv
      ? cfg.host
      : cfg.host
          .split(',')
          .map((h) => (h.includes(':') ? h : `${h}:${cfg.port}`))
          .join(',')
    const q = new URLSearchParams(options)
    // One host is one server, unless a replica set is named: its other members may be out of reach.
    if (!srv && !hosts.includes(',') && !q.has('replicaSet') && !q.has('directConnection')) q.set('directConnection', 'true')
    // The other members would be looked for from this computer.
    if (cfg.tunneled && q.get('loadBalanced') !== 'true') {
      q.delete('replicaSet')
      q.set('directConnection', 'true')
    }
    if (cfg.user && !q.has('authSource') && !srv) q.set('authSource', 'admin')
    const uri = `mongodb${srv ? '+srv' : ''}://${cfg.user ? `${encodeURIComponent(cfg.user)}${cfg.password ? ':' + encodeURIComponent(cfg.password) : ''}@` : ''}${hosts}/?${q}`
    const client = new MongoClient(uri, {
      appName: 'orca-database-tool',
      serverSelectionTimeoutMS: cfg.timeoutMs,
      connectTimeoutMS: cfg.timeoutMs,
      maxPoolSize: 4,
      ...(cfg.tls
        ? {
            tls: true,
            ...(cfg.tls.rejectUnauthorized ? {} : { tlsAllowInvalidCertificates: true, tlsAllowInvalidHostnames: true }),
            ...(cfg.tls.ca ? { ca: cfg.tls.ca } : {}),
            ...(cfg.tls.cert ? { cert: cfg.tls.cert } : {}),
            ...(cfg.tls.key ? { key: cfg.tls.key } : {})
          }
        : {})
    } as any)
    Line.here?.also(() => void client.close().catch(() => {}))
    try {
      await client.connect()
      const c = new MongoConnection(client, cfg.database || 'test', !!cfg.source.readOnly)
      c.version = `MongoDB ${(await client.db('admin').command({ buildInfo: 1 }))['version']}`
      return c
    } catch (e: any) {
      await client.close().catch(() => {})
      throw new DbError(String(e.message).replaceAll(cfg.password || '\0', '***'), { code: e.codeName ?? '' })
    }
  },
  async schemas(c) {
    const m = c as MongoConnection
    try {
      return (await m.client.db('admin').admin().listDatabases({ nameOnly: true })).databases.map((d) => ({
        name: d.name,
        current: d.name === m.database
      }))
    } catch {
      return [{ name: m.database, current: true }]
    }
  },
  async objects(c, schema) {
    return (await (c as MongoConnection).client.db(schema).listCollections().toArray())
      .filter((x) => !x.name.startsWith('system.'))
      .map((x) => ({
        name: x.name,
        kind: x.type === 'view' ? ('view' as const) : ('collection' as const),
        ...(x.type === 'timeseries' ? { detail: 'timeseries' } : {})
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  },
  async describe(c, schema, table) {
    const db = (c as MongoConnection).client.db(schema),
      out: TableInfo[] = []
    const names = table === undefined ? (await mongodb.objects(c, schema)).slice(0, 200) : [{ name: table, kind: 'collection' as const }]
    for (const n of names) {
      const coll = db.collection(n.name)
      // Collections have no schema; the first documents stand in for one.
      const docs = await coll
        .find({}, { promoteLongs: false })
        .limit(table === undefined ? 20 : 100)
        .toArray()
      const t = tabulate(docs),
        indexes = n.kind === 'view' ? [] : await coll.indexes().catch(() => [])
      out.push({
        schema,
        name: n.name,
        kind: n.kind === 'view' ? 'view' : 'collection',
        columns: t.columns.map((x) => ({ name: x.name, type: x.type, nullable: x.name !== '_id' })),
        primaryKey: { columns: ['_id'] },
        foreignKeys: [],
        indexes: indexes.filter((i) => i.name !== '_id_').map((i) => ({ name: i.name!, columns: Object.keys(i.key), unique: !!i.unique }))
      })
    }
    return out
  },
  async ddl(c, ref) {
    const db = (c as MongoConnection).client.db(ref.schema)
    const info = (await db.listCollections({ name: ref.name }).toArray())[0] as any
    const o = info?.options ?? {}
    if (o.viewOn)
      return `db.createView(${JSON.stringify(ref.name)}, ${JSON.stringify(o.viewOn)}, ${EJSON.stringify(o.pipeline ?? [], undefined, 2)})`
    const idx = await db
      .collection(ref.name)
      .indexes()
      .catch(() => [])
    return [
      `db.createCollection(${JSON.stringify(ref.name)}${Object.keys(o).length ? `, ${EJSON.stringify(o, undefined, 2)}` : ''})`,
      ...idx
        .filter((i) => i.name !== '_id_')
        .map((i) => {
          const { key, v: _v, ...rest } = i as any
          return `${mongoColl(ref.name)}.createIndex(${EJSON.stringify(key)}, ${EJSON.stringify(rest)})`
        })
    ].join('\n')
  },
  async explain(c, sql) {
    const s = parseShell(sql)
    if (s.type !== 'calls' || !s.calls.length || !/^(find|aggregate)$/.test(s.calls[0]!.name))
      throw new DbError('Explain needs a find() or aggregate()')
    let doc: any
    const text = sql.trim().replace(/;$/, '')
    await c.run(`${text}.explain("executionStats")`, {
      columns: (cols) => {
        doc = { cols }
      },
      rows: (r) => {
        doc = Object.fromEntries(
          doc.cols.map((x: Column, i: number) => [
            x.name,
            x.kind === 'json' && typeof r[0]![i] === 'string' ? JSON.parse(r[0]![i] as string) : r[0]![i]
          ])
        )
        return true
      }
    })
    const stage = doc.queryPlanner?.winningPlan
      ? { winningPlan: doc.queryPlanner.winningPlan, ...(doc.executionStats ? { executionStats: doc.executionStats } : {}) }
      : doc
    return [planFromJson('explain', stage)]
  },
  async browse(c, ref, o) {
    const { client, signal } = c as MongoConnection,
      coll = client.db(ref.schema).collection(ref.name)
    const filter = o.where?.trim() ? (parseValue(o.where) as Document) : {},
      sort = o.orderBy?.trim() ? (parseValue(o.orderBy) as any) : undefined
    let cur = coll.find(filter, { promoteLongs: false, signal })
    if (sort) cur = cur.sort(sort)
    const docs = await cur
      .skip(o.offset)
      .limit(o.limit + 1)
      .toArray()
    const t = tabulate(docs.slice(0, o.limit))
    const at = `${mongoColl(ref.name)}.find(${o.where?.trim() || '{}'})${o.orderBy?.trim() ? `.sort(${o.orderBy.trim()})` : ''}${o.offset ? `.skip(${o.offset})` : ''}.limit(${o.limit})`
    return {
      ...t,
      hasMore: docs.length > o.limit,
      key: ref.kind === 'view' ? [] : ['_id'],
      statement: at,
      ...(ref.kind === 'view' ? { readOnlyReason: 'view' } : {})
    }
  },
  async copy(from, ref, to, target, where, step) {
    const docs = (from as MongoConnection).client
        .db(ref.schema)
        .collection(ref.name)
        .find(where?.trim() ? (parseValue(where) as Document) : {}, {
          promoteLongs: false,
          promoteValues: false,
          bsonRegExp: true,
          batchSize: 1000
        }),
      into = (to as MongoConnection).client.db(target.schema).collection(target.name)
    let part: Document[] = [],
      n = 0
    const flush = async () => {
      if (!part.length) return
      try {
        await into.insertMany(part)
      } catch (e: any) {
        throw new DbError(e.message, { code: String(e.code ?? ''), saved: n + (e.insertedCount ?? 0), theirs: theirsOf(e), lost: noAnswer(e) })
      }
      step((n += part.length))
      part = []
    }
    for await (const d of docs) {
      part.push(d)
      // At the end of what the server sent at once, which is never much.
      if (!docs.bufferedCount()) await flush()
    }
    await flush()
    return n
  },
  async applyChanges(c, ref, changes: RowChange[], dryRun) {
    const m = c as MongoConnection,
      coll = m.client.db(ref.schema).collection(ref.name),
      out: string[] = []
    const types = new Map((await mongodb.describe(c, ref.schema!, ref.name))[0]!.columns.map((x) => [x.name, x.type]))
    const one = (n: string) => (types.get(n) ?? 'string').split(' | ')[0]!
    const plan: { text: string; run: () => Promise<number> }[] = [],
      docs: Document[] = []
    for (const ch of changes) {
      const values = Object.entries(ch.values ?? {})
        .filter((e): e is [string, Cell] => e[1] === null || typeof e[1] !== 'object')
        .map(([n, v]) => [n, toBson(v, one(n))] as const)
      const name = mongoColl(ref.name),
        text = (v: unknown) => EJSON.stringify(v as Document, { relaxed: true })
      if (ch.type === 'insert') {
        const doc = Object.fromEntries(values.filter(([, v]) => v !== null))
        docs.push(doc)
        plan.push({ text: `${name}.insertOne(${text(doc)})`, run: async () => ((await coll.insertOne(doc)).acknowledged ? 1 : 0) })
        continue
      }
      const id = await idOf(coll, ch.key!['_id']!),
        filter = { _id: id } as Document
      if (ch.type === 'delete')
        plan.push({ text: `${name}.deleteOne(${text(filter)})`, run: async () => (await coll.deleteOne(filter)).deletedCount })
      else {
        const set = { $set: Object.fromEntries(values) }
        plan.push({
          text: `${name}.updateOne(${text(filter)}, ${text(set)})`,
          run: async () => (await coll.updateOne(filter, set)).matchedCount
        })
      }
    }
    if (!dryRun && docs.length === plan.length && docs.length > 1) {
      // Imports come through here: one trip for all of them.
      try {
        await coll.insertMany(docs, { ordered: true })
      } catch (e: any) {
        throw new DbError(e.message, { code: String(e.code ?? ''), saved: e.insertedCount ?? 0, theirs: theirsOf(e), lost: noAnswer(e) })
      }
      return plan.map((p) => p.text)
    }
    for (const p of plan) {
      if (!dryRun) {
        let n = 0
        try {
          n = await p.run()
        } catch (e: any) {
          throw new DbError(e.message, { code: String(e.code ?? ''), saved: out.length, theirs: theirsOf(e), lost: noAnswer(e) })
        }
        if (n !== 1) throw new DbError(`This change matched no document: ${p.text}`, { saved: out.length })
      }
      out.push(p.text)
    }
    return out
  },
  async cell(c, ref, key, column) {
    const coll = (c as MongoConnection).client.db(ref.schema).collection(ref.name)
    const d = await coll.findOne({ _id: await idOf(coll, key['_id'] ?? null) } as Document, { promoteLongs: false })
    return toCell(d?.[column])
  }
}
