import { useEffect, useState } from 'preact/hooks'
import type { Secrets } from '../shared/types.ts'
import { NOWHERE, idAt } from '../shared/places.ts'
import { ApiError, call } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, Icon, openDialog } from './kit.tsx'
import { loseTx } from './groups.tsx'
import { allSources, connected, exit, failed, sourceOf, useCell } from './store.ts'

/** Chooses the way to the machine of the workspace in view. */
function routeDialog(): Promise<unknown> {
  return openDialog((close) => <Route close={() => close()} />)
}
type Hosts = Awaited<ReturnType<import('../worker/service.ts').Methods['ssh.hosts']>>
function Route({ close }: { close: () => void }) {
  const [{ place, by }] = useState(exit.value),
    [hosts, setHosts] = useState<Hosts>(),
    [pick, setPick] = useState(by === null ? undefined : by),
    [secrets, setSecrets] = useState<Secrets>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<ApiError>()
  useEffect(() => void call('ssh.hosts').then(setHosts, failed), [])
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try {
      await f()
    } catch (e) {
      setError(e as ApiError)
    }
    setBusy(false)
  }
  const set = async (force = false): Promise<void> => {
    try {
      await call('route.set', { place, alias: pick!, secrets, force })
      close()
    } catch (e) {
      if ((e as ApiError).code !== 'IN_TX') throw e
      if (await loseTx(allSources.value.map((s) => sourceOf(idAt(s.id, place))!).filter((s) => connected.value.includes(s.id))))
        return set(true)
    }
  }
  const secret = (k: keyof Secrets, label: string) => (
    <>
      <label>{label}</label>
      <input
        class="in"
        type="password"
        autocomplete="off"
        aria-label={label}
        value={secrets[k] ?? ''}
        placeholder={t('需要時才填', 'Only if it is needed')}
        onInput={(e) => setSecrets({ ...secrets, [k]: e.currentTarget.value })}
      />
    </>
  )
  return (
    <Dlg
      title={t('從哪台主機連線', 'Where connections go out from')}
      width={520}
      footer={
        <>
          {error?.code === 'SSH_HOST_KEY' ? (
            <Btn
              kind="line"
              label={t('忘記舊金鑰', 'Forget the old key')}
              disabled={busy}
              onClick={() => void run(() => call('ds.forgetHost', { host: /\S+:\d+/.exec(error.message)![0] }))}
            />
          ) : (
            error && <Btn kind="line" label={t('仍要使用', 'Use it anyway')} disabled={busy} onClick={() => void run(set)} />
          )}
          <span class="sp" />
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={close} />
          <Btn
            kind="go"
            label={busy ? t('連線中…', 'Connecting…') : t('確定', 'OK')}
            disabled={busy || pick === undefined}
            onClick={() =>
              void run(async () => {
                if (pick) await call('route.test', { alias: pick, secrets })
                await set()
              })
            }
          />
        </>
      }
    >
      <p>
        {t(
          '這個工作區在另一台主機。從這裡開啟的連線會先經由 SSH 到那台主機，再連到資料庫，所以 localhost 指的是那台主機。',
          'This workspace is on another machine. Connections opened here go over SSH to that machine and from there to the database, so localhost means that machine.'
        )}
      </p>
      <div class="form">
        <label>{t('主機', 'Machine')}</label>
        <select
          class="sel"
          style={{ maxWidth: 'none' }}
          aria-label={t('主機', 'Machine')}
          value={pick === undefined ? '' : `a:${pick}`}
          onChange={(e) => {
            setPick(e.currentTarget.value.slice(2))
            setSecrets({})
            setError(undefined)
          }}
        >
          {pick === undefined && (
            <option value="" disabled>
              {t('選擇這個工作區所在的主機', 'Pick the machine this workspace is on')}
            </option>
          )}
          <optgroup label="~/.ssh/config">
            {pick && !hosts?.some((h) => h.alias === pick) && <option value={`a:${pick}`}>{pick}</option>}
            {hosts?.map((h) => (
              <option key={h.alias} value={`a:${h.alias}`} disabled={!!h.unsupported}>
                {h.alias} · {h.user}@{h.host}
                {h.port === 22 ? '' : `:${h.port}`}
                {h.unsupported ? ` · ${t('不支援', 'not supported:')} ${h.unsupported}` : ''}
              </option>
            ))}
          </optgroup>
          <option value="a:">{t('不經過那台主機，從這台電腦連線', 'Not that machine: connect from this computer')}</option>
        </select>
        {pick && (
          <>
            {secret('sshPassphrase', t('私鑰密碼', 'Key passphrase'))}
            {secret('sshPassword', t('SSH 密碼', 'SSH password'))}
          </>
        )}
      </div>
      {hosts?.length === 0 && (
        <p class="dim">
          {t('~/.ssh/config 裡還沒有主機，請先把那台主機加進去。', '~/.ssh/config has no hosts yet; add that machine there first.')}
        </p>
      )}
      {error && <div class="note bad-t">{error.message}</div>}
      <p class="dim">
        {t(
          '密碼和這項設定只留在這台電腦。流量會經過那台主機，正式環境請把連線的 SSL 設成「加密並驗證憑證」。',
          'Passwords and this choice stay on this computer. The traffic passes through that machine: for production, set SSL of the connection to “Encrypt and verify the certificate”.'
        )}
      </p>
    </Dlg>
  )
}
/** Says where connections go out from while that is another machine, and changes it. */
export function Exit() {
  const { place, by } = useCell(exit)
  if (!place || place === NOWHERE) return null
  return (
    <button
      type="button"
      class="exit"
      title={t('變更從哪台主機連線', 'Change where connections go out from')}
      onClick={() => routeDialog()}
    >
      <Icon n="plug" />
      <span>
        {by === null ? t('選擇主機…', 'Pick a machine…') : by ? t(`經由 ${by}`, `Via ${by}`) : t('從這台電腦連線', 'From this computer')}
      </span>
    </button>
  )
}
export function RouteNote() {
  const { place, by } = useCell(exit)
  if (!place || place === NOWHERE || by !== null) return null
  return (
    <div class="note ask" role="status">
      <span>
        {t(
          '這個工作區在另一台主機。選好它是哪一台，連線才會從那裡發出。',
          'This workspace is on another machine. Say which one it is, so connections can go out from there.'
        )}
      </span>
      <Btn kind="line" label={t('選擇主機…', 'Pick a machine…')} onClick={() => routeDialog()} />
    </div>
  )
}
