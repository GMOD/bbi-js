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

// The wasm parsers take a query's edges as u32, where a negative start wraps
// and Infinity becomes 0
function toUint32Edges(start: number, end: number) {
  return [Math.max(start, 0), Math.min(Math.ceil(end), 2 ** 32 - 1)] as const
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
    ...toUint32Edges(reqStart, reqEnd),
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
    ...toUint32Edges(reqStart, reqEnd),
  )
}
