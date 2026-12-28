import { useEffect, useLayoutEffect, useState } from 'preact/hooks'
import { DIALECTS, ping, byNetwork, stored } from '../shared/dialects.ts'
import { JDBC_PRESETS } from '../shared/jdbc-presets.ts'
import { type DataSource, type DbKind, type Secrets, type SslMode } from '../shared/types.ts'
import { isSecret, keyspacesHost, keyspacesRegion, parseUrl, signIn, toUrl } from '../shared/url.ts'
import { rebased } from '../shared/rebase.ts'
import { ApiError, call, copyText, runJob, uuid } from './api.ts'
import { loseTx } from './groups.tsx'
import { t } from './i18n.ts'
import { Btn, Dlg, Hint, Picks, Spin, openDialog, Swatches } from './kit.tsx'
import { allSources, failed, here, project, projects, secretsKept, toast, useCell, exit } from './store.ts'
import { goesTo, idAt, onLoopback } from '../shared/places.ts'

const KINDS: DbKind[] = [
  'postgres',
  'mysql',
  'mariadb',
  'sqlserver',
  'oracle',
  'sqlite',
  'mongodb',
  'redis',
  'clickhouse',
  'cassandra',
  'keyspaces',
  'cockroachdb',
  'redshift',
  'greenplum',
  'dynamodb',
  'couchbase',
  'jdbc'
]
const REGIONS = [
  'us-east-1',
  'us-east-2',
  'us-west-1',
  'us-west-2',
  'ca-central-1',
  'ca-west-1',
  'mx-central-1',
  'sa-east-1',
  'eu-central-1',
  'eu-central-2',
  'eu-north-1',
  'eu-south-1',
  'eu-south-2',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'ap-east-1',
  'ap-east-2',
  'ap-northeast-1',
  'ap-northeast-2',
  'ap-northeast-3',
  'ap-south-1',
  'ap-south-2',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-southeast-3',
  'ap-southeast-4',
  'ap-southeast-5',
  'ap-southeast-6',
  'ap-southeast-7',
  'me-central-1',
  'me-south-1',
  'il-central-1',
  'af-south-1',
  'us-gov-east-1',
  'us-gov-west-1',
  'cn-north-1',
  'cn-northwest-1'
]
/** Encrypted when the server can: MySQL 8 and SQL Server refuse or expose passwords otherwise. */
const defaultSsl = (k: DbKind): SslMode =>
  ['postgres', 'mysql', 'mariadb', 'greenplum'].includes(k)
    ? 'prefer'
    : ['sqlserver', 'redshift', 'cockroachdb'].includes(k)
      ? 'require'
      : k === 'keyspaces'
        ? 'verify'
        : 'disable'
export const fresh = (kind: DbKind): DataSource => {
  const ssl = defaultSsl(kind)
  return {
    id: idAt(uuid(), exit.value.place),
    name: '',
    kind,
    ...(kind === 'sqlite' || kind === 'jdbc' || kind === 'dynamodb'
      ? {}
      : { host: kind === 'keyspaces' ? keyspacesHost('us-east-1') : 'localhost', port: DIALECTS[kind].port! }),
    ...(kind === 'keyspaces' || kind === 'dynamodb' ? { aws: { auth: 'key' as const } } : {}),
    ...(ssl === 'disable' ? {} : { ssl: { mode: ssl } }),
    ...(kind === 'jdbc' ? { jdbc: { preset: 'h2', url: JDBC_PRESETS[0]!.url } } : {}),
    ...(project.value ? { projects: [project.value] } : {})
  }
}
const optionsText = (o?: Record<string, string>) =>
  Object.entries(o ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
const parseOptions = (s: string) =>
  Object.fromEntries(
    s
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.includes('='))
      .map((l) => {
        const i = l.indexOf('=')
        return [l.slice(0, i).trim(), l.slice(i + 1).trim()]
      })
  )
const HINTS: Partial<Record<DbKind, string>> = {
  sqlite: 'create=true',
  oracle: 'sid=ORCL\nrole=SYSDBA',
  mongodb: 'replicaSet=rs0\nauthSource=admin\nsrv=true',
  mysql: 'allowPublicKeyRetrieval=true',
  mariadb: '',
  sqlserver: 'domain=CORP',
  dynamodb: 'endpoint=http://localhost:8000\nsessionToken=…',
  clickhouse: 'max_execution_time=60',
  cassandra: 'consistency=LOCAL_QUORUM\ndatacenter=dc1',
  keyspaces: 'sessionToken=…\nconsistency=LOCAL_ONE',
  couchbase: 'query_context=default:bucket.scope',
  postgres: 'options=-c statement_timeout=60000'
}

