import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { DIALECTS } from '../shared/dialects.ts'
import type { DataSource, ObjRef, SavedQuery } from '../shared/types.ts'
import { call } from './api.ts'
import { num, t, tag } from './i18n.ts'
import { Btn, Dlg, Icon, Spin, openDialog } from './kit.tsx'
import { marks, openQuery, placeOf, readMarks } from './marks.tsx'
import { connected, failed, openData, openDdl, sources, useCell } from './store.ts'

const ICONS: Record<string, string> = {
  view: 'view',
  matview: 'view',
  function: 'fn',
  procedure: 'fn',
  sequence: 'seq',
  trigger: 'trig',
  type: 'type',
  package: 'braces'
}
const DATA = new Set(['table', 'view', 'matview', 'collection', 'key'])
/** Any object by name, whether the explorer has read it or not: of one connection, or of all that are connected. With nothing typed, what was pinned or opened lately. */
export function findDialog(ds?: DataSource, catalog?: string): Promise<unknown> {
  return openDialog((close) => <Find {...(ds ? { ds } : {})} {...(catalog ? { catalog } : {})} close={() => close()} />)
}
interface Hit {
  ds: DataSource | undefined
  o?: ObjRef
  query?: SavedQuery
  /** Why it is here with nothing typed. */ why?: string
}
/** Schema by schema, so that the first names are there at once. */
async function readNames(ds: DataSource, catalog: string | undefined, on: () => boolean, more: (l: Hit[]) => void): Promise<string[]> {
  const base = { ds: ds.id, ...(catalog ? { catalog } : {}) },
    d = DIALECTS[ds.kind],
    schemas = (await call('tree.schemas', base))
      .filter((s) => !d.systemSchemas?.test(s.name))
      .sort((a, b) => Number(b.current) - Number(a.current)),
    bad: string[] = []
  for (const s of schemas) {
    if (!on()) return bad
    try {
      const l = await call('tree.objects', { ...base, schema: s.name })
      if (on())
        more(
          l.map((o) => ({
            ds,
            o: {
              ...(catalog ? { catalog } : {}),
              ...(s.name ? { schema: s.name } : {}),
              name: o.name,
              kind: o.kind,
              ...(o.detail ? { detail: o.detail } : {})
            }
          }))
        )
    } catch {
      bad.push(s.name)
    }
  }
  return bad
}
function Find({ ds, catalog, close }: { ds?: DataSource; catalog?: string; close: () => void }) {
  const list = useCell(sources),
    live = useCell(connected),
    known = useCell(marks),
    [everywhere, setEverywhere] = useState(!ds),
    [q, setQ] = useState(''),
    [all, setAll] = useState<Hit[]>([]),
    [busy, setBusy] = useState(0),
    [at, setAt] = useState(0),
    [error, setError] = useState(''),
    on = useRef(true),
    begun = useRef(new Set<string>()),
    off = list.filter((s) => !live.includes(s.id) && !begun.current.has(s.id))
  const read = async (l: DataSource[]) => {
    const fresh = l.filter((s) => !begun.current.has(s.id))
    for (const s of fresh) begun.current.add(s.id)
    setBusy((n) => n + fresh.length)
    await Promise.all(
      fresh.map(async (s) => {
        try {
          const bad = await readNames(
            s,
            s === ds ? catalog : undefined,
            () => on.current,
            (x) => setAll((o) => [...o, ...x])
          )
          if (on.current && bad.length) setError(`${t('讀不到 {0}', 'Could not read {0}', s.name)}: ${bad.slice(0, 5).join(', ')}`)
        } catch (e) {
          if (on.current) setError(`${s.name}: ${(e as Error).message.split('\n')[0]}`)
        } finally {
          if (on.current) setBusy((n) => n - 1)
        }
      })
    )
  }
  useEffect(() => {
    void readMarks().catch(failed)
    return () => {
      on.current = false
    }
  }, [])
  useEffect(() => {
    // One that is not connected is not connected to by looking for a name.
    void read([...(ds ? [ds] : []), ...(everywhere ? list.filter((s) => live.includes(s.id)) : [])])
  }, [everywhere])
  const hits = useMemo((): Hit[] => {
    const words = q
        .toLowerCase()
        .split(/[\s.]+/)
        .filter(Boolean),
      last = words.at(-1) ?? '',
      mine = (s: DataSource | undefined) => everywhere || s?.id === ds?.id
    if (!last) {
      const from = (l: { ds: string; ref: ObjRef }[], why: string) =>
          l.flatMap((x): Hit[] => {
            const s = placeOf(x.ds)
            return s && mine(s) ? [{ ds: s, o: x.ref, why }] : []
          }),
        pins = from(known.pins, t('釘選', 'pinned')),
        id = (h: Hit) => JSON.stringify([h.ds!.id, h.o!.catalog, h.o!.schema, h.o!.name, h.o!.kind])
      return [...pins, ...from(known.recent, t('最近', 'recent')).filter((h) => !pins.some((x) => id(x) === id(h)))].slice(0, 40)
    }
    const found: (Hit & { rank: number; text: string })[] = []
    for (const h of all) {
      if (!mine(h.ds)) continue
      const full = `${everywhere ? h.ds!.name : ''}.${h.o!.schema ?? ''}.${h.o!.name}`.toLowerCase(),
        n = h.o!.name.toLowerCase()
      if (words.every((w) => full.includes(w)))
        found.push({ ...h, text: h.o!.name, rank: n === last ? 0 : n.startsWith(last) ? 1 : n.includes(last) ? 2 : 3 })
    }
    for (const x of known.queries) {
      const s = placeOf(x.ds)
      // One without a connection can be run on any.
      if (x.ds && !(s && mine(s))) continue
      if (words.every((w) => x.name.toLowerCase().includes(w))) found.push({ ds: s, query: x, text: x.name, rank: 1 })
    }
    return found.sort((a, b) => a.rank - b.rank || a.text.length - b.text.length || a.text.localeCompare(b.text)).slice(0, 100)
  }, [all, q, known, everywhere, tag()])
  const go = (h: Hit | undefined, ddl = false) => {
    if (!h) return
    close()
    if (h.query) openQuery(h.query)
    else if (!ddl && DATA.has(h.o!.kind)) openData(h.ds!, h.o!)
    else openDdl(h.ds!, h.o!)
  }
  return (
    <Dlg
      title={ds && !everywhere ? `${t('尋找物件', 'Find object')} · ${ds.name}` : t('尋找物件', 'Find object')}
      width={560}
      footer={
        <>
          <span class="sp dim">
            {error ||
              (busy > 0 ? (
                <>
                  <Spin /> {num(all.length)}
                </>
              ) : (
                t('{0} 個物件', all.length === 1 ? '{0} object' : '{0} objects', num(all.length))
              ))}
          </span>
          <Btn kind="line" label={t('關閉', 'Close')} onClick={close} />
        </>
      }
    >
      <input
        class="in"
        autofocus
        style={{ width: '100%' }}
        aria-label={t('物件名稱', 'Object name')}
        placeholder={t('輸入名稱的一部分，可加上 schema，例如 shop.ord', 'Part of a name, with its schema if you like: shop.ord')}
        spellcheck={false}
        value={q}
        onInput={(e) => {
          setQ(e.currentTarget.value)
          setAt(0)
        }}
        onKeyDown={(e) => {
          if (e.isComposing) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            setAt(Math.max(0, Math.min(hits.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))))
          } else if (e.key === 'Enter') {
            e.preventDefault()
            go(hits[at], e.shiftKey)
          }
        }}
      />
      <div class="chk" style={{ marginTop: 6 }}>
        {ds && list.length > 1 && (
          <label class="chk">
            <input type="checkbox" checked={everywhere} onChange={(e) => setEverywhere(e.currentTarget.checked)} />
            {t('所有連線', 'All connections')}
          </label>
        )}
        {everywhere && off.length > 0 && (
          <Btn
            kind="line"
            label={t('連線並尋找其他 {0} 個', 'Connect to the other {0} and look there', off.length)}
            title={off.map((s) => s.name).join(', ')}
            onClick={() => void read(off)}
          />
        )}
      </div>
      <div role="listbox" aria-label={t('結果', 'Results')} style={{ height: 300, overflow: 'auto', marginTop: 8 }}>
        {hits.map((h, i) => (
          <div
            key={
              h.query
                ? `q:${h.query.id}`
                : `${h.ds!.id}.${h.o!.catalog ?? ''}.${h.o!.schema}.${h.o!.name}.${h.o!.kind}.${h.o!.detail ?? ''}`
            }
            role="option"
            aria-selected={i === at}
            class={`hit ${i === at ? 'on' : ''}`}
            ref={(e) => {
              if (i === at) e?.scrollIntoView({ block: 'nearest' })
            }}
            onClick={() => go(h)}
          >
            <Icon n={h.query ? 'term' : (ICONS[h.o!.kind] ?? 'table')} />
            <b>{h.query ? h.query.name : h.o!.name}</b>
            <span class="dim">
              {[everywhere && h.ds?.name, h.o?.catalog, h.o?.schema, h.query && t('已存查詢', 'saved query'), h.why]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
        ))}
        {!q.trim() && !hits.length && (
          <p class="dim">{t('釘選和最近開過的會列在這裡。', 'What is pinned or was opened lately is listed here.')}</p>
        )}
        {q.trim() && !hits.length && busy <= 0 && <p class="dim">{t('沒有找到', 'Nothing found')}</p>}
      </div>
      <p class="dim" style={{ margin: '6px 0 0' }}>
        {t('Enter 開啟，Shift+Enter 開啟結構', 'Enter opens it, Shift+Enter its structure')}
      </p>
    </Dlg>
  )
}
