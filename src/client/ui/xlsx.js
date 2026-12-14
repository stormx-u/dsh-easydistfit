/**
 * Minimal spreadsheet XML reader for .xlsx / .xlsm (Office Open XML).
 *
 * Deliberately dependency-free: the plugin ships as one bundled client file, so
 * a full sheet engine would cost more than the feature is worth. This reader
 * covers what a fitted-data table actually looks like — shared strings, inline
 * strings, numbers, booleans, formula results and dates — and reports anything
 * it had to skip instead of guessing.
 *
 * Contract (see docs/DESIGN.md):
 *   readWorkbook(bytes) -> Promise<{ sheets: [{ name, rows: string[][] }], warnings: string[] }>
 * where `rows` is a dense matrix of display strings ("" for empty cells).
 */

import { unzip, textOf } from './zip.js'

export const MAX_ROWS = 50000
export const MAX_COLS = 512
const MAX_SHEETS = 20

const DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47])
const DATE_FMT_RE = /(^|[^\\])[ymdhs]/i

function unescapeXml(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function attrs(segment) {
  const out = {}
  const re = /([\w:.-]+)\s*=\s*"([^"]*)"/g
  let m = re.exec(segment)
  while (m) {
    out[m[1]] = m[2]
    m = re.exec(segment)
  }
  return out
}

/** "AB12" -> 27 (zero-based column index). */
function colIndex(ref) {
  const letters = String(ref ?? '').replace(/[^A-Za-z]/g, '').toUpperCase()
  let n = 0
  for (let i = 0; i < letters.length; i += 1) n = n * 26 + (letters.charCodeAt(i) - 64)
  return n - 1
}

function rowIndex(ref, fallback) {
  const digits = String(ref ?? '').replace(/[^0-9]/g, '')
  return digits ? Number(digits) - 1 : fallback
}

/** Collect every <t> text inside one shared-string item (rich runs included). */
function textNodes(block) {
  const re = /<t[^>]*>([\s\S]*?)<\/t>/g
  let out = ''
  let m = re.exec(block)
  while (m) {
    out += unescapeXml(m[1])
    m = re.exec(block)
  }
  return out
}

function parseSharedStrings(xml) {
  const out = []
  if (!xml) return out
  const re = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g
  let m = re.exec(xml)
  while (m) {
    out.push(textNodes(m[1]))
    m = re.exec(xml)
  }
  return out
}

/** numFmtId per cellXfs index, plus which of them render as dates. */
function parseStyles(xml) {
  const custom = new Map()
  const numFmtRe = /<numFmt[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g
  let m = numFmtRe.exec(xml ?? '')
  while (m) {
    custom.set(Number(m[1]), unescapeXml(m[2]))
    m = numFmtRe.exec(xml ?? '')
  }
  const isDate = []
  const xfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml ?? '')
  const xfRe = /<xf(?:\s[^>]*)?>/g
  if (xfs) {
    let x = xfRe.exec(xfs[1])
    while (x) {
      const id = Number(attrs(x[0]).numFmtId ?? 0)
      const code = custom.get(id)
      const date = DATE_FMT_IDS.has(id) || (code ? DATE_FMT_RE.test(code) && !/general/i.test(code) : false)
      isDate.push(date)
      x = xfRe.exec(xfs[1])
    }
  }
  return isDate
}