type SshPick = Awaited<ReturnType<import('../worker/service.ts').Methods['ssh.hosts']>>[number]
/** What the list beside it knows of a form. */
export interface Draft {
  name: string
  dirty: boolean
  /** Whether it is saved now; if not, the form says why. */
  save: () => Promise<boolean>
}
export type Page = 'general' | 'security' | 'advanced'
/** The settings of one connection. It stays while another one is shown, and so does what was typed. */
export function Form({
  from: given,
  by,
  password,
  isNew,
  shown,
  page: asked,
  setPage,
  drafts,
  changed,
  saved,
  commit,
  close
}: {
  from: DataSource
  /** The other machine it goes out from. */ by: string | null
  password: string | undefined
  isNew: boolean
  shown: boolean
  /** The same for all forms. */
  page: Page
  setPage: (p: Page) => void
  drafts: Map<string, Draft>
  /** Its name, or whether it has changes. */
  changed: () => void
  saved: (s: DataSource) => Promise<void>
  /** Saves every changed form. */
  commit: (stay: boolean) => void
  close: () => void
}) {
  const from = stored(given),
    [s, setS] = useState(from),
    [sec, setSec] = useState<Secrets>(password ? { password } : {}),
    [url, setUrl] = useState(''),
    [opts, setOpts] = useState(optionsText(from.options)),
    [base, setBase] = useState({ s, opts }),
    [state, setState] = useState<{ busy?: string; ok?: string; error?: string; code?: string }>({}),
    [missing, setMissing] = useState<string[]>([]),
    [names, setNames] = useState<Listed>()
  const d = DIALECTS[s.kind],
    set = (p: Partial<DataSource>) => {
      setS((o) => ({ ...o, ...p }))
      setState({})
    },
    ses = (p: Partial<NonNullable<DataSource['session']>>) => set({ session: { ...s.session, ...p } }),
    ssh = s.ssh ?? { enabled: false, host: '', port: 22, user: '', auth: 'key' as const },
    ssl = s.ssl ?? { mode: 'disable' as const },
    preset = JDBC_PRESETS.find((p) => p.id === s.jdbc?.preset)
  useEffect(() => {
    if (s.kind === 'jdbc' && s.jdbc?.preset) call('jdbc.missing', { preset: s.jdbc.preset }).then(setMissing, () => {})
    else setMissing([])
  }, [s.kind, s.jdbc?.preset])
  // What another server or account sees is another list.
  useEffect(() => setNames(undefined), [s.kind, s.host, s.port, s.user, s.database, s.jdbc?.url])
  const onAws = s.kind === 'dynamodb' || s.kind === 'keyspaces',
    aws = signIn(s),
    keyed = onAws && aws.auth === 'key',
    [region, setRegion] = useState(keyspacesRegion(s.host ?? '') ?? 'us-east-1')
  const [hosts, setHosts] = useState<SshPick[]>([]),
    picked = hosts.find((h) => h.alias === ssh.alias)
  useEffect(() => {
    call('ssh.hosts').then(setHosts, failed)
  }, [])
  /** One choice for how to get there: straight, a host of ~/.ssh/config, or one typed in by hand. */
  const pickSsh = (
    <select
      class="sel"
      style={{ flex: 1, maxWidth: 'none' }}
      aria-label={t('SSH 連線', 'SSH')}
      value={!ssh.enabled ? '' : ssh.alias ? `a:${ssh.alias}` : 'own'}
      onChange={(e) => {
        const v = e.currentTarget.value,
          { alias: _, ignoreHostKey: __, ...rest } = ssh,
          lax = hosts.find((h) => `a:${h.alias}` === v)?.ignoreHostKey
        // Ignoring the key is meant for one host, so it does not go along to the next.
        set({
          ssh:
            v === ''
              ? { ...ssh, enabled: false }
              : v === 'own'
                ? { ...rest, enabled: true }
                : { ...rest, enabled: true, alias: v.slice(2), ...(lax ? { ignoreHostKey: true } : {}) }
        })
        if (v === 'own') setPage('security')
      }}
    >
      <option value="">{t('直接連線，不經過 SSH', 'Connect directly, without SSH')}</option>
      {(hosts.length > 0 || ssh.alias) && (
        <optgroup label="~/.ssh/config">
          {ssh.alias && !picked && <option value={`a:${ssh.alias}`}>{ssh.alias}</option>}
          {hosts.map((h) => (
            <option key={h.alias} value={`a:${h.alias}`} disabled={!!h.unsupported}>
              {h.alias} · {h.user}@{h.host}
              {h.port === 22 ? '' : `:${h.port}`}
              {h.jump.length ? t('（經由 {0}）', ' (via {0})', h.jump.join(' → ')) : ''}
              {h.unsupported ? ` · ${t('不支援', 'not supported:')} ${h.unsupported}` : ''}
            </option>
          ))}
        </optgroup>
      )}
      <option value="own">{t('自行填寫 SSH 主機…', 'Enter an SSH host…')}</option>
    </select>
  )
  const built = (): DataSource => {
    const options = parseOptions(opts),
      x = { ...s, name: s.name.trim() || autoName(s) }
    delete x.options
    return { ...x, ...(Object.keys(options).length ? { options } : {}) }
  }
  /** Those Orca has open, and those it was given before. */
  const known = [...new Map([...(from.projects ?? []), ...(s.projects ?? []), ...useCell(projects)].map((p) => [p.key, p])).values()].sort(
      (a, b) => a.name.localeCompare(b.name)
    ),
    pick = <K extends 'projects' | 'databases'>(k: K, list: NonNullable<DataSource[K]>) => {
      const { [k]: _, ...rest } = s
      setS((list.length ? { ...rest, [k]: list } : rest) as DataSource)
    }
  /** What is about this entry, or about the way to the server, and so in no URL. */
  const own = () => {
    const { color, careful, direct, folder, folderColor, readOnly, ssh, session, projects: p } = s
    return {
      projects: undefined,
      ...(ssh ? { ssh } : {}),
      ...(session ? { session } : {}),
      ...(color ? { color } : {}),
      ...(direct ? { direct } : {}),
      ...(folder ? { folder } : {}),
      ...(folderColor ? { folderColor } : {}),
      ...(readOnly ? { readOnly } : {}),
      ...(careful ? { careful } : {}),
      ...(p ? { projects: p } : {})
    } as Partial<DataSource>
  }
  const link = url || (isNew ? '' : toUrl(built()))
  const copy = () => {
    const u = toUrl(built())
    if (!u) toast(t('請先填主機', 'Enter the host first'), 'warn')
    else if (copyText(u)) toast(t('已複製，不含密碼', 'Copied, without the password'))
  }
  const failure = (e: unknown) =>
    setState({ error: (e as Error).message, ...((e as ApiError).code ? { code: (e as ApiError).code! } : {}) })
  const list = async () => {
    setState({ busy: t('讀取資料庫清單', 'Reading the list of databases') })
    try {
      setNames(await call('ds.databases', { source: built(), secrets: sec }))
      setState({})
    } catch (e) {
      failure(e)
    }
  }
  const test = async () => {
    setState({ busy: t('連線測試中', 'Testing') })
    try {
      const r = await call('ds.test', { source: built(), secrets: sec })
      setState({ ok: `${r.version} · ${r.ms} ms` })
    } catch (e) {
      failure(e)
    }
  }
  const save = async () => {
    setState({ busy: t('儲存中', 'Saving') })
    try {
      const p = { source: built(), secrets: sec, ...(isNew ? {} : { base: base.s }) }
      const r = await call('ds.save', p).catch(async (e: ApiError) => {
        if (e.code !== 'IN_TX') throw e
        return (await loseTx([p.source])) ? call('ds.save', { ...p, force: true }) : undefined
      })
      if (!r) {
        setState({})
        return false
      }
      if (!r.kept)
        toast(
          t(
            '這台電腦沒有可用的系統鑰匙圈，密碼只會保留到 Orca 關閉為止',
            'This computer has no OS key store, so the password is kept only until Orca closes'
          ),
          'warn'
        )
      const opts = optionsText(r.source.options)
      setS(r.source)
      setOpts(opts)
      setBase({ s: r.source, opts })
      setSec({})
      setUrl('')
      await saved(r.source)
      setState({ ok: t('已儲存', 'Saved') })
      return true
    } catch (e) {
      failure(e)
      return false
    }
  }
  const dirty = JSON.stringify([s, opts]) !== JSON.stringify([base.s, base.opts]) || Object.keys(sec).length > 0
  useLayoutEffect(() => void drafts.set(from.id, { name: s.name, dirty, save }))
  useEffect(changed, [s.name, dirty])
  // Moved in the list or changed on another computer meanwhile: what it was before must not be saved over that. What was typed here stays.
  useEffect(() => {
    const was = base.s
    if (isNew || JSON.stringify(from) === JSON.stringify(was)) return
    setS((x) => {
      if (JSON.stringify(x) === JSON.stringify(was)) return from
      const { folder, projects, ...rest } = rebased(x, was, from),
        // A move in the list is as good as typing it here.
        at = JSON.stringify([from.folder, from.projects]) === JSON.stringify([was.folder, was.projects]) ? { folder, projects } : from
      return { ...rest, ...(at.folder ? { folder: at.folder } : {}), ...(at.projects ? { projects: at.projects } : {}) }
    })
    if (JSON.stringify(from.options) !== JSON.stringify(was.options))
      setOpts((o) => optionsText(rebased(parseOptions(o), was.options ?? {}, from.options ?? {})))
    setBase({ s: from, opts: optionsText(from.options) })
  }, [JSON.stringify(from)])
  const useUrl = (v: string) => {
    setUrl(v)
    // The kind may get a page that was asked for elsewhere; what is typed here goes on.
    setPage('general')
    const r = parseUrl(v)
    if (!r) return
    const base = fresh(r.source.kind),
      mine = s.kind === 'jdbc' ? s.jdbc : undefined,
      mode = (r.source.ssl ?? base.ssl)?.mode,
      { mode: _, ...files } = s.ssl ?? { mode: 'disable' },
      hidden = r.source.kind === s.kind ? Object.fromEntries(Object.entries(parseOptions(opts)).filter(([k, x]) => isSecret(k, x))) : {},
      options = { ...hidden, ...r.source.options }
    setS({
      ...base,
      ...r.source,
      ...(mode ? { ssl: { ...(mode === 'disable' ? {} : files), mode } } : {}),
      ...own(),
      ...(s.databases && r.source.kind === s.kind && r.source.host === s.host ? { databases: s.databases } : {}),
      id: s.id,
      name: s.name || r.source.name || '',
      ...(r.source.kind === 'jdbc'
        ? {
            jdbc: {
              ...mine,
              preset:
                mine?.jars && mine.preset
                  ? mine.preset
                  : (JDBC_PRESETS.find(
                      (p) => p.id !== 'custom' && v.replace(/^jdbc:/, '').startsWith(p.url.replace(/^jdbc:/, '').split(':')[0]! + ':')
                    )?.id ?? 'custom'),
              url: r.source.jdbc!.url
            }
          }
        : {})
    })
    setOpts(optionsText(options))
    setRegion(keyspacesRegion(r.source.host ?? '') ?? 'us-east-1')
    if (r.password) setSec({ ...sec, password: r.password })
    setState({})
  }
  const download = async () => {
    setState({ busy: t('下載驅動程式', 'Downloading driver') })
    try {
      await runJob(await call('jdbc.download', { preset: s.jdbc!.preset! }), (x) =>
        setState({ busy: `${t('下載', 'Downloading')} ${x.progress ?? ''}` })
      )
      setMissing([])
      setState({})
    } catch (e) {
      setState({ error: (e as Error).message })
    }
  }
  const goes = goesTo(built()),
    went = goesTo({ ...base.s, options: parseOptions(base.opts) })
  const pass = (k: keyof Secrets) => (
    <input
      class="in"
      type="password"
      autocomplete="off"
      value={sec[k] ?? ''}
      placeholder={
        isNew
          ? ''
          : k !== 'sshPassphrase' && goes[k === 'password' ? 'db' : 'ssh'] !== went[k === 'password' ? 'db' : 'ssh']
            ? t('伺服器已變更，請重新輸入', 'Another server: enter it again')
            : t('（未變更）', '(unchanged)')
      }
      onInput={(e) => {
        setSec({ ...sec, [k]: e.currentTarget.value })
        setState({})
      }}
    />
  )
  const text = (k: 'host' | 'database' | 'user' | 'file' | 'folder', ph = '') => (
    <input class="in" value={s[k] ?? ''} placeholder={ph} spellcheck={false} onInput={(e) => set({ [k]: e.currentTarget.value })} />
  )
  const there = (
    <>
      <label>{t('遠端工作區', 'Remote workspaces')}</label>
      <div class="row">
        <label class="chk">
          <input type="checkbox" checked={!!s.direct} onChange={(e) => set({ direct: e.currentTarget.checked })} />
          {t('一律從這台電腦連線', 'Always connect from this computer')}
        </label>
        <Hint
          text={
            s.kind === 'sqlite'
              ? t(
                  '工作區在另一台主機時，開啟的是那台主機上的檔案。檔案在這台電腦時，再勾選這項。',
                  'In a workspace on another machine, the file is one on that machine. Tick this when it is on this computer.'
                )
              : t(
                  '工作區在另一台主機時，連線預設從那台主機發出。那台主機連不到這個資料庫時，再勾選這項。',
                  'In a workspace on another machine, connections go out from that machine. Tick this when it cannot reach this database.'
                )
          }
        />
      </div>
    </>
  )
  const net = s.kind !== 'sqlite' && s.kind !== 'jdbc',
    sshable = byNetwork(s.kind),
    page = asked === 'security' && !net && !sshable ? 'general' : asked
  return (
    <section class="edit" hidden={!shown}>
      <div class="body">
        <div class="sub" style={{ marginBottom: 10 }}>
          {(
            [
              ['general', t('一般', 'General')],
              ...(net || sshable ? [['security', net && sshable ? 'SSL / SSH' : net ? 'SSL' : 'SSH']] : []),
              ['advanced', t('進階', 'Advanced')]
            ] as [Page, string][]
          ).map(([k, l]) => (
            <button type="button" key={k} class={page === k ? 'on' : ''} onClick={() => setPage(k)}>
              {l}
            </button>
          ))}
        </div>
        {page === 'general' && (
          <div class="form">
            <label>{isNew ? t('貼上連線網址', 'From URL') : t('連線網址', 'URL')}</label>
            <div>
              <div class="row">
                <input
                  class="in mono"
                  aria-label={t('連線網址', 'URL')}
                  value={link}
                  placeholder="postgres://user:pass@host/db · jdbc:…"
                  spellcheck={false}
                  onFocus={(e) => {
                    if (!isNew) e.currentTarget.select()
                  }}
                  onInput={(e) => useUrl(e.currentTarget.value)}
                  onBlur={() => {
                    if (!isNew) setUrl('')
                  }}
                />
                {!isNew && (
                  <>
                    <Btn kind="line" icon="copy" label={t('複製', 'Copy')} onClick={copy} />
                    {(ssh.enabled || ssl.ca || ssl.cert) && (
                      <Hint text={t('網址不含 SSH 與憑證檔的設定', 'The URL leaves out SSH and certificate files')} />
                    )}
                  </>
                )}
              </div>
            </div>
            <label>{t('資料庫類型', 'Database')}</label>
            <select
              class="sel"
              style={{ maxWidth: 'none' }}
              value={s.kind}
              onChange={(e) => {
                setPage('general')
                const n = fresh(e.currentTarget.value as DbKind)
                setS({
                  ...n,
                  ...own(),
                  id: s.id,
                  name: s.name,
                  ...(s.user ? { user: s.user } : {}),
                  ...(net && n.host && s.host && n.kind !== 'keyspaces' && s.kind !== 'keyspaces' ? { host: s.host } : {})
                })
                setState({})
              }}
            >
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {k === 'jdbc' ? t('其他資料庫（JDBC，需要 JDK）', 'Other (JDBC, needs a JDK)') : DIALECTS[k].label}
                </option>
              ))}
            </select>
            <label>{t('名稱', 'Name')}</label>
            <input class="in" value={s.name} placeholder={autoName(s)} onInput={(e) => set({ name: e.currentTarget.value })} />
            {s.kind === 'sqlite' && (
              <>
                <label>{t('檔案', 'File')}</label>
                {text('file', '~/data/app.db')}
                {there}
              </>
            )}
            {s.kind === 'jdbc' && (
              <>
                <label>{t('驅動程式', 'Driver')}</label>
                <select
                  class="sel"
                  style={{ maxWidth: 'none' }}
                  value={s.jdbc?.preset}
                  onChange={(e) => {
                    const p = JDBC_PRESETS.find((x) => x.id === e.currentTarget.value)!
                    set({ jdbc: { ...s.jdbc, preset: p.id, url: p.url } })
                  }}
                >
                  {JDBC_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                {missing.length > 0 && (
                  <>
                    <label />
                    <div class="row">
                      <Btn
                        kind="line"
                        icon="save"
                        label={t('從 Maven Central 下載驅動程式', 'Download driver from Maven Central')}
                        disabled={!!state.busy}
                        onClick={download}
                      />
                    </div>
                  </>
                )}
                <label>JDBC URL</label>
                <input
                  class="in mono"
                  value={s.jdbc?.url ?? ''}
                  spellcheck={false}
                  onInput={(e) => set({ jdbc: { ...s.jdbc, url: e.currentTarget.value } })}
                />
                {(preset?.id === 'custom' || s.jdbc?.jars) && (
                  <>
                    <label>{t('驅動檔 (.jar)', 'Driver files (.jar)')}</label>
                    <textarea
                      class="in"
                      rows={2}
                      placeholder={'/path/driver.jar'}
                      value={s.jdbc?.jars ?? ''}
                      onInput={(e) => set({ jdbc: { ...s.jdbc!, jars: e.currentTarget.value } })}
                    />
                    <label>{t('驅動類別', 'Driver class')}</label>
                    <input
                      class="in mono"
                      value={s.jdbc?.driverClass ?? ''}
                      onInput={(e) => set({ jdbc: { ...s.jdbc!, driverClass: e.currentTarget.value } })}
                    />
                  </>
                )}
                <label>{t('Java 路徑', 'Java path')}</label>
                <input
                  class="in mono"
                  placeholder="java"
                  value={s.jdbc?.java ?? ''}
                  onInput={(e) => set({ jdbc: { ...s.jdbc!, java: e.currentTarget.value } })}
                />
              </>
            )}
            {s.kind === 'keyspaces' && (
              <>
                <label>{t('AWS 區域', 'AWS region')}</label>
                <input
                  class="in mono"
                  aria-label={t('AWS 區域', 'AWS region')}
                  list="regions"
                  value={region}
                  spellcheck={false}
                  onInput={(e) => {
                    const v = e.currentTarget.value.trim().toLowerCase()
                    setRegion(v)
                    if (/^[a-z]{2}(-[a-z]+)+-\d+$/.test(v)) set({ host: keyspacesHost(v) })
                  }}
                />
                <datalist id="regions">
                  {REGIONS.map((r) => (
                    <option key={r} value={r} />
                  ))}
                </datalist>
              </>
            )}
            {net && s.kind !== 'dynamodb' && (
              <>
                <label>{t('主機', 'Host')}</label>
                <div class="row">
                  {text('host', 'localhost')}
                  <input
                    class="in"
                    style={{ flex: 'none', width: 78 }}
                    type="number"
                    aria-label={t('連接埠', 'Port')}
                    value={s.port}
                    onInput={(e) => set({ port: Number(e.currentTarget.value) })}
                  />
                </div>
              </>
            )}
            {onAws && (
              <>
                <label>{t('登入方式', 'Sign in with')}</label>
                <select
                  class="sel"
                  style={{ maxWidth: 'none' }}
                  aria-label={t('登入方式', 'Sign in with')}
                  value={aws.auth}
                  onChange={(e) => set({ aws: { ...aws, auth: e.currentTarget.value as 'key' } })}
                >
                  <option value="key">{t('IAM 存取金鑰', 'IAM access key')}</option>
                  <option value="profile">
                    {t('這台電腦的 AWS 設定（設定檔、SSO、環境變數）', 'AWS settings of this computer (profile, SSO, environment)')}
                  </option>
                  {s.kind === 'keyspaces' && (
                    <option value="password">
                      {t('IAM 為 Keyspaces 產生的帳號密碼', 'User name and password made by IAM for Keyspaces')}
                    </option>
                  )}
                </select>
                {aws.auth === 'profile' && (
                  <>
                    <label>{t('設定檔名稱', 'Profile')}</label>
                    <input
                      class="in mono"
                      aria-label={t('設定檔名稱', 'Profile')}
                      placeholder="default"
                      value={aws.profile ?? ''}
                      spellcheck={false}
                      onInput={(e) => {
                        const { profile: _, ...rest } = aws,
                          v = e.currentTarget.value.trim()
                        set({ aws: v ? { ...rest, profile: v } : rest })
                      }}
                    />
                  </>
                )}
              </>
            )}
            {s.kind !== 'sqlite' && !(onAws && aws.auth === 'profile') && (
              <>
                <label>{keyed ? 'Access key ID' : t('使用者', 'User')}</label>
                {text('user')}
                <label>{keyed ? 'Secret access key' : t('密碼', 'Password')}</label>
                <div class="row">
                  {pass('password')}
                  {by && !s.direct && onLoopback(s) && (
                    <Hint
                      text={t(
                        '在 {0} 上，localhost 是另一台資料庫伺服器，所以這裡的密碼只用於從 {0} 連線。',
                        'On {0}, localhost is another server, so this password is only used for connections from {0}.',
                        by
                      )}
                    />
                  )}
                  {!secretsKept.value && (
                    <Hint
                      warn
                      text={t(
                        '這台電腦沒有可用的系統鑰匙圈，密碼不會寫入磁碟，重新啟動後需再輸入一次。',
                        'This computer has no OS key store. Passwords are never written to disk and must be entered again after a restart.'
                      )}
                    />
                  )}
                </div>
              </>
            )}
            {net && (
              <>
                <label>
                  {
                    {
                      database: t('資料庫', 'Database'),
                      service: 'Service',
                      keyspace: 'Keyspace',
                      index: t('資料庫編號', 'Database index'),
                      region: 'Region',
                      bucket: 'Bucket'
                    }[d.databaseLabel ?? 'database']
                  }
                </label>
                {text('database', { postgres: 'postgres', oracle: 'FREEPDB1', redis: '0', dynamodb: 'us-east-1' }[s.kind as string] ?? '')}
              </>
            )}
            {listable(s.kind) && (
              <>
                <label>{t('顯示', 'Show')}</label>
                {names ? (
                  <Picks {...databasePicks(s, names)} onChange={(l) => pick('databases', l)} />
                ) : (
                  <div class="row">
                    <span class="cut" title={s.databases?.join('\n')}>
                      {s.databases?.join(', ') ?? t('所有資料庫', 'All databases')}
                    </span>
                    <Btn kind="line" label={t('選擇資料庫…', 'Choose databases…')} disabled={!!state.busy} onClick={list} />
                  </div>
                )}
              </>
            )}
            {sshable && (
              <>
                <label>{t('SSH 連線', 'SSH')}</label>
                <div class="row">
                  {pickSsh}
                  {ssh.enabled && (
                    <Hint
                      text={t(
                        '主機要填從 SSH 主機看出去的位址，例如 localhost。',
                        'Enter the database host as the SSH host sees it, such as localhost.'
                      )}
                    />
                  )}
                </div>
              </>
            )}
          </div>
        )}
        {page === 'security' && (
          <div class="form">
            {net && (
              <>
                <label>SSL / TLS</label>
                <select
                  class="sel"
                  style={{ maxWidth: 'none' }}
                  value={ssl.mode}
                  onChange={(e) => set({ ssl: { ...ssl, mode: e.currentTarget.value as SslMode } })}
                >
                  {s.kind !== 'keyspaces' && <option value="disable">{t('不使用', 'Off')}</option>}
                  {['postgres', 'mysql', 'mariadb', 'greenplum'].includes(s.kind) && (
                    <option value="prefer">{t('優先使用', 'Prefer')}</option>
                  )}
                  <option value="require">{t('加密，不驗證伺服器', 'Encrypt, do not verify the server')}</option>
                  <option value="verify">{t('加密並驗證憑證', 'Encrypt and verify the certificate')}</option>
                </select>
                {ssl.mode !== 'disable' &&
                  (['ca', 'cert', 'key'] as const).map((k) => (
                    <>
                      <label>
                        {
                          {
                            ca: t('CA 憑證檔', 'CA file'),
                            cert: t('用戶端憑證檔', 'Client certificate'),
                            key: t('用戶端金鑰檔', 'Client key')
                          }[k]
                        }
                      </label>
                      <input
                        class="in mono"
                        placeholder="/path/file.pem"
                        value={ssl[k] ?? ''}
                        onInput={(e) => set({ ssl: { ...ssl, [k]: e.currentTarget.value } })}
                      />
                    </>
                  ))}
              </>
            )}
            {sshable && (
              <>
                <label>{t('SSH 連線', 'SSH')}</label>
                {pickSsh}
                {ssh.enabled && ssh.alias && (
                  <>
                    {picked && (
                      <div class="full note">
                        <b class="mono">
                          {picked.user}@{picked.host}:{picked.port}
                        </b>
                        {picked.jump.length > 0 && (
                          <div>
                            {t('先經過', 'Through')} {picked.jump.join(' → ')}
                          </div>
                        )}
                        <div class="dim">
                          {picked.keys.length
                            ? `${t('私鑰', 'Key')} ${picked.keys.join(', ')}`
                            : t('使用 ~/.ssh 的預設私鑰或 SSH agent', 'Uses the default keys in ~/.ssh, or the SSH agent')}
                        </div>
                      </div>
                    )}
                    <label>{t('私鑰密碼', 'Passphrase')}</label>
                    <div class="row">
                      {pass('sshPassphrase')}
                      <Hint text={t('私鑰有密碼且不在 SSH agent 裡時才要填', 'Only for a key that has one and is not in the SSH agent')} />
                    </div>
                    <label>{t('SSH 密碼', 'SSH password')}</label>
                    <div class="row">
                      {pass('sshPassword')}
                      <Hint text={t('主機要求用密碼登入時才要填', 'Only when the host asks for one')} />
                    </div>
                  </>
                )}
                {ssh.enabled && !ssh.alias && (
                  <>
                    <label>{t('SSH 主機', 'SSH host')}</label>
                    <div class="row">
                      <input
                        class="in"
                        aria-label={t('SSH 主機', 'SSH host')}
                        placeholder="bastion.example.com"
                        spellcheck={false}
                        value={ssh.host}
                        onInput={(e) => set({ ssh: { ...ssh, host: e.currentTarget.value } })}
                      />
                      <input
                        class="in"
                        style={{ flex: 'none', width: 78 }}
                        type="number"
                        aria-label={t('SSH 連接埠', 'SSH port')}
                        value={ssh.port}
                        onInput={(e) => set({ ssh: { ...ssh, port: Number(e.currentTarget.value) } })}
                      />
                      <Hint
                        text={
                          s.kind === 'jdbc'
                            ? t(
                                'JDBC URL 裡的主機要寫從 SSH 主機看出去的位址，並寫明連接埠。',
                                'In the JDBC URL, write the host as the SSH host sees it, with its port.'
                              )
                            : t(
                                '「一般」分頁的資料庫主機，要填從 SSH 主機看出去的位址，例如 localhost。',
                                'On the General page, enter the database host as the SSH host sees it, such as localhost.'
                              )
                        }
                      />
                    </div>
                    <label>{t('SSH 使用者', 'SSH user')}</label>
                    <input
                      class="in"
                      aria-label={t('SSH 使用者', 'SSH user')}
                      spellcheck={false}
                      value={ssh.user}
                      onInput={(e) => set({ ssh: { ...ssh, user: e.currentTarget.value } })}
                    />
                    <label>{t('驗證方式', 'Sign in with')}</label>
                    <select
                      class="sel"
                      style={{ maxWidth: 'none' }}
                      value={ssh.auth}
                      onChange={(e) => set({ ssh: { ...ssh, auth: e.currentTarget.value as 'key' } })}
                    >
                      <option value="key">{t('私鑰', 'Private key')}</option>
                      <option value="agent">SSH agent</option>
                      <option value="password">{t('密碼', 'Password')}</option>
                    </select>
                    {ssh.auth === 'key' && (
                      <>
                        <label>{t('私鑰檔', 'Key file')}</label>
                        <input
                          class="in mono"
                          placeholder="~/.ssh/id_ed25519"
                          value={ssh.keyPath ?? ''}
                          onInput={(e) => set({ ssh: { ...ssh, keyPath: e.currentTarget.value } })}
                        />
                        <label>{t('私鑰密碼', 'Passphrase')}</label>
                        {pass('sshPassphrase')}
                      </>
                    )}
                    {ssh.auth === 'password' && (
                      <>
                        <label>{t('SSH 密碼', 'SSH password')}</label>
                        {pass('sshPassword')}
                      </>
                    )}
                  </>
                )}
                {ssh.enabled && (
                  <>
                    <label />
                    <div class="row">
                      <label class="chk">
                        <input
                          type="checkbox"
                          checked={!!ssh.ignoreHostKey}
                          onChange={(e) => {
                            const { ignoreHostKey: _, ...rest } = ssh
                            set({ ssh: e.currentTarget.checked ? { ...rest, ignoreHostKey: true } : rest })
                          }}
                        />
                        {t('忽略主機金鑰檢查', 'Ignore host key checking')}
                      </label>
                      <Hint
                        warn={!!ssh.ignoreHostKey}
                        text={t(
                          '不核對 SSH 主機（含跳板）的身分，也就分辨不出冒充的主機。適合金鑰常變動的測試機，正式環境請勿使用。',
                          'Does not check who the SSH hosts are, jump hosts included, so an impostor goes unnoticed. For test machines whose key keeps changing, not for production.'
                        )}
                      />
                    </div>
                  </>
                )}
                {there}
              </>
            )}
          </div>
        )}
        {page === 'advanced' && (
          <div class="form">
            <label>{t('唯讀', 'Read-only')}</label>
            <label class="chk">
              <input type="checkbox" checked={!!s.readOnly} onChange={(e) => set({ readOnly: e.currentTarget.checked })} />
              {t('只允許查詢，擋下所有寫入', 'Allow queries only and refuse every write')}
            </label>
            <label>{t('正式環境', 'Needs care')}</label>
            <label class="chk">
              <input type="checkbox" checked={!!s.careful} onChange={(e) => set({ careful: e.currentTarget.checked })} />
              {t('預設手動提交，刪除或清空前要輸入連線名稱', 'Manual commits by default; deleting asks for the name of the connection')}
            </label>
            <label>{t('顏色', 'Colour')}</label>
            <Swatches value={s.color} set={(color) => set({ color })} />
            <label>{t('群組', 'Group')}</label>
            {text('folder')}
            {known.length > 0 && (
              <>
                <label>{t('屬於', 'Belongs to')}</label>
                <Picks
                  label={t('屬於', 'Belongs to')}
                  all={t('所有專案共用', 'All projects')}
                  items={known}
                  value={s.projects?.map((p) => p.key)}
                  onChange={(keys) =>
                    pick(
                      'projects',
                      known.filter((p) => keys.includes(p.key))
                    )
                  }
                />
              </>
            )}
            <label>{t('Session', 'Session')}</label>
            <div class="row">
              <select
                class="sel"
                style={{ maxWidth: 'none', flex: 1 }}
                aria-label={t('Session', 'Session')}
                value={s.session?.shared ? 'all' : ''}
                onChange={(e) => ses({ shared: e.currentTarget.value === 'all' })}
              >
                <option value="">{t('每個主控台各開一個', 'One for each console')}</option>
                <option value="all">{t('全部共用一個', 'One for everything')}</option>
              </select>
              <Hint
                text={t(
                  '共用時，主控台、資料表與總管走同一條連線：暫存表與未提交的交易彼此看得到，但一次只能跑一個查詢，其他的要排隊。匯出、複製與執行檔案仍另開連線；不同的資料庫（如 PostgreSQL）也各需要一條。',
                  'Shared, consoles, tables and the explorer use one connection: they see the same temporary tables and open transaction, but run one query at a time. Exports, copies and files still have connections of their own, and so has each database where one connection cannot see several, as in PostgreSQL.'
                )}
              />
            </div>
            <label>{t('閒置中斷', 'Close when idle')}</label>
            <div class="row">
              <input
                class="in"
                type="number"
                min={0}
                max={1440}
                style={{ width: 80, flex: 'none' }}
                aria-label={t('閒置中斷', 'Close when idle')}
                value={s.session?.idle ?? 10}
                onInput={(e) => ses({ idle: Math.max(0, Math.min(1440, Math.floor(Number(e.currentTarget.value) || 0))) })}
              />
              <span class="dim">{t('分鐘；0 表示不中斷', 'minutes; 0 for never')}</span>
            </div>
            {ping(s.kind) && (
              <>
                <label>{t('保持連線', 'Keep alive')}</label>
                <div class="row">
                  <input
                    class="in"
                    type="number"
                    min={0}
                    max={3600}
                    style={{ width: 80, flex: 'none' }}
                    aria-label={t('保持連線', 'Keep alive')}
                    value={s.session?.alive ?? 0}
                    onChange={(e) => {
                      const v = Math.floor(Number(e.currentTarget.value) || 0)
                      ses({ alive: v > 0 ? Math.max(15, Math.min(3600, v)) : undefined })
                    }}
                  />
                  <span class="dim">{t('秒問一次；0 表示不問', 'seconds between questions; 0 for none')}</span>
                </div>
              </>
            )}
            {DIALECTS[s.kind].sql && (
              <>
                <label>{t('連上後先執行', 'Run first')}</label>
                <textarea
                  class="in mono"
                  rows={2}
                  aria-label={t('連上後先執行', 'Run first')}
                  placeholder="SET …"
                  value={s.session?.startup ?? ''}
                  onInput={(e) => ses({ startup: e.currentTarget.value })}
                />
              </>
            )}
            <label>{t('驅動程式選項', 'Driver options')}</label>
            <textarea
              class="in"
              rows={5}
              placeholder={HINTS[s.kind] ?? 'name=value'}
              value={opts}
              onInput={(e) => setOpts(e.currentTarget.value)}
            />
          </div>
        )}
      </div>
      <footer>
        <span class={`sp ${state.error ? 'bad-t' : state.ok ? 'good-t' : 'dim'}`}>
          {state.busy ? (
            <span class="chk">
              <Spin />
              {state.busy}
            </span>
          ) : state.error ? (
            <span style={{ whiteSpace: 'pre-wrap' }}>{state.error}</span>
          ) : (
            state.ok
          )}
          {state.code === 'SSH_HOST_KEY' && (
            <Btn
              label={t('忘記舊的主機金鑰', 'Forget the old key')}
              onClick={async () => {
                await call('ds.forgetHost', { host: /\S+:\d+/.exec(state.error ?? '')?.[0] ?? `${ssh.host}:${ssh.port || 22}` }).catch(
                  failed
                )
                setState({})
              }}
            />
          )}
        </span>
        <Btn kind="line" label={t('測試連線', 'Test')} disabled={!!state.busy || missing.length > 0} onClick={test} />
        <Btn kind="line" label={t('取消', 'Cancel')} onClick={close} />
        <Btn kind="line" label={t('套用', 'Apply')} disabled={!!state.busy || !(dirty || isNew)} onClick={() => commit(true)} />
        <Btn kind="go" label={t('儲存', 'Save')} disabled={!!state.busy} onClick={() => commit(false)} />
      </footer>
    </section>
  )
}
const autoName = (s: DataSource) =>
  (s.kind === 'sqlite'
    ? s.file?.split(/[\\/]/).pop()
    : s.kind === 'jdbc'
      ? JDBC_PRESETS.find((p) => p.id === s.jdbc?.preset)?.label
      : [s.database, s.host && s.host !== 'localhost' ? s.host : ''].filter(Boolean).join('@')) || DIALECTS[s.kind].label

