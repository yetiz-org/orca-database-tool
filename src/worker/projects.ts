import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DataSource, Project } from '../shared/types.ts'

/** Where Git keeps what belongs to the whole repository; a worktree only points to it. Fails when `root` is not the top of one. */
export async function gitDir(root: string): Promise<string> {
  const git = join(root, '.git')
  if (!(await stat(git)).isFile()) return git
  const own = resolve(root, (await readFile(git, 'utf8')).replace(/^gitdir:\s*/, '').trim())
  return readFile(join(own, 'commondir'), 'utf8').then(
    (common) => resolve(own, common.trim()),
    () => own
  )
}
/** Host and path of a remote, which are the same however it is reached. What signs in must not get out, so it is left behind. */
export function repoName(url: string): string | undefined {
  const m =
    /^(?:https?|ssh|git|git\+ssh):\/\/(?:[^/]*@)?(\[[^\]]+\]|[^/:@]+)(?::\d*)?\/+([^?#]+)/i.exec(url) ??
    // Not C:\… of Windows.
    /^(?:[^/@]*@)?([^/:@\\]{2,}):(?!\/\/)([^?#]+)/.exec(url)
  const path = m?.[2]!.replace(/^\/+|\/+$|(\.git)?\/*$/g, '')
  // An @ there is the end of a password with a slash in it.
  return path && !path.includes('@') ? `${m![1]}/${path}`.toLowerCase() : undefined
}
/** What `origin` of a folder is, or its first remote. */
export async function repoOf(root: string): Promise<string | undefined> {
  const text = await gitDir(root)
      .then((d) => readFile(join(d, 'config'), 'utf8'))
      .catch(() => ''),
    urls = new Map<string, string>()
  let remote: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const section = /^\s*\[(.*)\]/.exec(line)
    if (section) remote = /^remote\s+"(.*)"$/i.exec(section[1]!)?.[1]
    const url = remote !== undefined && /^\s*url\s*=\s*"?([^"\s]+)/i.exec(line)?.[1]
    if (url && !urls.has(remote!)) urls.set(remote!, url)
  }
  const url = urls.get('origin') ?? [...urls.values()][0]
  return url && repoName(url)
}

/** Orca names a project differently on every computer. This tells which of its own is meant. */
export class Projects {
  private readonly known = new Map<string, Project>()
  /** The machines they are on. */
  private readonly places = new Map<string, string>()
  /** What `here` found; it is asked for every connection. */
  private readonly found = new Map<string, Project>()
  /** `said`: which project here one of another computer is, as the person said, or a list of those it is not. `seen`: those of paired servers, which Orca only tells of while they are in view. */
  constructor(
    public said: Record<string, string | string[]> = {},
    seen: Project[] = []
  ) {
    this.see(seen.map((project) => ({ project, place: project.key })))
  }
  /** Connections come from other computers, too: then a name nobody here has seen is no proof. */
  strict = false
  get seen(): Project[] {
    return [...this.known.values()].filter((p) => this.places.get(p.key) === p.key).map(({ key, name }) => ({ key, name }))
  }
  placeOf(key: string): string | undefined {
    return this.places.get(key)
  }
  /** One that was seen stays known: Orca may leave it out for a while. */
  see(l: { project?: Project | undefined; place?: string | undefined }[]): void {
    this.found.clear()
    for (const { project: p, place } of l) {
      if (!p) continue
      this.known.set(p.key, p)
      if (place !== undefined) this.places.set(p.key, place)
    }
  }
  /** Orca shows the copies of a repository on several machines as one project, but tells no plugin so. Their name does, unless one machine has two of that name. */
  private namesake(p: Project): Project | undefined {
    const named = (x: Project) => !x.key.includes(':') && x.name.toLowerCase() === p.name.toLowerCase(),
      l = named(p) ? [...this.known.values()].filter(named) : [],
      at = l.map((x) => this.places.get(x.key) ?? x.key)
    if (new Set(at).size < l.length) return undefined
    const one = l[at.indexOf('')] ?? l[0]
    return one && !(p.git && one.git && p.git !== one.git) ? one : undefined
  }
  private lead(p: Project): Project | undefined {
    const one = this.namesake(p)
    return one && !this.denied(p.key, one.key) && !this.denied(one.key, p.key) ? one : undefined
  }
  /** For a project of another machine that has a namesake: whether they are one. */
  joins(p: Project): { key: string; at: string; name: string; now: boolean } | undefined {
    const one = this.places.get(p.key) ? this.namesake(p) : undefined
    return one && one.key !== p.key ? { key: p.key, at: one.key, name: one.name, now: this.here(p).key === one.key } : undefined
  }
  private denied(key: string, at: string): boolean {
    const said = this.said[key]
    return Array.isArray(said) && said.includes(at)
  }
  here(p: Project): Project {
    const id = JSON.stringify([p.key, p.name, p.git, this.strict]),
      x = this.found.get(id) ?? this.find(p)
    this.found.set(id, x)
    return x
  }
  private find(p: Project): Project {
    const said = this.said[p.key],
      own = this.known.get(p.key)
    if (own) {
      const lead = this.places.get(p.key) ? this.lead(own) : undefined
      return lead && lead.key !== p.key ? lead : own.git && !p.git ? { ...p, git: own.git } : p
    }
    if (typeof said === 'string' && this.known.has(said)) return this.known.get(said)!
    const twins = p.git ? [...this.known.values()].filter((x) => x.git === p.git && !this.denied(p.key, x.key)) : []
    // Of several with this remote only the person can tell.
    return twins.length === 1 ? twins[0]! : (twins.find((x) => x.name === p.name) ?? (this.strict ? undefined : this.lead(p)) ?? p)
  }
  /** The other keys `at` goes by, of those seen or in use. */
  also(at: Project, l: DataSource[]): string[] {
    const { key } = this.here(at)
    return [
      ...new Set([...this.known.values(), ...l.flatMap((s) => s.projects ?? [])].filter((p) => this.here(p).key === key).map((p) => p.key))
    ]
  }
  shown(s: DataSource): DataSource {
    return s.projects ? { ...s, projects: [...new Map(s.projects.map((p) => this.here(p)).map((p) => [p.key, p])).values()] } : s
  }
  /** The names it had before stay, or the computers would go on renaming each other's. */
  stored(s: DataSource, before: Project[] = []): DataSource {
    if (!s.projects) return s
    const theirs = Object.entries(this.said)
    return {
      ...s,
      projects: s.projects.flatMap((p) => {
        // Several of another computer can be one here.
        const was = before.filter((x) => this.here(x).key === p.key),
          own = { ...p, key: theirs.find(([, v]) => v === p.key)?.[0] ?? p.key }
        return (was.length ? was : [own]).map(({ key, name, git: theirGit }) => {
          // A name is no proof that it has this remote.
          const git = (key === p.key || this.said[key] === p.key ? this.known.get(p.key)?.git : undefined) ?? theirGit
          return { key, name, ...(git ? { git } : {}) }
        })
      })
    }
  }
  /** Those of other computers that may be `at`: with its name, or its remote when others here have that too. */
  twins(at: Project, l: DataSource[]): Project[] {
    const open = l
      .flatMap((s) => s.projects ?? [])
      .filter(
        (p) =>
          !this.known.has(p.key) &&
          this.here(p).key === p.key &&
          !this.denied(p.key, at.key) &&
          (p.name.toLowerCase() === at.name.toLowerCase() || (!!p.git && p.git === at.git))
      )
    return [...new Map(open.map((p) => [p.key, p])).values()]
  }
  answer(key: string, at: string, yes: boolean): void {
    const said = this.said[key]
    this.found.clear()
    this.said = { ...this.said, [key]: yes ? at : [...(Array.isArray(said) ? said : []), at] }
  }
}
