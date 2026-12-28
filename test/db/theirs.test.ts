import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { said, speak } from '../../src/ui/i18n.ts'
import { theirsOf } from '../../src/worker/drivers/base.ts'
import { PW, at, connect, ok } from './env.ts'

afterEach(() => speak('en'))
const file = join(tmpdir(), `odbt-theirs-${process.pid}.db`)
/** A statement that fails, and what the database says is in its answer. Where one can be made to say our own words, it does. */
const KINDS: [Partial<DataSource> & { kind: DbKind }, string, RegExp, string?][] = [
  [
    { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
    "do $x$ begin raise exception 'Enter a name'; end $x$",
    /^Enter a name$/
  ],
  [{ kind: 'cockroachdb', ...at('cockroach', 26257), user: 'root', database: 'defaultdb' }, 'select * from nope', /nope/],
  [
    { kind: 'mysql', ...at('mysql', 3306), user: 'root', database: 'app' },
    "signal sqlstate '45000' set message_text = 'This import has ended'",
    /^This import has ended$/
  ],
  [
    { kind: 'mariadb', ...at('mariadb', 3306), user: 'root', database: 'mysql' },
    "signal sqlstate '45000' set message_text = 'Cancelled'",
    /^Cancelled$/
  ],
  [
    { kind: 'sqlserver', ...at('mssql', 1433), user: 'sa', database: 'tempdb', ssl: { mode: 'require' } },
    "throw 50001, 'Line 7: is not a folder', 1",
    /^Line 7: is not a folder$/
  ],
  [{ kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' }, 'select * from nope', /ORA-00942/],
  [{ kind: 'sqlite', file, options: { create: 'true' } }, 'select * from nope', /nope/],
  [{ kind: 'clickhouse', ...at('clickhouse', 8123), user: 'default' }, "select throwIf(1, 'Enter a name')", /Enter a name/],
  [{ kind: 'cassandra', ...at('cassandra', 9042) }, 'select * from system.nope', /nope/, ''],
  [{ kind: 'mongodb', ...at('mongo', 27017), user: 'root', database: 'odbt' }, 'db.t.find({ $nope: 1 })', /nope/],
  [{ kind: 'redis', ...at('redis', 6379), database: '3' }, 'NOPE', /NOPE/i]
]
for (const [source, sql, says, password] of KINDS)
  test(`what ${source.kind} says itself is told apart, and is not translated`, async () => {
    const h = await connect(source, password ?? PW)
    try {
      const x = (await h.run(sql)).statements.at(-1)!
      assert.match(x.error!, says)
      assert.equal(x.theirs, x.error)
      speak('zh-Hant')
      assert.equal(said(x.error!, x.theirs), x.error)
    } finally {
      await h.service.stop()
      await rm(file, { force: true })
    }
  })
test('nor is what it says only when a transaction is committed', async () => {
  const h = await connect({ kind: 'postgres', ...at('postgres', 5432), user: 'postgres' }),
    drop = 'drop table if exists theirs_t; drop function if exists theirs_f'
  try {
    ok(
      await h.run(
        `${drop}; create table theirs_t(id int primary key); create function theirs_f() returns trigger language plpgsql as $x$ begin raise exception 'Enter a name' using detail = 'Cancelled', hint = 'x'; end $x$; create constraint trigger theirs_g after insert on theirs_t deferrable initially deferred for each row execute function theirs_f()`
      )
    )
    const ref = { schema: 'public', name: 'theirs_t', kind: 'table' as const },
      caught = (e: any) => e,
      e = await h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'insert', values: { id: '1' } }] }).catch(caught)
    const all = 'Enter a name\nCancelled\nHint: x'
    assert.equal(e.message, `${all}\nNothing was saved.`)
    assert.equal(e.theirs, all)
    await h.m['tx.mode']({ ds: h.ds, session: 's', mode: 'manual' })
    ok(await h.run('insert into theirs_t values (1)'))
    const x = await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'commit' }).catch(caught)
    assert.equal(theirsOf(x), all)
    await h.m['tx.mode']({ ds: h.ds, session: 's', mode: 'auto' })
  } finally {
    await h.run(drop)
    await h.service.stop()
  }
})
test('a short text of the database is not looked for inside of ours', () => {
  speak('zh-Hant')
  assert.equal(said('Line 3: e\nNothing was saved.', 'e'), '第 3 行：e\n沒有任何變更被儲存。')
  assert.equal(said('Startup SQL: S', 'S'), said('Startup SQL: ') + 'S')
})
test('nor is the statement of a file that failed', async () => {
  const h = await connect({ kind: 'mysql', ...at('mysql', 3306), user: 'root', database: 'app' })
  try {
    const sql = "select 'Cancelled'\n\nNothing was saved. from nope",
      id = await h.m['file.put']({ data: Buffer.from(`${sql};`).toString('base64') }),
      s = await h.wait((await h.m['script.start']({ ds: h.ds, file: id })) as string)
    speak('zh-Hant')
    const shown = said(s.error!, s.theirs)
    assert.ok(shown.startsWith('第 1 行：') && shown.endsWith(sql), shown)
  } finally {
    await h.service.stop()
  }
})
test('what we add to it is translated, and so is what is our own', async () => {
  const h = await connect({ kind: 'mysql', ...at('mysql', 3306), user: 'root', database: 'app' })
  try {
    ok(
      await h.run(
        "drop table if exists theirs_t; create table theirs_t(id int primary key); create trigger theirs_g before insert on theirs_t for each row signal sqlstate '45000' set message_text = 'Enter a name'"
      )
    )
    const ref = { schema: 'app', name: 'theirs_t', kind: 'table' as const }
    const e = await h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'insert', values: { id: '1' } }] }).then(
      () => assert.fail('it was saved'),
      (e: any) => e
    )
    assert.equal(e.message, 'Enter a name\nNothing was saved.')
    assert.equal(e.theirs, 'Enter a name')
    speak('zh-Hant')
    assert.equal(said(e.message, e.theirs), 'Enter a name\n沒有任何變更被儲存。')
    const own = await (async () => h.m['marks.query']({ query: { id: 'q', name: ' ', sql: '', at: 0 } }))().catch((e: any) => e)
    assert.equal(own.theirs, undefined)
    assert.equal(said(own.message, own.theirs), '請填寫名稱')
  } finally {
    await h.run('drop table if exists theirs_t')
    await h.service.stop()
  }
})
