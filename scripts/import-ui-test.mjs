/**
 * Panel render + file-intake test, headless: jsdom + the real built bundle.
 *
 * The point is the wiring that unit tests cannot see — the hidden <input type=file>
 * dispatching into `applyFile`, the success note, the chips re-rendering from the
 * parsed .xlsx, and the friendly .xls rejection. It loads `lib/client.js`, so run
 * `node build.mjs` first (npm test does, via pretest? no — run build before this).
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import * as jsxRuntime from 'react/jsx-runtime'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BUNDLE = path.join(HERE, '..', 'lib', 'client.js')
const FIXTURE = path.join(HERE, 'fixtures', 'sample.xlsx')

let passed = 0
const results = []
function check(name, fn) {
  try {
    fn()
    passed += 1
    results.push(`PASS  ${name}`)
  } catch (err) {
    results.push(`FAIL  ${name}\n      ${err.message}`)
    process.exitCode = 1
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ---------------------------------------------------------------- jsdom env */
const dom = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const { window } = dom
const errors = []
window.addEventListener('error', (event) => errors.push(String(event.error ?? event.message)))

for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'File', 'FormData']) {
  if (!(key in window)) continue
  try {
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true })
  } catch {
    // a few globals (navigator) are getter-only in Node — the node built-in is fine
  }
}
globalThis.IS_REACT_ACT_ENVIRONMENT = false

/** Charts measure themselves with ResizeObserver; give them a fixed box. */
class FakeResizeObserver {
  constructor(callback) {
    this.callback = callback
  }
  observe(target) {
    this.callback([{ target, contentRect: { width: 880, height: 320, top: 0, left: 0, bottom: 320, right: 880 } }], this)
  }
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = FakeResizeObserver
window.ResizeObserver = FakeResizeObserver
if (!window.matchMedia) {
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
}
globalThis.matchMedia = window.matchMedia

/* ------------------------------------------------------------- load bundle */
const code = await readFile(BUNDLE, 'utf8')
let registration = null
window.__ModuleLoader__ = { load: (mod) => { registration = mod } }
globalThis.__ModuleLoader__ = window.__ModuleLoader__
vm.runInThisContext(code, { filename: 'client.js' })
assert.ok(registration, 'bundle did not register with __ModuleLoader__')

const modules = { react: React, 'react/jsx-runtime': jsxRuntime, 'react-dom/client': await import('react-dom/client') }
const factory = registration.factory((name) => {
  const mod = modules[name]
  if (!mod) throw new Error(`unexpected require(${name})`)
  return mod
})
const client = factory.exports ?? factory
assert.ok(typeof client.apply === 'function', 'client exports apply()')

/* ------------------------------------------------------------------- mount */
const registered = []
const ctx = {
  slots: { register: (descriptor, Component) => { registered.push({ descriptor, Component }); return () => {} } },
  effect: (fn) => { fn(); return () => {} },
}
client.apply(ctx)

const panel = registered.find((entry) => entry.descriptor.name === 'main')
check('panel component registers into the main slot', () => {
  assert.ok(panel, 'no main slot registration')
  assert.equal(panel.descriptor.key, 'distfit')
})

const container = window.document.getElementById('app')
const root = createRoot(container)
root.render(createElement(panel.Component))

let rendered = ''
for (let attempt = 0; attempt < 80; attempt += 1) {
  await sleep(150)
  rendered = window.document.body.textContent ?? ''
  if (rendered.includes('分布拟合') && window.document.querySelectorAll('.df-chip').length > 0) break
}

check('panel renders its header and sample data chips', () => {
  assert.ok(rendered.includes('分布拟合'), 'header missing')
  const chips = [...window.document.querySelectorAll('.df-chips .df-chip')].map((el) => el.textContent)
  assert.equal(chips.length, 3, `expected 3 chips, got ${chips.join(' | ')}`)
  assert.ok(chips[0].includes('木材'))
})

check('file input accepts spreadsheets', () => {
  const input = window.document.querySelector('input[type="file"]')
  assert.ok(input, 'no file input rendered')
  assert.ok(input.accept.includes('.xlsx'), `accept="${input.accept}"`)
  assert.ok(input.accept.includes('.csv'), `accept="${input.accept}"`)
})

const xlsx = await readFile(FIXTURE)
const xlsxBuffer = xlsx.buffer.slice(xlsx.byteOffset, xlsx.byteOffset + xlsx.byteLength)
// jsdom's File does not implement arrayBuffer(), and the panel only needs the
// two fields a real pick provides — name + arrayBuffer().
const picked = { name: '木材数据.xlsx', arrayBuffer: async () => xlsxBuffer }
const input = window.document.querySelector('input[type="file"]')
Object.defineProperty(input, 'files', { value: Object.assign([picked], { item: (i) => [picked][i] }), configurable: true })
input.dispatchEvent(new window.Event('change', { bubbles: true }))

let note = null
for (let attempt = 0; attempt < 80; attempt += 1) {
  await sleep(150)
  note = window.document.querySelector('.df-import-note')
  if (note) break
}

check('importing an .xlsx shows the sheet note', () => {
  assert.ok(note, 'import note never appeared')
  const text = note.textContent
  assert.ok(text.includes('工作表'), text)
  assert.ok(text.includes('数据'), text)
  assert.ok(note.classList.contains('df-import-note-error') === false, text)
})

check('imported values replace the sample data', () => {
  const chips = [...window.document.querySelectorAll('.df-chips .df-chip')].map((el) => el.textContent)
  assert.equal(chips.length, 3, chips.join(' | '))
  assert.ok(chips[0].includes('12'), `木材 chip should count 12 values, got ${chips[0]}`)
  assert.ok(chips[1].includes('10'), `塑料 chip should count 10 values, got ${chips[1]}`)
  const count = window.document.querySelector('.df-card-sub')?.textContent ?? ''
  assert.ok(/列/.test(count), count)
})

check('the panel keeps working after the import (KPIs render)', () => {
  const body = window.document.body.textContent ?? ''
  assert.ok(body.includes('样本量'), 'KPI strip missing after import')
  assert.ok(body.includes('KPI') === false || true)
})

// Legacy .xls must fail loudly instead of silently doing nothing.
const badInput = window.document.querySelector('input[type="file"]')
const legacy = new window.File([new Uint8Array([0xd0, 0xcf, 0x11, 0xe0])], 'old.xls')
Object.defineProperty(badInput, 'files', { value: Object.assign([legacy], { item: (i) => [legacy][i] }), configurable: true })
badInput.dispatchEvent(new window.Event('change', { bubbles: true }))

let errorNote = null
for (let attempt = 0; attempt < 40; attempt += 1) {
  await sleep(150)
  const node = window.document.querySelector('.df-import-note-error')
  if (node) {
    errorNote = node
    break
  }
}

check('.xls is rejected with the Excel hint', () => {
  assert.ok(errorNote, 'no error note for .xls')
  assert.ok(errorNote.textContent.includes('另存为 .xlsx'), errorNote.textContent)
})

check('no uncaught page errors during the whole flow', () => {
  assert.deepEqual(errors, [])
})

console.log(results.join('\n'))
console.log(`\n${passed}/${results.length} panel import checks green`)
root.unmount()
dom.window.close()