/** Excel serial day -> "YYYY-MM-DD" (or with a time part). */
export function excelDate(serial, date1904 = false) {
  const value = Number(serial)
  if (!Number.isFinite(value) || value <= 0) return ''
  // Excel's 1900 calendar contains a phantom 1900-02-29, so serials below 60
  // sit one day earlier than the usual 1899-12-30 epoch.
  let epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)
  if (!date1904 && value < 60) epoch = Date.UTC(1899, 11, 31)
  const ms = epoch + Math.round(value * 86400000)
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
  const frac = value - Math.floor(value)
  if (frac < 1e-6) return day
  const minutes = Math.round(frac * 1440)
  return `${day} ${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
}

function parseSheet(xml, shared, dateStyles, info) {
  const rows = []
  let maxCol = -1
  const grid = []
  const rowRe = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g
  const cellRe = /<c(?:\s([^>]*))?(?:\/>|>([\s\S]*?)<\/c>)/g
  let rowMatch = rowRe.exec(xml)
  let r = 0
  while (rowMatch) {
    const rowAttrs = attrs(rowMatch[0].slice(0, rowMatch[0].indexOf('>') + 1))
    const rowAt = rowAttrs.r ? rowIndex(rowAttrs.r, rows.length) : rows.length
    const cells = []
    let cellMatch = cellRe.exec(rowMatch[1])
    while (cellMatch) {
      const head = cellMatch[1] ?? ''
      const body = cellMatch[2] ?? ''
      const cellAttrs = attrs(head)
      const at = cellAttrs.r ? colIndex(cellAttrs.r) : cells.length
      const type = cellAttrs.t ?? 'n'
      const rawV = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body)
      const rawIs = /<is>([\s\S]*?)<\/is>/.exec(body)
      let text = ''
      if (type === 's') {
        const idx = Number(unescapeXml(rawV?.[1] ?? ''))
        text = shared[idx] ?? ''
      } else if (type === 'inlineStr') {
        text = rawIs ? textNodes(rawIs[1]) : unescapeXml(rawV?.[1] ?? '')
      } else if (type === 'str') {
        text = unescapeXml(rawV?.[1] ?? '')
      } else if (type === 'b') {
        text = String(rawV?.[1] ?? '').trim() === '1' ? 'TRUE' : 'FALSE'
      } else if (type === 'e') {
        info.errors += 1
        text = ''
      } else if (rawV) {
        const raw = unescapeXml(rawV[1]).trim()
        const styleAt = Number(cellAttrs.s ?? -1)
        if (raw !== '' && dateStyles[styleAt] && Number.isFinite(Number(raw))) {
          info.dates += 1
          text = excelDate(raw, info.date1904)
        } else {
          text = raw
        }
      }
      cells[at] = text
      if (at > maxCol) maxCol = at
      cellMatch = cellRe.exec(rowMatch[1])
    }
    if (rowAt >= MAX_ROWS) {
      info.truncated = true
      break
    }
    grid[rowAt] = cells
    if (rowAt + 1 > r) r = rowAt + 1
    rowMatch = rowRe.exec(xml)
  }

  const width = Math.min(maxCol + 1, MAX_COLS)
  for (let i = 0; i < r; i += 1) {
    const source = grid[i] ?? []
    const row = new Array(width)
    for (let c = 0; c < width; c += 1) row[c] = source[c] ?? ''
    rows.push(row)
  }
  return rows
}

/**
 * Parse an .xlsx/.xlsm byte buffer into named sheets of display strings.
 */
export async function readWorkbook(input) {
  const files = await unzip(input)
  const workbook = textOf(files, 'xl/workbook.xml')
  if (!workbook) throw new Error('不是有效的 .xlsx：缺少 xl/workbook.xml')

  const date1904 = /<workbookPr[^>]*date1904="(1|true)"/i.test(workbook)
  const rels = new Map()
  const relXml = textOf(files, 'xl/_rels/workbook.xml.rels') ?? ''
  const relRe = /<Relationship[^>]*>/g
  let rel = relRe.exec(relXml)
  while (rel) {
    const a = attrs(rel[0])
    if (a.Id && a.Target) rels.set(a.Id, a.Target.replace(/^\/?xl\//, '').replace(/^\//, ''))
    rel = relRe.exec(relXml)
  }

  const sharedStrings = parseSharedStrings(textOf(files, 'xl/sharedStrings.xml'))
  const dateStyles = parseStyles(textOf(files, 'xl/styles.xml'))

  const sheets = []
  const warnings = []
  const sheetRe = /<sheet(?:\s[^>]*)?>/g
  let sheetMatch = sheetRe.exec(workbook)
  let order = 0
  while (sheetMatch && sheets.length < MAX_SHEETS) {
    const a = attrs(sheetMatch[0])
    const name = unescapeXml(a.name ?? `Sheet${order + 1}`)
    const rid = a['r:id'] ?? a.id
    const target = rels.get(rid) ?? `worksheets/sheet${order + 1}.xml`
    const path = target.startsWith('xl/') ? target : `xl/${target}`
    const xml = textOf(files, path)
    if (!xml) {
      warnings.push(`工作表「${name}」读取失败，已跳过`)
    } else {
      const info = { errors: 0, dates: 0, truncated: false, date1904 }
      const rows = parseSheet(xml, sharedStrings, dateStyles, info)
      if (info.truncated) warnings.push(`工作表「${name}」超过 ${MAX_ROWS} 行，已截断`)
      if (info.errors) warnings.push(`工作表「${name}」有 ${info.errors} 个公式错误单元格，按空值处理`)
      if (info.dates) warnings.push(`工作表「${name}」有 ${info.dates} 个日期单元格，按 ISO 日期文本导入（不会参与拟合）`)
      sheets.push({ name, rows })
    }
    order += 1
    sheetMatch = sheetRe.exec(workbook)
  }

  if (!sheets.length) throw new Error('这个工作簿里没有可读取的工作表')
  return { sheets, warnings }
}
