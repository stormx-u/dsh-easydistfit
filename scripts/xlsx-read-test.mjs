/**
 * .xlsx / .csv intake — contract checks for src/client/ui/{zip,xlsx,spreadsheet}.js
 *
 * Runs in plain Node: the reader is browser code, but it only needs
 * DecompressionStream + TextDecoder, both of which Node provides.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { readWorkbook, excelDate } from '../src/client/ui/xlsx.js'
import {
  readSpreadsheetFile,
  rowsToTableText,
  pickSheet,
  decodeText,
  extensionOf,
  describeImport,
} from '../src/client/ui/spreadsheet.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(HERE, 'fixtures', 'sample.xlsx')

let passed = 0
const checks = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    checks.push(`PASS  ${name}`)
  } catch (err) {
    checks.push(`FAIL  ${name}\n      ${err.message}`)
    process.exitCode = 1
  }
}

async function fileFake(name, buffer) {
  return { name, arrayBuffer: async () => buffer }
}

const bytes = await readFile(FIXTURE)
const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
const workbook = await readWorkbook(buffer)

check('workbook exposes both sheets', () => {
  assert.equal(workbook.sheets.length, 2)
  assert.deepEqual(
    workbook.sheets.map((s) => s.name),
    ['数据', '说明'],
  )
})

const dataSheet = workbook.sheets[0]
check('data sheet has 13 dense rows of 4 columns', () => {
  assert.equal(dataSheet.rows.length, 13)
  assert.equal(dataSheet.rows[0].length, 4)
  assert.equal(dataSheet.rows[12].length, 4)
})

check('header row keeps Chinese labels', () => {
  assert.deepEqual(dataSheet.rows[0], ['木材', '塑料', '纤维', '日期'])
})

check('blank cells arrive as empty strings', () => {
  assert.equal(dataSheet.rows[3][1], '')
  assert.equal(dataSheet.rows[5][2], '')
})

check('text cells are preserved verbatim', () => {
  assert.equal(dataSheet.rows[12][2], 'N/A')
})

check('numbers keep their stored digits', () => {
  assert.equal(dataSheet.rows[1][0], '38.2')
  assert.equal(dataSheet.rows[1][2], '55.1')
})

check('date-formatted cells are converted to ISO text', () => {
  assert.match(dataSheet.rows[1][3], /^\d{4}-\d{2}-\d{2}$/)
})

check('date cells are reported as a warning', () => {
  assert.ok(workbook.warnings.some((w) => w.includes('日期')), workbook.warnings.join(' | '))
})

check('excelDate matches the 1900 epoch', () => {
  assert.equal(excelDate(45352), '2024-03-01')
  assert.equal(excelDate(1), '1900-01-01')
  assert.equal(excelDate(61), '1900-03-01')
  assert.equal(excelDate('x'), '')
})

check('pickSheet prefers the numeric data sheet', () => {
  assert.equal(pickSheet(workbook.sheets).name, '数据')
})

const text = rowsToTableText(dataSheet.rows)
check('rowsToTableText emits 13 tab-separated lines', () => {
  assert.equal(text.split('\n').length, 13)
  assert.equal(text.split('\n')[0], '木材\t塑料\t纤维\t日期')
})

check('text keeps one tab per column', () => {
  const cells = text.split('\n')[1].split('\t')
  assert.equal(cells.length, 4)
  assert.equal(cells[0], '38.2')
})

check('numeric columns survive the round trip', () => {
  const lines = text.split('\n').slice(1)
  const numeric = (index) =>
    lines.filter((line) => {
      const cell = String(line.split('\t')[index] ?? '').trim()
      return cell !== '' && Number.isFinite(Number(cell))
    }).length
  assert.equal(numeric(0), 12)
  assert.equal(numeric(1), 10)
  assert.equal(numeric(2), 10)
  assert.equal(numeric(3), 0)
})

const xlsxResult = await readSpreadsheetFile(await fileFake('木材数据.xlsx', buffer))
check('readSpreadsheetFile reads an .xlsx pick', () => {
  assert.equal(xlsxResult.kind, 'workbook')
  assert.equal(xlsxResult.sheetName, '数据')
  assert.equal(xlsxResult.sheetNames.length, 2)
  assert.equal(xlsxResult.text.split('\n').length, 13)
})

const csvBytes = Buffer.from('\uFEFF木材,塑料\n38.2,21.4\n40.1,22.8\n', 'utf8')
const csvResult = await readSpreadsheetFile(await fileFake('data.csv', csvBytes.buffer.slice(csvBytes.byteOffset, csvBytes.byteOffset + csvBytes.byteLength)))
check('csv pick strips the BOM and stays text', () => {
  assert.equal(csvResult.kind, 'text')
  assert.ok(csvResult.text.startsWith('木材,塑料'))
})

check('GBK text decodes when UTF-8 fails', () => {
  const gbk = Buffer.from([0xc4, 0xbe, 0xb2, 0xc4]) // 木材 in GBK
  assert.equal(decodeText(gbk), '木材')
})

check('legacy .xls is refused with a readable message', async () => {
  await assert.rejects(
    () => readSpreadsheetFile({ name: 'old.xls', arrayBuffer: async () => buffer }),
    /另存为 \.xlsx/,
  )
})

check('unknown extension is refused', async () => {
  await assert.rejects(
    () => readSpreadsheetFile({ name: 'notes.docx', arrayBuffer: async () => buffer }),
    /不支持的文件类型/,
  )
})

check('garbage bytes are not mistaken for a workbook', async () => {
  const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer
  await assert.rejects(() => readWorkbook(junk), /不是有效的 \.xlsx/)
})

check('extensionOf is case-insensitive', () => {
  assert.equal(extensionOf('A.XLSX'), 'xlsx')
  assert.equal(extensionOf('no-extension'), '')
})

check('describeImport names the sheet and counts columns', () => {
  const note = describeImport(xlsxResult, { fileName: '木材数据.xlsx', columns: 3, values: 32 })
  assert.ok(note.includes('木材数据.xlsx'))
  assert.ok(note.includes('数据'))
  assert.ok(note.includes('3 列'))
})

check('readWorkbook rejects a missing workbook.xml', async () => {
  await assert.rejects(() => readWorkbook(new Uint8Array([0x50, 0x4b]).buffer), /不是有效的/)
})

console.log(checks.join('\n'))
console.log(`\n${passed}/${checks.length} xlsx intake checks green`)
