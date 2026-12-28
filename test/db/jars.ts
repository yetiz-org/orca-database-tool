import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const dir = join(process.env['ODBT_ROOT']!, 'node_modules/.cache/jars')
/** A driver of Maven Central, kept for the next time. */
export async function jar(path: string, sha1: string): Promise<string> {
  const file = join(dir, path.split('/').at(-1)!)
  if (existsSync(file)) return file
  const data = Buffer.from(await (await fetch(`https://repo1.maven.org/maven2/${path}`)).arrayBuffer())
  if (createHash('sha1').update(data).digest('hex') !== sha1) throw new Error(`${path} is not what was expected`)
  await mkdir(dir, { recursive: true })
  await writeFile(file, data)
  return file
}
