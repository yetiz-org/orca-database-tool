import { spawn } from 'node:child_process'
import { bridgePath } from '../src/worker/mcp/link.ts'

/** An agent as they are: it starts the bridge in the folder it works in, and talks over its input and output. */
export function agent(cwd: string) {
  const p = spawn(process.execPath, [bridgePath()], { cwd, stdio: ['pipe', 'pipe', 'inherit'] }),
    waiting = new Map<number, (m: any) => void>()
  let n = 0,
    rest = ''
  p.stdout.setEncoding('utf8').on('data', (d: string) => {
    rest += d
    const l = rest.split('\n')
    rest = l.pop()!
    for (const x of l) {
      const m = JSON.parse(x)
      waiting.get(m.id)?.(m)
    }
  })
  const say = (m: object) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`),
    ask = (method: string, params: object = {}) =>
      new Promise<any>((ok) => {
        waiting.set(++n, ok)
        say({ id: n, method, params })
      }),
    tool = async (name: string, a: object = {}) => {
      const { result, error } = await ask('tools/call', { name, arguments: a })
      if (error) throw new Error(error.message)
      if (result.isError) throw new Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
  return { p, say, ask, tool, last: () => n }
}
