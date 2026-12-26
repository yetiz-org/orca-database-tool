import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'preact/hooks'
import { DIALECTS } from '../shared/dialects.ts'
import type { DataSource, Project } from '../shared/types.ts'
import { call, uuid } from './api.ts'
import { folderDialog } from './folder.tsx'
import {
  type Row,
  allLive,
  connectAll,
  disconnectAll,
  colorOf,
  groupDialog,
  groupItem,
  groupsOf,
  removeSources,
  rowMenu,
  someOn,
  useRowDrag
} from './groups.tsx'
import { t } from './i18n.ts'
import { Btn, Dlg, Icon, type MenuItem, Spin, confirmBox, openDialog, openMenu, Tinted } from './kit.tsx'
import { type Draft, Form, type Page, fresh } from './sources.tsx'
import { allSources, connected, connecting, failed, project, projects, refreshSources, useCell, within, exit, sourceOf } from './store.ts'
import { idAt } from '../shared/places.ts'

interface Added {
  source: DataSource
  password?: string | undefined
}
/** Picks a connection in the settings that are open already. */
let turnTo: ((s: DataSource) => void) | undefined
/** What another part of Orca asked for: never a second one over the first, which may have changes that are not saved. */
export function showSettings(s?: DataSource): void {
  if (!turnTo) void sourceDialog(s)
  else if (s) turnTo(s)
}
/** The settings of all connections: of `at` first, or of a new one. */
export function sourceDialog(at?: DataSource, add?: Added): Promise<void> {
  const ask = { leave: async () => true },
    done = openDialog<void>(
      (close) => <Manager at={at} add={add} ask={ask} close={() => close()} />,
      () => ask.leave()
    )
  showing = done
  return done
}
let showing: Promise<void> = Promise.resolve()
/** Done when no settings are open here. */
export const settingsClosed = (): Promise<void> => showing
interface Item extends Row {
  name: string
  depth: number
}
/** Every connection under its project and group; those all projects share are last. */
function itemsOf(all: DataSource[], open: Project[], now: Project | null, shut: Set<string>, q: string): Item[] {
  const out: Item[] = [],
    known = [
      ...new Map(
        [...(now ? [now] : []), ...all.flatMap((s) => s.projects ?? []), ...open].map((p) => [p.key, p] as [string, Project])
      ).values()
    ],
    section = (l: DataSource[], p: Project | null | undefined, name: string) => {
      const under = `${p?.key ?? ''}/`,
        hit = l.filter((s) => !q || [s.name, s.folder, s.host, name].some((x) => x?.toLowerCase().includes(q))),
        depth = p === undefined ? 0 : 1,
        put = (s: DataSource, d: number) => out.push({ key: under + s.id, ds: s, members: [s], project: p, name: s.name, depth: d })
      if (q && !hit.length) return
      if (p !== undefined) out.push({ key: under, members: l, project: p, name, depth: 0 })
      if (!q && shut.has(under)) return
      for (const group of groupsOf(hit)) {
        const key = `${under}g:${group}`
        out.push({ key, group, members: l.filter((s) => s.folder === group), project: p, name: group, depth })
        if (q || !shut.has(key)) for (const s of hit) if (s.folder === group) put(s, depth + 1)
      }
      for (const s of hit) if (!s.folder) put(s, depth)
    }
  for (const p of known)
    section(
      all.filter((s) => within(s, p)),
      p,
      p.name
    )
  section(
    all.filter((s) => !s.projects),
    known.length ? null : undefined,
    t('所有專案共用', 'All projects')
  )
  return out
}
function Manager({
  at,
  add,
  ask,
  close
}: {
  at: DataSource | undefined
  add: Added | undefined
  ask: { leave: () => Promise<boolean> }
  close: () => void
}) {
  useCell(connecting)
  // Another workspace may come in view meanwhile; what was typed here stays.
  const [{ place, by, machine }] = useState(exit.value),
    all = useCell(allSources).map((s) => sourceOf(idAt(s.id, place))!),
    live = useCell(connected),
    now = useCell(project),
    open = useCell(projects)
  const [first] = useState((): Added & { isNew: boolean } => {
      const s = add ? undefined : (at ?? all[0])
      return s ? { source: s, isNew: false } : { ...(add ?? { source: fresh('postgres') }), isNew: true }
    }),
    [seen, setSeen] = useState([first]),
    [cur, setCur] = useState(first.source.id),
    [page, setPage] = useState<Page>('general'),
    drafts = useRef(new Map<string, Draft>()).current,
    [, changed] = useReducer((n: number) => n + 1, 0),
    [shut, setShut] = useState(new Set<string>()),
    [filter, setFilter] = useState(''),
    [busy, setBusy] = useState(new Set<string>()),
    list = useRef<HTMLDivElement>(null)
  const items = itemsOf(all, open, now, shut, filter.trim().toLowerCase()),
    [sel, setSel] = useState(() => {
      const x = items.find((i) => i.ds?.id === cur)
      return new Set(x ? [x.key] : [])
    }),
    anchor = useRef([...sel][0])
  const picked = items.filter((i) => sel.has(i.key)),
    members = [...new Set(picked.flatMap((i) => i.members))],
    linked = someOn(members),
    /** What a new connection or group is put beside. */
    beside = picked[0],
    among = (i: Row | undefined) =>
      i?.project ? all.filter((s) => within(s, i.project!)) : i?.project === null ? all.filter((s) => !s.projects) : all
  // The forms of those that are gone go too.
  const forms = seen.filter((d) => d.isNew || all.some((s) => s.id === d.source.id)),
    shown = forms.find((d) => d.source.id === cur),
    unsaved = (id: string) => !!drafts.get(id)?.dirty && forms.some((d) => d.source.id === id)
  // Cancel says what it does to the form in sight; Esc may be a slip.
  const discard = async (all: boolean) => {
    const lost = forms
      .filter((d) => (all || d.source.id !== cur) && unsaved(d.source.id))
      .map((d) => drafts.get(d.source.id)!.name || t('新的連線', 'New'))
    return (
      !lost.length ||
      (await confirmBox({
        title: t('放棄修改？', 'Discard changes?'),
        text: t(`${lost.join('、')} 還有未儲存的修改。`, `Not saved yet: ${lost.join(', ')}`),
        ok: t('放棄', 'Discard'),
        danger: true
      }))
    )
  }
  ask.leave = () => discard(true)
  const leave = async () => {
    if (await discard(false)) close()
  }
  const show = (d: Added & { isNew: boolean }) => {
    setSeen((l) => (l.some((x) => x.source.id === d.source.id) ? l : [...l, d]))
    setCur(d.source.id)
  }
  const commit = async (stay: boolean) => {
    // A new one is saved as it is when it is the one in sight.
    for (const d of forms) {
      const id = d.source.id
      if (!unsaved(id) && !(d.isNew && id === cur)) continue
      if (await drafts.get(id)!.save()) continue
      const i = items.find((x) => x.ds?.id === id)
      anchor.current = i?.key
      setSel(new Set(i ? [i.key] : []))
      return setCur(id)
    }
    if (!stay) close()
  }
  const pick = (i: Item, e: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}) => {
    const from = items.findIndex((x) => x.key === anchor.current),
      to = items.indexOf(i)
    if (e.shiftKey && from >= 0)
      setSel(new Set(items.slice(Math.min(from, to), Math.max(from, to) + 1).flatMap((x) => (x.ds ? [x.key] : []))))
    else {
      anchor.current = i.key
      if (e.ctrlKey || e.metaKey) {
        const n = new Set(sel)
        if (!n.delete(i.key)) n.add(i.key)
        setSel(n)
      } else setSel(new Set([i.key]))
    }
    if (i.ds) show({ source: i.ds, isNew: false })
  }
  const turn = useRef((_: DataSource) => {})
  turn.current = (s) => {
    const i = items.find((x) => x.ds?.id === s.id)
    if (i) pick(i)
    else show({ source: s, isNew: false })
  }
  useLayoutEffect(() => {
    turnTo = (s) => turn.current(s)
    return () => {
      turnTo = undefined
    }
  }, [])
  const fold = (i: Item, on = !shut.has(i.key)) =>
    setShut((o) => {
      const n = new Set(o)
      if (on) n.add(i.key)
      else n.delete(i.key)
      return n
    })
  const link = async (l: DataSource[], keys: string[]) => {
    setBusy((o) => new Set([...o, ...keys]))
    await connectAll(l)
    setBusy((o) => new Set([...o].filter((k) => !keys.includes(k))))
  }
  const create = () => {
    const { projects: _, ...s } = fresh('postgres'),
      folder = beside?.group ?? beside?.ds?.folder,
      to = beside?.project === undefined ? now : beside.project
    setSel(new Set())
    setPage('general')
    show({ source: { ...s, id: idAt(s.id, place), ...(to ? { projects: [to] } : {}), ...(folder ? { folder } : {}) }, isNew: true })
  }
  const menu = (i: Item): MenuItem[] => {
    if (!i.ds) return rowMenu(i, among(i), () => link(i.members, [i.key]))
    const l = sel.has(i.key) ? members : i.members,
      keys = sel.has(i.key) ? [...sel] : [i.key]
    return [
      { label: t('連線', 'Connect'), icon: 'plug', disabled: allLive(l, live), run: () => link(l, keys) },
      { label: t('中斷連線', 'Disconnect'), icon: 'unplug', disabled: !someOn(l), run: () => disconnectAll(l) },
      null,
      groupItem(l, among(i)),
      null,
      { label: t('移除…', 'Remove…'), icon: 'trash', danger: true, run: () => removeSources(l) }
    ]
  }
  const drag = useRowDrag(
    (r) => (r.ds && sel.has(r.key) ? picked.flatMap((x) => (x.ds && x.project?.key === r.project?.key ? [x.ds] : [])) : r.members),
    // What was picked stays so in the project it is in now.
    ({ ids, project: p }) => {
      if (!p || !members.some((s) => ids.includes(s.id))) return
      const keys = ids.map((id) => `${p.to?.key ?? ''}/${id}`)
      anchor.current = keys[0]
      setSel(new Set(keys))
    }
  )
  const key = (e: KeyboardEvent) => {
    const i = items.findIndex((x) => x.key === anchor.current),
      it = items[i],
      go = (n: number) => {
        const x = items[Math.max(0, Math.min(items.length - 1, n))]
        if (x) pick(x)
      }
    if (e.key === 'ArrowDown') go(i + 1)
    else if (e.key === 'ArrowUp') go(i - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(items.length - 1)
    else if (it && !it.ds && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) fold(it, e.key === 'ArrowLeft')
    else if (it && (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) {
      const b = list.current!.querySelector('[aria-selected=true]')!.getBoundingClientRect()
      openMenu({ clientX: b.left + 40, clientY: b.bottom, preventDefault() {} }, menu(it))
    } else return
    e.preventDefault()
  }
  useEffect(() => list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }), [sel])
  const title =
    !shown || shown.isNew
      ? t('新增資料來源', 'New data source')
      : `${t('資料來源設定', 'Data source')} · ${all.find((s) => s.id === cur)!.name}`
  return (
    <div class="dlg mgr" role="dialog" aria-modal="true" aria-label={title}>
      <header>{title}</header>
      <div class="two">
        {all.length > 0 && (
          <aside>
            <div class="bar">
              <Btn icon="plus" title={t('新增連線', 'New connection')} onClick={create} />
              <Btn
                icon="schema"
                title={t('新群組…', 'New group…')}
                onClick={() => groupDialog({ among: among(beside), picked: picked.flatMap((i) => i.ds ?? []) })}
              />
              <Btn
                icon={linked ? 'unplug' : 'plug'}
                title={linked ? t('中斷連線', 'Disconnect') : t('連線', 'Connect')}
                disabled={!members.length}
                onClick={(e) => {
                  if (e.detail < 2) void (linked ? disconnectAll(members) : link(members, [...sel])).catch(failed)
                }}
              />
              <Btn
                icon="trash"
                title={t('移除…', 'Remove…')}
                disabled={!shown?.isNew && !picked.some((i) => i.ds)}
                onClick={() => {
                  if (shown?.isNew) setSeen((l) => l.filter((x) => x !== shown))
                  else void removeSources(picked.flatMap((i) => i.ds ?? [])).catch(failed)
                }}
              />
              <span class="sp" />
              <Btn icon="save" title={t('連線存放位置…', 'Where connections are kept…')} onClick={() => void folderDialog()} />
            </div>
            <div class="filter">
              <label>
                <Icon n="search" />
                <input
                  placeholder={t('篩選連線', 'Filter connections')}
                  aria-label={t('篩選連線', 'Filter connections')}
                  value={filter}
                  onInput={(e) => setFilter(e.currentTarget.value)}
                />
              </label>
            </div>
            <div
              class="ents"
              role="tree"
              aria-multiselectable="true"
              aria-label={t('連線', 'Connections')}
              tabIndex={0}
              ref={list}
              onKeyDown={key}
            >
              {forms.map(
                (d) =>
                  d.isNew && (
                    <div
                      key={d.source.id}
                      role="treeitem"
                      aria-selected={d.source.id === cur}
                      class={`ent ${d.source.id === cur ? 'on' : ''}`}
                      onClick={() => {
                        setSel(new Set())
                        setCur(d.source.id)
                      }}
                    >
                      <Icon n="plus" />
                      <span class="nm">{drafts.get(d.source.id)?.name || t('新的連線', 'New connection')}</span>
                    </div>
                  )
              )}
              {items.map((i) => (
                <div
                  key={i.key}
                  role="treeitem"
                  aria-level={i.depth + 1}
                  aria-selected={sel.has(i.key)}
                  aria-expanded={i.ds ? undefined : !shut.has(i.key)}
                  class={`ent ${sel.has(i.key) ? 'on' : ''} ${i.members.length ? '' : 'dim'}`}
                  style={{ paddingLeft: 6 + i.depth * 13 }}
                  title={i.ds ? `${i.name}\n${[DIALECTS[i.ds.kind].label, i.ds.host ?? i.ds.file].filter(Boolean).join(' · ')}` : i.name}
                  {...drag(i)}
                  onClick={(e) => pick(i, e)}
                  onDblClick={() => !i.ds && fold(i)}
                  onContextMenu={(e) => {
                    if (!sel.has(i.key)) pick(i)
                    openMenu(e, menu(i))
                  }}
                >
                  <span
                    class={`tw ${shut.has(i.key) ? '' : 'open'}`}
                    onClick={(e) => {
                      if (i.ds) return
                      e.stopPropagation()
                      fold(i)
                    }}
                  >
                    {!i.ds && <Icon n="right" />}
                  </span>
                  {busy.has(i.key) ? <Spin /> : <Tinted n={i.ds ? 'db' : 'schema'} color={colorOf(i)} />}
                  <span class="nm">{i.name}</span>
                  {i.ds && unsaved(i.ds.id) && <span title={t('還沒儲存', 'Not saved yet')}>*</span>}
                  {allLive(i.members, live) && <span class="live" title={t('已連線', 'Connected')} />}
                </div>
              ))}
            </div>
          </aside>
        )}
        {forms.map((d) => (
          <Form
            key={d.source.id}
            from={all.find((s) => s.id === d.source.id) ?? d.source}
            by={by && (machine ?? by)}
            password={d.password}
            isNew={d.isNew}
            shown={d === shown}
            page={page}
            setPage={setPage}
            drafts={drafts}
            changed={() => changed(0)}
            saved={async (s) => {
              await refreshSources()
              setSeen((l) => l.map((x) => (x.source.id === s.id ? { source: s, isNew: false } : x)))
            }}
            commit={(stay) => void commit(stay).catch(failed)}
            close={() => void leave()}
          />
        ))}
        {!shown && (
          <section class="edit">
            <div class="empty">{t('選一個連線來看它的設定。', 'Pick a connection to see its settings.')}</div>
            <footer>
              <Btn kind="line" label={t('關閉', 'Close')} onClick={() => void leave()} />
            </footer>
          </section>
        )}
      </div>
    </div>
  )
}

