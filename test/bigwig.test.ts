import { LocalFile } from 'generic-filehandle2'
import { expect, test, vi } from 'vitest'

import { BigWig, parseBigWig } from '../src/index.ts'

import type { BigWigHeaderWithRefNames } from '../src/index.ts'

interface ExtendedHeader extends BigWigHeaderWithRefNames {
  iWasMemoized: boolean
}

test('loads bedgraph bigwig file', async () => {
  const ti = new BigWig({ path: 'test/data/volvox.bw' })
  const feats1 = await ti.getFeatures('ctgA', 0, 100, { scale: 1 })
  const feats2 = await ti.getFeatures('ctgA', 0, 100, { scale: 0.01 })
  const feats3 = await ti.getFeatures('ctgA', 0, 100, { scale: 0.001 })
  const feats4 = await ti.getFeatures('ctgA', 2000, 2100, { scale: 0.001 })
  expect(feats1).toMatchSnapshot()
  expect(feats2).toMatchSnapshot()
  expect(feats3).toMatchSnapshot()
  expect(feats4).toMatchSnapshot()
})

// this originally failed due to complexity of the old range-merging code
// https://github.com/GMOD/bbi-js/issues/59
test('sorted names', async () => {
  const ti = new BigWig({
    path: 'test/data/example_bigwig_unsorted_with_error_small.bw',
  })
  const feats1 = await ti.getFeatures('chr3', 0, 820982, { scale: 1 })
  expect(feats1.length).toBeGreaterThan(0)
  expect(feats1).toMatchSnapshot()
})

test('loads variable step bigwig', async () => {
  const ti = new BigWig({ path: 'test/data/variable_step.bw' })
  const feats1 = await ti.getFeatures('chr1', 0, 51, { scale: 1 })
  const feats2 = await ti.getFeatures('chr1', 0, 52, { scale: 1 })
  expect(feats1).toMatchSnapshot()
  expect(feats1.at(-1)?.start).toEqual(47)
  expect(feats2.at(-1)?.start).toEqual(51)
})
test('loads simple fixedstep bigwig', async () => {
  const ti = new BigWig({ path: 'test/data/volvox_microarray.bw' })
  const feats1 = await ti.getFeatures('ctgA', 0, 1000, { scale: 1 })
  const feats2 = await ti.getFeatures('ctgA', 0, 1000, { scale: 0.01 })
  const feats3 = await ti.getFeatures('ctgA', 0, 1000, { scale: 0.001 })
  const feats4 = await ti.getFeatures('ctgA', 2000, 2100, { scale: 0.001 })
  expect(feats1).toMatchSnapshot()
  expect(feats2).toMatchSnapshot()
  expect(feats3).toMatchSnapshot()
  expect(feats4).toMatchSnapshot()
})
test('loads fixedstep bigwig with starts', async () => {
  const ti = new BigWig({ path: 'test/data/fixedStep.bw' })
  const feats1 = await ti.getFeatures('chr1', 0, 1000, { scale: 1 })
  const feats2 = await ti.getFeatures('chr1', 11000, 12000, { scale: 1 })
  expect(feats1).toMatchSnapshot()
  expect(feats2).toMatchSnapshot()
})
test('inside file deeply', async () => {
  const ti = new BigWig({ path: 'test/data/volvox.bw' })
  const feats5 = await ti.getFeatures('ctgA', 20000, 21000)
  expect(feats5.slice(10, 20)).toMatchSnapshot()
})

test('missing data', async () => {
  const ti = new BigWig({ path: 'test/data/volvox.bw' })
  const feats = await ti.getFeatures('ctgA', 4200, 5600)
  expect(feats.length).toEqual(1400)
  expect(feats.slice(10, 20)).toMatchSnapshot()
  expect(feats.slice(1000, 1010)).toMatchSnapshot()
})

test('loads a larger bigwig file at different scales', async () => {
  const ti = new BigWig({ path: 'test/data/cow.bw' })
  const s = 2000000
  const e = 2100000
  const f1 = await ti.getFeatures('GK000001.2', s, e, { scale: 1 })
  const f2 = await ti.getFeatures('GK000001.2', s, e, { scale: 0.01 })
  const f3 = await ti.getFeatures('GK000001.2', s, e, { scale: 0.001 })
  const f4 = await ti.getFeatures('GK000001.2', s, e, { scale: 0.001 })
  const f5 = await ti.getFeatures('GK000001.2', s, e, { scale: 0.00001 })
  const f4max = Math.max(...f4.map(s => s.score || 0))
  const f5max = Math.max(...f5.map(s => s.maxScore || 0))
  expect(f4max).toEqual(f5max)
  expect(f5).toMatchSnapshot() // summary block
  expect(f1.slice(10, 20)).toMatchSnapshot()
  expect(f2.slice(10, 20)).toMatchSnapshot()
  expect(f3.slice(10, 20)).toMatchSnapshot()
  expect(f4.slice(10, 20)).toMatchSnapshot()
})

