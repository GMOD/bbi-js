import {
  decompressAndParseBigWig,
  decompressAndParseSummary,
  inflateRawBatch,
} from './wasm/inflate-wasm-inlined.js'

import type { Block } from './util.ts'

// the wasm bundle is untyped JS, so without this offsets would infer as any[]
export interface UnzipBatchResult {
  data: Uint8Array
  offsets: number[]
}

function blocksToTypedArrays(blocks: Block[]) {
  const inputOffsets = new Uint32Array(blocks.length)
  const inputLengths = new Uint32Array(blocks.length)
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    inputOffsets[i] = block.offset
    inputLengths[i] = block.length
  }
  return { inputOffsets, inputLengths }
}

// The wasm parsers take a query's edges as i32, where Infinity becomes 0 and
// anything past 2^31 wraps. Records start and end on whole bases, so rounding
// `start` down and `end` up leaves every record's overlap test unchanged. A
// query wholly past 2^31 is left to wrap: the records' coordinates wrap with it.
function toInt32Edges(reqStart: number, reqEnd: number) {
  const start = Math.max(Math.floor(reqStart), 0)
  const limit = start < 2 ** 31 ? 2 ** 31 - 1 : 2 ** 32 - 1
  return [
    Math.min(start, limit),
    Math.min(Math.max(Math.ceil(reqEnd), 0), limit),
  ] as const
}

export function unzipBatch(
  data: Uint8Array,
  blocks: Block[],
  maxOutputSize: number,
): Promise<UnzipBatchResult> {
  const { inputOffsets, inputLengths } = blocksToTypedArrays(blocks)
  return inflateRawBatch(data, inputOffsets, inputLengths, maxOutputSize)
}

export function decompressAndParseBigWigBlocks(
  data: Uint8Array,
  blocks: Block[],
  maxOutputSize: number,
  reqStart: number,
  reqEnd: number,
) {
  const { inputOffsets, inputLengths } = blocksToTypedArrays(blocks)
  return decompressAndParseBigWig(
    data,
    inputOffsets,
    inputLengths,
    maxOutputSize,
    ...toInt32Edges(reqStart, reqEnd),
  )
}

export function decompressAndParseSummaryBlocks(
  data: Uint8Array,
  blocks: Block[],
  maxOutputSize: number,
  reqChrId: number,
  reqStart: number,
  reqEnd: number,
) {
  const { inputOffsets, inputLengths } = blocksToTypedArrays(blocks)
  return decompressAndParseSummary(
    data,
    inputOffsets,
    inputLengths,
    maxOutputSize,
    reqChrId,
    ...toInt32Edges(reqStart, reqEnd),
  )
}
