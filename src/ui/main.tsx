import './app.css'
import { render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { DIALECTS } from '../shared/dialects.ts'
import { Accounts } from './admin.tsx'
import { Console } from './console.tsx'
import { Data } from './data.tsx'
import { Diagram } from './diagram.tsx'
import { Explorer, sourceMenu, tableMenu } from './explorer.tsx'
import { loadOutput } from './formats.tsx'
import { t } from './i18n.ts'
import { call, host } from './api.ts'
import { showSettings } from './manager.tsx'
import { Btn, Dialogs, Icon, Menu, type MenuItem, Spin, Toasts, confirmBox, drag, openMenu } from './kit.tsx'
import {
  type Tab,
  badFile,
  boot,
  closeTab,
  connOf,
  dirty,
  doc,
  failed,
  inView,
  language,
  mode,
  narrow,
  openConsole,
  recall,
  refreshSources,
  resolveDs,
  saveSql,
  unsavedSql,
  openHere,
  setDoc,
  sourceOf,
  settingsAsked,
  sources,
  sqlFile,
  stuck,
  useCell,
  useKept,
  view,
  exit
} from './store.ts'
import { Ddl } from './structure.tsx'
import { Compare, History, Search } from './tools.tsx'
import { Exit } from './route.tsx'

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
/** What the plugin itself named is in the language of today, not of the day it was opened. */
const titleOf = (x: Tab): string =>
  x.kind === 'compare'
    ? t('比較結構', 'Compare')
    : x.kind === 'history'
      ? t('歷史', 'History')
      : x.kind === 'accounts'
        ? t('使用者與權限', 'Users')
        : x.kind === 'search'
          ? t('搜尋 {0}', 'Search {0}', x.schema)
          : x.title
const whereOf = (x: Tab) => ('ref' in x ? [x.ref.catalog, x.ref.schema].filter(Boolean).join('.') : '')
let asking = false
async function close(tabs: Tab[]): Promise<void> {
  if (asking) return
  asking = true
  try {
    await closeAsked(tabs)
  } finally {
    asking = false
  }
}
async function closeAsked(tabs: Tab[]): Promise<void> {
  await recall(tabs).catch(failed)
  const typed = await unsavedSql(tabs),
    why = (x: Tab) =>
      [dirty.get(x.id), typed.some((y) => y.id === x.id) && t('有未儲存的 SQL', 'has SQL that was not saved')]
        .filter(Boolean)
        .join(t('、', ', ')),
    bad = tabs.filter(why)
  if (
    bad.length &&
    !(await confirmBox({
      title: t('關閉分頁？', 'Close tab?'),
      text: bad.map((x) => `${titleOf(x)}${t('：', ': ')}${why(x)}`).join('\n') + t('。關閉後會捨棄。', '. Closing discards it.'),
      ok: t('捨棄並關閉', 'Discard and close'),
      danger: true,
      // Of one, when that is all there is to lose.
      ...(host.files && bad.length === 1 && typed.length === 1 && !dirty.has(bad[0]!.id)
        ? { other: { label: t('存成 .sql 檔…', 'Save as a .sql file…'), run: () => saveSql(typed[0]!).catch((e) => (failed(e), false)) } }
        : {})
    }))
  )
    return
  for (const x of tabs) closeTab(x.id)
}
/** One of a row of tabs. */
function Tag(p: {
  on: boolean
  icon: string
  color: string | undefined
  name: string
  where?: string
  title: string
  pick: () => void
  shut: () => unknown
  others: () => unknown
  all: () => unknown
  more?: (() => MenuItem[]) | undefined
}) {
  const box = useRef<HTMLDivElement>(null),
    shown = useCell(view)
  useEffect(() => {
    if (p.on) box.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [p.on, shown])
  return (
    <div
      ref={box}
      role="tab"
      tabIndex={0}
      aria-selected={p.on}
      class={`tab ${p.on ? 'on' : ''}`}
      style={p.color ? { '--tab': p.color } : undefined}
      title={p.title}
      onClick={p.pick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) p.pick()
      }}
      onAuxClick={(e) => {
        if (e.button === 1) p.shut()
      }}
      onContextMenu={(e) =>
        openMenu(e, [
          { label: t('關閉', 'Close'), icon: 'x', run: p.shut },
          { label: t('關閉其他', 'Close others'), run: p.others },
          { label: t('全部關閉', 'Close all'), run: p.all },
          null,
          ...(p.more?.() ?? [])
        ])
      }
    >
      <Icon n={p.icon} {...(p.color ? { c: p.color } : {})} />
      <span>{p.name}</span>
      {p.where && <span class="dim">{p.where}</span>}
      <button
        type="button"
        class="x"
        aria-label={t('關閉', 'Close')}
        onClick={(e) => {
          e.stopPropagation()
          p.shut()
        }}
      >
        <Icon n="x" />
      </button>
    </div>
  )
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
  const all = d.tabs.filter(inView),
    now = all.find((x) => x.id === d.active),
    conns = [...new Set(all.map(connOf))],
    conn = now ? connOf(now) : (conns[0] ?? ''),
    tabs = all.filter((x) => connOf(x) === conn)
  const go = (c: string) => {
    const l = all.filter((x) => connOf(x) === c)
    setDoc((o) => ({ ...o, active: (l.find((x) => o.last?.includes(x.id)) ?? l[0]!).id }))
  }
  // Beside the views and not instead of them: those of another project stay as they are.
  const empty = !all.length && (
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
      {!sqlFile.value && all.length > 0 && (mode === 'workbench' || conns.length > 1) && (
        <div class="tabs conns" role="tablist" aria-label={t('連線', 'Connections')}>
          {!small && mode === 'workbench' && (
            <Btn
              icon="wide"
              title={d.bare ? t('顯示總管', 'Show the explorer') : t('隱藏總管', 'Hide the explorer')}
              onClick={() => setDoc(({ bare, ...o }) => (bare ? o : { ...o, bare: true }))}
            />
          )}
          {conns.map((c) => {
            const its = all.filter((x) => connOf(x) === c),
              ds = sourceOf(c),
              name = ds?.name ?? its.map((x) => ('dsName' in x ? x.dsName : '')).find(Boolean) ?? t('其他', 'Other')
            return (
              <Tag
                key={c}
                on={c === conn}
                icon={ds ? 'db' : 'term'}
                color={ds?.color}
                name={name}
                title={ds ? `${name} · ${DIALECTS[ds.kind].label}` : name}
                pick={() => go(c)}
                shut={() => close(its)}
                others={() => close(all.filter((x) => connOf(x) !== c))}
                all={() => close(all)}
                more={ds && (() => sourceMenu(ds))}
              />
            )
          })}
          {mode === 'workbench' && (
            <>
              <span class="sp" />
              <Exit />
            </>
          )}
        </div>
      )}
      {!sqlFile.value && all.length > 0 && (
        <div class="tabs" role="tablist">
          {tabs.map((x) => (
            <Tag
              key={x.id}
              on={x.id === d.active}
              icon={ICON[x.kind]}
              color={'ds' in x ? resolveDs(x)?.color : undefined}
              name={titleOf(x)}
              // The same name in another schema.
              where={tabs.some((y) => y.title === x.title && whereOf(y) !== whereOf(x)) ? whereOf(x) : ''}
              title={`${titleOf(x)}${'dsName' in x && x.dsName ? ` · ${x.dsName}` : ''}`}
              pick={() => setDoc((o) => ({ ...o, active: x.id }))}
              shut={() => close([x])}
              others={() => close(tabs.filter((y) => y !== x))}
              all={() => close(tabs)}
              more={'ref' in x && resolveDs(x) ? () => tableMenu(x) : undefined}
            />
          ))}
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
    stays = useCell(stuck),
    away = useCell(exit) && stays && inView(stays.tab) ? stays.tab : null,
    bare = !!useCell(doc).bare,
    v = useCell(view),
    bad = useCell(badFile),
    sql = useCell(sqlFile),
    n = useCell(doc).tabs.filter(inView).length,
    [width, setWidth] = useState(270),
    ask = useCell(settingsAsked)
  useEffect(() => {
    if (!ask) return
    settingsAsked.set(null)
    // It may have been made just before.
    refreshSources().then(() => showSettings(resolveDs(ask)), failed)
  }, [ask])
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
              '這個工作區在另一台機器，外掛沒能在中間開啟工作台。請按分頁列的 +，選「Database Workbench」一次：「{0}」會在那裡開啟，之後也都會開在中間。',
              'This workspace is on another machine, and the plugin could not open the workbench in the main area. Press + in the tab bar and choose Database Workbench once: “{0}” opens there, and so does everything after it.',
              name
            )}
          </p>
          {stays?.why && <p class="dim">{stays.why}</p>}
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
  // Everything is drawn again in another language, and nothing is lost: results, edits and typed SQL stay.
  useCell(language)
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
