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

// The wasm parsers take the end as i32, where Infinity becomes 0
function toInt32End(end: number) {
  return end === Infinity ? 2 ** 31 - 1 : Math.ceil(end)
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
    reqStart,
    toInt32End(reqEnd),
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
    reqStart,
    toInt32End(reqEnd),
  )
}
