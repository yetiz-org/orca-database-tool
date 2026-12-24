import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Cell } from '../../src/shared/types.ts'
import {
  type AttributeValue,
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  ExecuteStatementCommand
} from '@aws-sdk/client-dynamodb'
import { at, connect, ok } from './env.ts'
describe('DynamoDB Local', { concurrency: false }, () => {
  let h: Awaited<ReturnType<typeof connect>>
  const a = at('dynamodb', 8000),
    ref = { name: 'odbt.t', kind: 'table' as const },
    admin = new DynamoDBClient({
      region: 'us-east-1',
      endpoint: `http://${a.host}:${a.port}`,
      credentials: { accessKeyId: 'x', secretAccessKey: 'y' }
    })
  before(async () => {
    await admin.send(new DeleteTableCommand({ TableName: 'odbt.t' })).catch(() => {})
    await admin.send(
      new CreateTableCommand({
        TableName: 'odbt.t',
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'N' }
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' }
        ]
      })
    )
    h = await connect({ kind: 'dynamodb', ...a, user: 'x', database: 'us-east-1' }, 'y')
  })
  after(async () => {
    await admin.send(new DeleteTableCommand({ TableName: 'odbt.t' }))
    admin.destroy()
    await h.service.stop()
  })
  test('PartiQL, grid and edits', async () => {
    ok(await h.run(`INSERT INTO "odbt.t" VALUE {'pk': 'a', 'sk': 1, 'n': 12345678901234567890, 'l': [1, 'x'], 'm': {'k': true}}`))
    await h.m['data.changes']({
      ds: h.ds,
      ref,
      changes: [
        { type: 'insert', values: { pk: "it's", sk: 2, name: 'Zoë' } },
        { type: 'insert', values: { pk: 'c', sk: 3 } }
      ]
    })
    assert.deepEqual(
      (await h.m['tree.objects']({ ds: h.ds, schema: '' })).map((o) => o.name),
      ['odbt.t']
    )
    let p = await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 10 })
    assert.deepEqual([p.rows.length, p.key], [3, ['pk', 'sk']])
    const a1 = p.rows.find((r) => r[0] === 'a')!
    assert.equal(a1[p.columns.findIndex((c) => c.name === 'l')], '[1,"x"]')
    assert.equal(a1[p.columns.findIndex((c) => c.name === 'n')], '12345678901234567890')
    await h.m['data.changes']({
      ds: h.ds,
      ref,
      changes: [
        { type: 'update', key: { pk: "it's", sk: 2 }, values: { name: 'New' } },
        { type: 'delete', key: { pk: 'c', sk: 3 } }
      ]
    })
    p = await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 10, where: "pk = 'it''s'" })
    assert.equal(p.rows[0]![p.columns.findIndex((c) => c.name === 'name')], 'New')
    assert.equal((await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 10 })).rows.length, 2)
    assert.match(await h.m.ddl({ ds: h.ds, ref }), /KeySchema/)
  })

  const send = (Statement: string) => admin.send(new ExecuteStatementCommand({ Statement }))
  const item = async (table: string, pk: string) => (await send(`SELECT * FROM "${table}" WHERE pk = '${pk}'`)).Items![0]!
  const make = async (TableName: string) => {
    await admin.send(new DeleteTableCommand({ TableName })).catch(() => {})
    await admin.send(
      new CreateTableCommand({
        TableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }]
      })
    )
  }
  const TYPED =
    "{'pk': 'a', 'l': [1, 'x', <<1, 2>>], 'm': {'big': 12345678901234567890, 'tags': <<'a', 'it''s'>>}, 'ss': <<'x', 'y'>>, 'ns': <<1, 2>>}"
  test('lists, maps and sets keep their types through an edit and a SQL file', async () => {
    const typed = { name: 'odbt.typed', kind: 'table' as const }
    await make(typed.name)
    try {
      await send(`INSERT INTO "odbt.typed" VALUE ${TYPED}`)
      const was = await item(typed.name, 'a'),
        p = await h.m['data.page']({ ds: h.ds, ref: typed, offset: 0, limit: 10 })
      const values = Object.fromEntries(p.columns.map((c, i) => [c.name, p.rows[0]![i]!]).filter(([n]) => n !== 'pk'))
      await h.m['data.changes']({ ds: h.ds, ref: typed, changes: [{ type: 'update', key: { pk: 'a' }, values }] })
      assert.deepEqual(await item(typed.name, 'a'), was)
      const e = await h.wait(
        await h.m['export.start']({
          ds: h.ds,
          name: 'x.sql',
          from: { type: 'table', ref: typed },
          options: { format: 'sql-insert', ref: typed }
        })
      )
      const sql = Buffer.from((await h.m['file.read']({ id: (e.value as any).file, offset: 0, length: 9999 })).data, 'base64').toString()
      await send(`DELETE FROM "odbt.typed" WHERE pk = 'a'`)
      ok(await h.run(sql))
      assert.deepEqual(await item(typed.name, 'a'), was)
      // The same attribute of another type elsewhere must not turn a list into text.
      await send(`INSERT INTO "odbt.typed" VALUE {'pk': 'b', 'l': 'text', 'ss': 'text'}`)
      const q = await h.m['data.page']({ ds: h.ds, ref: typed, offset: 0, limit: 10, where: "pk IN ['a', 'b']" }),
        at = (n: string) => q.rows.find((r) => r[0] === 'a')![q.columns.findIndex((c) => c.name === n)]!
      await h.m['data.changes']({
        ds: h.ds,
        ref: typed,
        types: Object.fromEntries(q.columns.map((c) => [c.name, c.type])),
        changes: [{ type: 'update', key: { pk: 'a' }, values: { l: at('l'), ss: at('ss') } }]
      })
      assert.deepEqual(await item(typed.name, 'a'), was)
    } finally {
      await admin.send(new DeleteTableCommand({ TableName: typed.name }))
    }
  })
  test('an edit goes by the page it was made on, whatever other rows hold', async () => {
    const ref = { name: 'odbt.few', kind: 'table' as const },
      to = { name: 'odbt.few2', kind: 'table' as const }
    await make(ref.name)
    await make(to.name)
    const page = async (where = '') => {
      const p = await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 100, ...(where ? { where } : {}) })
      return {
        types: Object.fromEntries(p.columns.map((c) => [c.name, c.type])),
        rows: p.rows.map((r) => Object.fromEntries(p.columns.map((c, i) => [c.name, r[i]!])))
      }
    }
    const put = (pk: string, tags: AttributeValue, b: AttributeValue, m: AttributeValue) =>
      admin.send(
        new ExecuteStatementCommand({
          Statement: `UPDATE "odbt.few" SET tags = ? SET b = ? SET m = ? WHERE pk = '${pk}'`,
          Parameters: [tags, b, m]
        })
      )
    const edit = (p: Awaited<ReturnType<typeof page>>, pk: string, values: Record<string, Cell>) =>
      h.m['data.changes']({ ds: h.ds, ref, types: p.types, changes: [{ type: 'update', key: { pk }, values }] })
    try {
      for (let i = 0; i < 60; i++) await send(`INSERT INTO "odbt.few" VALUE {'pk': 'k${i}'}`)
      // Beyond the rows `describe` looks at. The other row does not have the attributes at all.
      const rare = (await send('SELECT * FROM "odbt.few"')).Items![40]!['pk']!.S!,
        other = rare === 'k0' ? 'k1' : 'k0'
      await put(rare, { SS: ['a', 'b'] }, { B: new Uint8Array([9]) }, { M: { n: { N: '1' } } })
      const p = await page()
      await edit(p, rare, { tags: '["a","b","c"]', b: '0x0a', m: '{"n":2}' })
      await edit(p, other, { tags: '["x"]' })
      await h.m['data.changes']({ ds: h.ds, ref, types: p.types, changes: [{ type: 'insert', values: { pk: 'new', tags: '["y"]' } }] })
      assert.deepEqual(await item(ref.name, rare), {
        pk: { S: rare },
        tags: { SS: ['a', 'b', 'c'] },
        b: { B: new Uint8Array([10]) },
        m: { M: { n: { N: '2' } } }
      })
      assert.deepEqual([(await item(ref.name, other))['tags'], (await item(ref.name, 'new'))['tags']], [{ SS: ['x'] }, { SS: ['y'] }])
      // The same names with other types: each value still says what it is, in an edit and in a copy.
      await put(other, { L: [{ S: 'x' }] }, { S: '0x09' }, { S: '{"n":1}' })
      for (const [q, pk] of [
        [await page(), rare],
        [await page(), other],
        [await page(`pk = '${rare}'`), rare]
      ] as const) {
        const was = await item(ref.name, pk),
          { pk: _, ...values } = q.rows.find((r) => r['pk'] === pk)!
        await edit(q, pk, values)
        assert.deepEqual(await item(ref.name, pk), was)
        for (const [column, value] of Object.entries(values))
          assert.equal(await h.m['data.cell']({ ds: h.ds, ref, key: { pk }, column, type: q.types[column]! }), value)
      }
      const c = await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref }, to: { ds: h.ds, ref: to }, create: false }))
      assert.deepEqual([c.error, (c.value as any).rows], [undefined, 61])
      for (const pk of [rare, other]) assert.deepEqual(await item(to.name, pk), await item(ref.name, pk))
    } finally {
      for (const { name } of [ref, to]) await admin.send(new DeleteTableCommand({ TableName: name }))
    }
  })
  test('values of MongoDB stay text or numbers, also where a field has both', async () => {
    const to = { name: 'odbt.mongo', kind: 'table' as const },
      mongo = await connect({ kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: 'admin' })
    await make(to.name)
    const script = (s: string) => mongo.run(`use odbt_dyn\n${s}`)
    try {
      await script('db.t.drop()')
      ok(
        await script(`db.t.insertMany([
          { _id: 1, pk: 'a', v: '5', z: 'true', n: 1.5, w: '[1]', l: 7 },
          { _id: 2, pk: 'b', v: 6, z: false, n: 'null', w: { a: 1 }, l: NumberLong('9007199254740993') },
          { _id: 3, pk: 'c', v: 'x', z: 'y', n: 2, w: 't', l: 1.5 }
        ])`)
      )
      const target = { ...(await h.m.hello()).sources[0]!, id: 'dyn' }
      await mongo.m['ds.save']({ source: target, secrets: { password: 'y' } })
      const what = {
          from: { ds: mongo.ds, ref: { schema: 'odbt_dyn', name: 't', kind: 'collection' as const } },
          to: { ds: target.id, ref: to },
          create: false
        },
        // The key is not all it can hold.
        plan = await mongo.m['copy.plan'](what)
      assert.deepEqual([plan.there, plan.free], [undefined, true])
      const c = await mongo.wait(await mongo.m['copy.start'](what))
      assert.equal(c.error, undefined)
      const copied = await Promise.all(['a', 'b', 'c'].map((pk) => item(to.name, pk)))
      assert.deepEqual(
        copied.map(({ v, z, n, w, l }) => ({ v, z, n, w, l })),
        [
          { v: { S: '5' }, z: { S: 'true' }, n: { N: '1.5' }, w: { S: '[1]' }, l: { N: '7' } },
          { v: { N: '6' }, z: { BOOL: false }, n: { S: 'null' }, w: { S: '{"a":1}' }, l: { N: '9007199254740993' } },
          { v: { S: 'x' }, z: { S: 'y' }, n: { N: '2' }, w: { S: 't' }, l: { N: '1.5' } }
        ]
      )
    } finally {
      await script('db.dropDatabase()')
      await mongo.service.stop()
      await admin.send(new DeleteTableCommand({ TableName: to.name }))
    }
  })
  test('decimals of SQL Server arrive as numbers', async () => {
    const to = { name: 'odbt.ms', kind: 'table' as const },
      ms = await connect({ kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' } })
    await make(to.name)
    try {
      ok(await ms.run('DROP TABLE IF EXISTS odbt_dyn; CREATE TABLE odbt_dyn (pk varchar(9) PRIMARY KEY, d decimal(20, 4), m money)'))
      ok(await ms.run("INSERT INTO odbt_dyn VALUES ('a', 1234567890123.4567, 1.5)"))
      const target = { ...(await h.m.hello()).sources[0]!, id: 'dyn' }
      await ms.m['ds.save']({ source: target, secrets: { password: 'y' } })
      const c = await ms.wait(
        await ms.m['copy.start']({
          from: { ds: ms.ds, ref: { schema: 'dbo', name: 'odbt_dyn', kind: 'table' } },
          to: { ds: target.id, ref: to },
          create: false
        })
      )
      assert.equal(c.error, undefined)
      assert.deepEqual(await item(to.name, 'a'), { pk: { S: 'a' }, d: { N: '1234567890123.4567' }, m: { N: '1.5' } })
    } finally {
      await ms.run('DROP TABLE IF EXISTS odbt_dyn')
      await ms.service.stop()
      await admin.send(new DeleteTableCommand({ TableName: to.name }))
    }
  })
  test('text typed into a column of several types is what it reads as', async () => {
    const ref = { name: 'odbt.mix', kind: 'table' as const }
    await make(ref.name)
    const items = async () => Object.fromEntries((await send('SELECT * FROM "odbt.mix"')).Items!.map(({ pk, ...x }) => [pk!.S!, x]))
    try {
      await send(`INSERT INTO "odbt.mix" VALUE {'pk': 'a', 'n': 777, 'f': true, 'g': true}`)
      await send(`INSERT INTO "odbt.mix" VALUE {'pk': 'b', 'n': 'word', 'f': 'maybe'}`)
      await send(`INSERT INTO "odbt.mix" VALUE {'pk': 'c', 'n': '777', 'f': 'true'}`)
      const p = await h.m['data.page']({ ds: h.ds, ref, offset: 0, limit: 10 }),
        types = Object.fromEntries(p.columns.map((c) => [c.name, c.type])),
        n = p.columns.findIndex((c) => c.name === 'n')
      assert.deepEqual(Object.fromEntries(p.rows.map((r) => [r[0], r[n]])), { a: 777, b: 'word', c: '{"$string":"777"}' })
      // An editor gives text, whatever was in the cell.
      const update = (pk: string, values: Record<string, Cell>) => ({ type: 'update' as const, key: { pk }, values })
      await h.m['data.changes']({
        ds: h.ds,
        ref,
        types,
        changes: [
          update('a', { n: '12345678901234567890', f: 'false', g: 'false' }),
          update('b', { n: 'words' }),
          update('c', { n: '{"$string":"778"}' })
        ]
      })
      await assert.rejects(
        h.m['data.changes']({ ds: h.ds, ref, types: { b: 'binary' }, changes: [update('b', { b: 'xyz' })] }),
        /hexadecimal/
      )
      assert.deepEqual(await items(), {
        a: { n: { N: '12345678901234567890' }, f: { BOOL: false }, g: { BOOL: false } },
        b: { n: { S: 'words' }, f: { S: 'maybe' } },
        c: { n: { S: '778' }, f: { S: 'true' } }
      })
    } finally {
      await admin.send(new DeleteTableCommand({ TableName: ref.name }))
    }
  })
  test('numbers and bytes of another database stay what they are', async () => {
    const to = { name: 'odbt.from', kind: 'table' as const },
      pg = await connect({ kind: 'postgres', ...at('postgres', 5432), user: 'postgres', database: 'postgres' })
    await make(to.name)
    try {
      ok(
        await pg.run(
          'DROP TABLE IF EXISTS odbt_dyn; CREATE TABLE odbt_dyn (pk text PRIMARY KEY, n numeric, b bytea, t bool, i bigint, m money, x numeric, l numeric)'
        )
      )
      ok(
        await pg.run(
          "INSERT INTO odbt_dyn SELECT 'k' || g, 1.10, '\\x0a', true, 9007199254740993, 1234.5, 'NaN', repeat('9', 40)::numeric FROM generate_series(1, 5) g"
        )
      )
      const target = { ...(await h.m.hello()).sources[0]!, id: 'dyn' }
      await pg.m['ds.save']({ source: target, secrets: { password: 'y' } })
      const c = await pg.wait(
        await pg.m['copy.start']({
          from: { ds: pg.ds, ref: { schema: 'public', name: 'odbt_dyn', kind: 'table' } },
          to: { ds: target.id, ref: to },
          create: false
        })
      )
      assert.deepEqual([c.error, (c.value as any).rows], [undefined, 5])
      assert.deepEqual(await item(to.name, 'k1'), {
        pk: { S: 'k1' },
        n: { N: '1.1' },
        b: { B: new Uint8Array([10]) },
        t: { BOOL: true },
        i: { N: '9007199254740993' },
        // No numbers to DynamoDB.
        m: { S: '$1,234.50' },
        x: { S: 'NaN' },
        l: { S: '9'.repeat(40) }
      })
    } finally {
      await pg.run('DROP TABLE IF EXISTS odbt_dyn')
      await pg.service.stop()
      await admin.send(new DeleteTableCommand({ TableName: to.name }))
    }
  })
  test('pages, counting, and copies with attributes only some rows have', async () => {
    const from = { name: 'odbt.many', kind: 'table' as const },
      to = { name: 'odbt.many2', kind: 'table' as const }
    await make(from.name)
    await make(to.name)
    try {
      for (let i = 0; i < 60; i++) await send(`INSERT INTO "odbt.many" VALUE {'pk': 'k${i}', 'only${i}': ${i}}`)
      const page = async (offset: number) => (await h.m['data.page']({ ds: h.ds, ref: from, offset, limit: 25 })).rows.map((r) => r[0])
      const pages = [await page(0), await page(25), await page(50)]
      assert.deepEqual(
        pages.map((l) => l.length),
        [25, 25, 10]
      )
      assert.equal(new Set(pages.flat()).size, 60)
      assert.deepEqual(await page(25), pages[1])
      assert.equal(await h.m['data.count']({ ds: h.ds, ref: from }), 60)
      assert.equal(await h.m['data.count']({ ds: h.ds, ref: from, where: "begins_with(pk, 'k5')" }), 11)
      await send(`INSERT INTO "odbt.many2" VALUE {'pk': 'there', 'x': 1}`)
      const c = await h.wait(await h.m['copy.start']({ from: { ds: h.ds, ref: from }, to: { ds: h.ds, ref: to }, create: false }))
      assert.equal(c.error, undefined)
      for (const k of ['k0', 'k59']) assert.deepEqual(await item(to.name, k), await item(from.name, k))
    } finally {
      for (const { name } of [from, to]) await admin.send(new DeleteTableCommand({ TableName: name }))
    }
  })
  test('imports what no statement can hold: binary values and long text', async () => {
    const ref = { name: 'odbt.raw', kind: 'table' as const },
      long = "it's ".repeat(4000)
    await make(ref.name)
    try {
      await admin.send(
        new ExecuteStatementCommand({
          Statement: `INSERT INTO "odbt.raw" VALUE {'pk': 'a', 'b': ?}`,
          Parameters: [{ B: new Uint8Array([0, 255]) }]
        })
      )
      const o = await h.m['import.open']({ ds: h.ds, ref, columns: ['pk', 'b', 'text'] })
      await h.m['import.rows']({
        id: o.id,
        rows: [
          ['c', '0x0a0b', long],
          ['d', null, 'x']
        ]
      })
      await h.m['import.close']({ id: o.id, commit: true })
      assert.deepEqual(await item(ref.name, 'c'), { pk: { S: 'c' }, b: { B: new Uint8Array([10, 11]) }, text: { S: long } })
      assert.deepEqual(await item(ref.name, 'd'), { pk: { S: 'd' }, text: { S: 'x' } })
    } finally {
      await admin.send(new DeleteTableCommand({ TableName: ref.name }))
    }
  })
  test('signs in with a profile of this computer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'odbt-aws-')),
      before = process.env['AWS_SHARED_CREDENTIALS_FILE']
    await writeFile(join(dir, 'credentials'), '[odbt]\naws_access_key_id = x\naws_secret_access_key = y\n')
    process.env['AWS_SHARED_CREDENTIALS_FILE'] = join(dir, 'credentials')
    const open = (profile: string) => connect({ kind: 'dynamodb', ...a, database: 'us-east-1', aws: { auth: 'profile', profile } }, '')
    try {
      const u = await open('odbt')
      try {
        assert.deepEqual(await u.rows(`SELECT sk FROM "odbt.t" WHERE pk = 'a'`), [[1]])
        assert.deepEqual((await u.m.hello()).sources[0]!.aws, { auth: 'profile', profile: 'odbt' })
      } finally {
        await u.service.stop()
      }
      const nobody = await open('nobody')
      try {
        await assert.rejects(nobody.rows('SELECT * FROM "odbt.t"'), /nobody|credential/i)
      } finally {
        await nobody.service.stop()
      }
    } finally {
      if (before === undefined) delete process.env['AWS_SHARED_CREDENTIALS_FILE']
      else process.env['AWS_SHARED_CREDENTIALS_FILE'] = before
      await rm(dir, { recursive: true })
    }
  })
})
