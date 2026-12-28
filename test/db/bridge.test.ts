import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cacheDir } from '../../src/worker/drivers/jdbc.ts'
import { at, connect } from './env.ts'
import { jar } from './jars.ts'
// A file of its own, as the place of the cache holds for all that runs in a process. Needs Java 11 or newer.
test('the program that carries JDBC is written whole, once for each version, and again when it was changed', async () => {
  process.env['XDG_CACHE_HOME'] = mkdtempSync(join(tmpdir(), 'odbt-cache-'))
  process.env['HOME'] = process.env['XDG_CACHE_HOME']
  const pg = at('postgres', 5432),
    source = {
      kind: 'jdbc' as const,
      user: 'postgres',
      jdbc: {
        preset: 'custom',
        url: `jdbc:postgresql://${pg.host}:${pg.port}/postgres`,
        jars: await jar('org/postgresql/postgresql/42.7.4/postgresql-42.7.4.jar', '264310fd7b2cd76738787dc0b9f7ea2e3b11adc1')
      }
    },
    /** Several that begin at the same time, each with a Java of its own. */
    all = async () => {
      const l = await Promise.all([1, 2, 3].map(() => connect(source)))
      try {
        assert.deepEqual(await Promise.all(l.map((h) => h.rows('select 1'))), [[[1]], [[1]], [[1]]])
      } finally {
        for (const h of l) await h.service.stop()
      }
      const dir = join(cacheDir(), 'jdbc'),
        [one, ...more] = readdirSync(dir).filter((x) => x.startsWith('bridge-'))
      assert.deepEqual(more, [])
      assert.deepEqual(readdirSync(join(dir, one!)), ['Bridge.java'])
      return join(dir, one!, 'Bridge.java')
    },
    file = await all(),
    text = readFileSync(file, 'utf8')
  assert.match(text, /class Bridge/)
  writeFileSync(file, text.slice(0, 100))
  assert.equal(await all(), file)
  assert.equal(readFileSync(file, 'utf8'), text)
})
