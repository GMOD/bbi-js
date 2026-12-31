import { expect, test } from 'vitest'

import { BigBed } from '../src/index.ts'

// bedToBigBed -type=bed4 -itemsPerSlot=1 over records at 50-60, 100-100 and
// 150-160, so the insertion sits in a block and an index entry of its own
const bb = new BigBed({ path: 'test/data/insertion.bb' })

async function names(start: number, end: number) {
  const feats = await bb.getFeatures('chr1', start, end)
  return feats.map(f => f.rest)
}

test('an insertion inside the window is returned', async () => {
  expect(await names(90, 110)).toEqual(['insertion'])
})

test('an insertion on either edge of the window is returned', async () => {
  expect(await names(0, 100)).toEqual(['before', 'insertion'])
  expect(await names(100, 200)).toEqual(['insertion', 'after'])
})

test('an insertion a base outside the window is not returned', async () => {
  expect(await names(90, 99)).toEqual([])
  expect(await names(101, 110)).toEqual([])
})

test('a record with a length that only abuts the window is not returned', async () => {
  expect(await names(60, 70)).toEqual([])
  expect(await names(40, 50)).toEqual([])
})

test('windows meeting at an insertion return it under one uniqueId', async () => {
  const [left, right] = await bb.getFeaturesMulti([
    { refName: 'chr1', start: 0, end: 100 },
    { refName: 'chr1', start: 100, end: 200 },
  ])
  expect(left!.at(-1)).toEqual(right![0])
})
