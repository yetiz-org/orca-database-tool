import { useState } from 'preact/hooks'
import type { DataSource, Project } from '../shared/types.ts'
import { ApiError, call } from './api.ts'
import { baseId } from '../shared/places.ts'
import { t } from './i18n.ts'
import { Btn, Dlg, type MenuItem, Swatches, confirmBox, openDialog } from './kit.tsx'
import { closeTab, connected, connecting, doc, failed, refreshSources, toast } from './store.ts'

/** A project, a group or a data source in a list of them. */
export interface Row {
  key: string
  ds?: DataSource
  group?: string
  /** What is in it, or itself. */
  members: DataSource[]
  /** The part of the list it is in: null for what all projects share, nothing when the list has no parts. */
  project?: Project | null | undefined
}
type Move = Parameters<import('../worker/service.ts').Methods['ds.move']>[0]
export async function move(p: Move): Promise<void> {
  await call('ds.move', p)
  await refreshSources()
}
export const groupsOf = (l: DataSource[]): string[] => [...new Set(l.flatMap((s) => (s.folder ? [s.folder] : [])))]
export const colorOf = (r: Row): string | undefined =>
  r.ds ? r.ds.color : r.group === undefined ? undefined : r.members.find((s) => s.folderColor)?.folderColor
/** Whether there is something to disconnect; one that is still connecting counts. */
export const someOn = (l: DataSource[]): boolean => l.some((s) => connected.value.includes(s.id) || connecting.value.includes(s.id))
export const allLive = (l: DataSource[], live: string[]): boolean => l.length > 0 && l.every((s) => live.includes(s.id))

// ---- connections ---------------------------------------------------------
export async function connectAll(l: DataSource[]): Promise<void> {
  const off = l.filter((s) => !connected.value.includes(s.id)),
    r = await Promise.allSettled(off.map((s) => call('tree.schemas', { ds: s.id })))
  // One that was disconnected meanwhile is no news.
  const bad = r.flatMap((x, i) => (x.status === 'rejected' && x.reason?.code !== 'CLOSED' ? [`${off[i]!.name}: ${String(x.reason?.message).split('\n')[0]}`] : []))
  if (bad.length) toast(`${t('沒有連上：', 'Not connected:')}\n${bad.join('\n')}`, 'error')
}
export function loseTx(l: DataSource[]): Promise<boolean> {
  const names = l.map((s) => s.name).join(', ')
  return confirmBox({
    title: t(`中斷 ${names}？`, `Disconnect ${names}?`),
    text: t('還有未提交的交易，中斷後會全部復原。', 'A transaction is still open; its changes will be lost.'),
    ok: t('中斷並復原', 'Disconnect'),
    danger: true
  })
}
/** Those that are disconnected now. */
export async function disconnectAll(l: DataSource[]): Promise<DataSource[]> {
  const busy: DataSource[] = []
  for (const s of l)
    try {
      await call('ds.disconnect', { id: s.id })
    } catch (e) {
      if ((e as ApiError).code !== 'IN_TX') throw e
      busy.push(s)
    }
  if (!busy.length) return l
  if (!(await loseTx(busy))) return l.filter((s) => !busy.includes(s))
  for (const s of busy) await call('ds.disconnect', { id: s.id, force: true })
  return l
}
export async function removeSources(l: DataSource[]): Promise<void> {
  const names = l.map((s) => s.name).join(', ')
  if (
    !(await confirmBox({
      title: t(`移除資料來源 ${names}？`, `Remove data source ${names}?`),
      text: t(
        '只會移除連線設定與已存的密碼，資料庫本身不受影響。',
        'Only the connection settings and saved password are removed; the database is not touched.'
      ),
      ok: t('移除', 'Remove'),
      danger: true
    }))
  )
    return
  for (const s of await disconnectAll(l)) {
    for (const x of doc.value.tabs) if ('ds' in x && x.ds && baseId(x.ds) === baseId(s.id) && x.kind !== 'console') closeTab(x.id)
    await call('ds.delete', { id: s.id })
  }
}

