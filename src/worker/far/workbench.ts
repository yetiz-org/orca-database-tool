import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** In the workspace; out of Git. */
export const WORKBENCH = '.orca/database-tool'
/** A workbench file for a workspace that is not among those of this computer's Orca. */
export interface Bench {
  /** The folder of the workspace. */ root: string
  /** What the file is told by. It also names its folder: where the project is kept in sync, those of all its machines come together. */ id: string
}
export const benchFile = (id: string): string => `${WORKBENCH}/${id}/workbench.orcadb`
/** Makes the file on the machine this runs on. One that is there stays as it is. */
export async function makeBench({ root, id }: Bench): Promise<void> {
  // Else a folder nobody has would be made.
  if (!(await stat(root)).isDirectory()) throw new Error(`${root} is not a folder`)
  const once = (path: string, text: string) =>
    writeFile(join(root, path), text, { flag: 'wx' }).catch((e) => {
      if (e.code !== 'EEXIST') throw e
    })
  await mkdir(join(root, WORKBENCH, id), { recursive: true })
  // The folder ignores itself, so it never shows up in the project's changes.
  await once(`${WORKBENCH}/.gitignore`, '*\n')
  await once(benchFile(id), JSON.stringify({ version: 1, tabs: [], id }, null, 2) + '\n')
}
