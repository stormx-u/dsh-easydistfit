/**
 * File intake for the data panel: .xlsx / .xlsm / .csv / .tsv / .txt -> table text.
 *
 * Everything here runs in the browser on a `File`-like object (`{ name, arrayBuffer() }`),
 * so the same code path serves the file picker, drag-and-drop and the Node tests.
 * The result is tab-separated text, which the panel's existing `parseTable()`
 * then turns into numeric columns — one intake path, one validation rule.
 *
 * Contract (see docs/DESIGN.md):
 *   readSpreadsheetFile(file) -> Promise<{ kind, text, sheetName, sheetNames, warnings }>
 */

import { readWorkbook } from './xlsx.js'

export const ACCEPT_ATTR = '.csv,.tsv,.txt,.xlsx,.xlsm,.xls'

/** Sheets are scored on the first rows only: enough to spot the data sheet. */
const SCORE_ROWS = 300

export function extensionOf(name) {
  const match = /\.([^.\\/]+)$/.exec(String(name ?? ''))
  return match ? match[1].toLowerCase() : ''
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** UTF-8 first; Chinese Excel often exports GBK, so fall back once. */
export function decodeText(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  try {
    return stripBom(new TextDecoder('utf-8', { fatal: true }).decode(view))
  } catch {
    try {
      return stripBom(new TextDecoder('gbk').decode(view))
    } catch {
      return stripBom(new TextDecoder('utf-8').decode(view))
    }
  }
}

function isNumericCell(value) {
  const text = String(value ?? '').trim()
  if (text === '') return false
  return Number.isFinite(Number(text.replace(/[,\s]/g, '')))
}

/** How good a candidate this sheet is as the fitted table. */
export function scoreSheet(sheet) {
  const rows = sheet.rows ?? []
  let numeric = 0
  let filled = 0
  const limit = Math.min(rows.length, SCORE_ROWS)
  for (let r = 0; r < limit; r += 1) {
    for (const cell of rows[r] ?? []) {
      if (String(cell ?? '').trim() === '') continue
      filled += 1
      if (isNumericCell(cell)) numeric += 1
    }
  }
  const named = /数据|数据表|data|sheet1|样品|样本/i.test(sheet.name ?? '') ? 120 : 0
  // Prefer a header row followed by numbers over a pure text sheet.
  const headerBonus = rows.length > 1 && rows[0].some((c) => !isNumericCell(c) && String(c ?? '').trim() !== '') ? 40 : 0
  return numeric + named + headerBonus + Math.min(filled, 400) / 100
}

export function pickSheet(sheets) {
  let best = sheets[0]
  let bestScore = -Infinity
  for (const sheet of sheets) {
    const score = scoreSheet(sheet)
    if (score > bestScore) {
      best = sheet
      bestScore = score
    }
  }
  return best
}

/** Dense string matrix -> TSV, trimming empty rows and trailing empty columns. */
export function rowsToTableText(rows) {
  const kept = (rows ?? []).filter((row) => Array.isArray(row) && row.some((c) => String(c ?? '').trim() !== ''))
  if (!kept.length) return ''
  let width = 0
  for (const row of kept) {
    for (let c = row.length - 1; c >= 0; c -= 1) {
      if (String(row[c] ?? '').trim() !== '') {
        if (c + 1 > width) width = c + 1
        break
      }
    }
  }
  return kept
    .map((row) => {
      const cells = []
      for (let c = 0; c < width; c += 1) cells.push(String(row[c] ?? '').replace(/[\t\r\n]/g, ' ').trim())
      return cells.join('\t')
    })
    .join('\n')
}

/**
 * Read a picked file into table text.
 * @param {{ name: string, arrayBuffer: () => Promise<ArrayBuffer> }} file
 */
export async function readSpreadsheetFile(file) {
  const name = String(file?.name ?? 'data')
  const ext = extensionOf(name)
  if (ext === 'xls') {
    throw new Error('不支持旧版 .xls（Excel 97-2003）：请在 Excel 里「另存为 .xlsx」后再导入')
  }
  const buffer = await file.arrayBuffer()
  if (ext === 'xlsx' || ext === 'xlsm') {
    const { sheets, warnings } = await readWorkbook(buffer)
    const sheet = pickSheet(sheets)
    const text = rowsToTableText(sheet.rows)
    if (!text) throw new Error(`工作表「${sheet.name}」是空的`)
    return {
      kind: 'workbook',
      text,
      sheetName: sheet.name,
      sheetNames: sheets.map((s) => s.name),
      warnings,
    }
  }
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt' || ext === '') {
    const text = decodeText(buffer)
    if (!text.trim()) throw new Error('文件是空的')
    return { kind: 'text', text, sheetName: '', sheetNames: [], warnings: [] }
  }
  throw new Error(`不支持的文件类型 .${ext}（支持 .xlsx / .xlsm / .csv / .tsv / .txt）`)
}

/** One-line summary shown under the data card after a successful import. */
export function describeImport(result, extra = {}) {
  const parts = []
  const name = extra.fileName ? `「${extra.fileName}」` : '文件'
  if (result.kind === 'workbook') {
    parts.push(`${name} · 工作表「${result.sheetName}」`)
    if (result.sheetNames.length > 1) parts.push(`共 ${result.sheetNames.length} 个工作表，已选用数据最多的一个`)
  } else {
    parts.push(`${name}`)
  }
  if (extra.columns) parts.push(`${extra.columns} 列`)
  if (extra.values) parts.push(`${extra.values} 个数值`)
  return parts.join(' · ')
}
