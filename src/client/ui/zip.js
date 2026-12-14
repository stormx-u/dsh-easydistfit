/**
 * Minimal ZIP reader — just enough for Office Open XML containers (.xlsx/.xlsm).
 *
 * The plugin ships no third-party dependency, so this walks the central
 * directory itself and inflates entries with the platform `DecompressionStream`
 * (`deflate-raw`). Only the two methods Office actually emits are supported:
 * stored (0) and deflate (8). Anything else throws, and the caller surfaces a
 * readable error instead of a stack trace.
 *
 * Contract (see docs/DESIGN.md):
 *   unzip(bytes: ArrayBuffer | Uint8Array) -> Promise<Map<string, Uint8Array>>
 */

const SIG_EOCD = 0x06054b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50

/** Entries larger than this are refused — an .xlsx sheet never needs more. */
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024

function toBytes(input) {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  throw new TypeError('unzip: expected an ArrayBuffer or a typed array')
}

function findEocd(view) {
  // The end-of-central-directory record is last, but a ZIP comment may follow.
  const start = Math.max(0, view.byteLength - 22 - 0xffff)
  for (let offset = view.byteLength - 22; offset >= start; offset -= 1) {
    if (view.getUint32(offset, true) === SIG_EOCD) return offset
  }
  return -1
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('浏览器不支持 DecompressionStream，无法解压 .xlsx；请改用 CSV')
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  const buffer = await new Response(stream).arrayBuffer()
  return new Uint8Array(buffer)
}

/**
 * Read every entry of a ZIP container into a path -> bytes map.
 * Directory entries (paths ending in "/") are skipped.
 */
export async function unzip(input) {
  const bytes = toBytes(input)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = findEocd(view)
  if (eocd < 0) throw new Error('不是有效的 .xlsx 文件（找不到 ZIP 目录）')

  const count = view.getUint16(eocd + 10, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  const decoder = new TextDecoder('utf-8')
  const files = new Map()

  let cursor = cdOffset
  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > view.byteLength || view.getUint32(cursor, true) !== SIG_CENTRAL) break
    const method = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength))
    cursor += 46 + nameLength + extraLength + commentLength

    if (name.endsWith('/')) continue
    if (uncompressedSize > MAX_ENTRY_BYTES) continue
    if (localOffset + 30 > view.byteLength || view.getUint32(localOffset, true) !== SIG_LOCAL) continue

    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = bytes.subarray(dataStart, dataStart + compressedSize)

    if (method === 0) files.set(name, data)
    else if (method === 8) files.set(name, await inflateRaw(data))
    else throw new Error(`不支持的压缩方式 ${method}（${name}）`)
  }

  if (files.size === 0) throw new Error('压缩包是空的，或文件已损坏')
  return files
}

/** Decode one entry as UTF-8 text, or null when the entry is absent. */
export function textOf(files, name) {
  const bytes = files.get(name)
  if (!bytes) return null
  return new TextDecoder('utf-8').decode(bytes)
}
