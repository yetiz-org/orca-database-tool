import { type ChildProcess, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

/** An `orca` command with terminals that run on this computer, in `home`, and keep as little of what they show as Orca does. */
export async function terminals(home: string) {
  interface Term {
    p: ChildProcess
    lines: string[]
    first: number
    rest: string
  }
  const dir = mkdtempSync(join(tmpdir(), 'odbt-term-')),
    list: Term[] = [],
    calls: string[][] = [],
    state = { down: false, drop: 0 }
  const answer = (a: string[]): unknown => {
    calls.push(a)
    if (state.down) throw new Error('runtime_unavailable')
    const of = (name: string) => a[a.indexOf(name) + 1]!,
      t = list[Number(of('--terminal'))]!
    switch (`${a[0]} ${a[1]}`) {
      case 'worktree list':
        return { worktrees: [{ id: 'p::/x/shop', hostId: 'local' }] }
      case 'terminal create': {
        const p = spawn('script', ['-qfc', of('--command'), '/dev/null'], {
            env: { PATH: process.env['PATH'], HOME: home, SHELL: '/bin/sh', TERM: 'xterm' }
          }),
          x: Term = { p, lines: [], first: 0, rest: '' }
        p.stdout.on('data', (b: Buffer) => {
          const l = (x.rest + b.toString('latin1')).split(/\r?\n/)
          x.rest = l.pop()!
          x.lines.push(...l.map((s) => s.slice(-4000)))
          for (let n = x.lines.reduce((s, y) => s + y.length, 0); n > 250_000; x.first++) n -= x.lines.shift()!.length
        })
        p.stdin.on('error', () => {})
        list.push(x)
        return { terminal: { handle: String(list.length - 1) } }
      }
      case 'terminal send':
        t.p.stdin!.write(of('--text'))
        // Done, but nobody hears of it.
        if (state.drop && state.drop--) throw new Error('timeout')
        return {}
      case 'terminal read': {
        const from = Math.max(Number(of('--cursor')), t.first)
        return {
          terminal: {
            status: t.p.exitCode === null && t.p.signalCode === null ? 'running' : 'exited',
            tail: t.lines.slice(from - t.first),
            nextCursor: t.first + t.lines.length
          }
        }
      }
      case 'terminal close':
        t.p.kill('SIGHUP')
        return {}
    }
    throw new Error(`selector_not_found ${a.join(' ')}`)
  }
  const s = net.createServer({ allowHalfOpen: true }, (c) => {
    let text = ''
    c.on('error', () => {})
    c.on('data', (b) => (text += b))
    c.on('end', () => {
      let r: unknown
      try {
        r = { ok: true, result: answer(JSON.parse(text)) }
      } catch (e) {
        r = { ok: false, error: { message: (e as Error).message } }
      }
      c.end(JSON.stringify(r))
    })
  })
  const sock = join(dir, 's')
  await new Promise<void>((ok) => s.listen(sock, ok))
  mkdirSync(join(dir, 'bin'))
  const file = join(dir, 'bin', process.platform === 'darwin' ? 'orca' : 'orca-ide')
  writeFileSync(
    file,
    `#!/usr/bin/env node
const c = require('node:net').connect(${JSON.stringify(sock)}, () => c.end(JSON.stringify(process.argv.slice(2))))
c.pipe(process.stdout)
`
  )
  chmodSync(file, 0o755)
  const own = process.env['ORCA_APP_RESOURCES_PATH']
  process.env['ORCA_APP_RESOURCES_PATH'] = dir
  after(() => {
    if (own === undefined) delete process.env['ORCA_APP_RESOURCES_PATH']
    else process.env['ORCA_APP_RESOURCES_PATH'] = own
    for (const t of list) t.p.kill('SIGKILL')
    s.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { list, calls, state }
}
