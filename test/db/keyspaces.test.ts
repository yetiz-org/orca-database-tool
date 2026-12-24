import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { alterTable, createTable, truncateTable } from '../../src/shared/sqlgen.ts'
import type { DataSource, ObjRef } from '../../src/shared/types.ts'
import { at, connect, ok } from './env.ts'
import { KEY, SERVICE, type StandIn, standIn } from './keyspaces-server.ts'

describe('Amazon Keyspaces, played by a stand-in', { concurrency: false }, () => {
  let s: StandIn, h: Awaited<ReturnType<typeof connect>>
  const src = (o: Partial<Omit<DataSource, 'kind'>> = {}) => ({
      kind: 'keyspaces' as const,
      host: '127.0.0.1',
      port: s.port,
      user: KEY.accessKeyId,
      ssl: { mode: 'verify' as const, ca: s.ca },
      options: { region: 'eu-west-1' },
      ...o
    }),
    table = (name: string): ObjRef => ({ schema: 'odbt_k', name, kind: 'table' })
  const refused = async (o: Partial<Omit<DataSource, 'kind'>>, password: string, why: RegExp) => {
    const x = await connect(src(o), password)
    try {
      await assert.rejects(x.rows('SELECT now() FROM system.local'), why)
    } finally {
      await x.service.stop()
    }
  }
  before(async () => {
    s = await standIn(at('cassandra3', 9042))
    h = await connect(src(), KEY.secretAccessKey)
    await h.run('DROP KEYSPACE IF EXISTS odbt_k')
    ok(await h.run("CREATE KEYSPACE odbt_k WITH replication = {'class': 'SingleRegionStrategy'}"))
  })
  after(async () => {
    await h?.run('DROP KEYSPACE IF EXISTS odbt_k')
    await h?.service.stop()
    s?.stop()
  })

  test('signing in', async () => {
    assert.match(
      (await h.m['ds.test']({ source: (await h.m.hello()).sources[0]!, secrets: {} })).version!,
      /^Amazon Keyspaces \(Cassandra 3\.11/
    )
    for (const [o, pw] of [
      [{ aws: { auth: 'password' }, user: SERVICE.user }, SERVICE.password],
      [{ options: { region: 'eu-west-1', sessionToken: 'tok/en+1==' } }, KEY.secretAccessKey]
    ] as [Partial<Omit<DataSource, 'kind'>>, string][]) {
      const x = await connect(src(o), pw)
      try {
        assert.equal((await x.rows('SELECT now() FROM system.local')).length, 1)
      } finally {
        await x.service.stop()
      }
    }
    // A profile of this computer, read by the AWS library itself.
    const dir = mkdtempSync(join(tmpdir(), 'odbt-aws-')),
      was = [process.env['AWS_SHARED_CREDENTIALS_FILE'], process.env['AWS_CONFIG_FILE']]
    writeFileSync(
      join(dir, 'credentials'),
      `[odbt]\naws_access_key_id = ${KEY.accessKeyId}\naws_secret_access_key = ${KEY.secretAccessKey}\n`
    )
    writeFileSync(join(dir, 'config'), '')
    process.env['AWS_SHARED_CREDENTIALS_FILE'] = join(dir, 'credentials')
    process.env['AWS_CONFIG_FILE'] = join(dir, 'config')
    try {
      const { user: _, ...none } = src({ aws: { auth: 'profile', profile: 'odbt' } }),
        x = await connect(none as any, '')
      try {
        assert.equal((await x.rows('SELECT now() FROM system.local')).length, 1)
      } finally {
        await x.service.stop()
      }
      await refused({ aws: { auth: 'profile', profile: 'nobody' } }, '', /nobody|credential/i)
    } finally {
      for (const [i, k] of ['AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE'].entries())
        if (was[i] === undefined) delete process.env[k]
        else process.env[k] = was[i]
      rmSync(dir, { recursive: true, force: true })
    }
    await refused({}, 'wrong', /signature/)
    await refused({ user: 'AKIDNOBODY0000000001' }, 'x', /not found for the id/)
    await refused({ aws: { auth: 'password' }, user: SERVICE.user }, 'wrong', /incorrect/)
    await refused({ options: { region: 'us-east-1' } }, KEY.secretAccessKey, /signature/)
    await refused({ options: {} }, KEY.secretAccessKey, /region/)
    await refused({ ssl: { mode: 'disable' } }, KEY.secretAccessKey, /encrypted/)
    await refused({ ssl: { mode: 'verify' } }, KEY.secretAccessKey, /self.signed|certificate/i)
  })
  test('tables are waited for, and nothing it lacks is asked of it', async () => {
    const t0 = Date.now()
    s.seen.length = 0
    const def = {
      schema: 'odbt_k',
      name: 'Ord',
      kind: 'table' as const,
      columns: [
        { name: 'cust', type: 'text', nullable: false },
        { name: 'at', type: 'timestamp', nullable: false },
        { name: 'n', type: 'int', nullable: true },
        { name: 'tags', type: 'set<text>', nullable: true }
      ],
      primaryKey: { columns: ['cust', 'at'] },
      partition: 1,
      clustering: '"at" DESC',
      indexes: [],
      foreignKeys: [],
      suffix:
        "CUSTOM_PROPERTIES = {'capacity_mode': {'throughput_mode': 'PROVISIONED', 'read_capacity_units': 10, 'write_capacity_units': 20}} AND default_time_to_live = 864000"
    }
    for (const q of createTable('keyspaces', def)) ok(await h.run(q))
    assert.ok(Date.now() - t0 >= 600, 'waited')
    ok(await h.run('CREATE TYPE odbt_k.addr (street text)'))
    ok(await h.run('SELECT * FROM odbt_k."Ord"'))
    assert.deepEqual((await h.m['tree.objects']({ ds: h.ds, schema: 'odbt_k' })).map((x) => [x.kind, x.name]).sort(), [
      ['table', 'Ord'],
      ['type', 'addr']
    ])
    const t = (await h.m['tree.table']({ ds: h.ds, ref: table('Ord') }))!
    assert.deepEqual([t.primaryKey!.columns, t.partition, t.clustering], [['cust', 'at'], 1, '"at" DESC'])
    const ddl = await h.m.ddl({ ds: h.ds, ref: table('Ord') })
    assert.match(ddl, /CLUSTERING ORDER BY \("at" DESC\)/)
    assert.match(
      ddl,
      /CUSTOM_PROPERTIES = \{'capacity_mode': \{'throughput_mode': 'PROVISIONED', 'read_capacity_units': 10, 'write_capacity_units': 20\}\}/
    )
    assert.match(ddl, /default_time_to_live = 864000/)
    await h.m['data.changes']({
      ds: h.ds,
      ref: table('Ord'),
      changes: [...Array(5)].map((_, i) => ({
        type: 'insert' as const,
        values: { cust: 'c', at: `2024-01-0${i + 1} 00:00:00`, n: i, tags: "{'a'}" }
      }))
    })
    await h.m['data.changes']({
      ds: h.ds,
      ref: table('Ord'),
      changes: [
        { type: 'update', key: { cust: 'c', at: '2024-01-01 00:00:00' }, values: { n: 9 } },
        { type: 'delete', key: { cust: 'c', at: '2024-01-02 00:00:00' } }
      ]
    })
    const p = await h.m['data.page']({ ds: h.ds, ref: table('Ord'), offset: 1, limit: 2 })
    assert.deepEqual([p.rows.map((r) => r[p.columns.findIndex((c) => c.name === 'n')]), p.hasMore], [[3, 2], true])
    assert.equal(await h.m['data.count']({ ds: h.ds, ref: table('Ord') }), 4)
    assert.equal(await h.m['data.count']({ ds: h.ds, ref: table('Ord'), where: 'n > 2' }), 3)
    assert.ok(s.seen.length > 20)
    assert.deepEqual(
      s.seen.filter((x) => x.consistency !== 6 && !/^\s*SELECT|^\s*USE/i.test(x.sql)),
      []
    )
    const e = await h.wait(
      await h.m['export.start']({
        ds: h.ds,
        name: 'x.cql',
        from: { type: 'dump', schema: 'odbt_k', ddl: true, data: true, empty: false },
        options: { format: 'sql-insert' }
      })
    )
    assert.equal(e.error, undefined)
    const sql = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 600000 })).data, 'base64').toString()
    ok(await h.run('DROP TABLE odbt_k."Ord"; DROP TYPE odbt_k.addr'))
    assert.deepEqual(await h.m['tree.objects']({ ds: h.ds, schema: 'odbt_k' }), [])
    ok(await h.run(sql, { schema: 'odbt_k' }))
    assert.equal(await h.m['data.count']({ ds: h.ds, ref: table('Ord') }), 4)
    assert.equal(await h.m.ddl({ ds: h.ds, ref: table('Ord') }), ddl)
    const add = { ...t, columns: [...t.columns.map((c) => ({ ...c, was: c.name })), { name: 'x', type: 'int', nullable: true }] }
    for (const q of alterTable('keyspaces', t, add)) ok(await h.run(q))
    assert.ok((await h.m['tree.table']({ ds: h.ds, ref: table('Ord') }))!.columns.some((c) => c.name === 'x'))
  })
  test('copies into it, stopping a wait, and what cannot be done', async () => {
    const c = await h.wait(
      await h.m['copy.start']({ from: { ds: h.ds, ref: table('Ord') }, to: { ds: h.ds, ref: table('ord2') }, create: true })
    )
    assert.equal(c.error, undefined)
    assert.equal(await h.m['data.count']({ ds: h.ds, ref: table('ord2') }), 4)
    s.slow = 20000
    const job = await h.m['exec.start']({
      ds: h.ds,
      session: 's',
      maxRows: 5,
      statements: [{ text: 'CREATE TABLE odbt_k.late (id int PRIMARY KEY)' }]
    })
    await new Promise((r) => setTimeout(r, 300))
    await h.m['job.cancel']({ id: job })
    const e = await h.wait(job)
    s.slow = 700
    assert.match(e.statements[0]!.error ?? e.error ?? '', /background|Cancelled/)
    const was = (await h.m['tree.table']({ ds: h.ds, ref: table('Ord') }))!
    assert.throws(
      () => alterTable('keyspaces', was, { ...was, columns: was.columns.slice(0, 3).map((k) => ({ ...k, was: k.name })) }),
      /drop or rename/
    )
    assert.throws(
      () =>
        alterTable('keyspaces', was, {
          ...was,
          columns: was.columns.map((k) => ({ ...k, was: k.name })),
          indexes: [{ name: 'i', columns: ['n'], unique: false }]
        }),
      /no secondary indexes/
    )
    assert.throws(() => truncateTable('keyspaces', table('Ord')), /cannot empty/)
    assert.match((await h.run('SELECT count(*) FROM odbt_k."Ord"')).statements[0]!.error!, /Unsupported/)
    assert.deepEqual(await h.rows('CONSISTENCY'), [['LOCAL_QUORUM']])
    await assert.rejects(h.m['import.open']({ ds: h.ds, ref: table('Ord'), columns: ['cust'], truncate: true }), /cannot empty/)
  })
})
