import { Zip, ZipDeflate, strToU8 } from 'fflate'
import { uniqueNames } from '../shared/formats.ts'
import type { Cell, Column } from '../shared/types.ts'

const esc = (s: string) =>
  s
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
const colName = (i: number): string => (i < 26 ? '' : colName(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26))
const MAX_ROWS = 1_048_576

/** One-sheet workbook written row by row, so memory does not grow with it. */
export class XlsxWriter {
  private readonly zip: Zip
  private readonly sheet: ZipDeflate
  private row = 0
  constructor(
    private readonly columns: Column[],
    write: (b: Uint8Array) => void
  ) {
    this.zip = new Zip((err, data) => {
      if (err) throw err
      write(data)
    })
    const file = (name: string, text: string) => {
      const f = new ZipDeflate(name)
      this.zip.add(f)
      f.push(strToU8(text), true)
    }
    const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n',
      ns = 'http://schemas.openxmlformats.org'
    file(
      '[Content_Types].xml',
      `${head}<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
    )
    file(
      '_rels/.rels',
      `${head}<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
    )
    file(
      'xl/workbook.xml',
      `${head}<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`
    )
    file(
      'xl/_rels/workbook.xml.rels',
      `${head}<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
    )
    this.sheet = new ZipDeflate('xl/worksheets/sheet1.xml')
    this.zip.add(this.sheet)
    this.sheet.push(strToU8(`${head}<worksheet xmlns="${ns}/spreadsheetml/2006/main"><sheetData>`))
    this.write([uniqueNames(columns)], true)
  }
  write(rows: Cell[][], header = false): void {
    let s = ''
    for (const r of rows) {
      if (this.row >= MAX_ROWS) throw new Error(`An Excel sheet holds at most ${MAX_ROWS} rows; export as CSV instead`)
      this.row++
      s += `<row r="${this.row}">`
      r.forEach((c, i) => {
        if (c === null) return
        const at = `${colName(i)}${this.row}`
        // Excel keeps 15 digits, so longer numbers stay text.
        const num =
          typeof c === 'number'
            ? c
            : !header &&
                this.columns[i]?.kind === 'number' &&
                /^-?\d+(\.\d+)?$/.test(String(c)) &&
                String(c).replace(/[-.]/g, '').length <= 15
              ? Number(c)
              : undefined
        s +=
          num !== undefined && Number.isFinite(num)
            ? `<c r="${at}"><v>${num}</v></c>`
            : typeof c === 'boolean'
              ? `<c r="${at}" t="b"><v>${c ? 1 : 0}</v></c>`
              : `<c r="${at}" t="inlineStr"><is><t xml:space="preserve">${esc(String(c)).slice(0, 32767)}</t></is></c>`
      })
      s += '</row>'
    }
    this.sheet.push(strToU8(s))
  }
  end(): void {
    this.sheet.push(strToU8('</sheetData></worksheet>'), true)
    this.zip.end()
  }
}
