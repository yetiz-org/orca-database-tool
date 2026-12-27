import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { at, connect, ok } from './env.ts'

const file = join(tmpdir(), `odbt-commit-${process.pid}.db`)
/** What makes a table whose rows are checked only by the commit, and whether a refused commit leaves the transaction open. */
const KINDS: [Partial<DataSource> & { kind: DbKind }, string[], boolean][] = [
  [
    { kind: 'sqlite', file, options: { create: 'true' } },
    ['create table commit_p(id int primary key)', 'create table commit_t(p int references commit_p deferrable initially deferred)'],
    true
  ],
  [
    { kind: 'postgres', ...at('postgres', 5432), user: 'postgres' },
    ['create table commit_p(id int primary key)', 'create table commit_t(p int references commit_p deferrable initially deferred)'],
    false
  ],
  [
    { kind: 'oracle', ...at('oracle', 1521), user: 'system', database: 'FREEPDB1' },
    [
      'create table commit_p(id int primary key)',
      'create table commit_t(p int, constraint commit_f foreign key (p) references commit_p deferrable initially deferred)'
    ],
    false
  ]
]
for (const [source, make, stays] of KINDS)
  test(`${source.kind}: after a commit that is refused, the person can go on`, async () => {
    const h = await connect(source),
      other = await connect(source),
      drop = async () => {
        for (const t of ['commit_t', 'commit_p']) await h.run(`drop table ${t}`, { session: 'd' })
      },
      state = () => h.m['session.state']({ ds: h.ds, session: 's' }),
      count = async () => String((await other.rows('select count(*) from commit_t'))[0]![0])
    try {
      await drop()
      for (const x of make) ok(await h.run(x, { session: 'd' }))
      await h.m['tx.mode']({ ds: h.ds, session: 's', mode: 'manual' })
      ok(await h.run('insert into commit_t values (7)'))
      await assert.rejects(h.m['tx.finish']({ ds: h.ds, session: 's', how: 'commit' }))
      assert.equal((await state()).inTx, stays)
      await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'rollback' })
      assert.equal((await state()).inTx, false)
      // Nothing holds a lock, and nothing of it is there.
      ok(await other.run('insert into commit_p values (1)'))
      assert.equal(await count(), '0')
      // The next one is a transaction of its own, and what runs without one is committed.
      ok(await h.run('insert into commit_t values (1)'))
      assert.equal(await count(), '0')
      await h.m['tx.finish']({ ds: h.ds, session: 's', how: 'commit' })
      assert.equal(await count(), '1')
      await h.m['tx.mode']({ ds: h.ds, session: 's', mode: 'auto' })
      ok(await h.run('insert into commit_t values (1)'))
      assert.equal(await count(), '2')
    } finally {
      await other.service.stop()
      await drop()
      await h.service.stop()
      await rm(file, { force: true })
    }
  })
