import { useEffect, useRef, useState } from 'preact/hooks'
import type { OddFile } from '../shared/types.ts'
import { call } from './api.ts'
import { said, t } from './i18n.ts'
import { Btn, Dlg, Spin, confirmBox, openDialog } from './kit.tsx'
import { allSources, failed, folder, project, twins, useCell } from './store.ts'

/** Where the connections are kept: in Orca, or also in a folder that goes along to other computers. */
export function folderDialog(): Promise<unknown> {
  return openDialog((close) => <Place close={() => close()} />)
}
type Look = Awaited<ReturnType<import('../worker/service.ts').Methods['folder.look']>>
function Place({ close }: { close: () => void }) {
  const now = useCell(folder),
    [dir, setDir] = useState(''),
    [look, setLook] = useState<Look & { error?: string }>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    asked = useRef(0)
  useEffect(() => {
    const n = ++asked.current
    setError('')
    if (!dir.trim()) return setLook(undefined)
    const timer = setTimeout(
      () =>
        call('folder.look', { dir }).then(
          (r) => n === asked.current && setLook(r),
          (e) => n === asked.current && setLook({ folders: [], error: e.message })
        ),
      150
    )
    return () => clearTimeout(timer)
  }, [dir])
  const set = async (to: string | null) => {
    setBusy(true)
    try {
      await call('folder.set', { dir: to })
      close()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dlg
      title={t('連線存放位置', 'Where connections are kept')}
      width={560}
      footer={
        <>
          {now && (
            <Btn
              kind="line"
              label={t('改回只存在 Orca', 'Keep in Orca only')}
              title={t('資料夾裡的檔案會留著，其他電腦照常使用', 'The files in the folder stay, for the other computers')}
              disabled={busy}
              onClick={() => void set(null)}
            />
          )}
          <span class="sp" />
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={close} />
          <Btn
            kind="go"
            label={t('使用這個資料夾', 'Use this folder')}
            disabled={busy || !look?.dir || look.dir === now?.dir}
            onClick={() => void set(dir)}
          />
        </>
      }
    >
      <p>
        {now
          ? t('目前存在 {0}', 'Now kept in {0}', now.dir)
          : t('目前只存在這台電腦的 Orca 裡。', 'Now kept only in Orca on this computer.')}
      </p>
      <p class="dim">
        {t(
          '選一個會同步的資料夾，其他電腦選同一個資料夾就有相同的連線。',
          'Pick a folder that is synced. Other computers that pick the same one have the same connections.'
        )}
      </p>
      <div class="form">
        <label>{t('資料夾', 'Folder')}</label>
        <input
          class="in"
          list="folders"
          spellcheck={false}
          aria-label={t('資料夾', 'Folder')}
          placeholder="~/Sync"
          value={dir}
          onInput={(e) => setDir(e.currentTarget.value)}
        />
        <datalist id="folders">
          {look?.folders.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      </div>
      {look && (
        <div class={`note ${look.error ? 'bad-t' : ''}`} role="status">
          {look.error ??
            (!look.dir
              ? t('沒有這個資料夾。', 'There is no such folder.')
              : look.has
                ? t('{0} 已有 {1} 個連線', '{0} has {1} connection(s)', look.dir, look.has) +
                  (look.adds ? t('，這台電腦的 {0} 個會加進去', '; {0} of this computer will be added', look.adds) : '') +
                  t('。', '.')
                : t('會存到 {0}，放進這台電腦的 {1} 個連線。', 'They go to {0}: {1} connection(s) of this computer.', look.dir, look.adds))}
        </div>
      )}
      {error && <div class="note bad-t">{error}</div>}
      <p class="dim">
        {t(
          '主機、帳號、先執行的 SQL 與專案的 Git 遠端位址會以明文存放，請選只有自己能存取的資料夾。密碼和查詢歷史不會存進去，每台電腦要各輸入一次密碼。',
          'Hosts, user names, startup SQL and the Git remotes of projects are kept as plain text, so pick a folder only you can use. Passwords and the query history do not go there: enter each password once on every computer.'
        )}
      </p>
    </Dlg>
  )
}

const FIELDS: Record<string, () => string> = {
  name: () => t('名稱', 'Name'),
  host: () => t('主機', 'Host'),
  port: () => t('連接埠', 'Port'),
  user: () => t('使用者', 'User'),
  database: () => t('資料庫', 'Database'),
  databases: () => t('顯示的資料庫', 'Databases listed'),
  file: () => t('檔案', 'File'),
  folder: () => t('群組', 'Group'),
  folderColor: () => t('群組顏色', 'Group color'),
  direct: () => t('一律從這台電腦連線', 'Always from this computer'),
  color: () => t('顏色', 'Color'),
  projects: () => t('專案', 'Projects'),
  readOnly: () => t('唯讀', 'Read-only'),
  careful: () => t('正式環境', 'Needs care')
}
const plain = (json: string): string => (json ? [JSON.parse(json) as unknown].flat().map(String).join(', ') : '') || '—'
/** Files a sync program left beside a connection, and those that cannot be read. */
function oddDialog(): Promise<unknown> {
  return openDialog((close) => <Odd close={() => close()} />)
}
function Odd({ close }: { close: () => void }) {
  const at = useCell(folder),
    all = useCell(allSources),
    [list, setList] = useState<OddFile[]>(),
    [busy, setBusy] = useState(false)
  const load = () => call('folder.odd').then(setList, failed)
  // Any change of the list of connections may be one of these files.
  useEffect(() => void load(), [at, all])
  const settle = async (o: OddFile, use: boolean) => {
    if (
      !use &&
      !o.differs &&
      !(await confirmBox({
        title: t('移除 {0}？', 'Remove {0}?', o.name),
        text: t('這是它唯一的一份設定。', 'This is the only copy of its settings.'),
        ok: t('移除', 'Remove'),
        danger: true
      }))
    )
      return
    setBusy(true)
    await call('folder.settle', { file: o.file, use }).catch(failed)
    await load()
    setBusy(false)
  }
  return (
    <Dlg
      title={t('需要處理的連線檔', 'Connection files that need a look')}
      width={640}
      footer={<Btn kind="line" label={t('關閉', 'Close')} onClick={close} />}
    >
      <p class="dim">{at?.dir}</p>
      {!list ? (
        <Spin />
      ) : !list.length ? (
        <p>{t('都處理好了。', 'All done.')}</p>
      ) : (
        list.map((o) => (
          <section key={o.file} class="odd">
            <b>{o.name ?? o.file}</b>
            {o.name && <div class="dim">{o.file}</div>}
            {o.reason ? (
              <div class="note bad-t">
                {t(
                  '讀不到這個檔案的內容，連線維持上次的設定：{0}',
                  'This file cannot be read, so its connection stays as it was: {0}',
                  said(o.reason)
                )}
              </div>
            ) : (
              <>
                {o.differs ? (
                  <table class="t">
                    <thead>
                      <tr>
                        <th />
                        <th>{t('目前', 'Now')}</th>
                        <th>{t('另一份', 'The copy')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {o.differs.map(([k, a, b]) => (
                        <tr key={k}>
                          <td>{FIELDS[k]?.() ?? k}</td>
                          <td>{plain(a)}</td>
                          <td>{plain(b)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p>
                    {t('這個連線已經不在清單裡，但留有一份設定。', 'This connection is no longer in the list, but a copy of it is left.')}
                  </p>
                )}
                <div class="bar">
                  <span class="sp" />
                  <Btn
                    kind="line"
                    label={o.differs ? t('保留目前的', 'Keep the current one') : t('移除…', 'Remove…')}
                    disabled={busy}
                    onClick={() => void settle(o, false)}
                  />
                  <Btn
                    kind="line"
                    label={o.differs ? t('改用另一份', 'Use the copy') : t('加回清單', 'Put it back')}
                    disabled={busy}
                    onClick={() => void settle(o, true)}
                  />
                </div>
              </>
            )}
          </section>
        ))
      )}
    </Dlg>
  )
}

/** What the folder needs from the person, above the tree. */
export function FolderNotes() {
  const at = useCell(folder),
    here = useCell(project),
    same = useCell(twins),
    count = useCell(allSources).filter((s) => s.projects?.some((p) => same.some((x) => x.key === p.key))).length,
    name = same[0]?.name,
    answer = async (yes: boolean) => {
      try {
        for (const { key } of same) await call('project.same', { key, at: here!.key, yes })
      } catch (e) {
        failed(e)
      }
    }
  if (!at) return null
  return (
    <>
      {at.trouble ? (
        <div class="note bad-t ask" role="status">
          <span>
            {at.trouble}
            {'\n'}
            {t('先用上次的連線，暫時不能修改。', 'The connections are those it had last, and cannot be changed for now.')}
          </span>
          <Btn kind="line" label={t('存放位置…', 'Where to keep them…')} onClick={() => folderDialog()} />
        </div>
      ) : (
        at.odd > 0 && (
          <div class="note ask" role="status">
            <span>{t('有 {0} 個連線檔需要處理', '{0} connection file(s) need a look', at.odd)}</span>
            <Btn kind="line" label={t('檢視…', 'Show…')} onClick={() => oddDialog()} />
          </div>
        )
      )}
      {here && count > 0 && (
        <div class="note ask" role="status">
          <span>
            {t(
              '另一台電腦的專案「{0}」有 {1} 個連線。它和這裡的「{2}」是同一個專案嗎？',
              'The project “{0}” of another computer has {1} connection(s). Is it the same as “{2}” here?',
              name,
              count,
              here.name
            )}
          </span>
          <Btn kind="line" label={t('是', 'Yes')} onClick={() => void answer(true)} />
          <Btn kind="line" label={t('不是', 'No')} onClick={() => void answer(false)} />
        </div>
      )}
    </>
  )
}
