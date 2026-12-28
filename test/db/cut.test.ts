import assert from 'node:assert/strict'
import { after, describe, test } from 'node:test'
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import type { DataSource, DbKind, ObjRef } from '../../src/shared/types.ts'
import { bucket } from './couch.ts'
import { PW, at, connect } from './env.ts'
import { type Save, sweep, way } from './way.ts'
const cases: [DbKind, number, Partial<DataSource>, string | undefined][] = [
  ['postgres', 5432, { user: 'postgres', database: 'postgres' }, PW],
  ['cockroachdb', 26257, { user: 'root', database: 'defaultdb' }, ''],
  ['mysql', 3306, { user: 'root', ssl: { mode: 'disable' }, options: { allowPublicKeyRetrieval: 'true' } }, PW],
  ['mariadb', 3306, { user: 'root' }, PW],
  ['sqlserver', 1433, { user: 'sa', database: 'master' }, PW],
  ['oracle', 1521, { user: 'system', database: 'FREEPDB1' }, PW]
]
const HOSTS: Partial<Record<DbKind, string>> = { cockroachdb: 'cockroach', sqlserver: 'mssql' }
const SCHEMA: Partial<Record<DbKind, string>> = {
  postgres: 'public',
  cockroachdb: 'public',
  mysql: 'cut_x',
  mariadb: 'cut_x',
  sqlserver: 'dbo',
  oracle: 'SYSTEM'
}
describe('whenever the line breaks, nothing untrue is said', { concurrency: true }, () => {
  for (const [kind, port, source, password] of cases)
    test(kind, async () => {
      const to = at(HOSTS[kind] ?? kind, port),
        line = await way(to.host, to.port),
        through = await connect({ kind, ...source, host: '127.0.0.1', port: line.port }, password),
        beside = await connect({ kind, ...source, ...to }, password),
        up = kind === 'oracle',
        schema = SCHEMA[kind]!,
        name = up ? 'CUT_T' : 'cut_t',
        table = `${/^my|^maria/.test(kind) ? 'cut_x.' : ''}${name}`,
        col = up ? 'A' : 'a',
        do_ = async (h: typeof through, sql: string) => {
          const x = (await h.run(sql)).statements[0]!
          if (x.error) throw new Error(x.error)
        },
        has = async (v: number) => Number((await beside.rows(`select count(*) from ${table} where a = ${v}`))[0]![0]) > 0
      let v = 7_000_000,
        job = ''
      const go = (what: string, save: Save, stop?: (run: string) => Promise<unknown>, before?: () => void) =>
          sweep(line, what, () => ++v, save, has, { ...(stop ? { stop } : {}), ...(before ? { before } : {}) }),
        stopRun = (run: string) => through.m['data.stop']({ run }),
        stopJob = () => through.m['job.cancel']({ id: job }),
        exec = async (v: number) => {
          job = await through.m['exec.start']({
            ds: through.ds,
            session: 's',
            maxRows: 1,
            statements: [{ text: `insert into ${table} values (${v})` }]
          })
          const s = await through.wait(job),
            e = s.error ?? s.statements[0]?.error
          if (e) throw new Error(e)
        }
      try {
        if (table !== name) {
          await do_(beside, 'drop database if exists cut_x')
          await do_(beside, 'create database cut_x')
        } else await do_(beside, `drop table ${table}`).catch(() => {})
        await do_(beside, `create table ${table}(a ${up ? 'number(9)' : 'int'} primary key)`)
        const ref = { schema, name, kind: 'table' as const }
        await go(
          'an edit',
          (v, run) => through.m['data.changes']({ ds: through.ds, ref, run, changes: [{ type: 'insert', values: { [col]: String(v) } }] }),
          stopRun
        )
        await go('a statement', exec, stopJob)
        // Stopped, and the line breaks: that it was stopped must not hide that it may have been saved.
        await go('a statement that is stopped', exec, undefined, () => void stopJob())
        const tx = { ds: through.ds, session: 's' }
        await go(
          'the button',
          async (v, run) => {
            await through.m['tx.mode']({ ...tx, mode: 'manual' })
            try {
              await exec(v).catch(async (e) => {
                // It says that at the first statement after it.
                await do_(through, `select 1${up ? ' from dual' : ''}`).catch(() => {})
                throw e
              })
              await through.m['tx.finish']({ ...tx, how: 'commit', run })
            } finally {
              // Not through what is silent.
              if (line.silent) line.mend()
              await through.m['tx.finish']({ ...tx, how: 'rollback' }).catch(() => {})
              await through.m['tx.mode']({ ...tx, mode: 'auto' })
            }
          },
          // Answers come in more or fewer pieces, so it may still be at the statement before.
          (run) => Promise.all([stopRun(run), stopJob()])
        )
        await go(
          'an import',
          async (v, run) => {
            const { id } = await through.m['import.open']({ ds: through.ds, ref, columns: [col], run })
            await through.m['import.rows']({ id, rows: [[String(v)]] })
            await through.m['import.close']({ id, commit: true })
          },
          stopRun
        )
        await go(
          'an SQL file',
          async (v) => {
            const file = await through.m['file.put']({ data: Buffer.from(`insert into ${table} values (${v});\n`).toString('base64') })
            job = await through.m['script.start']({ ds: through.ds, file })
            const s = await through.wait(job)
            if (s.error) throw new Error(s.error)
          },
          stopJob
        )
      } finally {
        // First, as it may hold the table.
        await through.service.stop()
        await do_(beside, table !== name ? 'drop database cut_x' : `drop table ${table}`).catch(() => {})
        await beside.service.stop()
        line.close()
      }
    })
})
/** Those without transactions: each change is saved by itself, and there may be no line at all, only requests. */
describe('nor is it where there are no transactions', { concurrency: true }, () => {
  const kinds: Record<
    string,
    {
      port: number
      source: Partial<DataSource>
      password: string
      make: string[] | (() => Promise<unknown>)
      drop: string[] | (() => Promise<unknown>)
      ref: ObjRef
      add: (v: number) => string
      read: string
    }
  > = {
    clickhouse: {
      port: 8123,
      source: { user: 'default' },
      password: PW,
      make: ['create database cut_x', 'create table cut_x.t (a Int32) engine = MergeTree order by a'],
      drop: ['drop database if exists cut_x'],
      ref: { schema: 'cut_x', name: 't', kind: 'table' },
      add: (v) => `insert into cut_x.t values (${v})`,
      read: 'select a from cut_x.t'
    },
    cassandra: {
      port: 9042,
      source: {},
      password: '',
      make: [
        "create keyspace cut_x with replication = {'class': 'SimpleStrategy', 'replication_factor': 1}",
        'create table cut_x.t (a int primary key)'
      ],
      drop: ['drop keyspace if exists cut_x'],
      ref: { schema: 'cut_x', name: 't', kind: 'table' },
      add: (v) => `insert into cut_x.t (a) values (${v})`,
      read: 'select a from cut_x.t'
    },
    mongodb: {
      port: 27017,
      source: { user: 'root', database: 'cut_x', options: { directConnection: 'true' } },
      password: PW,
      make: ['db.t.insertOne({ a: 0 })'],
      drop: ['db.t.drop()'],
      ref: { schema: 'cut_x', name: 't', kind: 'collection' },
      add: (v) => `db.t.insertOne({ a: ${v} })`,
      read: 'db.t.find({})'
    },
    redis: {
      port: 6379,
      source: { database: '8' },
      password: PW,
      make: ['HSET cut_x 0 0'],
      drop: ['DEL cut_x'],
      ref: { schema: '8', name: 'cut_x', kind: 'key' },
      add: (v) => `HSET cut_x ${v} x`,
      read: 'HGETALL cut_x'
    },
    dynamodb: {
      port: 8000,
      source: { user: 'x', database: 'us-east-1' },
      password: 'y',
      make: () =>
        dynamo().send(
          new CreateTableCommand({
            TableName: 'cut_x',
            BillingMode: 'PAY_PER_REQUEST',
            AttributeDefinitions: [{ AttributeName: 'a', AttributeType: 'N' }],
            KeySchema: [{ AttributeName: 'a', KeyType: 'HASH' }]
          })
        ),
      drop: () => dynamo().send(new DeleteTableCommand({ TableName: 'cut_x' })),
      ref: { name: 'cut_x', kind: 'table' },
      add: (v) => `INSERT INTO "cut_x" VALUE {'a': ${v}}`,
      read: 'SELECT * FROM "cut_x"'
    },
    couchbase: {
      port: 8093,
      source: { user: 'admin' },
      password: PW,
      make: async () => (await bucket('cut_x')).service.stop(),
      drop: ['DELETE FROM cut_x'],
      ref: { schema: 'cut_x._default', name: '_default', kind: 'collection' },
      add: (v) => `INSERT INTO cut_x (KEY, VALUE) VALUES ("${v}", {"a": ${v}})`,
      read: 'SELECT d.a FROM cut_x AS d'
    }
  }
  let admin: DynamoDBClient | undefined
  after(() => admin?.destroy())
  const dynamo = () => {
    const { host, port } = at('dynamodb', 8000)
    return (admin ??= new DynamoDBClient({
      region: 'us-east-1',
      endpoint: `http://${host}:${port}`,
      credentials: { accessKeyId: 'x', secretAccessKey: 'y' }
    }))
  }
  for (const [kind, k] of Object.entries(kinds))
    test(kind, async () => {
      const to = at(kind === 'mongodb' ? 'mongo' : kind, k.port),
        line = await way(to.host, to.port),
        source = { kind: kind as DbKind, ...k.source },
        through = await connect({ ...source, host: '127.0.0.1', port: line.port }, k.password),
        beside = await connect({ ...source, ...to }, k.password),
        do_ = async (h: typeof through, text: string) => {
          const s = await h.wait(await h.m['exec.start']({ ds: h.ds, session: 's', maxRows: 1000, statements: [{ text }] })),
            e = s.error ?? s.statements[0]?.error
          if (e) throw new Error(e)
          return s
        },
        all = async (l: string[] | (() => Promise<unknown>)) => {
          if (typeof l === 'function') await l()
          else for (const x of l) await do_(beside, x)
        },
        has = async (v: number) => {
          const s = await do_(beside, k.read),
            { rows } = await beside.m['result.page']({ id: s.statements[0]!.result!.id, offset: 0, limit: 1000 })
          const n = [...JSON.stringify(rows).matchAll(new RegExp(`(?<!\\d)${v}(?!\\d)`, 'g'))].length
          // Nor is anything sent twice.
          assert.ok(n < 2, `${v} is there ${n} times`)
          return n > 0
        }
      let v = 7_000_000
      try {
        await all(k.drop).catch(() => {})
        await all(k.make)
        let job = ''
        const go = async (what: string, save: Save, stop: (run: string) => Promise<unknown>) => {
            const n = await sweep(line, what, () => ++v, save, has, { stop })
            // Only MongoDB writes numbers in a way that cannot be read here.
            assert.ok(n || kind === 'mongodb', `${what}: what is sent was not seen`)
          },
          stopRun = (run: string) => through.m['data.stop']({ run })
        await go(
          'a statement',
          async (v) => {
            job = await through.m['exec.start']({ ds: through.ds, session: 's', maxRows: 9, statements: [{ text: k.add(v) }] })
            const s = await through.wait(job),
              e = s.error ?? s.statements[0]?.error
            if (e) throw new Error(e)
          },
          () => through.m['job.cancel']({ id: job })
        )
        // The rows of Redis are only looked at.
        if (kind !== 'redis') {
          await go(
            'an edit',
            (v, run) =>
              through.m['data.changes']({ ds: through.ds, ref: k.ref, run, changes: [{ type: 'insert', values: { a: String(v) } }] }),
            stopRun
          )
          await go(
            'an import',
            async (v, run) => {
              const { id } = await through.m['import.open']({ ds: through.ds, ref: k.ref, columns: ['a'], run })
              await through.m['import.rows']({ id, rows: [[String(v)]] })
              await through.m['import.close']({ id, commit: true })
            },
            stopRun
          )
        }
        if (kind === 'cassandra') {
          await do_(through, 'CONSISTENCY QUORUM')
          line.cut(1)
          await assert.rejects(do_(through, k.read))
          assert.deepEqual((await through.rows('CONSISTENCY')).flat(), ['QUORUM'])
        }
      } finally {
        await through.service.stop()
        await all(k.drop).catch(() => {})
        await beside.service.stop()
        line.close()
      }
    })
})
