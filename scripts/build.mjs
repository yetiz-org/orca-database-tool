// Bundles the worker and the frames into dist. Nothing native, nothing fetched at run time.
import { build } from 'esbuild'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beside, helper, workerOptions } from './bundle.mjs'

const root = join(import.meta.dirname, '..'),
  dist = join(root, 'dist')
await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

const worker = await build({
  ...workerOptions(root),
  entryPoints: { worker: join(root, 'src/worker/main.ts'), ...beside(root) },
  outdir: dist,
  minify: true,
  metafile: true
})
await build(helper(root, dist))
const ui = await build({
  entryPoints: [join(root, 'src/ui/main.tsx')],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  legalComments: 'none',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  outdir: dist,
  // Every other script would take six characters for one.
  charset: 'utf8',
  loader: { '.css': 'css' },
  metafile: true,
  define: { 'process.env.NODE_ENV': '"production"' }
})
const js = ui.outputFiles.find((f) => f.path.endsWith('.js')).text,
  css = ui.outputFiles.find((f) => f.path.endsWith('.css')).text
// One file per frame, so it also loads where Orca has only a sandboxed document.
const page = (mode) =>
  `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width">\n<title>Database</title>\n<style>${css.replaceAll('</style', '<\\/style')}</style>\n</head>\n<body data-mode="${mode}">\n<div id="root"></div>\n<script>${js.replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--')}</script>\n</body>\n</html>\n`
for (const mode of ['panel', 'workbench', 'sql']) await writeFile(join(dist, `${mode}.html`), page(mode))

/** Licences of everything bundled. */
const names = new Set()
for (const m of [worker.metafile, ui.metafile])
  for (const f of Object.keys(m.inputs)) {
    const x = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(f)
    if (x) names.add(x[1] + '\0' + f.slice(0, x[0].length))
  }
let text = 'Third-party software bundled with this plugin.\n'
for (const n of [...names].sort()) {
  const [name, dir] = n.split('\0'),
    pkg = JSON.parse(await readFile(join(root, dir, 'package.json'), 'utf8').catch(() => '{}'))
  const file = (await readdir(join(root, dir)).catch(() => [])).find((f) => /^(licen[cs]e|copying)/i.test(f))
  text += `\n${'-'.repeat(72)}\n${name} ${pkg.version ?? ''} (${typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license ?? '')})\n\n${file ? (await readFile(join(root, dir, file), 'utf8').catch(() => '')).trim() : ''}\n`
}
// Not a package: the functions refused to agents are after its lists.
text += `\n${'-'.repeat(72)}\nDBHub (MIT)\n\n${(await readFile(join(root, 'src/worker/mcp/LICENSE-dbhub'), 'utf8')).trim()}\n`
await writeFile(join(root, 'THIRD-PARTY-LICENSES.txt'), text)
const size = (await Promise.all((await readdir(dist)).map(async (f) => (await readFile(join(dist, f))).length))).reduce((a, b) => a + b, 0)
console.log(`built ${(await readdir(dist)).length} files, ${(size / 1048576).toFixed(1)} MiB, ${names.size} packages`)