// refName mapping is the caller's job (the removed renameRefSeqs option applied
// itself to both the header's names and the query name, so the names getHeader
// reported were not the names you could query with). the header exposes the
// file's own names, so a caller-side map composes predictably
test('caller-side refName mapping', async () => {
  const ti = new BigWig({ path: 'test/data/volvox.bw' })
  const toFileName = (ref: string) => ref.replace('contig', 'ctg')
  const { refsByName } = await ti.getHeader()
  expect(Object.keys(refsByName)).toEqual(['ctgA'])
  const feats = await ti.getFeatures(toFileName('contigA'), 4200, 5600)
  expect(feats.length).toEqual(1400)
})

test('matches bigWigToBedGraph', async () => {
  const ti = new BigWig({ path: 'test/data/cow.bw' })
  const feats = await ti.getFeatures('GK000001.2', 1000000, 1001000)

  // match bigWigToBedGraph output approximately, the start and ends are not
  // clipped like bedGraphToBigWig does though
  expect(feats).toEqual(
    `GK000001.2\t999003\t1000189\t0
    GK000001.2\t1000189\t1000210\t1
    GK000001.2\t1000210\t1000245\t2
    GK000001.2\t1000245\t1000276\t1
    GK000001.2\t1000276\t1000716\t0
    GK000001.2\t1000716\t1000803\t2
    GK000001.2\t1000803\t1000933\t0
    GK000001.2\t1000933\t1000972\t2
    GK000001.2\t1000972\t1000977\t1
    GK000001.2\t1000977\t1001000\t0`
      .split('\n')
      .map(s => s.split('\t'))
      .map(cols => ({
        start: +cols[1]!,
        end: +cols[2]!,
        score: +cols[3]!,
      })),
  )
})

test('test memoize', async () => {
  const ti = new BigWig({ path: 'test/data/cow.bw' })
  const ret = (await ti.getHeader()) as ExtendedHeader
  ret.iWasMemoized = true
  const ret2 = (await ti.getHeader()) as ExtendedHeader
  expect(ret2.iWasMemoized).toEqual(true)
})

// xtest('abort loading a bigwig file', async () => {
//   const ti = new BigWig({ path: 'test/data/volvox.bw' })
//   const aborter = new AbortController()
//   const indexDataP = ti.getHeader({ signal: aborter.signal })
//   aborter.abort()
//   await expect(indexDataP).rejects.toThrow(/aborted/)
//   const header = await ti.getHeader()
//   expect(header.isBigEndian).toEqual(false)
// })

test('test a slow loading getfeatures', async () => {
  const ti = new BigWig({ path: 'test/data/volvox.bw' })
  const feats = await ti.getFeatures('ctgA', 10000, 40000)
  expect(feats.length).toEqual(30000)
})

test('should load a lot of summary data', async () => {
  const ti = new BigWig({ path: 'test/data/ENCFF826FLP.bw' })
  const feats = await ti.getFeatures('chr22', 0, 51222087, { scale: 0.00001 })
  expect(feats.slice(0, 10)).toMatchSnapshot()
  expect(feats.slice(-10)).toMatchSnapshot()
  expect(feats.length).toEqual(595)
})

test('abort with getFeatures', async () => {
  const ti = new BigWig({ path: 'test/data/volvox.bw' })
  const aborter = new AbortController()
  const ob = ti.getFeatures('ctgA', 0, 100, { signal: aborter.signal })
  aborter.abort()
  await expect(ob).rejects.toThrow(/aborted/)
})
test('test uncompressed bw (-unc from wigToBigWig)', async () => {
  const ti = new BigWig({ path: 'test/data/uncompressed.bw' })
  const ob = await ti.getFeatures('ctgA', 40000, 40100)
  expect(ob.slice(0, 10)).toMatchSnapshot()
})

