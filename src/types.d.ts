/** The parts of Orca's API this plugin uses. `orca plugin types .` writes the full typings. */
declare module 'orca/worker' {
  type Json = any
  interface Store {
    get(key: string): Promise<Json | null>
    set(key: string, value: Json): Promise<void>
    delete(key: string): Promise<void>
  }
  export interface OrcaWorkerApi {
    storage: Store
    secrets: {
      get(key: string): Promise<string | null>
      set(key: string, value: string): Promise<void>
      delete(key: string): Promise<void>
    }
    panels: { handle(name: string, fn: (input: Json) => Promise<Json>): void; post(event: string, payload?: Json): void }
    commands: { register(id: string, fn: () => unknown): void }
    host: {
      call(method: 'secrets.protection'): Promise<{ status: 'os-keyring' | 'unavailable' }>
      call(
        method: 'workspace.list'
      ): Promise<{
        workspaces: { id: string; name: string; path: string; hostId: string | null; project?: string | null; projectId?: string | null }[]
      }>
      call(method: 'workspace.readContext'): Promise<{ workspaceId?: string; displayName: string } | null>
      call(method: 'project.list'): Promise<{ projects: { id: string; name: string; hostId: string | null }[] }>
      call(method: 'statusBar.update', params: { id: string; text: string; tone: string }): Promise<unknown>
      call(method: 'notifications.show', params: { title: string; body?: string }): Promise<{ delivered: boolean }>
      call(method: 'editor.open', params: { workspaceId: string; path: string }): Promise<unknown>
    }
    log(message: string): void
  }
}
declare module '*.java' {
  const text: string
  export default text
}
declare module '*.css' {}
declare module 'pg-cursor' {
  const Cursor: any
  export default Cursor
}
declare module 'ssh2' {
  const ssh2: any
  export default ssh2
}
declare module 'oracledb' {
  const db: any
  export default db
}
