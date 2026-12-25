import { useEffect, useState } from 'preact/hooks'
import type { Secrets } from '../shared/types.ts'
import { NOWHERE, ORCA, idAt } from '../shared/places.ts'
import { ApiError, call } from './api.ts'
import { said, t } from './i18n.ts'
import { Btn, Dlg, Icon, openDialog } from './kit.tsx'
import { loseTx } from './groups.tsx'
import { allSources, connected, exit, failed, sourceOf, useCell } from './store.ts'

/** Chooses the way to the machine of the workspace in view. */
function routeDialog(): Promise<unknown> {
  return openDialog((close) => <Route close={() => close()} />)
}
type Hosts = Awaited<ReturnType<import('../worker/service.ts').Methods['ssh.hosts']>>
function Route({ close }: { close: () => void }) {
  const [{ place, by, machine, address, other }] = useState(exit.value),
    [hosts, setHosts] = useState<Hosts>(),
    /** null leaves it to the plugin. */
    [pick, setPick] = useState(by === null ? (!other && address) || null : machine ? null : by),
    [secrets, setSecrets] = useState<Secrets>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<ApiError>(),
    /** One the config does not have. */
    lone = address ?? (by && by !== ORCA && !machine && !hosts?.some((h) => h.alias === by) ? by : undefined)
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
    // It is left to the plugin already.
    if (pick === null && machine) return close()
    try {
      await call('route.set', { place, alias: pick, secrets, force })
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
            disabled={busy || (pick === null && by === null)}
            onClick={() =>
              void run(async () => {
                if (pick) await call('route.test', { place, alias: pick, secrets })
                await set()
              })
            }
          />
        </>
      }
    >
      <p>
        {t(
          '這個工作區在另一台主機。從這裡開啟的連線會先到那台主機，再連到資料庫，所以 localhost 指的是那台主機。',
          'This workspace is on another machine. Connections opened here go to that machine and from there to the database, so localhost means that machine.'
        )}
      </p>
      <div class="form">
        <label>{t('主機', 'Machine')}</label>
        <select
          class="sel"
          style={{ maxWidth: 'none' }}
          aria-label={t('主機', 'Machine')}
          value={pick === null ? '' : `a:${pick}`}
          onChange={(e) => {
            setPick(e.currentTarget.value ? e.currentTarget.value.slice(2) : null)
            setSecrets({})
            setError(undefined)
          }}
        >
          <option value="" disabled={by === null}>
            {by === null
              ? t('選擇這個工作區所在的主機', 'Pick the machine this workspace is on')
              : t('自動：Orca 顯示的那台主機', 'Automatic: the machine Orca shows')}
          </option>
          {lone && <option value={`a:${lone}`}>{address ? `${machine} · ${address}` : lone}</option>}
          <optgroup label="~/.ssh/config">
            {hosts?.map((h) => (
              <option key={h.alias} value={`a:${h.alias}`} disabled={!!h.unsupported}>
                {h.alias} · {h.user}@{h.host}
                {h.port === 22 ? '' : `:${h.port}`}
                {h.unsupported ? ` · ${t('不支援', 'not supported:')} ${h.unsupported}` : ''}
              </option>
            ))}
          </optgroup>
          <option value={`a:${ORCA}`}>{t('Orca 的終端機（較慢，不需要 SSH）', 'A terminal of Orca (slower, needs no SSH)')}</option>
          <option value="a:">{t('不經過那台主機，從這台電腦連線', 'Not that machine: connect from this computer')}</option>
        </select>
        {pick && pick !== ORCA && (
          <>
            {secret('sshPassphrase', t('私鑰密碼', 'Key passphrase'))}
            {secret('sshPassword', t('SSH 密碼', 'SSH password'))}
          </>
        )}
      </div>
      {hosts?.length === 0 && !lone && (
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
  const { place, by, machine, finding } = useCell(exit)
  if (!place || place === NOWHERE || finding) return null
  const name = by === ORCA ? 'Orca' : by
  return (
    <button
      type="button"
      class="exit"
      title={`${by === ORCA ? `${t('Orca 終端機', 'Orca terminal')} · ` : machine && by && machine !== by ? `SSH ${by} · ` : ''}${t('變更從哪台主機連線', 'Change where connections go out from')}`}
      onClick={() => routeDialog()}
    >
      <Icon n="plug" />
      <span>
        {by === null
          ? t('選擇主機…', 'Pick a machine…')
          : by
            ? t(`經由 ${machine ?? name}`, `Via ${machine ?? name}`)
            : t('從這台電腦連線', 'From this computer')}
      </span>
    </button>
  )
}
export function RouteNote() {
  const { place, by, machine, finding, why } = useCell(exit)
  if (!place || place === NOWHERE || by !== null) return null
  if (finding)
    return (
      <div class="note" role="status">
        {t('正在找這個工作區所在的主機…', 'Finding the machine this workspace is on…')}
      </div>
    )
  return (
    <div class="note ask" role="status">
      <span>
        {machine
          ? t(
              `這個工作區在 ${machine}，但找不到可以連過去的 SSH 主機。`,
              `This workspace is on ${machine}, but no SSH host was found that leads there.`
            )
          : t('這個工作區在另一台主機，但 Orca 沒有說是哪一台。', 'This workspace is on another machine, but Orca does not say which one.')}
        {why?.map((x) => (
          <div key={x} class="dim">
            {said(x)}
          </div>
        ))}
      </span>
      <Btn kind="line" label={t('選擇主機…', 'Pick a machine…')} onClick={() => routeDialog()} />
    </div>
  )
}
