// Bundling shared by the build and the tests.
/** Optional native add-ons of the drivers: absent on purpose, the drivers fall back to JavaScript. */
const ABSENT =
  /^(pg-native|cpu-features|mongodb-client-encryption|kerberos|snappy|@mongodb-js\/zstd|gcp-metadata|socks|aws4|@aws-sdk\/credential-providers|bson-ext|kerberos)$|\.node$|sshcrypto|oracledb.*thick/
const absent = {
  name: 'absent',
  setup(b) {
    b.onResolve({ filter: ABSENT }, (a) => ({ path: a.path, namespace: 'absent' }))
    b.onLoad({ filter: /.*/, namespace: 'absent' }, (a) => ({
      contents: `const e = new Error("Cannot find module '${a.path.split('/').at(-1)}'"); e.code = 'MODULE_NOT_FOUND'; throw e`,
      loader: 'js'
    }))
  }
}
export const workerOptions = (root) => ({
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  legalComments: 'none',
  keepNames: true,
  absWorkingDir: root,
  outExtension: { '.js': '.mjs' },
  chunkNames: 'worker-[name]-[hash]',
  loader: { '.java': 'text' },
  plugins: [absent],
  banner: {
    js: "import{createRequire as __cr}from'node:module';import{fileURLToPath as __fu}from'node:url';import{dirname as __dn}from'node:path';const require=__cr(import.meta.url),__filename=__fu(import.meta.url),__dirname=__dn(__filename);"
  }
})
/** What runs beside the worker is a file of its own, next to the chunk that starts it. */
export const beside = (root) => ({ 'sqlite-process': `${root}/src/worker/drivers/sqlite-process.ts` })
/** What the worker sends to other machines is a file that needs nothing beside it. */
export const helper = (root, outdir) => ({
  entryPoints: { helper: `${root}/src/worker/far/helper.ts` },
  outdir,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  legalComments: 'none',
  minify: true,
  absWorkingDir: root,
  outExtension: { '.js': '.mjs' }
})
