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

// Most decompressed bytes one wasm call is sized for. inflate_raw_batch reserves
// blocks * uncompressBufSize up front, and one oversized record sets that size
// for a whole file (6.75 MB in ClinVar's BigBed). A wasm allocation past 2 GiB,
// or a heap past 4 GiB, traps without a message, and the heap never shrinks. The
// fused parsers unpack a block to several times its size, so stay well below.
const MAX_WASM_BATCH_BYTES = 64 * 1024 * 1024

// The fused parsers also reserve a fixed amount per block, however small
// uncompressBufSize is, so no block counts as less than this
const MIN_BLOCK_BYTES = 32 * 1024

/**
 * Split a fetched group's blocks into runs that each fit one wasm call. A batch
 * holds only the bytes its blocks span, since a call copies its whole input into
 * wasm memory. `offset` is where that span starts in `data`, and the blocks are
 * rebased to it.
 */
export function* splitForWasm(
  data: Uint8Array,
  blocks: Block[],
  maxOutputSize: number,
) {
  const perBatch = Math.max(
    1,
    Math.floor(MAX_WASM_BATCH_BYTES / Math.max(maxOutputSize, MIN_BLOCK_BYTES)),
  )
  for (let i = 0; i < blocks.length; i += perBatch) {
    const run = blocks.slice(i, i + perBatch)
    const offset = Math.min(...run.map(b => b.offset))
    const end = Math.max(...run.map(b => b.offset + b.length))
    yield {
      data: data.subarray(offset, end),
      offset,
      blocks: run.map(b => ({ offset: b.offset - offset, length: b.length })),
    }
  }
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
