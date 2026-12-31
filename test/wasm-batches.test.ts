import { readFileSync } from 'node:fs'

import { expect, test } from 'vitest'

import { BigBed, BigWig } from '../src/index.ts'
import { splitForWasm } from '../src/unzip.ts'
import { BufferFilehandle } from './filehandle-double.ts'

// Claim a larger uncompressBufSize than the file needs, as one oversized record
// does in a real file. It changes how blocks are batched and nothing else.
function withBufSize(path: string, uncompressBufSize: number) {
  const buf = new Uint8Array(readFileSync(path))
  new DataView(buf.buffer).setUint32(52, uncompressBufSize, true)
  return new BufferFilehandle(buf)
}

test('a read whose blocks could unpack past 2 GiB does not trap', async () => {
  const path = 'test/data/extra_index_leaf_straddle.bb'
  // 32 adjacent blocks, so one call would reserve 2 GiB
  const filehandle = withBufSize(path, 64 * 1024 * 1024)
  const actual = await new BigBed({ filehandle }).getFeatures('chr1', 0, 1e9)
  expect(actual.length).toBeGreaterThan(0)
  expect(actual).toEqual(await new BigBed({ path }).getFeatures('chr1', 0, 1e9))
})

const path = 'test/data/ENCFF826FLP.bw'
const regions = [
  { refName: 'chr22', start: 0, end: 30_000_000 },
  { refName: 'chr22', start: 25_000_000, end: 60_000_000 },
]

test.each([
  ['base resolution', undefined],
  ['a zoom level', 0.01],
])('typed arrays match across batches at %s', async (_name, scale) => {
  // sixteen blocks to a batch
  const split = new BigWig({ filehandle: withBufSize(path, 4 * 1024 * 1024) })
  const whole = new BigWig({ path })
  const opts = { scale }
  const one = await split.getFeaturesAsArrays('chr22', 0, 60_000_000, opts)
  expect(one.starts.length).toBeGreaterThan(0)
  expect(one).toEqual(
    await whole.getFeaturesAsArrays('chr22', 0, 60_000_000, opts),
  )
  expect(await split.getFeaturesAsArraysMulti(regions, opts)).toEqual(
    await whole.getFeaturesAsArraysMulti(regions, opts),
  )
})

test('a batch holds only its own bytes, with blocks rebased to them', () => {
  const data = Uint8Array.from({ length: 30 }, (_, i) => i)
  const blocks = [
    { offset: 0, length: 5 },
    { offset: 8, length: 10 },
    { offset: 20, length: 10 },
  ]
  // two blocks to a batch
  const batches = [...splitForWasm(data, blocks, 32 * 1024 * 1024)]
  expect(batches.map(b => [b.offset, b.data.length])).toEqual([
    [0, 18],
    [20, 10],
  ])
  expect(batches[1]!.blocks).toEqual([{ offset: 0, length: 10 }])
  expect(batches[1]!.data[0]).toBe(20)
})

test('a block larger than a batch still gets a call', () => {
  const blocks = [
    { offset: 0, length: 1 },
    { offset: 1, length: 1 },
  ]
  expect([...splitForWasm(new Uint8Array(2), blocks, 2 ** 30)]).toHaveLength(2)
})
