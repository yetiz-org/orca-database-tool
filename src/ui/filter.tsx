import { useMemo, useRef, useState } from 'preact/hooks'
import { type Op, condition, opsOf } from '../shared/filters.ts'
import type { Cell, Column, DbKind } from '../shared/types.ts'
import { num, t } from './i18n.ts'
import { Btn, Dlg, Spin, openDialog } from './kit.tsx'

export const opName = (op: Op): string =>
  ({
    '=': t('等於', 'equals'),
    '<>': t('不等於', 'does not equal'),
    '>': t('大於', 'greater than'),
    '>=': t('大於或等於', 'at least'),
    '<': t('小於', 'less than'),
    '<=': t('小於或等於', 'at most'),
    contains: t('包含', 'contains'),
    starts: t('開頭是', 'starts with'),
    ends: t('結尾是', 'ends with'),
    in: t('是其中之一', 'is one of'),
    notin: t('不是其中任何一個', 'is none of'),
    null: t('是 NULL', 'is NULL'),
    notnull: t('不是 NULL', 'is not NULL')
  })[op]
type Values = { value: Cell; count: number }[]
export interface Asked {
  kind: DbKind
  column: Column
  /** Those on the page. */ here: Values
  /** Counts them in the whole table, where the database can. */
  all?: ((stopped: (stop: () => void) => void) => Promise<{ values: Values; more: boolean }>) | undefined
}
/** Resolves to a condition in the language of the database. */
export const filterDialog = (p: Asked): Promise<string | undefined> => openDialog((close) => <Filter {...p} close={close} />)

function Filter({ kind, column, here, all, close }: Asked & { close: (cond?: string) => void }) {
  const ops = opsOf(kind, column),
    [op, setOp] = useState<Op>(ops.includes('in') ? 'in' : ops[0]!),
    [text, setText] = useState(''),
    [on, setOn] = useState(new Set<Cell>()),
    [list, setList] = useState({ values: here, more: false }),
    [whole, setWhole] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [find, setFind] = useState(''),
    stop = useRef(() => {})
  const picks = op === 'in' || op === 'notin',
    bare = op === 'null' || op === 'notnull',
    shown = useMemo(
      () =>
        list.values.filter(
          (x) =>
            !find ||
            String(x.value ?? 'NULL')
              .toLowerCase()
              .includes(find.toLowerCase())
        ),
      [list, find]
    ),
    ready = bare || (picks ? on.size > 0 : text !== '')
  const finish = (c?: string) => {
      if (busy) stop.current()
      close(c)
    },
    apply = () => ready && finish(condition(kind, column, op, bare ? [] : picks ? [...on] : [text])),
    count = async () => {
      setBusy(true)
      setError('')
      try {
        setList(await all!((f) => (stop.current = f)))
        setWhole(true)
      } catch (e) {
        if ((e as { code?: string }).code !== 'STOPPED') setError((e as Error).message)
      } finally {
        setBusy(false)
      }
    }
  return (
    <Dlg
      title={t('篩選 {0}', 'Filter {0}', column.name)}
      width={460}
      footer={
        <>
          <Btn kind="line" label={t('取消', 'Cancel')} onClick={() => finish()} />
          <Btn kind="go" label={t('套用', 'Apply')} disabled={!ready} onClick={apply} />
        </>
      }
    >
      <div class="form">
        <label>{t('條件', 'Condition')}</label>
        <select class="sel" aria-label={t('條件', 'Condition')} value={op} onChange={(e) => setOp(e.currentTarget.value as Op)}>
          {ops.map((x) => (
            <option key={x} value={x}>
              {opName(x)}
            </option>
          ))}
        </select>
        {!picks && !bare && (
          <>
            <label>{t('值', 'Value')}</label>
            <input
              class="in"
              autofocus
              aria-label={t('值', 'Value')}
              value={text}
              onInput={(e) => setText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.isComposing) apply()
              }}
            />
          </>
        )}
      </div>
      {picks && (
        <>
          <div class="chk" style={{ margin: '10px 0 6px' }}>
            <input
              class="in"
              style={{ flex: 1 }}
              placeholder={t('尋找值', 'Find a value')}
              aria-label={t('尋找值', 'Find a value')}
              value={find}
              onInput={(e) => setFind(e.currentTarget.value)}
            />
            {all &&
              !whole &&
              (busy ? (
                <>
                  <Spin />
                  <Btn kind="line" label={t('停止', 'Stop')} onClick={() => stop.current()} />
                </>
              ) : (
                <Btn kind="line" label={t('統計整張表', 'Count in the whole table')} onClick={count} />
              ))}
          </div>
          <div class="picks col1" role="group" aria-label={t('值', 'Values')}>
            {shown.slice(0, 300).map((x) => (
              <label class="chk" key={`${typeof x.value}${x.value}`}>
                <input
                  type="checkbox"
                  checked={on.has(x.value)}
                  onChange={() =>
                    setOn((o) => {
                      const n = new Set(o)
                      if (!n.delete(x.value)) n.add(x.value)
                      return n
                    })
                  }
                />
                <span class={x.value === null ? 'dim' : 'mono'}>
                  {x.value === null ? 'NULL' : x.value === '' ? t('（空字串）', '(empty)') : String(x.value).slice(0, 120)}
                </span>
                <span class="dim">{num(x.count)}</span>
              </label>
            ))}
            {!shown.length && <span class="dim">{t('沒有符合的值', 'No such value')}</span>}
          </div>
          <p class="dim">
            {whole
              ? list.more
                ? t('整張表最常見的 {0} 個值', 'The {0} most frequent values of the table', list.values.length)
                : t('整張表的所有值', 'All values of the table')
              : t('目前這一頁的值', 'The values on this page')}
          </p>
        </>
      )}
      {error && <div class="note bad-t">{error}</div>}
    </Dlg>
  )
}
