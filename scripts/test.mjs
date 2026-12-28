// Bundles tests the way the plugin is bundled, then runs them with node:test.  usage: test.mjs unit|db|ui [name …]
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beside, helper, workerOptions } from './bundle.mjs'

const root = join(import.meta.dirname, '..'),
  [suite = 'unit', ...names] = process.argv.slice(2)
const files = (await readdir(join(root, 'test', suite))).filter(
  (f) => f.endsWith('.test.ts') && (!names.length || names.some((n) => f.startsWith(n + '.')))
)
// Without files node would run whatever it finds.
if (!files.length) throw new Error(`There is no such test: ${names.join(' ')}`)
// Inside node_modules, so the one package left out of the bundle still resolves.
await mkdir(join(root, 'node_modules/.cache'), { recursive: true })
const out = await mkdtemp(join(root, 'node_modules/.cache/test-')),
  // What the plugin keeps in the home of the person goes here.
  home = await mkdtemp(join(tmpdir(), 'odbt-'))
try {
  await build({
    ...workerOptions(root),
    entryPoints: { ...Object.fromEntries(files.map((f) => [f.replace(/\.ts$/, ''), join(root, 'test', suite, f)])), ...beside(root) },
    outdir: out,
    minify: false,
    sourcemap: 'inline',
    external: ['playwright-core']
  })
  await build(helper(root, out))
  // All that the tests put into the temporary folder goes with it, however they end.
  const run = spawn(
    process.execPath,
    [
      '--enable-source-maps',
      '--test',
      `--test-concurrency=${suite === 'unit' ? 8 : 16}`,
      '--test-timeout=170000',
      ...files.map((f) => join(out, f.replace(/\.ts$/, '.mjs')))
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        TMPDIR: home,
        XDG_CACHE_HOME: join(root, 'node_modules/.cache'),
        ODBT_ROOT: root,
        ODBT_HOME: process.env.ODBT_HOME ?? home
      }
    }
  )
  for (const x of ['SIGINT', 'SIGTERM']) process.on(x, () => run.kill(x))
  process.exitCode = await new Promise((ok) => run.on('exit', (code) => ok(code ?? 1)))
} finally {
  await rm(out, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
}
