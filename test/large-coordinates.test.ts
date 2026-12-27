import { deflateSync } from 'node:zlib'

import { describe, expect, test } from 'vitest'

import { BlockView } from '../src/block-view.ts'
import { ArrayFeatureView, BigBed, BigWig } from '../src/index.ts'
import { BufferFilehandle } from './filehandle-double.ts'

// The format stores coordinates as uint32, and a lungfish chromosome runs past
// the 2^31 an int32 holds
const CHROM_LENGTH = 4_000_000_000
const START = 3_000_000_000
const END = START + 100

const CHROM_TREE = 64
const INDEX = CHROM_TREE + 32 + 4 + 1 + 8

// A file of one chromosome, "a", and one data block, compressed if
// uncompressBufSize is above 0
function bbiFile(magic: number, block: Uint8Array, uncompressBufSize = 0) {
  const data = INDEX + 48 + 4 + 32
  const bytes = new Uint8Array(data + block.length)
  const dv = new DataView(bytes.buffer)
  const uint32s = (offset: number, values: number[]) => {
    for (const [i, value] of values.entries()) {
      dv.setUint32(offset + i * 4, value, true)
    }
  }
  dv.setUint32(0, magic, true)
  dv.setUint16(4, 4, true)
  uint32s(8, [CHROM_TREE, 0, data, 0, INDEX, 0])
  uint32s(52, [uncompressBufSize])

  // B+ tree header (blockSize 1, keySize 1, valSize 8), then its one leaf
  uint32s(CHROM_TREE, [0x78ca8c91, 1, 1, 8, 1])
  dv.setUint8(CHROM_TREE + 32, 1)
  dv.setUint16(CHROM_TREE + 34, 1, true)
  dv.setUint8(CHROM_TREE + 36, 'a'.charCodeAt(0))
  uint32s(CHROM_TREE + 37, [0, CHROM_LENGTH])

  // R-tree header, then its one leaf
  uint32s(INDEX, [0x2468ace0, 1])
  dv.setUint8(INDEX + 48, 1)
  dv.setUint16(INDEX + 50, 1, true)
  uint32s(INDEX + 52, [0, START, 0, END, data, 0, block.length, 0])

  bytes.set(block, data)
  return new BufferFilehandle(bytes)
}

function bigWigSection(type: number, record: number[], score: number) {
  const block = new Uint8Array(24 + record.length * 4 + 4)
  const dv = new DataView(block.buffer)
  for (const [i, value] of [0, START, END, 100, 100].entries()) {
    dv.setUint32(i * 4, value, true)
  }
  dv.setUint8(20, type)
  dv.setUint16(22, 1, true)
  for (const [i, value] of record.entries()) {
    dv.setUint32(24 + i * 4, value, true)
  }
  dv.setFloat32(24 + record.length * 4, score, true)
  return block
}

test('a BigBed record past 2^31 is found and reads unsigned', async () => {
  const rest = new TextEncoder().encode('gene\0')
  const block = new Uint8Array(12 + rest.length)
  new DataView(block.buffer).setUint32(4, START, true)
  new DataView(block.buffer).setUint32(8, END, true)
  block.set(rest, 12)
  const bb = new BigBed({ filehandle: bbiFile(0x8789f2eb, block) })
  expect(await bb.getFeatures('a', START, END)).toMatchObject([
    { start: START, end: END, rest: 'gene' },
  ])
})

const SECTIONS: [string, number, number[]][] = [
  ['bedGraph', 1, [START, END]],
  ['variableStep', 2, [START]],
  ['fixedStep', 3, []],
]

test.each(SECTIONS)(
  'a BigWig %s record past 2^31 is found and reads unsigned',
  async (_name, type, record) => {
    const bw = new BigWig({
      filehandle: bbiFile(0x888ffc26, bigWigSection(type, record, 5)),
    })
    expect(await bw.getFeatures('a', START, END)).toEqual([
      { start: START, end: END, score: 5 },
    ])
  },
)

// A query wholly past 2^31, and two that cross it
const WINDOWS = [
  { refName: 'a', start: START, end: END },
  { refName: 'a', start: -10, end: END },
  { refName: 'a', start: 0, end: Infinity },
]
// Two regions take the JS parser; one takes the wasm parser if the file is
// compressed. Both pack int32s a caller reads back as uint32.
const NOWHERE = { refName: 'a', start: 0, end: 10 }
const REQUESTS = WINDOWS.flatMap(window => [[window], [window, NOWHERE]])

const unsigned = (positions: Int32Array) => [...Uint32Array.from(positions)]

describe.each(['compressed', 'uncompressed'])('a %s BigWig', compression => {
  const fileOf = (block: Uint8Array) =>
    compression === 'compressed'
      ? bbiFile(0x888ffc26, deflateSync(block), block.length)
      : bbiFile(0x888ffc26, block)

  test.each(SECTIONS)(
    '%s record past 2^31 is found as typed arrays',
    async (_name, type, record) => {
      const bw = new BigWig({
        filehandle: fileOf(bigWigSection(type, record, 5)),
      })
      for (const regions of REQUESTS) {
        const arrays = await bw.getFeaturesAsArraysMulti(regions)
        expect(unsigned(arrays.starts)).toEqual([START])
        expect(unsigned(arrays.ends)).toEqual([END])
        expect(new ArrayFeatureView(arrays, '', 'a').get(0, 'start')).toBe(
          START,
        )
      }
    },
  )

  test('zoom record past 2^31 is found as typed arrays', async () => {
    const block = new Uint8Array(32)
    const dv = new DataView(block.buffer)
    for (const [i, value] of [0, START, END, 100].entries()) {
      dv.setUint32(i * 4, value, true)
    }
    const view = new BlockView(
      fileOf(block),
      { a: 0 },
      INDEX,
      compression === 'compressed' ? block.length : 0,
      'summary',
    )
    for (const regions of REQUESTS) {
      const { starts, ends } = await view.readWigDataAsArraysMulti(regions)
      expect(unsigned(starts)).toEqual([START])
      expect(unsigned(ends)).toEqual([END])
    }
  })
})