export function detectDialog(): Promise<unknown> {
  return openDialog((close) => <Detect close={() => close()} />)
}
function Detect({ close }: { close: () => void }) {
  const [list, set] = useState<Awaited<ReturnType<import('../worker/service.ts').Methods['ds.detect']>>>(),
    [error, setError] = useState('')
  useEffect(() => {
    call('ds.detect', { place: exit.value.place, ...(project.value ? { project: project.value.key } : {}) }).then(set, (e) =>
      setError(e.message)
    )
  }, [])
  return (
    <Dlg
      title={t('從 .env 匯入資料來源', 'Import data sources from .env')}
      width={560}
      footer={<Btn kind="line" label={t('關閉', 'Close')} onClick={close} />}
    >
      {error ? (
        <div class="note bad-t">{error}</div>
      ) : !list ? (
        <Spin />
      ) : !list.length ? (
        <p>{t('本機工作區的 .env 檔裡沒有找到資料庫連線網址。', 'No database URL was found in the .env files of local workspaces.')}</p>
      ) : (
        <div class="list">
          <table class="t">
            <tbody>
              {list.map((x, i) => (
                <tr key={i}>
                  <td>{DIALECTS[x.source.kind!].label}</td>
                  <td>
                    {x.source.host ?? x.source.file}
                    <div class="dim">{x.from}</div>
                  </td>
                  <td>
                    <Btn
                      kind="line"
                      label={t('新增…', 'Add…')}
                      onClick={() => {
                        close()
                        void sourceDialog(undefined, {
                          source: { ...fresh(x.source.kind!), ...x.source, id: uuid() } as DataSource,
                          password: x.password
                        })
                      }}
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
