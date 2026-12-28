import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { DataSource, DbKind } from '../../src/shared/types.ts'
import { type Harness, start } from '../host.ts'

export const PW = 'Odbt_Pass_123'
/** The name of a test container; `ODBT_SET` names another set of them. */
export const box = (name: string): string => `${process.env['ODBT_SET'] ?? 'odbt'}-${name}`
/** Where a test container answers (see scripts/dbs.sh): by name on a shared network, where `ODBT_HOST_POSTGRES` and the like name another, else on its published port. */
export const at = (name: string, inner: number): { host: string; port: number } =>
  process.env['ODBT_NETWORK']
    ? { host: process.env[`ODBT_HOST_${name.toUpperCase()}`] ?? box(name), port: inner }
    : {
        host: '127.0.0.1',
        port: Number(
          execFileSync('docker', ['port', box(name), `${inner}/tcp`], { encoding: 'utf8' })
            .trim()
            .split('\n')[0]!
            .split(':')
            .at(-1)
        )
      }
export async function connect(
  source: Partial<DataSource> & { kind: DbKind },
  password: string | undefined = PW
): Promise<
  Harness & {
    ds: string
    run: (
      sql: string,
      o?: { schema?: string; catalog?: string; session?: string; maxRows?: number; keepGoing?: boolean }
    ) => Promise<import('../../src/shared/types.ts').JobState>
    rows: (sql: string, schema?: string) => Promise<unknown[][]>
  }
> {
  const h = await start(),
    id = randomUUID()
  await h.m['ds.save']({ source: { name: source.kind, host: '127.0.0.1', ...source, id }, ...(password ? { secrets: { password } } : {}) })
  const { splitStatements } = await import('../../src/shared/split.ts')
  const run = async (
    sql: string,
    o: { schema?: string; catalog?: string; session?: string; maxRows?: number; keepGoing?: boolean } = {}
  ) => {
    let l = splitStatements(sql, source.kind).map(({ text, repeat }) => ({ text, ...(repeat ? { repeat } : {}) }))
    const before: import('../../src/shared/types.ts').JobState['statements'] = []
    for (let n = 0; ; n++) {
      const job = await h.m['exec.start']({ ds: id, session: 's', maxRows: 500, statements: l, ...o })
      const s = await h.wait(job)
      if (s.error) throw new Error(s.error)
      // CockroachDB asks to do the last one again when another suite changes structures at the same time.
      if (n < 9 && !o.keepGoing && !s.inTransaction && /^restart transaction/.test(s.statements.at(-1)?.error ?? '')) {
        before.push(...s.statements.slice(0, -1))
        l = l.slice(s.statements.length - 1)
        continue
      }
      return { ...s, statements: [...before, ...s.statements] }
    }
  }
  const rows = async (sql: string, schema?: string) => {
    const s = await run(sql, schema ? { schema } : {}),
      last = s.statements.at(-1)!
    if (last.error) throw new Error(`${last.error}\n${last.sql}`)
    return (await h.m['result.page']({ id: last.result!.id, offset: 0, limit: 500 })).rows
  }
  return { ...h, ds: id, run, rows }
}
export function ok(s: import('../../src/shared/types.ts').JobState): import('../../src/shared/types.ts').JobState {
  for (const x of s.statements) if (x.error) throw new Error(`${x.error}\n${x.sql}`)
  return s
}
/** One statement after the other. */
export async function each(h: Awaited<ReturnType<typeof connect>>, l: string[]): Promise<void> {
  for (const x of l) ok(await h.run(x))
}
