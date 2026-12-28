import { PW, at, connect, ok } from './env.ts'
/** Sets the server up, which a new one is not, and waits until its bucket answers. Resolves to a connection. */
export async function bucket(name: string): Promise<Awaited<ReturnType<typeof connect>>> {
  const a = at('couchbase', 8091),
    auth = `Basic ${Buffer.from(`admin:${PW}`).toString('base64')}`
  const post = (path: string, body: Record<string, string>) =>
    fetch(`http://${a.host}:${a.port}${path}`, { method: 'POST', body: new URLSearchParams(body), headers: { authorization: auth } })
  await post('/clusterInit', {
    username: 'admin',
    password: PW,
    port: 'SAME',
    services: 'kv,n1ql,index',
    memoryQuota: '512',
    indexMemoryQuota: '256',
    clusterName: 'odbt'
  })
  await post('/settings/indexes', { storageMode: 'forestdb' })
  await post('/pools/default/buckets', { name, ramQuota: '128', flushEnabled: '1' })
  for (let i = 0; ; i++) {
    let h: Awaited<ReturnType<typeof connect>> | undefined
    try {
      h = await connect({ kind: 'couchbase', ...at('couchbase', 8093), user: 'admin' })
      ok(await h.run(`CREATE PRIMARY INDEX IF NOT EXISTS ON ${name}; DELETE FROM ${name}`))
      // A new server starts its query service once more after it was set up.
      for (const end = Date.now() + 6000; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) ok(await h.run('SELECT 1'))
      return h
    } catch (e) {
      await h?.service.stop()
      if (i > 90) throw e
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}
