import { CommandError, type CommandContext, type CommandHandler } from '../Context.ts'
import {} from '../../FileSystem.ts'
import { decode } from '../Fs.ts'
import {} from '../Text.ts'
import { transform } from './archive.ts'
import {} from './util.ts'

type ZipEntry = {
  name: string
  method: number
  crc: number
  compressed: number
  size: number
  offset: number
  mtime: number
  mode: number
  directory: boolean
  comment: string
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const inflate = (data: Uint8Array) => transform(data, new DecompressionStream('deflate-raw'))

function fromDos(time: number, date: number): number {
  return new Date(
    ((date >> 9) & 0x7f) + 1980,
    ((date >> 5) & 0xf) - 1,
    date & 0x1f,
    (time >> 11) & 0x1f,
    (time >> 5) & 0x3f,
    (time & 0x1f) * 2,
  ).getTime()
}

export function readEntries(data: Uint8Array): { entries: ZipEntry[]; comment: string } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let end = -1
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 65535); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i
      break
    }
  }
  if (end < 0)
    throw new CommandError(
      'End-of-central-directory signature not found. Either this file is not a zipfile, or it constitutes one disk of a multi-part archive.',
      9,
    )
  let count = view.getUint16(end + 10, true)
  let offset = view.getUint32(end + 16, true)
  const comment = decode(data.subarray(end + 22, end + 22 + view.getUint16(end + 20, true)))
  if (
    (count === 0xffff || offset === 0xffffffff) &&
    end >= 20 &&
    view.getUint32(end - 20, true) === 0x07064b50
  ) {
    const record = Number(view.getBigUint64(end - 12, true))
    if (view.getUint32(record, true) === 0x06064b50) {
      count = Number(view.getBigUint64(record + 32, true))
      offset = Number(view.getBigUint64(record + 48, true))
    }
  }
  const entries: ZipEntry[] = []
  for (let i = 0; i < count; i++) {
    if (offset + 46 > data.length || view.getUint32(offset, true) !== 0x02014b50)
      throw new CommandError('bad zipfile offset (central directory)', 3)
    const flags = view.getUint16(offset + 8, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const nameBytes = data.subarray(offset + 46, offset + 46 + nameLength)
    const name = flags & 0x800 ? decode(nameBytes) : decode(nameBytes)
    let compressed = view.getUint32(offset + 20, true)
    let size = view.getUint32(offset + 24, true)
    let local = view.getUint32(offset + 42, true)
    let extra = offset + 46 + nameLength
    const extraEnd = extra + extraLength
    while (extra + 4 <= extraEnd) {
      const id = view.getUint16(extra, true)
      const length = view.getUint16(extra + 2, true)
      if (id === 0x0001) {
        let at = extra + 4
        if (size === 0xffffffff) {
          size = Number(view.getBigUint64(at, true))
          at += 8
        }
        if (compressed === 0xffffffff) {
          compressed = Number(view.getBigUint64(at, true))
          at += 8
        }
        if (local === 0xffffffff) local = Number(view.getBigUint64(at, true))
      }
      extra += 4 + length
    }
    const external = view.getUint32(offset + 38, true)
    const system = view.getUint8(offset + 5)
    const unixMode = system === 3 ? external >>> 16 : 0
    entries.push({
      name,
      method: view.getUint16(offset + 10, true),
      crc: view.getUint32(offset + 16, true),
      compressed,
      size,
      offset: local,
      mtime: fromDos(view.getUint16(offset + 12, true), view.getUint16(offset + 14, true)),
      mode: unixMode & 0o7777,
      directory:
        name.endsWith('/') || (unixMode & 0o170000) === 0o040000 || (external & 0x10) !== 0,
      comment: decode(data.subarray(extraEnd, extraEnd + commentLength)),
    })
    if (flags & 1) entries[entries.length - 1].method = -1
    offset = extraEnd + commentLength
  }
  return { entries, comment }
}

export async function contents(data: Uint8Array, entry: ZipEntry): Promise<Uint8Array> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (view.getUint32(entry.offset, true) !== 0x04034b50)
    throw new CommandError('bad zipfile offset (local header sig): ' + entry.name, 3)
  const start =
    entry.offset +
    30 +
    view.getUint16(entry.offset + 26, true) +
    view.getUint16(entry.offset + 28, true)
  const raw = data.subarray(start, start + entry.compressed)
  if (entry.method === 0) return raw
  if (entry.method === 8) return inflate(raw)
  if (entry.method === -1)
    throw new CommandError('skipping: ' + entry.name + ' (encrypted entries are not supported)', 81)
  throw new CommandError(
    'skipping: ' + entry.name + ' (unsupported compression method ' + entry.method + ')',
    81,
  )
}

export function unsafe(name: string): boolean {
  return name.startsWith('/') || name.split('/').includes('..')
}
