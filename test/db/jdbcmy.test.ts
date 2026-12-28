import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { PW, at, connect, ok } from './env.ts'
import { jar } from './jars.ts'
import { my } from './my.ts'
import { relational } from './relational.ts'
// MySQL, MariaDB and PostgreSQL through their JDBC drivers. Needs Java 11 or newer, as jdbc.test.ts.
const MY = '005fb1d513278e1a9767dfa80ea9d8d7ee909f1a'
const MARIA = '1151269d76927b782351eaa15e981c56abc7717f'
const MY_JAR = 'com/mysql/mysql-connector-j/9.1.0/mysql-connector-j-9.1.0.jar'
const MARIA_JAR = 'org/mariadb/jdbc/mariadb-java-client/3.5.1/mariadb-java-client-3.5.1.jar'
const PG_JAR = 'org/postgresql/postgresql/42.7.4/postgresql-42.7.4.jar'
const PG = '264310fd7b2cd76738787dc0b9f7ea2e3b11adc1'
// Each begins a Java of its own, which takes most of the time.
const files: Record<string, string> = Object.fromEntries(
  await Promise.all(
    (
      [
        [MY_JAR, MY],
        [MARIA_JAR, MARIA],
        [PG_JAR, PG]
      ] as const
    ).map(async ([path, sha1]) => [path, await jar(path, sha1)])
  )
)
describe('real JDBC drivers', { concurrency: true }, () => {
  for (const [kind, version, path, options] of [
    ['mysql', /MySQL 8\.4/, MY_JAR, 'allowPublicKeyRetrieval=true&useSSL=false'],
    ['mariadb', /MariaDB/, MARIA_JAR, '']
  ] as const) {
    const { host, port } = at(kind, 3306),
      c = my(`${kind} over JDBC`, kind, version)
    relational({
      ...c,
      // Another suite works in the same servers.
      schema: 'odbt_jdbc',
      source: {
        kind: 'jdbc',
        user: 'root',
        jdbc: { preset: 'custom', url: `jdbc:${kind}://${host}:${port}/?${options}`, jars: files[path]! }
      }
    })
  }
  for (const [kind, port, path, more] of [
    ['mysql', 3306, MY_JAR, 'app?allowPublicKeyRetrieval=true&useSSL=false'],
    ['postgres', 5432, PG_JAR, 'postgres']
  ] as const)
    test(`${kind} over JDBC: the buttons end a transaction whose BEGIN was typed`, async () => {
      const { host } = at(kind, port),
        user = kind === 'mysql' ? 'root' : 'postgres',
        h = await connect(
          {
            kind: 'jdbc',
            user,
            jdbc: {
              preset: 'custom',
              url: `jdbc:${kind === 'mysql' ? kind : 'postgresql'}://${host}:${at(kind, port).port}/${more}`,
              jars: files[path]!
            }
          },
          PW
        ),
        at_ = { ds: h.ds, session: 's' },
        begun = async (v: number) => {
          ok(await h.run('begin'))
          ok(await h.run(`insert into odbt_typed values (${v})`))
          assert.equal((await h.m['session.state'](at_)).inTx, true)
        },
        // From another connection, so only what is committed.
        rows = async () =>
          (
            await h.m['exec.start']({ ds: h.ds, session: 'o', maxRows: 99, statements: [{ text: 'select a from odbt_typed order by a' }] })
              .then(h.wait)
              .then((s) => h.m['result.page']({ id: s.statements[0]!.result!.id, offset: 0, limit: 99 }))
          ).rows.flat()
      try {
        ok(await h.run('drop table if exists odbt_typed; create table odbt_typed(a int primary key)'))
        await begun(1)
        await h.m['tx.finish']({ ...at_, how: 'commit' })
        assert.deepEqual(await rows(), [1])
        await begun(2)
        await h.m['tx.finish']({ ...at_, how: 'rollback' })
        assert.deepEqual(await rows(), [1])
        if (kind === 'postgres') {
          // It rolls back then, whatever it is told, and nobody hears that it was committed.
          await begun(3)
          assert.ok((await h.run('select * from nowhere')).statements[0]!.error)
          await assert.rejects(h.m['tx.finish']({ ...at_, how: 'commit' }), /current transaction is aborted/)
          assert.deepEqual(await rows(), [1])
        }
        // What comes next is saved by itself again.
        ok(await h.run('insert into odbt_typed values (4)'))
        assert.deepEqual(await rows(), [1, 4])
      } finally {
        await h.run('drop table if exists odbt_typed')
        await h.service.stop()
      }
    })
  for (const [kind, path, more] of [
    ['mysql', MY_JAR, '&allowPublicKeyRetrieval=true&useSSL=false'],
    ['mariadb', MARIA_JAR, '']
  ] as const)
    test(`${kind} over JDBC: a text arrives as it is, whatever the connection was told of backslashes`, async () => {
      const { host, port } = at(kind, 3306),
        url = `jdbc:${kind}://${host}:${port}/?sessionVariables=sql_mode='NO_BACKSLASH_ESCAPES'${more}`,
        h = await connect({ kind: 'jdbc', user: 'root', jdbc: { preset: 'custom', url, jars: files[path]! } }, PW),
        schema = 'odbt_slash',
        ref = { schema, name: 't', kind: 'table' as const },
        texts = ['c:\\dir\\', 'it\'s \\\' and "\\"', 'a\r\nb\\n', '\\\\']
      try {
        ok(await h.run(`drop database if exists ${schema}; create database ${schema}; create table ${schema}.t(a int primary key, b text)`))
        const { id } = await h.m['import.open']({ ds: h.ds, ref, columns: ['a', 'b'] })
        await h.m['import.rows']({ id, rows: texts.map((x, i) => [String(i), x]) })
        await h.m['import.close']({ id, commit: true })
        await h.m['data.changes']({ ds: h.ds, ref, changes: [{ type: 'insert', values: { a: '9', b: texts[0]! } }] })
        assert.deepEqual((await h.rows(`select b from ${schema}.t order by a`)).flat(), [...texts, texts[0]])
      } finally {
        await h.run(`drop database if exists ${schema}`)
        await h.service.stop()
      }
    })
})
