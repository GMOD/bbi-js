import { readFileSync } from 'node:fs'

import { expect, test } from 'vitest'

import { BigWig } from '../src/index.ts'
import { FilehandleDouble } from './filehandle-double.ts'

class BufferFilehandle extends FilehandleDouble {
  private buf: Uint8Array<ArrayBuffer>
  constructor(buf: Uint8Array<ArrayBuffer>) {
    super()
    this.buf = buf
  }
  read(length: number, position: number) {
    return Promise.resolve(this.buf.subarray(position, position + length))
  }
}

test('rejects on bad magic number', async () => {
  const buf = new Uint8Array(2048)
  new DataView(buf.buffer).setInt32(0, 0xdeadbeef, true)
  const ti = new BigWig({ filehandle: new BufferFilehandle(buf) })
  await expect(ti.getHeader()).rejects.toThrow(/not a BigWig\/BigBed file/)
})

test('reads a file without a total summary, as old version-1 files are', async () => {
  const buf = new Uint8Array(readFileSync('test/data/volvox.bw'))
  new DataView(buf.buffer).setBigUint64(44, 0n, true) // totalSummaryOffset
  const withoutSummary = new BigWig({ filehandle: new BufferFilehandle(buf) })
  const original = new BigWig({ path: 'test/data/volvox.bw' })

  const header = await withoutSummary.getHeader()
  expect(header.totalSummaryOffset).toBe(0)
  expect((await original.getHeader()).totalSummaryOffset).not.toBe(0)
  expect(header.totalSummary).toEqual({
    basesCovered: 0,
    scoreMin: 0,
    scoreMax: 0,
    scoreSum: 0,
    scoreSumSquares: 0,
  })
  expect(await withoutSummary.getFeatures('ctgA', 0, 50000)).toEqual(
    await original.getFeatures('ctgA', 0, 50000),
  )
})

test('rejects with a clear error when totalSummaryOffset is past EOF', async () => {
  // Truncated/corrupt file: the header points the totalSummary struct past the
  // last byte. Used to surface as a bare DataView "Start offset N is outside
  // the bounds of the buffer".
  const buf = new Uint8Array(2048)
  const view = new DataView(buf.buffer)
  view.setInt32(0, 0x888ffc26, true) // BIG_WIG_MAGIC, little-endian
  view.setUint32(44, 1_000_000, true) // totalSummaryOffset
  const ti = new BigWig({ filehandle: new BufferFilehandle(buf) })
  await expect(ti.getHeader()).rejects.toThrow(
    /totalSummary at offset 1000000 extends past the end of the file \(2048 bytes\), file may be truncated or corrupt/,
  )
})
