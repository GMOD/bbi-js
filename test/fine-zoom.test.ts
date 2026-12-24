import { readFile } from 'node:fs/promises'

import { expect, test } from 'vitest'

import { BigWig, parseBigWig } from '../src/index.ts'
import { BufferFilehandle } from './filehandle-double.ts'

// Kent's tools never write a level under 10, but bigtools takes any list of
// them, so a level can be fine enough to match `scale: 1`
async function fileWithReductionLevel2() {
  const bytes = new Uint8Array(await readFile('test/data/volvox.bw'))
  // the first zoom header follows the 64-byte file header
  new DataView(bytes.buffer).setUint32(64, 2, true)
  return new BigWig({ filehandle: new BufferFilehandle(bytes) })
}

test('a query with no scale reads base resolution past a fine zoom level', async () => {
  const bw = await fileWithReductionLevel2()
  const original = new BigWig({ path: 'test/data/volvox.bw' })
  expect(await bw.getFeatures('ctgA', 0, 1000)).toEqual(
    await original.getFeatures('ctgA', 0, 1000),
  )
  const zoomed = await bw.getFeatures('ctgA', 0, 1000, { scale: 1 })
  expect(zoomed[0]?.summary).toBe(true)
})

test('parseBigWig keeps every chromosome of a file with a fine zoom level', async () => {
  const bw = await fileWithReductionLevel2()
  const original = new BigWig({ path: 'test/data/volvox.bw' })
  expect(await parseBigWig(bw)).toEqual(await parseBigWig(original))
})