test('getFeaturesAsArrays matches getFeatures on uncompressed bigwig', async () => {
  const ti = new BigWig({ path: 'test/data/uncompressed.bw' })
  const feats = await ti.getFeatures('ctgA', 40000, 40100)
  const arrays = await ti.getFeaturesAsArrays('ctgA', 40000, 40100)
  expect(arrays.isSummary).toBe(false)
  expect(Array.from(arrays.starts)).toEqual(feats.map(f => f.start))
  expect(Array.from(arrays.ends)).toEqual(feats.map(f => f.end))
  expect(Array.from(arrays.scores)).toEqual(feats.map(f => f.score))
})

test('rTreePromise resets after read failure, allowing retry', async () => {
  const filehandle = new LocalFile('test/data/volvox.bw')
  const ti = new BigWig({ filehandle })
  await ti.getHeader()

  const spy = vi
    .spyOn(filehandle, 'read')
    .mockImplementationOnce(() => Promise.reject(new Error('network error')))

  await expect(ti.getFeatures('ctgA', 0, 100)).rejects.toThrow('network error')

  spy.mockRestore()
  const feats = await ti.getFeatures('ctgA', 0, 100)
  expect(feats.length).toBeGreaterThan(0)
})

test('crash from bigtools', async () => {
  const ti = new BigWig({ path: 'test/data/cDC.bw' })
  const ob = await ti.getFeatures('chr1', 40000, 100100)
  expect(ob.slice(0, 10)).toMatchSnapshot()
})

test('loads pvalues bigwig at multiple scales', async () => {
  const ti = new BigWig({ path: 'test/data/pvalues.bw' })
  const header = await ti.getHeader()
  expect(header.numZoomLevels).toBe(7)
  const feats1 = await ti.getFeatures('scaffold_25_1', 0, 100000, { scale: 1 })
  expect(feats1.length).toBeGreaterThan(0)
  const feats2 = await ti.getFeatures('scaffold_25_1', 0, 100000, {
    scale: 0.001,
  })
  expect(feats2.length).toBeGreaterThan(0)
  const feats3 = await ti.getFeatures('scaffold_25_1', 0, 39299130, {
    scale: 0.00001,
  })
  expect(feats3.length).toBeGreaterThan(0)
})

// a [start, end) with start >= end covers no bases. the wasm decompress+parse
// path used to treat req_start === 0 && req_end === 0 as a "no filter" sentinel,
// so getFeaturesAsArrays('ref', 0, 0) returned every feature of the first block
// (and, at zoom levels, features from other chromosomes) while getFeatures
// correctly returned none
test('degenerate ranges return nothing on every read path', async () => {
  const ti = new BigWig({ path: 'test/data/cow.bw' })
  const ref = 'GK000001.2'
  for (const opts of [{}, { basesPerSpan: 10000 }]) {
    for (const [start, end] of [
      [0, 0],
      [1000000, 1000000],
      [1001000, 1000000],
    ]) {
      expect(await ti.getFeatures(ref, start!, end!, opts)).toEqual([])
      expect(
        (await ti.getFeaturesAsArrays(ref, start!, end!, opts)).starts.length,
      ).toBe(0)
      expect(
        await ti.getFeaturesMulti(
          [{ refName: ref, start: start!, end: end! }],
          opts,
        ),
      ).toEqual([[]])
      expect(await ti.getRegionByteSize(ref, start!, end!, opts)).toBe(0)
    }
  }
})

test('typed-array and object reads agree at every zoom level', async () => {
  const ti = new BigWig({ path: 'test/data/cDC.bw' })
  for (const opts of [{}, { basesPerSpan: 10000 }, { basesPerSpan: 1000000 }]) {
    const objs = await ti.getFeatures('chr1', 0, 250_000_000, opts)
    const arrays = await ti.getFeaturesAsArrays('chr1', 0, 250_000_000, opts)
    expect(arrays.starts.length).toBe(objs.length)
    expect([...arrays.starts]).toEqual(objs.map(f => f.start))
    expect([...arrays.ends]).toEqual(objs.map(f => f.end))
    // arrays store scores as float32, objects as float64, so compare at f32
    expect([...arrays.scores]).toEqual(objs.map(f => Math.fround(f.score!)))
  }
})

test('parseBigWig reads base resolution even when a JS caller passes scale', async () => {
  const bw = new BigWig({ path: 'test/data/volvox.bw' })
  const expected = await parseBigWig(bw)
  expect(expected.length).toBeGreaterThan(0)
  // @ts-expect-error scale is not accepted; the zoom level it picks has no base-resolution data
  expect(await parseBigWig(bw, { scale: 0.001 })).toEqual(expected)
})
