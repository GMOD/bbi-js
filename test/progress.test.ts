import { LocalFile } from 'generic-filehandle2'
import { expect, test } from 'vitest'

import { BigBed, BigWig, parseBigWig } from '../src/index.ts'
import { FilehandleDouble } from './filehandle-double.ts'

import type { FilehandleOptions } from 'generic-filehandle2'

class OptionsRecorder extends FilehandleDouble {
  private file: LocalFile
  readonly seen: FilehandleOptions[] = []
  constructor(path: string) {
    super()
    this.file = new LocalFile(path)
  }
  read(length: number, position: number, opts: FilehandleOptions = {}) {
    this.seen.push(opts)
    return this.file.read(length, position)
  }
}

function recorder() {
  const calls: [number, number][] = []
  return {
    calls,
    onProgress: (downloaded: number, total: number) => {
      calls.push([downloaded, total])
    },
  }
}

test('onProgress starts at 0 and finishes at the total', async () => {
  const bw = new BigWig({ path: 'test/data/volvox.bw' })
  const { calls, onProgress } = recorder()
  await bw.getFeatures('ctgA', 0, 50000, { onProgress })

  expect(calls.length).toBeGreaterThan(1)
  const total = calls[0]![1]
  expect(total).toBeGreaterThan(0)
  expect(calls[0]).toEqual([0, total])
  expect(calls.at(-1)).toEqual([total, total])
  // monotonically increasing, never past the total, total never changes
  for (let i = 1; i < calls.length; i++) {
    expect(calls[i]![1]).toBe(total)
    expect(calls[i]![0]).toBeGreaterThanOrEqual(calls[i - 1]![0])
    expect(calls[i]![0]).toBeLessThanOrEqual(total)
  }
})

// A query that reaches no blocks used to report nothing at all for an unknown
// refName but (0, 0) for an in-range empty region, so a caller driving a
// progress bar never saw it complete.
test.each([
  ['unknown refName', 'nonexistent', 0, 1000],
  ['region past the end of the ref', 'ctgA', 40_000_000, 40_001_000],
  ['degenerate range', 'ctgA', 5000, 5000],
] as const)('onProgress reports (0, 0) for %s', async (_name, ref, s, e) => {
  const bw = new BigWig({ path: 'test/data/volvox.bw' })
  const { calls, onProgress } = recorder()
  const feats = await bw.getFeatures(ref, s, e, { onProgress })
  expect(feats).toEqual([])
  expect(calls).toEqual([[0, 0]])
})

test('onProgress behaves the same for the typed-array and multi readers', async () => {
  const bw = new BigWig({ path: 'test/data/volvox.bw' })

  const arrays = recorder()
  await bw.getFeaturesAsArrays('ctgA', 0, 50000, {
    onProgress: arrays.onProgress,
  })
  const arraysTotal = arrays.calls[0]![1]
  expect(arraysTotal).toBeGreaterThan(0)
  expect(arrays.calls.at(-1)).toEqual([arraysTotal, arraysTotal])

  const multi = recorder()
  await bw.getFeaturesMulti(
    [
      { refName: 'ctgA', start: 0, end: 50000 },
      { refName: 'nonexistent', start: 0, end: 1000 },
    ],
    { onProgress: multi.onProgress },
  )
  const multiTotal = multi.calls[0]![1]
  expect(multiTotal).toBe(arraysTotal)
  expect(multi.calls.at(-1)).toEqual([multiTotal, multiTotal])
})

// bbi reports block progress itself; a filehandle also handed onProgress would
// report every read a second time
test.each([
  [
    'getFeatures',
    (bw: BigWig, onProgress: () => void) =>
      bw.getFeatures('ctgA', 0, 50000, { onProgress }),
  ],
  [
    'getFeaturesAsArrays',
    (bw: BigWig, onProgress: () => void) =>
      bw.getFeaturesAsArrays('ctgA', 0, 50000, { onProgress }),
  ],
  [
    'getFeaturesMulti',
    (bw: BigWig, onProgress: () => void) =>
      bw.getFeaturesMulti(
        [
          { refName: 'ctgA', start: 0, end: 20000 },
          { refName: 'ctgA', start: 30000, end: 50000 },
        ],
        { onProgress },
      ),
  ],
  [
    'getFeaturesAsArraysMulti',
    (bw: BigWig, onProgress: () => void) =>
      bw.getFeaturesAsArraysMulti(
        [
          { refName: 'ctgA', start: 0, end: 20000 },
          { refName: 'ctgA', start: 30000, end: 50000 },
        ],
        { onProgress },
      ),
  ],
] as const)('%s never hands onProgress to the filehandle', async (_, run) => {
  const filehandle = new OptionsRecorder('test/data/volvox.bw')
  await run(new BigWig({ filehandle }), () => undefined)
  expect(filehandle.seen.length).toBeGreaterThan(0)
  for (const opts of filehandle.seen) {
    expect(opts).not.toHaveProperty('onProgress')
  }
})

test('BigBed getFeatures never hands onProgress to the filehandle', async () => {
  const filehandle = new OptionsRecorder('test/data/volvox.bb')
  await new BigBed({ filehandle }).getFeatures('ctgA', 0, 50000, {
    onProgress: () => undefined,
  })
  expect(filehandle.seen.length).toBeGreaterThan(0)
  for (const opts of filehandle.seen) {
    expect(opts).not.toHaveProperty('onProgress')
  }
})

test('parseBigWig reports one cumulative run across every chromosome', async () => {
  const bw = new BigWig({ path: 'test/data/cDC.bw' })
  const header = await bw.getHeader()
  const sizes = await Promise.all(
    Object.values(header.refsByNumber).map(ref =>
      bw.getRegionByteSize(ref.name, 0, ref.length),
    ),
  )
  const expectedTotal = sizes.reduce((a, b) => a + b, 0)
  expect(sizes.filter(size => size > 0).length).toBeGreaterThan(1)

  const { calls, onProgress } = recorder()
  await parseBigWig(bw, { onProgress })

  expect(calls[0]).toEqual([0, expectedTotal])
  expect(calls.at(-1)).toEqual([expectedTotal, expectedTotal])
  for (let i = 1; i < calls.length; i++) {
    expect(calls[i]![1]).toBe(expectedTotal)
    expect(calls[i]![0]).toBeGreaterThanOrEqual(calls[i - 1]![0])
  }
})
