import { execFile } from 'node:child_process'
import { join } from 'node:path'

const BIN: Partial<Record<NodeJS.Platform, string>> = { darwin: 'orca', win32: 'orca.exe' }
/** Asks Orca's own command: it tells what the plugin API leaves out, and nothing of how Orca signs in there. */
export const orca = (...args: string[]): Promise<any> =>
  new Promise((ok, fail) => {
    const bin = join(process.env['ORCA_APP_RESOURCES_PATH'] ?? '', 'bin', BIN[process.platform] ?? 'orca-ide')
    execFile(bin, [...args, '--json'], { timeout: 15_000, maxBuffer: 2 ** 25, windowsHide: true }, (e, out) => {
      try {
        const r = JSON.parse(out)
        if (r.ok) ok(r.result)
        else fail(new Error(r.error?.message))
      } catch {
        // Its own message is the whole command line.
        fail(new Error(`The orca command gave no answer${e?.code ? ` (${e.code})` : e?.killed ? ' in time' : ''}`))
      }
    })
  })
