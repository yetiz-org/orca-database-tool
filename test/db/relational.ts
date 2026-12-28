import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, test, before, after } from 'node:test'
import { DIALECTS, isPg, qualify, quoteId, spoken } from '../../src/shared/dialects.ts'
import { diffSchemas } from '../../src/shared/diff.ts'
import { alterTable, createTable, dropObject, addForeignKeys } from '../../src/shared/sqlgen.ts'
import type { Cell, DataSource, DbKind, ObjRef, TableInfo } from '../../src/shared/types.ts'
import { connect, ok } from './env.ts'

export interface Case {
  title: string
  source: Partial<DataSource> & { kind: DbKind }
  password?: string
  /** Schema the tests work in, created when `makeSchema` says how. */
  schema: string
  makeSchema?: (s: string) => string[]
  dropSchema?: (s: string) => string[]
  /** Columns beyond id and name: [name, type, value written, value read back]. */
  types: [string, string, Cell, Cell][]
  idType: string
  textType: string
  slow?: string
  /** Text the version must contain. */
  version: RegExp
  explain?: boolean
  transactional?: boolean
  editable?: boolean
}

export function relational(c: Case): void {
  const kind = spoken(c.source as DataSource).kind,
    S = c.schema,
    up = (s: string) => (kind === 'oracle' || kind === 'jdbc' ? s.toUpperCase() : s)
  const ref = (name: string): ObjRef => ({ schema: S, name: up(name), kind: 'table' })
  const odd = kind === 'oracle' ? "Pets of O'Hara" : 'Pets of "O\'Hara"'
  const q = (s: string) => quoteId(kind, s),
    tx = c.transactional !== false,
    editable = c.editable !== false
  describe(c.title, { concurrency: false }, () => {
    let h: Awaited<ReturnType<typeof connect>>
    const people: TableInfo = {
      schema: S,
      name: up('people'),
      kind: 'table',
      indexes: [{ name: up(`ix_people_name`), columns: [up('name')], unique: false }],
      foreignKeys: [],
      primaryKey: { name: up('pk_people'), columns: [up('id')] },
      columns: [
        { name: up('id'), type: c.idType, nullable: false },
        { name: up('name'), type: c.textType, nullable: !kind.startsWith('clickhouse') },
        ...c.types.map(([n, type]) => ({ name: up(n), type, nullable: true }))
      ]
    }
    const pets: TableInfo = {
      schema: S,
      name: up(odd),
      kind: 'table',
      indexes: [],
      primaryKey: { name: up('pk_pets'), columns: [up('id')] },
      foreignKeys: DIALECTS[kind].foreignKeys
        ? [
            {
              name: up('fk_owner'),
              columns: [up('owner id')],
              refSchema: S,
              refTable: up('people'),
              refColumns: [up('id')],
              onDelete: 'CASCADE'
            }
          ]
        : [],
      columns: [
        { name: up('id'), type: c.idType, nullable: false },
        { name: up('owner id'), type: c.idType, nullable: !kind.startsWith('clickhouse') },
        { name: up('note'), type: c.textType, nullable: !kind.startsWith('clickhouse') }
      ]
    }
    const exec = async (list: string[]) => {
      const s = await h.m['exec.start']({ ds: h.ds, session: 'ddl', maxRows: 10, statements: list.map((text) => ({ text })) })
      return ok(await h.wait(s))
    }
    before(async () => {
      h = await connect(c.source, c.password)
      for (const s of c.dropSchema?.(S) ?? []) await exec([s]).catch(() => {})
      if (c.makeSchema) await exec(c.makeSchema(S))
      await exec([
        ...createTable(kind, people),
        ...createTable(kind, pets, { foreignKeys: kind === 'sqlite' }),
        ...addForeignKeys(kind, pets)
      ])
    })
    after(async () => {
      for (const s of c.dropSchema?.(S) ?? []) await exec([s]).catch(() => {})
      await h?.service.stop()
    })

    test('version, schemas and objects', async () => {
      assert.match((await h.m['ds.test']({ source: (await h.m.hello()).sources[0]!, secrets: {} })).version!, c.version)
      assert.ok((await h.m['tree.schemas']({ ds: h.ds })).some((s) => s.name === S))
      const names = (await h.m['tree.objects']({ ds: h.ds, schema: S })).filter((o) => o.kind === 'table').map((o) => o.name)
      assert.deepEqual([...names].sort(), [people.name, pets.name].sort())
    })
    test('structure reads back as it was made', async () => {
      const model = await h.m['tree.model']({ ds: h.ds, schema: S })
      const p = model.find((t) => t.name === people.name)!,
        o = model.find((t) => t.name === pets.name)!
      assert.deepEqual(p.primaryKey!.columns, [up('id')])
      assert.deepEqual(
        p.columns.map((x) => x.name),
        people.columns.map((x) => x.name)
      )
      if (kind !== 'clickhouse')
        assert.deepEqual(
          p.columns.map((x) => x.nullable),
          people.columns.map((x) => x.nullable)
        )
      if (kind !== 'clickhouse')
        assert.ok(
          p.indexes.some((i) => i.name === up('ix_people_name') && i.columns[0] === up('name')),
          JSON.stringify(p.indexes)
        )
      if (DIALECTS[kind].foreignKeys) {
        const f = o.foreignKeys[0]!
        assert.deepEqual([f.columns, f.refTable, f.refColumns, f.onDelete], [[up('owner id')], people.name, [up('id')], 'CASCADE'])
      }
      const one = await h.m['tree.table']({ ds: h.ds, ref: ref('people') })
      assert.deepEqual(one, p)
      // Comparing a schema with itself finds nothing.
      assert.ok(diffSchemas(kind, model, structuredClone(model), S).every((d) => d.status === 'same'))
    })
    test('rows: insert, read, edit, delete', async () => {
      const values = (id: number, name: string) => ({
        [up('id')]: id,
        [up('name')]: name,
        ...Object.fromEntries(c.types.map(([n, , v]) => [up(n), v]))
      })
      const nasty = `Zoë "quoted" it's \\ 100% 漢字 😀\nline`
      const changes = [
        { type: 'insert' as const, values: values(1, nasty) },
        { type: 'insert' as const, values: { [up('id')]: 2, [up('name')]: 'b' } },
        { type: 'insert' as const, values: values(3, 'c') }
      ]
      const preview = await h.m['data.changes']({ ds: h.ds, ref: ref('people'), changes, dryRun: true })
      assert.equal(preview.length, 3)
      await h.m['data.changes']({ ds: h.ds, ref: ref('people'), changes })
      const page = await h.m['data.page']({ ds: h.ds, ref: ref('people'), offset: 0, limit: 10, orderBy: q(up('id')) })
      assert.equal(page.rows.length, 3)
      assert.deepEqual(page.rows[0]!.slice(0, 2), [1, nasty])
      for (const [i, [n, type, , want]] of c.types.entries()) assert.deepEqual(page.rows[0]![i + 2], want, `${n} ${type}`)
      if (c.types.length) assert.equal(page.rows[1]![2], null)
      // The previewed SQL does what the bound statements did.
      if (kind !== 'clickhouse') {
        await exec([`DELETE FROM ${qualify(kind, people)} WHERE ${q(up('id'))} = 1`, preview[0]!])
        const again = await h.m['data.page']({ ds: h.ds, ref: ref('people'), offset: 0, limit: 1, orderBy: q(up('id')) })
        assert.deepEqual(again.rows[0], page.rows[0])
      }
      if (!editable) {
        assert.deepEqual(page.key, [])
        return
      }
      assert.deepEqual(page.key, [up('id')])
      await h.m['data.changes']({
        ds: h.ds,
        ref: ref('people'),
        changes: [
          {
            type: 'update',
            key: { [up('id')]: 2 },
            values: { [up('name')]: null, ...Object.fromEntries(c.types.map(([n, , v]) => [up(n), v])) }
          },
          { type: 'delete', key: { [up('id')]: 3 } }
        ]
      })
      const after = await h.m['data.page']({ ds: h.ds, ref: ref('people'), offset: 0, limit: 10, orderBy: `${q(up('id'))} DESC` })
      assert.deepEqual(
        after.rows.map((r) => r[0]),
        [2, 1]
      )
      assert.equal(after.rows[0]![1], null)
      for (const [i, [n, , , want]] of c.types.entries()) assert.deepEqual(after.rows[0]![i + 2], want, n)
      // An unchanged value still counts as the one row.
      await h.m['data.changes']({
        ds: h.ds,
        ref: ref('people'),
        changes: [{ type: 'update', key: { [up('id')]: 1 }, values: { [up('name')]: nasty } }]
      })
      if (tx) {
        await assert.rejects(
          h.m['data.changes']({
            ds: h.ds,
            ref: ref('people'),
            changes: [
              { type: 'update', key: { [up('id')]: 1 }, values: { [up('name')]: 'lost' } },
              { type: 'delete', key: { [up('id')]: 99 } }
            ]
          }),
          /Nothing was saved/
        )
        assert.equal(
          (await h.m['data.page']({ ds: h.ds, ref: ref('people'), offset: 0, limit: 1, orderBy: q(up('id')) })).rows[0]![1],
          nasty
        )
      }
      assert.equal(await h.m['data.cell']({ ds: h.ds, ref: ref('people'), key: { [up('id')]: 1 }, column: up('name') }), nasty)
    })
    test('filter, count, odd names', async () => {
      const p = { ds: h.ds, ref: ref('people'), offset: 0, limit: 10 }
      assert.equal((await h.m['data.page']({ ...p, where: `${q(up('id'))} = 1` })).rows.length, 1)
      assert.equal(await h.m['data.count']({ ds: h.ds, ref: ref('people'), where: `${q(up('id'))} < 3` }), 2)
      await assert.rejects(h.m['data.page']({ ...p, where: `1=1; DROP TABLE ${qualify(kind, people)}` }), /cannot contain/)
      await assert.rejects(h.m['data.page']({ ...p, where: '1=1) UNION (SELECT 1' }), /Unbalanced/)
      const at = { ds: h.ds, ref: ref(odd) }
      await h.m['data.changes']({
        ...at,
        changes: [1, 2, 3].map((i) => ({ type: 'insert' as const, values: { [up('id')]: i, [up('owner id')]: 1, [up('note')]: `n${i}` } }))
      })
      const page = await h.m['data.page']({ ...at, offset: 1, limit: 1, orderBy: q(up('id')) })
      assert.deepEqual([page.rows.map((r) => r[0]), page.hasMore], [[2], true])
    })
    test('console: limits, errors, several results', async () => {
      const t = qualify(kind, pets)
      const s = await h.run(`SELECT * FROM ${t}`, { maxRows: 2 })
      assert.deepEqual([s.statements[0]!.result!.rowCount, s.statements[0]!.result!.truncated], [2, true])
      const e = await h.run(`SELECT * FROM ${t};\nSELECT * FROM no_such_table_x;\nSELECT 1`)
      assert.equal(e.statements.length, 2)
      assert.ok(e.statements[1]!.error)
      const k = await h.run(`SELECT * FROM no_such_table_x; SELECT * FROM ${t}`, { keepGoing: true })
      assert.equal(k.statements.at(-1)!.result!.rowCount, 3)
    })
    if (tx)
      test('manual transactions', async () => {
        const t = qualify(kind, pets),
          session = 'tx',
          count = async (se: string) => {
            const s = ok(await h.run(`SELECT COUNT(*) FROM ${t}`, { session: se }))
            return Number((await h.m['result.page']({ id: s.statements[0]!.result!.id, offset: 0, limit: 1 })).rows[0]![0])
          }
        await h.m['tx.mode']({ ds: h.ds, session, mode: 'manual' })
        const s = ok(await h.run(`DELETE FROM ${t} WHERE ${q(up('id'))} = 3`, { session }))
        assert.equal(s.inTransaction, true)
        assert.equal(s.statements[0]!.affected, 1)
        assert.equal(await count(session), 2)
        await h.m['tx.finish']({ ds: h.ds, session, how: 'rollback' })
        assert.equal(await count(session), 3)
        ok(await h.run(`DELETE FROM ${t} WHERE ${q(up('id'))} = 3`, { session }))
        await assert.rejects(h.m['tx.mode']({ ds: h.ds, session, mode: 'auto' }), /Commit or roll back/)
        await h.m['tx.finish']({ ds: h.ds, session, how: 'commit' })
        assert.equal(await count('other'), 2)
        await h.m['session.close']({ session })
      })
    if (c.slow)
      test('cancel', async () => {
        // Else it would be stopped while it still connects.
        ok(await h.run(kind === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1', { session: 'slow' }))
        const id = await h.m['exec.start']({ ds: h.ds, session: 'slow', maxRows: 10, statements: [{ text: c.slow! }] }),
          t0 = Date.now()
        await new Promise((r) => setTimeout(r, 800))
        await h.m['job.cancel']({ id })
        const s = await h.wait(id)
        assert.ok(s.statements[0]!.error, 'stopped with an error')
        assert.ok(Date.now() - t0 < 8000, `took ${Date.now() - t0} ms`)
        // The session is still usable.
        ok(await h.run(kind === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1', { session: 'slow' }))
      })
    if (c.explain !== false)
      test('plan', async () => {
        const p = await h.m.plan({
          ds: h.ds,
          session: 's',
          sql: `SELECT * FROM ${qualify(kind, people)} WHERE ${q(up('id'))} = 1`,
          analyze: false
        })
        assert.ok(p.length && p[0]!.label, JSON.stringify(p))
        if (DIALECTS[kind].explain === 'plan+analyze')
          assert.ok((await h.m.plan({ ds: h.ds, session: 's', sql: `SELECT * FROM ${qualify(kind, people)}`, analyze: true })).length)
      })
    test('import and export', async () => {
      const o = await h.m['import.open']({ ds: h.ds, ref: ref(odd), columns: [up('id'), up('owner id'), up('note')] })
      const n = kind === 'oracle' || kind === 'jdbc' ? 300 : 1234
      await h.m['import.rows']({ id: o.id, rows: Array.from({ length: n }, (_, i) => [String(100 + i), '1', i % 7 ? `it's \\ ${i}` : '']) })
      assert.equal(await h.m['import.close']({ id: o.id, commit: true }), n)
      const have = tx ? 2 + n : 3 + n
      assert.equal(await h.m['data.count']({ ds: h.ds, ref: ref(odd) }), have)
      for (const format of ['csv', 'json', 'sql-insert', 'xlsx'] as const) {
        const s = await h.wait(
          await h.m['export.start']({
            ds: h.ds,
            name: `x.${format}`,
            from: { type: 'table', ref: ref(odd) },
            options: { format, ref: ref(odd) }
          })
        )
        assert.equal(s.error, undefined)
        const f = s.value as { file: string; size: number },
          data = Buffer.from((await h.m['file.read']({ id: f.file, offset: 0, length: 640000 })).data, 'base64').toString('utf8')
        if (format === 'csv') assert.equal(data.trimEnd().split('\n').length, have + 1)
        if (format === 'json') assert.equal(JSON.parse(data).length, have)
        if (format === 'xlsx') assert.equal(data.slice(0, 2), 'PK')
        await h.m['file.drop']({ id: f.file })
      }
      if (tx) {
        const bad = await h.m['import.open']({ ds: h.ds, ref: ref(odd), columns: [up('id')] })
        await assert.rejects(h.m['import.rows']({ id: bad.id, rows: [['900001'], ['1']] }), /Nothing was saved/)
        assert.equal(await h.m['data.count']({ ds: h.ds, ref: ref(odd) }), have)
      }
    })
    if (c.dropSchema && kind !== 'jdbc')
      test('a dump rebuilds the schema', async () => {
        const before = await h.m['tree.model']({ ds: h.ds, schema: S })
        const rowsBefore = (await h.m['data.page']({ ds: h.ds, ref: ref('people'), offset: 0, limit: 10, orderBy: q(up('id')) })).rows
        const s = await h.wait(
          await h.m['export.start']({
            ds: h.ds,
            name: 'd.sql',
            from: { type: 'dump', schema: S, ddl: true, data: true, empty: false },
            options: { format: 'sql-insert' }
          })
        )
        assert.equal(s.error, undefined)
        const size = (s.value as any).size as number
        let sql = ''
        {
          const parts: Buffer[] = []
          for (let o = 0; o < size;) {
            const r = Buffer.from((await h.m['file.read']({ id: (s.value as any).file, offset: o, length: 640000 })).data, 'base64')
            parts.push(r)
            o += r.length
          }
          sql = Buffer.concat(parts).toString('utf8')
        }
        await exec([...c.dropSchema!(S), ...c.makeSchema!(S)])
        ok(
          await h.run(sql, {
            session: 'restore',
            ...(kind === 'mysql' || kind === 'mariadb' || kind === 'clickhouse' ? { schema: S } : {})
          })
        )
        const afterModel = await h.m['tree.model']({ ds: h.ds, schema: S })
        assert.deepEqual(
          diffSchemas(kind, before, afterModel, S).filter((d) => d.status !== 'same'),
          []
        )
        assert.deepEqual(
          (await h.m['data.page']({ ds: h.ds, ref: ref('people'), offset: 0, limit: 10, orderBy: q(up('id')) })).rows,
          rowsBefore
        )
      })
    test('change a table, and compare finds what changed', async () => {
      const old = (await h.m['tree.table']({ ds: h.ds, ref: ref(odd) }))!
      const edit = structuredClone({
        ...old,
        columns: [
          ...old.columns.map((x) => ({ ...x, was: x.name })),
          { name: up('extra'), type: c.textType, nullable: !kind.startsWith('clickhouse'), was: undefined as unknown as string }
        ]
      })
      delete (edit.columns.at(-1) as any).was
      edit.columns.find((x) => x.name === up('note'))!.name = up('remark')
      await exec(alterTable(kind, old, edit))
      const now = (await h.m['tree.table']({ ds: h.ds, ref: ref(odd) }))!
      assert.deepEqual(
        now.columns.map((x) => x.name),
        edit.columns.map((x) => x.name)
      )
      const d = diffSchemas(kind, [old], [now], S)
      assert.equal(d[0]!.status, 'changed')
      await exec([dropObject(kind, { schema: S, name: old.name, kind: 'table' })])
      assert.ok(!(await h.m['tree.objects']({ ds: h.ds, schema: S })).some((x) => x.name === old.name))
    })
    test('search, DDL', async () => {
      const s = await h.wait(await h.m['search.start']({ ds: h.ds, schema: S, text: '100% 漢' }))
      assert.equal(s.error, undefined)
      const v = s.value as { hits: { ref: ObjRef }[]; skipped: string[] }
      assert.deepEqual(
        v.hits.map((x) => x.ref.name),
        [people.name],
        v.skipped.join('\n')
      )
      assert.match(await h.m.ddl({ ds: h.ds, ref: ref('people') }), /CREATE TABLE/i)
    })
    test('read-only refuses writes', async () => {
      const src = (await h.m.hello()).sources[0]!
      const ro = await connect({ ...src, id: undefined as any, readOnly: true }, c.password)
      try {
        assert.equal(ro.host.data.size > 0, true)
        await assert.rejects(ro.run(`DELETE FROM ${qualify(kind, people)}`), /read-only/)
        await assert.rejects(
          ro.m['data.changes']({ ds: ro.ds, ref: ref('people'), changes: [{ type: 'delete', key: { [up('id')]: 1 } }] }),
          /read-only/
        )
        assert.equal((await ro.m['data.page']({ ds: ro.ds, ref: ref('people'), offset: 0, limit: 5 })).key.length, 0)
      } finally {
        await ro.service.stop()
      }
    })
    void isPg
    void readFile
  })
}
