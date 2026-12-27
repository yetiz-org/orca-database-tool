import { useMemo, useRef, useState } from 'preact/hooks'
import { isHex } from '../shared/dialects.ts'
import { indentJson } from '../shared/json.ts'
import type { Cell, Column } from '../shared/types.ts'
import { copyText, host } from './api.ts'
import { t } from './i18n.ts'
import { GeoView, isGeo } from './geo.tsx'
import { Btn, Dlg, openDialog } from './kit.tsx'
import { failed, toast } from './store.ts'

const pretty = (s: string, c: Column): string => ((c.kind === 'json' || /^\s*[[{]/.test(s)) && indentJson(s)) || s
const PAIRS = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, '0'))
const hexOf = (b: Uint8Array): string => {
  const l: string[] = ['0x']
  for (let i = 0; i < b.length; i += 8192) {
    let s = ''
    for (const x of b.subarray(i, i + 8192)) s += PAIRS[x]
    l.push(s)
  }
  return l.join('')
}
const bytesOf = (s: string): Uint8Array => {
  const b = new Uint8Array((s.length - 2) / 2)
  for (let i = 0; i < b.length; i++) b[i] = parseInt(s.slice(i * 2 + 2, i * 2 + 4), 16)
  return b
}
/** Text above SHOW_MAX would freeze the page. */
const LOAD_MAX = 16 * 1048576,
  SHOW_MAX = 1_000_000
/** One value on its own, for long text, JSON and binary. Resolves to the edited value. */
export function valueDialog(c: Column, value: Cell, editable: boolean): Promise<{ value: Cell } | undefined> {
  return openDialog((close) => <Value c={c} value={value} editable={editable} close={close} />)
}
function Value({ c, value, editable, close }: { c: Column; value: Cell; editable: boolean; close: (v?: { value: Cell }) => void }) {
  // Closed again without a change it is the value it was, spaces and all.
  const [first] = useState(() => {
      const s = value === null ? '' : String(value)
      return c.kind === 'json' && s.length <= SHOW_MAX ? pretty(s, c) : s
    }),
    [text, set] = useState(first),
    [nul, setNull] = useState(value === null),
    input = useRef<HTMLInputElement>(null)
  const bin = c.kind === 'binary' && isHex(text),
    bytes = bin ? (text.length - 2) / 2 : 0,
    image = useMemo(() => (!nul && bytes && bytes < 5e6 ? imageUrl(text) : ''), [text, nul]),
    long = text.length > SHOW_MAX
  const load = async (f?: File) => {
    if (!f) return
    try {
      if (f.size > LOAD_MAX) throw new Error(t('檔案太大，上限是 16 MB', 'The file is too large; the limit is 16 MB'))
      const b = new Uint8Array(await f.arrayBuffer())
      if (c.kind === 'binary') set(hexOf(b))
      else
        try {
          set(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b))
        } catch {
          throw new Error(t('這個欄位存文字，但檔案不是 UTF-8 文字', 'This column holds text, and the file is not UTF-8 text'))
        }
      setNull(false)
    } catch (e) {
      failed(e)
    }
  }
  const save = async () => {
    try {
      const type = bin ? imageType(text) : ''
      const r = await host.files!.saveAs({
        suggestedName: `${c.name.replace(/[^\p{L}\p{N}_-]/gu, '_')}.${type || (bin ? 'bin' : c.kind === 'json' ? 'json' : 'txt')}`,
        mimeType: type ? `image/${type}` : bin ? 'application/octet-stream' : 'text/plain',
        data: bin ? (bytesOf(text).buffer as ArrayBuffer) : text
      })
      if (r.status === 'saved') toast(t('已儲存', 'Saved'))
    } catch (e) {
      failed(e)
    }
  }
  return (
    <Dlg
      title={`${c.name} · ${c.type}`}
      width={720}
      footer={
        <>
          <span class="sp dim">
            {nul ? 'NULL' : bin ? `${bytes.toLocaleString()} bytes` : `${count(text).toLocaleString()} ${t('字元', 'characters')}`}
          </span>
          <Btn kind="line" label={t('格式化 JSON', 'Format JSON')} disabled={bin} onClick={() => set(pretty(text, c))} />
          <Btn kind="line" label={t('複製', 'Copy')} onClick={() => copyText(text)} />
          {host.files && <Btn kind="line" label={t('存成檔案…', 'Save to file…')} disabled={nul} onClick={save} />}
          {editable && (
            <>
              <Btn kind="line" label={t('從檔案載入…', 'Load from file…')} onClick={() => input.current?.click()} />
              <input
                ref={input}
                type="file"
                hidden
                onChange={(e) => {
                  void load(e.currentTarget.files?.[0])
                  e.currentTarget.value = ''
                }}
              />
            </>
          )}
          {editable && <Btn kind="line" label="NULL" on={nul} onClick={() => setNull(!nul)} />}
          <Btn kind="line" label={editable ? t('取消', 'Cancel') : t('關閉', 'Close')} onClick={() => close()} />
          {editable && (
            <Btn
              kind="go"
              label={t('套用', 'Apply')}
              onClick={() => close({ value: nul ? null : text === first ? (value ?? '') : text })}
            />
          )}
        </>
      }
    >
      {image && <img src={image} alt={c.name} style={{ maxWidth: '100%', maxHeight: 260, display: 'block', margin: '0 auto 8px' }} />}
      {!nul && !long && isGeo(text) && <GeoView values={[{ label: c.name, value: text }]} />}
      {long && !nul && (
        <p class="note">
          {t(
            '內容很長，這裡只顯示開頭，不能在這裡修改文字；複製、存檔與套用仍使用完整內容。',
            'This is long: only its start is shown and cannot be edited here. Copying, saving and applying use all of it.'
          )}
        </p>
      )}
      <textarea
        class="in"
        style={{ width: '100%', height: 'min(52vh, 420px)', opacity: nul ? 0.45 : 1 }}
        readOnly={!editable || long}
        value={nul ? '' : long ? text.slice(0, 5000) : text}
        placeholder={nul ? 'NULL' : ''}
        onInput={(e) => {
          set(e.currentTarget.value)
          setNull(false)
        }}
      />
    </Dlg>
  )
}
const count = (s: string): number => {
  let n = s.length
  for (let i = 0; i < s.length; i++) if ((s.charCodeAt(i) & 0xfc00) === 0xdc00) n--
  return n
}
const imageType = (hex: string): string =>
  /^0x89504e47/i.test(hex)
    ? 'png'
    : /^0xffd8ff/i.test(hex)
      ? 'jpeg'
      : /^0x47494638/i.test(hex)
        ? 'gif'
        : /^0x52494646.{8}57454250/i.test(hex)
          ? 'webp'
          : ''
function imageUrl(hex: string): string {
  const type = imageType(hex),
    b = type ? bytesOf(hex) : new Uint8Array(),
    parts: string[] = []
  if (!type) return ''
  for (let i = 0; i < b.length; i += 8192) parts.push(String.fromCharCode(...b.subarray(i, i + 8192)))
  return `data:image/${type};base64,${btoa(parts.join(''))}`
}
