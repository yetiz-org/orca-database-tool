import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import ssh2 from 'ssh2'

/** A home of its own for ~/.ssh, and SSH servers to put in it. */
export const home = mkdtempSync(join(tmpdir(), 'odbt-home-')),
  old = { home: process.env['HOME'], agent: process.env['SSH_AUTH_SOCK'] },
  closers: (() => void)[] = []
process.env['HOME'] = home
delete process.env['SSH_AUTH_SOCK']
mkdirSync(join(home, '.ssh'), { mode: 0o700 })
after(() => {
  process.env['HOME'] = old.home
  if (old.agent) process.env['SSH_AUTH_SOCK'] = old.agent
  for (const c of closers) c()
  rmSync(home, { recursive: true, force: true })
})
export const key = (name: string, pass = '') => {
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', pass, '-C', name, '-f', join(home, '.ssh', name)])
  return ssh2.utils.parseKey(readFileSync(join(home, '.ssh', `${name}.pub`))) as any
}
const hostKey = (type = 'ed25519') => {
  const f = join(home, `host-${type}-${closers.length}`)
  execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-f', f])
  return readFileSync(f)
}
/** A small SSH server that forwards, and keeps what it was offered. */
export async function server(o: {
  key?: any
  password?: string
  rsa?: boolean
  /** What `hostname` says there; without it no command can be run. */ name?: string
  /** The home of the account whose commands are run, other than `hostname`. */ shell?: string
  /** Where an address leads from there, as `host:port`. */ map?: Record<string, { host: string; port: number }>
}): Promise<{
  port: number
  tries: string[]
  forwards: string[]
  started: ChildProcess[]
  line: string
  rsaLine: string
  stop: () => void
}> {
  const tries: string[] = [],
    forwards: string[] = [],
    started: ChildProcess[] = [],
    clients = new Set<any>(),
    hk = hostKey(),
    rsa = o.rsa ? hostKey('rsa') : undefined
  const s = new ssh2.Server({ hostKeys: [hk, ...(rsa ? [rsa] : [])] }, (c: any) => {
    clients.add(c)
    c.on('error', () => {})
    c.on('authentication', (a: any) => {
      tries.push(`${a.username} ${a.method}${a.method === 'password' ? ` ${a.password}` : ''}`)
      if (
        a.method === 'publickey' &&
        o.key &&
        a.key.data.equals(o.key.getPublicSSH()) &&
        (!a.signature || o.key.verify(a.blob, a.signature, a.hashAlgo) === true)
      )
        return a.accept()
      if (a.method === 'password' && o.password && a.password === o.password) return a.accept()
      a.reject([...(o.key ? ['publickey'] : []), ...(o.password ? ['password'] : [])])
    })
    c.on('session', (accept: any) =>
      accept().on('exec', (accept: any, reject: any, { command }: { command: string }) => {
        if (!o.name) return reject()
        const s = accept()
        if (o.shell && !command.startsWith('hostname')) {
          const p = spawn('sh', ['-c', command], { env: { PATH: process.env['PATH'], HOME: o.shell } })
          started.push(p)
          p.stdout.pipe(s)
          p.stderr.pipe(s.stderr)
          s.pipe(p.stdin)
          p.stdin.on('error', () => {})
          p.on('close', (code) => {
            s.exit(code ?? 1)
            s.end()
          })
          return
        }
        s.write(`${o.name}\n`)
        s.exit(0)
        s.end()
      })
    )
    c.on('tcpip', (accept: any, reject: any, i: any) => {
      forwards.push(`${i.destIP}:${i.destPort}`)
      const to = o.map?.[`${i.destIP}:${i.destPort}`] ?? { host: i.destIP, port: i.destPort }
      const t = net.connect(to.port, to.host, () => {
        const ch = accept()
        ch.on('error', () => t.destroy())
        t.pipe(ch).pipe(t)
      })
      t.on('error', () => reject())
    })
  })
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', () => ok()))
  const stop = () => {
    s.close()
    for (const c of clients) c.end()
  }
  closers.push(stop)
  const port = (s.address() as net.AddressInfo).port
  const line = (k: Buffer | undefined) =>
    k
      ? `[127.0.0.1]:${port} ${(ssh2.utils.parseKey(k) as any).type} ${(ssh2.utils.parseKey(k) as any).getPublicSSH().toString('base64')}\n`
      : ''
  return { port, tries, forwards, started, line: line(hk), rsaLine: line(rsa), stop }
}
export const config = (s: string) => writeFileSync(join(home, '.ssh/config'), s)