type Listed = { name: string; current: boolean }[]
export const listable = (k: DbKind) => k !== 'sqlite' && k !== 'dynamodb'
/** What the server has, its own databases last, and any chosen before that it does not show now. */
function databasePicks(s: DataSource, all: Listed) {
  const own = (n: string) => !DIALECTS[s.kind].catalogs && !!DIALECTS[s.kind].systemSchemas?.test(n),
    gone = (s.databases ?? []).filter((n) => !all.some((x) => x.name === n))
  return {
    label: t('顯示的資料庫', 'Databases to show'),
    all: t('所有資料庫', 'All databases'),
    items: [
      ...[...all]
        .sort((a, b) => Number(own(a.name)) - Number(own(b.name)))
        .map((x) => ({ key: x.name, name: x.name, ...(x.current ? { fixed: true, note: t('預設', 'default') } : {}) })),
      ...gone.map((n) => ({ key: n, name: n, note: t('找不到', 'not found') }))
    ],
    value: s.databases
  }
}
/** Resolves to true when the choice was saved. */
export function databasesDialog(s: DataSource): Promise<boolean | undefined> {
  return openDialog<boolean>((close) => <Databases source={s} close={close} />)
}
function Databases({ source, close }: { source: DataSource; close: (saved?: boolean) => void }) {
  const [all, setAll] = useState<Listed>(),
    [databases, set] = useState(source.databases),
    [error, setError] = useState('')
  useEffect(() => {
    call('ds.databases', { source }).then(setAll, (e) => setError(e.message))
  }, [])
  const save = () =>
    call('ds.assign', { id: source.id, databases: databases ?? [] }).then(
      () => close(true),
      (e) => setError(e.message)
    )
  return (
    <Dlg
      title={`${t('選擇資料庫', 'Choose databases')} · ${source.name}`}
      width={480}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => close()} />
          <Btn kind="go" label={t('儲存', 'Save')} disabled={!all} onClick={save} />
        </>
      }
    >
      {error && <div class="note bad-t">{error}</div>}
      {all ? (
        <Picks {...databasePicks({ ...source, databases } as DataSource, all)} onChange={(l) => set(l.length ? l : undefined)} />
      ) : (
        !error && <Spin />
      )}
    </Dlg>
  )
}
/** The explorer lists only what belongs here; this is where the rest can be fetched from. */
export function othersDialog(): Promise<unknown> {
  return openDialog((close) => <Others close={() => close()} />)
}
function Others({ close }: { close: () => void }) {
  const at = useCell(project),
    list = useCell(allSources).filter((s) => !here(s))
  return (
    <Dlg
      title={t('加入其他專案的連線', 'Add from another project')}
      width={560}
      footer={<Btn kind="line" label={t('關閉', 'Close')} onClick={close} />}
    >
      {!list.length ? (
        <p>{t('其他專案沒有別的連線了。', 'The other projects have no more connections.')}</p>
      ) : (
        <div class="list">
          {!at && (
            <p class="dim">
              {t(
                'Orca 沒有說明這個工作區屬於哪個專案，所以只能把連線改為所有專案共用。',
                'Orca does not tell which project this workspace belongs to, so a connection can only be shared with all projects.'
              )}
            </p>
          )}
          <table class="t">
            <tbody>
              {list.map((s) => (
                <tr key={s.id}>
                  <td>{DIALECTS[s.kind].label}</td>
                  <td>
                    {s.name}
                    <div class="dim">{s.projects!.map((p) => p.name).join(', ')}</div>
                  </td>
                  <td>
                    <Btn
                      kind="line"
                      label={at ? t('加入', 'Add') : t('改為共用', 'Share')}
                      onClick={() => call('ds.assign', { id: s.id, projects: at ? [...s.projects!, at] : [] }).catch(failed)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Dlg>
  )
}
