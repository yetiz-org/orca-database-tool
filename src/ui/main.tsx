import './app.css'
import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { Accounts } from './admin.tsx'
import { Console } from './console.tsx'
import { Data } from './data.tsx'
import { Diagram } from './diagram.tsx'
import { Explorer } from './explorer.tsx'
import { loadOutput } from './formats.tsx'
import { t } from './i18n.ts'
import { call } from './api.ts'
import { Btn, Dialogs, Icon, Menu, Spin, Toasts, confirmBox, drag, openMenu } from './kit.tsx'
import {
  type Tab,
  badFile,
  boot,
  closeTab,
  dirty,
  doc,
  failed,
  inView,
  mode,
  narrow,
  openConsole,
  resolveDs,
  openHere,
  setDoc,
  sources,
  sqlFile,
  stuck,
  useCell,
  useKept,
  view
} from './store.ts'
import { Ddl } from './structure.tsx'
import { Compare, History, Search } from './tools.tsx'

const ICON: Record<Tab['kind'], string> = {
  console: 'term',
  data: 'table',
  ddl: 'braces',
  diagram: 'graph',
  compare: 'diff',
  search: 'search',
  history: 'clock',
  accounts: 'key'
}
function View({ tab }: { tab: Tab }) {
  const kept = useKept(tab.id)
  if (!kept)
    return (
      <div class="empty">
        <Spin />
      </div>
    )
  switch (tab.kind) {
    case 'console':
      return <Console tab={tab} kept={kept} />
    case 'data':
      return <Data tab={tab} kept={kept} />
    case 'ddl':
      return <Ddl tab={tab} />
    case 'diagram':
      return <Diagram tab={tab} />
    case 'compare':
      return <Compare />
    case 'search':
      return <Search tab={tab} />
    case 'history':
      return <History />
    case 'accounts':
      return <Accounts tab={tab} />
  }
}
async function close(tabs: Tab[]): Promise<void> {
  const bad = tabs.filter((x) => dirty.has(x.id))
  if (
    bad.length &&
    !(await confirmBox({
      title: t('關閉分頁？', 'Close tab?'),
      text: bad.map((x) => `${x.title}${t('：', ': ')}${dirty.get(x.id)}`).join('\n') + t('。關閉後會捨棄。', '. Closing discards it.'),
      ok: t('捨棄並關閉', 'Discard and close'),
      danger: true
    }))
  )
    return
  for (const x of tabs) closeTab(x.id)
}
function Tabs() {
  const d = useCell(doc),
    small = useCell(narrow)
  useCell(sources)
  // A tab is drawn once it was opened, and then kept, so its query and edits survive a switch.
  const [seen, setSeen] = useState(new Set<string>())
  useEffect(() => {
    if (d.active && !seen.has(d.active)) setSeen(new Set([...seen, d.active]))
  }, [d.active])
  const tabs = d.tabs.filter(inView)
  // Beside the views and not instead of them: those of another project stay as they are.
  const empty = !tabs.length && (
    <div class="empty">
      <Icon n="term" />
      <h3>{t('選一張資料表，或開啟主控台', 'Pick a table or open a console')}</h3>
      <p>{t('在左側雙擊資料表可以瀏覽與編輯資料。', 'Double-click a table on the left to browse and edit its data.')}</p>
      {sources.value.length > 0 && (
        <Btn
          kind="go"
          icon="term"
          label={t('新增主控台', 'New console')}
          onClick={() => openConsole(sources.value.length === 1 ? sources.value[0] : undefined)}
        />
      )}
    </div>
  )
  return (
    <>
      {empty}
      {!sqlFile.value && tabs.length > 0 && (
        <div class="tabs" role="tablist">
          {!small && mode === 'workbench' && (
            <Btn
              icon="wide"
              title={d.bare ? t('顯示總管', 'Show the explorer') : t('隱藏總管', 'Hide the explorer')}
              onClick={() => setDoc(({ bare, ...o }) => (bare ? o : { ...o, bare: true }))}
            />
          )}
          {tabs.map((x) => {
            const color = 'ds' in x ? resolveDs(x as { ds?: string })?.color : undefined
            return (
              <div
                key={x.id}
                role="tab"
                tabIndex={0}
                aria-selected={x.id === d.active}
                class={`tab ${x.id === d.active ? 'on' : ''}`}
                style={color ? { '--tab': color } : undefined}
                title={`${x.title}${'dsName' in x && x.dsName ? ` · ${x.dsName}` : ''}`}
                onClick={() => setDoc((o) => ({ ...o, active: x.id }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && e.target === e.currentTarget) setDoc((o) => ({ ...o, active: x.id }))
                }}
                onAuxClick={(e) => {
                  if (e.button === 1) void close([x])
                }}
                onContextMenu={(e) =>
                  openMenu(e, [
                    { label: t('關閉', 'Close'), icon: 'x', run: () => close([x]) },
                    { label: t('關閉其他', 'Close others'), run: () => close(tabs.filter((y) => y !== x)) },
                    { label: t('全部關閉', 'Close all'), run: () => close(tabs) }
                  ])
                }
              >
                <Icon n={ICON[x.kind]} {...(color ? { c: color } : {})} />
                <span>{x.title}</span>
                <button
                  type="button"
                  class="x"
                  aria-label={t('關閉', 'Close')}
                  onClick={(e) => {
                    e.stopPropagation()
                    void close([x])
                  }}
                >
                  <Icon n="x" />
                </button>
              </div>
            )
          })}
        </div>
      )}
      {d.tabs
        .filter((x) => x.id === d.active || seen.has(x.id))
        .map((x) => (
          <div key={x.id} class="col" role="tabpanel" style={{ display: x.id === d.active ? 'flex' : 'none' }}>
            <View tab={x} />
          </div>
        ))}
    </>
  )
}
function App() {
  const small = useCell(narrow),
    away = useCell(stuck),
    bare = !!useCell(doc).bare,
    v = useCell(view),
    bad = useCell(badFile),
    sql = useCell(sqlFile),
    n = useCell(doc).tabs.filter(inView).length,
    [width, setWidth] = useState(270)
  if (bad)
    return (
      <div class="empty">
        <h3>{t('無法讀取這個工作台檔案', 'This workbench file cannot be read')}</h3>
        <p>{bad}</p>
        <p>
          {t(
            '請切換到 Source 檢視修正內容；在那之前不會寫入這個檔案。',
            'Switch to Source to fix it; nothing is written to the file until then.'
          )}
        </p>
      </div>
    )
  if (sql)
    return (
      <div class={`app ${small ? 'narrow' : ''}`}>
        <div class="main">
          <Tabs />
        </div>
      </div>
    )
  // One tree for both widths: moving a view to another place in it would throw away its edits.
  const tree = small ? v === 'tree' || !n : !bare || !n,
    tabs = !small || !tree,
    name = away?.title || t('主控台', 'console'),
    forget = () => {
      void call('workbench.forget').catch(failed)
      stuck.set(null)
    }
  return (
    <div class={`app ${small ? 'narrow' : ''}`}>
      {away && (
        <div class="note" style={{ margin: 8 }}>
          <p style={{ marginTop: 0 }}>
            {t(
              `這個工作區在另一台機器，外掛不能替它建立檔案。請按分頁列的 +，選「資料庫工作台」一次：「${name}」會在那裡開啟，之後也都會開在中間。`,
              `This workspace is on another machine, where a plugin cannot make a file. Press + in the tab bar and choose Database Workbench once: “${name}” opens there, and so does everything after it.`
            )}
          </p>
          <div class="row">
            <Btn
              kind="line"
              label={t('在側邊欄開啟', 'Open in the sidebar')}
              onClick={() => {
                forget()
                openHere(away)
              }}
            />
            <Btn label={t('取消', 'Cancel')} onClick={forget} />
          </div>
        </div>
      )}
      {small && n > 0 && (
        <div class="sub">
          <button type="button" class={tree ? 'on' : ''} onClick={() => view.set('tree')}>
            <Icon n="db" />
            {t('總管', 'Explorer')}
          </button>
          <button type="button" class={tree ? '' : 'on'} onClick={() => view.set('tabs')}>
            <Icon n="table" />
            {t('分頁', 'Tabs')} {n}
          </button>
        </div>
      )}
      <div key="side" class="side" style={{ width, display: tree ? 'flex' : 'none' }}>
        <Explorer />
      </div>
      <div
        key="split"
        class="split"
        style={{ display: small || !tree ? 'none' : 'block' }}
        onPointerDown={(e) => {
          const w = width
          drag(e, (dx) => setWidth(Math.max(180, Math.min(innerWidth - 300, w + dx))))
        }}
      />
      <div key="main" class="main" style={{ display: tabs ? 'flex' : 'none' }}>
        <Tabs />
      </div>
    </div>
  )
}
function Root() {
  const [state, set] = useState<'loading' | 'ready' | string>('loading')
  const go = () => {
    set('loading')
    Promise.all([boot(), loadOutput().catch(() => {})]).then(
      () => set('ready'),
      (e) => set(e.message || String(e))
    )
  }
  useEffect(go, [])
  return (
    <>
      {state === 'loading' ? (
        <div class="empty" style={{ height: '100%' }}>
          <Spin />
        </div>
      ) : state === 'ready' ? (
        <App />
      ) : (
        <div class="empty" style={{ height: '100%' }}>
          <h3>{t('無法連到資料庫程序', 'Cannot reach the database worker')}</h3>
          <p>{state}</p>
          <Btn kind="go" label={t('再試一次', 'Try again')} onClick={go} />
        </div>
      )}
      <Dialogs />
      <Menu onError={failed} />
      <Toasts />
    </>
  )
}
render(<Root />, document.getElementById('root')!)