// ---- groups --------------------------------------------------------------
/** Shop_PRD and Billing_PRD have PRD in common. */
const ending = (name: string) => /[_\-. ]([^_\-. ]+)$/.exec(name)?.[1]
export function groupDialog(o: { among: DataSource[]; picked?: DataSource[]; was?: string }): Promise<unknown> {
  return openDialog((close) => <Group {...o} close={() => close()} />)
}
function Group({ among, picked = [], was, close }: { among: DataSource[]; picked?: DataSource[]; was?: string; close: () => void }) {
  const end = was === undefined && picked.length === 1 ? ending(picked[0]!.name) : undefined
  const [name, setName] = useState(was ?? end ?? ''),
    [color, setColor] = useState(was === undefined ? '' : (among.find((s) => s.folder === was && s.folderColor)?.folderColor ?? '')),
    [on, setOn] = useState(
      () =>
        new Set(
          among
            .filter((s) => (was !== undefined && s.folder === was) || picked.includes(s) || (end && ending(s.name) === end))
            .map((s) => s.id)
        )
    )
  const save = async () => {
    const folder = name.trim(),
      out = among.filter((s) => was !== undefined && s.folder === was && !on.has(s.id)).map((s) => s.id)
    try {
      if (out.length) await call('ds.move', { ids: out, folder: '' })
      await move({ ids: among.filter((s) => on.has(s.id)).map((s) => s.id), folder, color })
      close()
    } catch (e) {
      failed(e)
    }
  }
  return (
    <Dlg
      title={was === undefined ? t('新群組', 'New group') : `${t('編輯群組', 'Edit group')} · ${was}`}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={close} />
          <Btn kind="go" label={t('儲存', 'Save')} disabled={!name.trim() || !on.size} onClick={save} />
        </>
      }
    >
      <div class="form">
        <label>{t('名稱', 'Name')}</label>
        <input class="in" aria-label={t('名稱', 'Name')} value={name} onInput={(e) => setName(e.currentTarget.value)} />
        <label>{t('顏色', 'Colour')}</label>
        <Swatches value={color} set={setColor} />
        <label>{t('連線', 'Connections')}</label>
        <div class="picks" role="group" aria-label={t('連線', 'Connections')}>
          {among.map((s) => (
            <label class="chk" key={s.id}>
              <input
                type="checkbox"
                checked={on.has(s.id)}
                onChange={() =>
                  setOn((o) => {
                    const n = new Set(o)
                    if (!n.delete(s.id)) n.add(s.id)
                    return n
                  })
                }
              />
              {s.name}
              {s.folder && s.folder !== was && <span class="dim">{s.folder}</span>}
            </label>
          ))}
        </div>
      </div>
    </Dlg>
  )
}
/** For some connections among those listed: the group they are in, or another. */
export const groupItem = (l: DataSource[], among: DataSource[]): MenuItem => ({
  label: t('群組', 'Group'),
  icon: 'schema',
  items: [
    ...groupsOf(among).map((g) => ({
      label: g,
      ...(l.every((s) => s.folder === g) ? { icon: 'check' } : {}),
      run: () => move({ ids: l.map((s) => s.id), folder: g })
    })),
    null,
    { label: t('新群組…', 'New group…'), icon: 'plus', run: () => groupDialog({ among, picked: l }) },
    ...(l.some((s) => s.folder)
      ? [{ label: t('移出群組', 'Take out of the group'), icon: 'x', run: () => move({ ids: l.map((s) => s.id), folder: '' }) }]
      : [])
  ]
})
/** For a group or a project. */
export const rowMenu = (
  r: Row,
  among: DataSource[],
  connect: () => unknown,
  disconnect: () => unknown = () => disconnectAll(r.members)
): MenuItem[] => [
  { label: t('全部連線', 'Connect all'), icon: 'plug', disabled: allLive(r.members, connected.value) || !r.members.length, run: connect },
  {
    label: t('全部中斷連線', 'Disconnect all'),
    icon: 'unplug',
    disabled: !someOn(r.members),
    run: disconnect
  },
  ...(r.group === undefined
    ? []
    : [
        null,
        { label: t('編輯群組…', 'Edit group…'), icon: 'edit', run: () => groupDialog({ among, was: r.group! }) },
        { label: t('解散群組', 'Ungroup'), icon: 'x', run: () => move({ ids: r.members.map((s) => s.id), folder: '' }) }
      ])
]

// ---- dragging ------------------------------------------------------------
type Over = { key: string; how: 'before' | 'after' | 'into' }
/** What a drop on `to` does, or undefined when it cannot go there. */
function dropped(r: Row, l: DataSource[], to: Row, after: boolean): Move | undefined {
  if (to.key === r.key || (to.ds && l.includes(to.ds) && to.project?.key === r.project?.key)) return undefined
  const ids = l.map((s) => s.id),
    elsewhere = to.project !== undefined && to.project?.key !== r.project?.key,
    p: Move = { ids, ...(elsewhere ? { project: { ...(r.project ? { from: r.project.key } : {}), to: to.project! } } : {}) }
  if (r.group !== undefined) {
    // A group goes beside another one, or to another project as a whole.
    if (to.group === undefined) return elsewhere && !to.ds ? p : undefined
    const first = to.members.find((s) => !l.includes(s))
    return first ? { ...p, near: { id: first.id, after } } : p
  }
  if (to.ds) return { ...p, folder: to.ds.folder ?? '', near: { id: to.ds.id, after } }
  return { ...p, folder: to.group ?? '' }
}
/** Rows that can be dragged onto each other. `picked`: what goes along with a row; `moved`: where it is now. */
export function useRowDrag(picked: (r: Row) => DataSource[] = (r) => r.members, moved?: (m: Move) => void) {
  const [from, setFrom] = useState<Row>(),
    [over, setOver] = useState<Over>()
  const end = () => {
    setFrom(undefined)
    setOver(undefined)
  }
  return (r: Row | undefined) =>
    !r
      ? {}
      : {
          'data-drop': over?.key === r.key ? over.how : undefined,
          draggable: !!r.ds || r.group !== undefined,
          onDragStart: (e: DragEvent) => {
            e.dataTransfer!.effectAllowed = 'move'
            e.dataTransfer!.setData('text/plain', r.ds?.name ?? r.group ?? '')
            setFrom(r)
          },
          onDragEnd: end,
          onDragOver: (e: DragEvent) => {
            if (!from) return
            const b = (e.currentTarget as HTMLElement).getBoundingClientRect(),
              after = e.clientY - b.top > b.height / 2,
              m = dropped(from, picked(from), r, after)
            if (!m) return setOver(undefined)
            e.preventDefault()
            const how = m.near ? (after ? 'after' : 'before') : 'into'
            if (over?.key !== r.key || over.how !== how) setOver({ key: r.key, how })
          },
          onDrop: (e: DragEvent) => {
            e.preventDefault()
            const m = from && over?.key === r.key && dropped(from, picked(from), r, over.how === 'after')
            end()
            if (m) void move(m).then(() => moved?.(m), failed)
          }
        }
}
