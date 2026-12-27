import { useEffect, useState } from 'preact/hooks'
import { DIALECTS } from '../shared/dialects.ts'
import { baseId } from '../shared/places.ts'
import type { DataSource } from '../shared/types.ts'
import { call, copyText } from './api.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, type MenuItem, openDialog } from './kit.tsx'
import { agents, allSources, failed, here, refreshSources, toast, useCell } from './store.ts'

export const toAgents = (s: DataSource): boolean => agents.value.includes(baseId(s.id))
const set = async (l: DataSource[], on: boolean) => {
  await call('agents.set', { ids: l.map((s) => s.id), on })
  await refreshSources()
}
/** Opening one goes by the dialog, which says what it means; closing it needs no word. */
export const agentItem = (s: DataSource): MenuItem =>
  toAgents(s)
    ? { label: t('不再讓 agent 查詢', 'Close to agents'), icon: 'bot', run: () => set([s], false) }
    : { label: t('讓 agent 查詢…', 'Let agents query…'), icon: 'bot', run: () => agentsDialog(s) }

export function agentsDialog(picked?: DataSource): Promise<unknown> {
  return openDialog((close) => <Agents picked={picked} close={() => close()} />)
}
function Agents({ picked, close }: { picked: DataSource | undefined; close: () => void }) {
  const all = [...useCell(allSources)].sort((a, b) => Number(here(b)) - Number(here(a))),
    [on, setOn] = useState(() => new Set([...agents.value, ...(picked ? [baseId(picked.id)] : [])])),
    [at, setAt] = useState<{ bridge: string; ready: boolean }>()
  useEffect(() => {
    call('agents.get').then(setAt, failed)
  }, [])
  const save = async () => {
    try {
      const off = all.filter((s) => toAgents(s) && !on.has(baseId(s.id))),
        more = all.filter((s) => !toAgents(s) && on.has(baseId(s.id)))
      if (off.length) await set(off, false)
      if (more.length) await set(more, true)
      close()
    } catch (e) {
      failed(e)
    }
  }
  const setup = at && JSON.stringify({ mcpServers: { 'database-tools': { command: 'node', args: [at.bridge] } } }, null, 2)
  return (
    <Dlg
      title={t('讓 agent 查詢', 'Let agents query')}
      width={560}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={close} />
          <Btn kind="go" label={t('儲存', 'Save')} onClick={save} />
        </>
      }
    >
      <p>
        {t(
          '這台電腦上的 agent 可以看勾選的連線有哪些資料表，並執行只會讀取的查詢；會寫入的一律拒絕。讀到的資料會進入 agent 的對話，也就會送到它使用的模型。',
          'Agents on this computer can see the tables of the ticked connections and run queries that only read; anything that writes is refused. What they read becomes part of their conversation, and so goes to the model they use.'
        )}
      </p>
      {all.length ? (
        <div class="picks col1" role="group" aria-label={t('連線', 'Connections')}>
          {all.map((s) => (
            <label class="chk" key={s.id}>
              <input
                type="checkbox"
                checked={on.has(baseId(s.id))}
                onChange={() =>
                  setOn((o) => {
                    const n = new Set(o)
                    if (!n.delete(baseId(s.id))) n.add(baseId(s.id))
                    return n
                  })
                }
              />
              {s.name}
              <span class="dim">
                {[DIALECTS[s.kind].label, s.folder, s.projects ? s.projects.map((p) => p.name).join(', ') : t('所有專案', 'all projects')]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </label>
          ))}
        </div>
      ) : (
        <p class="dim">{t('還沒有資料來源', 'No data sources yet')}</p>
      )}
      <p class="dim">
        {t(
          '在某個專案裡工作的 agent 只看得到那個專案和所有專案共用的連線。查詢裡呼叫的函式可能會寫入，所以重要的資料庫請用只能讀取的帳號連線。agent 執行過的查詢會列在查詢歷史。',
          'An agent that works in a project sees the connections of that project and those for all projects. A function called by a query may still write, so use an account that can only read for important databases. The queries of agents are listed in the query history.'
        )}
      </p>
      {at && !at.ready && (
        <div class="note bad-t">
          {t('目前無法服務 agent，請重新啟動外掛後再試。', 'Agents cannot be served at the moment; restart the plugin and try again.')}
        </div>
      )}
      <p class="dim">
        {t(
          '從 Orca 啟動的 agent 會自動帶有這個 MCP server（設定 → MCP servers → database-tools）。其他程式請加入這段設定：',
          'Agents started by Orca have this MCP server by themselves (Settings → MCP servers → database-tools). For other programs, add this:'
        )}
      </p>
      {setup && (
        <div class="setup">
          <pre class="code">{setup}</pre>
          <Btn
            icon="copy"
            title={t('複製設定', 'Copy the setup')}
            onClick={() => {
              if (copyText(setup)) toast(t('已複製', 'Copied'))
            }}
          />
        </div>
      )}
    </Dlg>
  )
}
