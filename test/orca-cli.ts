import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'odbt-cli-')),
  own = process.env['ORCA_APP_RESOURCES_PATH']
after(() => {
  if (own === undefined) delete process.env['ORCA_APP_RESOURCES_PATH']
  else process.env['ORCA_APP_RESOURCES_PATH'] = own
  rmSync(dir, { recursive: true, force: true })
})
/** Puts an `orca` command in place that knows these answers, each by its arguments. */
export function orca(answers: Record<string, unknown>): void {
  process.env['ORCA_APP_RESOURCES_PATH'] = dir
  mkdirSync(join(dir, 'bin'), { recursive: true })
  const file = join(dir, 'bin', process.platform === 'darwin' ? 'orca' : 'orca-ide')
  writeFileSync(
    file,
    `#!/usr/bin/env node
const r = ${JSON.stringify(answers)}[process.argv.slice(2).join(' ').replace(/ --json$/, '')]
console.log(JSON.stringify(r === undefined ? { ok: false, error: { message: 'selector_not_found' } } : { ok: true, result: r }))
process.exitCode = r === undefined ? 1 : 0
`
  )
  chmodSync(file, 0o755)
}
export const paired = (id: string, endpoint: string, more: object = {}) => ({
  id,
  name: `The ${id}`,
  endpoints: [
    { id: 'old', endpoint: 'ws://10.9.9.9:1' },
    { id: 'e', endpoint }
  ],
  preferredEndpointId: 'e',
  ...more
})
