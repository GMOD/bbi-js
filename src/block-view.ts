import { SharedReadCache } from '@gmod/shared-read-cache'

import {
  decompressAndParseBigWigBlocks,
  decompressAndParseSummaryBlocks,
  splitForWasm,
  unzipBatch,
} from './unzip.ts'
import {
  decoder,
  forEachWithReadahead,
  getDataView,
  getUint64,
  groupBlocks,
  mergeRanges,
} from './util.ts'

import type {
  BigWigFeatureArrays,
  BigWigFeatureArraysMulti,
  BlockType,
  Feature,
  ProgressCallback,
  Region,
  SummaryFeatureArrays,
  SummaryFeatureArraysMulti,
} from './types.ts'
import type { Block } from './util.ts'
import type { Budget } from '@gmod/shared-read-cache'
import type { GenericFilehandle } from 'generic-filehandle2'

const CIR_TREE_MAGIC = 0x2468ace0

// How many reads are in flight at once, for the two loops that issue several
// independent ones: the R-tree nodes at a level, and the coalesced data-block
// groups. Six, because that is what a browser allows per origin — more in flight
// than the transport will run buys no latency and holds another group's
// compressed bytes, decompression output and parsed arrays alive while it waits.
//
// It is deliberately not a constructor option. The bound multiplies with any
// fan-out a caller puts above it (a multi-file track fetching ten files at once
// has sixty reads outstanding), so the number that matters is not one this
// module can see, and a knob is a support surface forever.
const READ_CONCURRENCY = 6

// Per zoom level per file. Weighed in bytes: a node read is one 8 KiB node or a
// merged span of several, so an entry count bounded nothing in particular. 8 MiB
// is what the old 1000-entry cap came to on hg38.phyloP100way.bw, whose
// unzoomed index alone is 93 MB; a typical ENCODE bigWig's whole index is
// 0.3 MB and never reaches it.
const RTREE_NODE_CACHE_MAX_BYTES = 8 * 1024 * 1024

interface CoordRequest {
  chrId: number
  start: number
  end: number
}

// One block can serve several query regions (overlapping ranges surface the
// same on-disk block). Each tag records which region wants the block and the
// coord filter to apply when parsing it for that region.
interface RegionTag {
  regionIndex: number
  request: CoordRequest
}

// Keyed by block file offset, in the order regions first surfaced each block
type CollectedBlocksMulti = Map<number, { block: Block; tags: RegionTag[] }>

interface Options {
  signal?: AbortSignal
  request?: CoordRequest
  onProgress?: ProgressCallback
}

function totalLength(blocks: { length: number }[]) {
  let total = 0
  for (const block of blocks) {
    total += block.length
  }
  return total
}

// Track block-download progress for a fetch loop. Total bytes are known up front
// (block byte sizes come from the R-tree index), so this reports a determinate
// fraction: call the returned fn with each fetched group's byte length.
function blockProgress(
  groups: { length: number }[],
  onProgress: ProgressCallback | undefined,
) {
  const total = totalLength(groups)
  let downloaded = 0
  onProgress?.(0, total)
  return (length: number) => {
    downloaded += length
    onProgress?.(downloaded, total)
  }
}

// half-open [start,end) intersection: feature [s1,e1) overlaps query [s2,e2)
// iff s1 < e2 && e1 > s2. Must match the wasm parse path (crate/src/lib.rs).
function coordFilter(s1: number, e1: number, s2: number, e2: number): boolean {
  return s1 < e2 && e1 > s2
}

// A zero-length BigBed record (an insertion) on either edge of the query, which
// coordFilter rejects. Two windows meeting at an insertion would otherwise both
// miss it. UCSC's bigBedIntervalQuery keeps these too.
function isInsertionAtEdge(start: number, end: number, request: CoordRequest) {
  return start === end && (start === request.start || start === request.end)
}

// Mean score over the valid bases of a summary interval. When validCnt is 0
// there are no valid bases and sumData is likewise 0, so returning sumData
// matches the wasm summary parser (crate/src/lib.rs) and keeps the JS and wasm
// parse paths bit-identical. Shared by both JS summary parsers below so they
// can't drift from each other either.
function summaryScore(sumData: number, validCnt: number): number {
  return validCnt ? sumData / validCnt : sumData
}

const BIGWIG_HEADER_BYTES = 24
const SUMMARY_RECORD_BYTES = 32
// by the section header's blockType: bedgraph, varstep, fixedstep
const BIGWIG_RECORD_BYTES: Record<number, number | undefined> = {
  1: 12,
  2: 8,
  3: 4,
}

// A well-formed file never holds a partial record: a section declares its own
// item count and a zoom block is a whole number of 32-byte records. Reaching
// one means a corrupt file or a short decompression, and dropping it silently
// would serve a track that is missing data with nothing to say so.
//
// Checked once per block against the declared count, never per record, so the
// parse loops below are unchanged. crate/src/lib.rs raises the same error.
function assertWholeRecords(kind: string, have: number, need: number) {
  if (have < need) {
    throw new Error(
      `truncated ${kind} block: ${have} bytes, expected ${need}; file may be corrupt`,
    )
  }
}

function summaryRecordCount(b: Uint8Array) {
  const count = Math.ceil(b.byteLength / SUMMARY_RECORD_BYTES)
  assertWholeRecords('summary', b.byteLength, count * SUMMARY_RECORD_BYTES)
  return count
}

// Validates the declared item count against the block length before any caller
// sizes an allocation from it
function readSectionHeader(buffer: Uint8Array) {
  assertWholeRecords('bigwig', buffer.byteLength, BIGWIG_HEADER_BYTES)
  const dataView = getDataView(buffer)
  const blockType = dataView.getUint8(20)
  const itemCount = dataView.getUint16(22, true)
  const recordBytes = BIGWIG_RECORD_BYTES[blockType]
  if (recordBytes !== undefined) {
    assertWholeRecords(
      'bigwig',
      buffer.byteLength,
      BIGWIG_HEADER_BYTES + itemCount * recordBytes,
    )
  }
  return {
    dataView,
    blockStart: dataView.getUint32(4, true),
    itemStep: dataView.getUint32(12, true),
    itemSpan: dataView.getUint32(16, true),
    blockType,
    itemCount,
  }
}

interface BigWigChunk {
  starts: Int32Array
  ends: Int32Array
  scores: Float32Array
}
interface SummaryChunk extends BigWigChunk {
  minScores: Float32Array
  maxScores: Float32Array
}

function parseSummaryBlock(b: Uint8Array, request?: CoordRequest) {
  const features: Feature[] = []
  const count = summaryRecordCount(b)
  let offset = 0
  const dataView = getDataView(b)
  for (let i = 0; i < count; i++) {
    const chromId = dataView.getUint32(offset, true)
    offset += 4
    const start = dataView.getUint32(offset, true)
    offset += 4
    const end = dataView.getUint32(offset, true)
    offset += 4
    const validCnt = dataView.getUint32(offset, true)
    offset += 4
    const minScore = dataView.getFloat32(offset, true)
    offset += 4
    const maxScore = dataView.getFloat32(offset, true)
    offset += 4
    const sumData = dataView.getFloat32(offset, true)
    offset += 8

    if (
      !request ||
      (chromId === request.chrId &&
        coordFilter(start, end, request.start, request.end))
    ) {
      features.push({
        start,
        end,
        maxScore,
        minScore,
        summary: true,
        score: summaryScore(sumData, validCnt),
      })
    }
  }
  return features
}

function parseBigBedBlock(
  data: Uint8Array,
  blockOffset: number,
  request?: CoordRequest,
) {
  const items: Feature[] = []
  let currOffset = 0
  const dataView = getDataView(data)
  while (currOffset < data.byteLength) {
    const recordStart = currOffset
    const chromId = dataView.getUint32(currOffset, true)
    const start = dataView.getUint32(currOffset + 4, true)
    const end = dataView.getUint32(currOffset + 8, true)
    currOffset += 12
    // Scanning for the record terminator is unavoidable (it's how the next
    // record is found) but decoding the bytes between it is not, so `rest` is
    // only materialized for records that survive the filter. The R-tree already
    // prunes non-overlapping blocks, so the records this skips are the
    // partly-out-of-range ones in a query's edge blocks, plus every re-parse in
    // the multi-region path (where one block is parsed once per region tagging
    // it) — roughly halving the parse step on a narrow window, and nothing on a
    // whole-chromosome read. Measured in docs/optimizations.md.
    const nullPos = data.indexOf(0, currOffset)
    const restEnd = nullPos === -1 ? data.length : nullPos
    if (
      !request ||
      (chromId === request.chrId &&
        (coordFilter(start, end, request.start, request.end) ||
          isInsertionAtEdge(start, end, request)))
    ) {
      // the block's file offset plus the record's offset within it is unique
      // across the file
      const feature: Feature = {
        start,
        end,
        rest: decoder.decode(data.subarray(currOffset, restEnd)),
        uniqueId: `bb-${blockOffset}-${recordStart}`,
      }
      // a read without a region has no other way to say which chromosome
      if (!request) {
        feature.chromId = chromId
      }
      items.push(feature)
    }
    currOffset = restEnd + 1
  }
  return items
}

function parseBigWigBlock(buffer: Uint8Array, req?: CoordRequest) {
  const items: Feature[] = []
  const { dataView, blockStart, itemStep, itemSpan, blockType, itemCount } =
    readSectionHeader(buffer)
  let offset = BIGWIG_HEADER_BYTES
  switch (blockType) {
    case 1: {
      for (let i = 0; i < itemCount; i++) {
        const start = dataView.getUint32(offset, true)
        offset += 4
        const end = dataView.getUint32(offset, true)
        offset += 4
        const score = dataView.getFloat32(offset, true)
        offset += 4
        if (!req || coordFilter(start, end, req.start, req.end)) {
          items.push({ start, end, score })
        }
      }
      break
    }
    case 2: {
      for (let i = 0; i < itemCount; i++) {
        const start = dataView.getUint32(offset, true)
        offset += 4
        const score = dataView.getFloat32(offset, true)
        offset += 4
        const end = start + itemSpan
        if (!req || coordFilter(start, end, req.start, req.end)) {
          items.push({ score, start, end })
        }
      }
      break
    }
    case 3: {
      for (let i = 0; i < itemCount; i++) {
        const score = dataView.getFloat32(offset, true)
        offset += 4
        const start = blockStart + i * itemStep
        const end = start + itemSpan
        if (!req || coordFilter(start, end, req.start, req.end)) {
          items.push({ score, start, end })
        }
      }
      break
    }
  }
  return items
}

function parseBigWigBlockAsArrays(
  buffer: Uint8Array,
  req: CoordRequest,
): BigWigChunk {
  const { dataView, blockStart, itemStep, itemSpan, blockType, itemCount } =
    readSectionHeader(buffer)

  const starts = new Int32Array(itemCount)
  const ends = new Int32Array(itemCount)
  const scores = new Float32Array(itemCount)

  const reqStart = req.start
  const reqEnd = req.end
  let idx = 0

  switch (blockType) {
    case 1: {
      let offset = BIGWIG_HEADER_BYTES
      for (let i = 0; i < itemCount; i++) {
        const start = dataView.getUint32(offset, true)
        const end = dataView.getUint32(offset + 4, true)
        if (start < reqEnd && end > reqStart) {
          starts[idx] = start
          ends[idx] = end
          scores[idx] = dataView.getFloat32(offset + 8, true)
          idx++
        }
        offset += 12
      }
      break
    }
    case 2: {
      let offset = BIGWIG_HEADER_BYTES
      for (let i = 0; i < itemCount; i++) {
        const start = dataView.getUint32(offset, true)
        const end = start + itemSpan
        if (start < reqEnd && end > reqStart) {
          starts[idx] = start
          ends[idx] = end
          scores[idx] = dataView.getFloat32(offset + 4, true)
          idx++
        }
        offset += 8
      }
      break
    }
    case 3: {
      let offset = BIGWIG_HEADER_BYTES
      for (let i = 0; i < itemCount; i++) {
        const start = blockStart + i * itemStep
        const end = start + itemSpan
        if (start < reqEnd && end > reqStart) {
          starts[idx] = start
          ends[idx] = end
          scores[idx] = dataView.getFloat32(offset, true)
          idx++
        }
        offset += 4
      }
      break
    }
  }

  if (idx < itemCount) {
    return {
      starts: starts.subarray(0, idx),
      ends: ends.subarray(0, idx),
      scores: scores.subarray(0, idx),
    }
  }
  return { starts, ends, scores }
}

function parseSummaryBlockAsArrays(
  b: Uint8Array,
  request: CoordRequest,
): SummaryChunk {
  const dataView = getDataView(b)
  const maxItems = summaryRecordCount(b)
  const starts = new Int32Array(maxItems)
  const ends = new Int32Array(maxItems)
  const scores = new Float32Array(maxItems)
  const minScores = new Float32Array(maxItems)
  const maxScores = new Float32Array(maxItems)
  let idx = 0
  let offset = 0
  for (let i = 0; i < maxItems; i++) {
    const chromId = dataView.getUint32(offset, true)
    offset += 4
    const start = dataView.getUint32(offset, true)
    offset += 4
    const end = dataView.getUint32(offset, true)
    offset += 4
    const validCnt = dataView.getUint32(offset, true)
    offset += 4
    const minScore = dataView.getFloat32(offset, true)
    offset += 4
    const maxScore = dataView.getFloat32(offset, true)
    offset += 4
    const sumData = dataView.getFloat32(offset, true)
    offset += 8
    if (
      chromId === request.chrId &&
      coordFilter(start, end, request.start, request.end)
    ) {
      starts[idx] = start
      ends[idx] = end
      scores[idx] = summaryScore(sumData, validCnt)
      minScores[idx] = minScore
      maxScores[idx] = maxScore
      idx++
    }
  }
  if (idx < maxItems) {
    return {
      starts: starts.subarray(0, idx),
      ends: ends.subarray(0, idx),
      scores: scores.subarray(0, idx),
      minScores: minScores.subarray(0, idx),
      maxScores: maxScores.subarray(0, idx),
    }
  }
  return { starts, ends, scores, minScores, maxScores }
}

function concatColumn<A extends Int32Array | Float32Array>(parts: A[], out: A) {
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

// Lay out every region's chunks in input order, recording where each region's
// slice ends: regionOffsets has length chunksByRegion.length + 1. A single
// region's lone chunk is handed back as `lone`, to be returned uncopied, so its
// arrays may view a larger block-sized buffer; a multi-region result always
// gets exact-size buffers.
function layoutChunks<T extends BigWigChunk>(chunksByRegion: T[][]) {
  const regionOffsets = [0]
  let total = 0
  for (const chunks of chunksByRegion) {
    for (const chunk of chunks) {
      total += chunk.starts.length
    }
    regionOffsets.push(total)
  }
  const all = chunksByRegion.flat()
  const lone =
    chunksByRegion.length === 1 && all.length === 1 ? all[0] : undefined
  return { all, total, lone, regionOffsets }
}

function concatBigWigColumns(all: BigWigChunk[], total: number) {
  return {
    starts: concatColumn(
      all.map(c => c.starts),
      new Int32Array(total),
    ),
    ends: concatColumn(
      all.map(c => c.ends),
      new Int32Array(total),
    ),
    scores: concatColumn(
      all.map(c => c.scores),
      new Float32Array(total),
    ),
  }
}

function packBigWigChunks(chunksByRegion: BigWigChunk[][]) {
  const { all, total, lone, regionOffsets } = layoutChunks(chunksByRegion)
  return { packed: lone ?? concatBigWigColumns(all, total), regionOffsets }
}

function packSummaryChunks(chunksByRegion: SummaryChunk[][]) {
  const { all, total, lone, regionOffsets } = layoutChunks(chunksByRegion)
  return {
    packed: lone ?? {
      ...concatBigWigColumns(all, total),
      minScores: concatColumn(
        all.map(c => c.minScores),
        new Float32Array(total),
      ),
      maxScores: concatColumn(
        all.map(c => c.maxScores),
        new Float32Array(total),
      ),
    },
    regionOffsets,
  }
}

function blocksOf(collected: CollectedBlocksMulti) {
  return [...collected.values()].map(({ block }) => block)
}

function parseBlock(
  blockType: BlockType,
  data: Uint8Array,
  blockOffset: number,
  request?: CoordRequest,
): Feature[] {
  switch (blockType) {
    case 'summary':
      return parseSummaryBlock(data, request)
    case 'bigwig':
      return parseBigWigBlock(data, request)
    case 'bigbed':
      return parseBigBedBlock(data, blockOffset, request)
  }
}

/**
 * View into a subset of the data in a BigWig file.
 *
 * Adapted by Robert Buels and Colin Diesh from bigwig.js in the Dalliance
 * Genome Explorer by Thomas Down.
 */

/** A read of the R-tree index: a block, optionally under a distinct key. */
interface NodeRead extends Block {
  tag?: string
}

export class BlockView {
  // R-trees are spatial data structures used to efficiently query genomic
  // intervals by chromosome and position. Concurrent queries share these node
  // reads, so the cache aggregates their abort signals: the underlying read is
  // only aborted once EVERY consumer has aborted, and one caller giving up
  // cannot reject the others. Also holds the R-tree header (see _collectBlocks).
  private rTreeNodeCache: SharedReadCache<NodeRead, Uint8Array>

  private bbi: GenericFilehandle
  private refsByName: Record<string, number>
  // Offset to the R-tree index in the file - this is part of the "cirTree"
  // (combined ID R-tree), which combines a B+ tree for chromosome names
  // with an R-tree for efficient spatial queries
  private rTreeOffset: number
  private uncompressBufSize: number
  private blockType: BlockType

  public constructor(
    bbi: GenericFilehandle,
    refsByName: Record<string, number>,
    rTreeOffset: number,
    uncompressBufSize: number,
    blockType: BlockType,
    cacheOptions: { idleTimeoutMs?: number; budget?: Budget } = {},
  ) {
    if (!(rTreeOffset >= 0)) {
      throw new Error('invalid rTreeOffset!')
    }
    this.rTreeNodeCache = new SharedReadCache<NodeRead, Uint8Array>({
      maxSize: RTREE_NODE_CACHE_MAX_BYTES,
      sizeOf: buffer => buffer.byteLength,
      // `tag` keeps the R-tree header in its own entry rather than sharing one
      // with a node read that happens to be the same length at the same offset.
      cacheKey: ({ length, offset, tag }) => tag ?? `${length}_${offset}`,
      fill: ({ length, offset }, signal) =>
        this.bbi.read(length, offset, { signal }),
      ...cacheOptions,
    })
    this.bbi = bbi
    this.refsByName = refsByName
    this.rTreeOffset = rTreeOffset
    this.uncompressBufSize = uncompressBufSize
    this.blockType = blockType
  }

  public clearCache() {
    this.rTreeNodeCache.clear()
  }

  private async _collectBlocks(
    chrName: string,
    start: number,
    end: number,
    opts?: Options,
  ): Promise<{ blocks: Block[]; chrId: number } | undefined> {
    // hasOwn, so a name like "constructor" misses rather than finding a method
    const chrId = Object.hasOwn(this.refsByName, chrName)
      ? this.refsByName[chrName]
      : undefined
    // [start, end) with start >= end covers no bases, so no block can contribute
    // a feature - bail before spending any reads on the index
    if (chrId === undefined || start >= end) {
      return undefined
    }
    // Shared across every query on this view, so it goes through the same
    // signal-aggregating cache as the node reads rather than a bare memoized
    // promise - see the rTreeNodeCache comment. Only opts.signal is passed, not
    // onProgress: bbi reports determinate block-download progress itself via
    // blockProgress, so the filehandle must not also fire onProgress for this
    // small index read (matches the block reads here, which pass only signal).
    const buffer = await this.rTreeNodeCache.get(
      {
        length: 48,
        offset: this.rTreeOffset,
        tag: `rtreeheader_${this.rTreeOffset}`,
      },
      opts?.signal,
    )
    const dataView = getDataView(buffer)
    const magic = dataView.getUint32(0, true)
    if (magic !== CIR_TREE_MAGIC) {
      throw new Error(
        `invalid cirTree magic: 0x${magic.toString(16)} (expected 0x${CIR_TREE_MAGIC.toString(16)}) at offset ${this.rTreeOffset}, file may be corrupt or unsupported`,
      )
    }
    const rTreeBlockSize = dataView.getUint32(4, true)
    // Upper bound on size, based on a completely full leaf node.
    const maxRTreeBlockSpan = 4 + rTreeBlockSize * 32

    // An R-tree node covers the (chrom, base) range [(startChrom, startBase),
    // (endChrom, endBase)). Overlap is the lexicographic half-open test UCSC's
    // cirTreeOverlaps uses: (chrId, start) < (endChrom, endBase) and (chrId, end)
    // > (startChrom, startBase). Comparisons must stay strict - inclusive bounds
    // pull in nodes that merely abut the query and contribute no features. BigBed
    // widens the query by a base on each side, since a node that abuts it can
    // hold an insertion on its edge (see isInsertionAtEdge).
    const pad = this.blockType === 'bigbed' ? 1 : 0
    const blockIntersectsQuery = (
      startChrom: number,
      startBase: number,
      endChrom: number,
      endBase: number,
    ) =>
      (startChrom < chrId || (startChrom === chrId && startBase < end + pad)) &&
      (endChrom > chrId || (endChrom === chrId && endBase > start - pad))

    const blocks: Block[] = []
    let currentOffsets = [this.rTreeOffset + 48]

    while (currentOffsets.length > 0) {
      const spans = mergeRanges(
        currentOffsets.map(o => ({ min: o, max: o + maxRTreeBlockSpan })),
      )
      const nextOffsets: number[] = []
      // The spans at one level are independent reads, and `use` runs in span
      // order, so the blocks collected and the offsets queued for the next level
      // come out in exactly the order the serial loop produced them.
      await forEachWithReadahead(
        spans,
        READ_CONCURRENCY,
        ({ min, max }) =>
          this.rTreeNodeCache.get(
            { length: max - min, offset: min },
            opts?.signal,
          ),
        (resultBuffer, { min, max }) => {
          for (const element of currentOffsets) {
            if (min <= element && element < max) {
              const dv = getDataView(resultBuffer.subarray(element - min))
              const isLeaf = dv.getUint8(0)
              const count = dv.getUint16(2, true)
              if (isLeaf === 1 || isLeaf === 0) {
                const entrySize = isLeaf === 1 ? 32 : 24
                let nodeOffset = 4
                for (let i = 0; i < count; i++) {
                  const startChrom = dv.getUint32(nodeOffset, true)
                  const startBase = dv.getUint32(nodeOffset + 4, true)
                  const endChrom = dv.getUint32(nodeOffset + 8, true)
                  const endBase = dv.getUint32(nodeOffset + 12, true)
                  if (
                    blockIntersectsQuery(
                      startChrom,
                      startBase,
                      endChrom,
                      endBase,
                    )
                  ) {
                    const childOrBlockOffset = getUint64(dv, nodeOffset + 16)
                    if (isLeaf === 1) {
                      blocks.push({
                        offset: childOrBlockOffset,
                        length: getUint64(dv, nodeOffset + 24),
                      })
                    } else {
                      nextOffsets.push(childOrBlockOffset)
                    }
                  }
                  nodeOffset += entrySize
                }
              }
            }
          }
        },
      )
      currentOffsets = nextOffsets
    }

    return { blocks, chrId }
  }

  public async readWigData(
    chrName: string,
    start: number,
    end: number,
    opts?: Options,
  ): Promise<Feature[]> {
    const collected = await this._collectBlocks(chrName, start, end, opts)
    // no blocks when the ref is absent or the range is degenerate; still go
    // through readFeatures (which does no I/O for an empty block list) so every
    // reader reports progress identically - see ProgressCallback
    return this.readFeatures(collected?.blocks ?? [], {
      ...opts,
      request: { chrId: collected?.chrId ?? 0, start, end },
    })
  }

  // Bytes a readWigData of this range would read for its data blocks, from the
  // R-tree index alone: the coalesced groups _forEachBlockGroup fetches, so the
  // gaps a group spans count too. Equals the total onProgress reports.
  public async getBlockSizeForRange(
    chrName: string,
    start: number,
    end: number,
    opts?: Options,
  ): Promise<number> {
    const collected = await this._collectBlocks(chrName, start, end, opts)
    return totalLength(groupBlocks(collected?.blocks ?? []))
  }

  // Multi-region counterpart of getBlockSizeForRange, over the same deduped
  // block union readWigDataMulti fetches
  public async getBlockSizeForRangeMulti(
    regions: Region[],
    opts: Options = {},
  ): Promise<number> {
    const collected = await this._collectBlocksMulti(regions, opts)
    return totalLength(groupBlocks(blocksOf(collected)))
  }

  // Collect the R-tree blocks for every region and dedupe them by file offset:
  // a block surfaced by multiple (overlapping) regions is fetched once but
  // tagged with each region that wants it, so it gets parsed per region. The
  // caller groups the deduped union so physically adjacent blocks from
  // different regions coalesce into a single read.
  private async _collectBlocksMulti(
    regions: Region[],
    opts: Options,
  ): Promise<CollectedBlocksMulti> {
    // Walk the regions' index nodes concurrently - the R-tree node cache dedupes
    // the shared upper levels - then merge in region order so the block union and
    // its tags stay deterministic.
    const collectedPerRegion = await Promise.all(
      regions.map(({ refName, start, end }) =>
        this._collectBlocks(refName, start, end, opts),
      ),
    )
    const collected: CollectedBlocksMulti = new Map()
    for (
      let regionIndex = 0;
      regionIndex < collectedPerRegion.length;
      regionIndex++
    ) {
      const regionBlocks = collectedPerRegion[regionIndex]
      if (regionBlocks) {
        const { start, end } = regions[regionIndex]!
        const request = { chrId: regionBlocks.chrId, start, end }
        for (const block of regionBlocks.blocks) {
          const entry = collected.get(block.offset)
          if (entry) {
            entry.tags.push({ regionIndex, request })
          } else {
            collected.set(block.offset, {
              block,
              tags: [{ regionIndex, request }],
            })
          }
        }
      }
    }
    return collected
  }

  // Fetch the deduped block union and hand each block's decoded bytes to
  // `visit` once per region that tagged it. Shared by both multi-region
  // readers, which differ only in what they do with the parsed records.
  private async _forEachTaggedBlock(
    collected: CollectedBlocksMulti,
    opts: Options,
    visit: (data: Uint8Array, blockOffset: number, tag: RegionTag) => void,
  ): Promise<void> {
    await this._forEachDecodedBlock(
      blocksOf(collected),
      opts,
      (data, blockOffset) => {
        for (const tag of collected.get(blockOffset)?.tags ?? []) {
          visit(data, blockOffset, tag)
        }
      },
    )
  }

  public async readWigDataMulti(
    regions: Region[],
    opts: Options = {},
  ): Promise<Feature[][]> {
    const results: Feature[][] = regions.map(() => [])
    const collected = await this._collectBlocksMulti(regions, opts)

    const { blockType } = this
    await this._forEachTaggedBlock(
      collected,
      opts,
      (data, blockOffset, { regionIndex, request }) => {
        const features = parseBlock(blockType, data, blockOffset, request)
        for (const f of features) {
          results[regionIndex]!.push(f)
        }
      },
    )
    return results
  }

  // The typed-array readers only understand the fixed-width bigwig and summary
  // record layouts. BigBed records are variable-width and carry a `rest` string,
  // so feeding them to the bigwig parser yields silent garbage - reject instead.
  private assertNotBigBed(method: string) {
    if (this.blockType === 'bigbed') {
      throw new Error(
        `${method} is not supported for BigBed data; use getFeatures/getFeaturesMulti instead`,
      )
    }
  }

  public async readWigDataAsArrays(
    chrName: string,
    start: number,
    end: number,
    opts?: Options,
  ): Promise<BigWigFeatureArrays | SummaryFeatureArrays> {
    this.assertNotBigBed('getFeaturesAsArrays')
    const collected = await this._collectBlocks(chrName, start, end, opts)
    // no blocks when the ref is absent or the range is degenerate, in which case
    // the readers do no I/O and never consult chrId
    const blocks = collected?.blocks ?? []
    const request = { chrId: collected?.chrId ?? 0, start, end }
    return this.blockType === 'summary'
      ? this._readSummaryFeaturesAsArrays(blocks, request, opts)
      : this._readBigWigFeaturesAsArrays(blocks, request, opts)
  }

  // Multi-region typed-array read. Same block dedupe/coalesce strategy as
  // readWigDataMulti, but parses each block into typed-array chunks and packs
  // all regions into one backing set of arrays (see *Multi return types). With
  // two or more regions it can't use the fused decompress+parse wasm call (that
  // filters by one coord range), so it decompresses raw then parses each block
  // per region in JS.
  //
  // One region is not that case, and is worth special-casing rather than
  // treating as the degenerate multi: it is the shape every single-locus
  // consumer sends (a genome browser showing one contig calls this with a
  // one-element array), and routing it through the multi machinery costs it the
  // fused parse, the per-block chunk allocations, and the packing copy for
  // no benefit — there is nothing to dedupe, coalesce or pack across. The
  // single-region reader already returns exactly this shape minus the offsets.
  public async readWigDataAsArraysMulti(
    regions: Region[],
    opts: Options = {},
  ): Promise<BigWigFeatureArraysMulti | SummaryFeatureArraysMulti> {
    this.assertNotBigBed('getFeaturesAsArraysMulti')
    const only = regions.length === 1 ? regions[0] : undefined
    if (only) {
      const arrays = await this.readWigDataAsArrays(
        only.refName,
        only.start,
        only.end,
        opts,
      )
      return { ...arrays, regionOffsets: [0, arrays.starts.length] }
    }
    const collected = await this._collectBlocksMulti(regions, opts)
    if (this.blockType === 'summary') {
      const { packed, regionOffsets } = packSummaryChunks(
        await this._readBlocksAsArraysMulti(
          collected,
          regions.length,
          parseSummaryBlockAsArrays,
          opts,
        ),
      )
      return { ...packed, regionOffsets, isSummary: true }
    }
    const { packed, regionOffsets } = packBigWigChunks(
      await this._readBlocksAsArraysMulti(
        collected,
        regions.length,
        parseBigWigBlockAsArrays,
        opts,
      ),
    )
    return { ...packed, regionOffsets, isSummary: false }
  }

  // Parse every block into a typed-array chunk for each region that tagged it.
  // Empty chunks are dropped. Returns one chunk list per region, in input order.
  private async _readBlocksAsArraysMulti<T extends BigWigChunk>(
    collected: CollectedBlocksMulti,
    regionCount: number,
    parseChunk: (data: Uint8Array, request: CoordRequest) => T,
    opts: Options,
  ): Promise<T[][]> {
    const chunksByRegion: T[][] = Array.from({ length: regionCount }, () => [])
    await this._forEachTaggedBlock(
      collected,
      opts,
      (data, _blockOffset, { regionIndex, request }) => {
        const chunk = parseChunk(data, request)
        if (chunk.starts.length > 0) {
          chunksByRegion[regionIndex]!.push(chunk)
        }
      },
    )
    return chunksByRegion
  }

  // Coalesce `blocks` into groups of on-disk-adjacent blocks, fetch each group in
  // one read, and hand the group's bytes to `visit` along with each block's offset
  // rebased to the start of that read. Reporting download progress here keeps
  // every reader's progress accounting identical.
  //
  // Groups are fetched with read-ahead but visited in group order, which is
  // sorted by file offset (groupBlocks sorts) and so genomic order in a
  // well-formed file — every reader below concatenates in visit order and none
  // of them has to re-sort. Progress is reported as each read lands rather than
  // as it is visited, so the fraction still only ever grows.
  private async _forEachBlockGroup(
    blocks: Block[],
    { signal, onProgress }: Options,
    visit: (
      data: Uint8Array,
      localBlocks: Block[],
      groupOffset: number,
    ) => Promise<void> | void,
  ): Promise<void> {
    const blockGroups = groupBlocks(blocks)
    const report = blockProgress(blockGroups, onProgress)
    await forEachWithReadahead(
      blockGroups,
      READ_CONCURRENCY,
      async blockGroup => {
        // only the signal: bbi reports progress itself, so a filehandle handed
        // onProgress would report every read twice
        const data = await this.bbi.read(blockGroup.length, blockGroup.offset, {
          signal,
        })
        report(blockGroup.length)
        return data
      },
      (data, blockGroup) =>
        visit(
          data,
          blockGroup.blocks.map(block => ({
            offset: block.offset - blockGroup.offset,
            length: block.length,
          })),
          blockGroup.offset,
        ),
    )
  }

  // Decompress each block group (when compressed) and hand each block's decoded
  // bytes plus its file offset to `visit`. Shared by every
  // decompress-then-parse-in-JS reader (single-region, multi-region, and the
  // typed-array multi path). The single-region typed-array path is separate
  // because it fuses decompress+parse in one wasm call.
  private async _forEachDecodedBlock(
    blocks: Block[],
    opts: Options,
    visit: (data: Uint8Array, blockOffset: number) => void,
  ): Promise<void> {
    const { uncompressBufSize } = this
    await this._forEachBlockGroup(
      blocks,
      opts,
      async (data, localBlocks, groupOffset) => {
        if (uncompressBufSize > 0) {
          for (const batch of splitForWasm(
            data,
            localBlocks,
            uncompressBufSize,
          )) {
            const { data: decompressed, offsets } = await unzipBatch(
              batch.data,
              batch.blocks,
              uncompressBufSize,
            )
            for (let i = 0; i < batch.blocks.length; i++) {
              visit(
                decompressed.subarray(offsets[i], offsets[i + 1]),
                groupOffset + batch.offset + batch.blocks[i]!.offset,
              )
            }
          }
        } else {
          for (const block of localBlocks) {
            visit(
              data.subarray(block.offset, block.offset + block.length),
              groupOffset + block.offset,
            )
          }
        }
      },
    )
  }

  public async readFeatures(
    blocks: Block[],
    opts: Options = {},
  ): Promise<Feature[]> {
    const { blockType } = this
    const allFeatures: Feature[] = []
    await this._forEachDecodedBlock(blocks, opts, (data, blockOffset) => {
      const features = parseBlock(blockType, data, blockOffset, opts.request)
      for (const f of features) {
        allFeatures.push(f)
      }
    })
    return allFeatures
  }

  // Either batch-decompress+parse a block group in fused wasm calls, one unless
  // the group is very large (compressed), or parse each block individually (uncompressed). Returns the
  // non-empty chunks; empty chunks are dropped so callers can sum lengths and
  // concatenate directly. The chunk shape T is inferred from the parse functions,
  // which the bigwig/summary callers supply.
  private async _readBlocksAsArrays<T extends BigWigChunk>(
    blocks: Block[],
    opts: Options,
    parseGroup: (data: Uint8Array, localBlocks: Block[]) => Promise<T>,
    parseSingleBlock: (blockData: Uint8Array) => T,
  ): Promise<T[]> {
    const { uncompressBufSize } = this
    const chunks: T[] = []
    const keepNonEmpty = (chunk: T) => {
      if (chunk.starts.length > 0) {
        chunks.push(chunk)
      }
    }
    await this._forEachBlockGroup(blocks, opts, async (data, localBlocks) => {
      if (uncompressBufSize > 0) {
        for (const batch of splitForWasm(
          data,
          localBlocks,
          uncompressBufSize,
        )) {
          keepNonEmpty(await parseGroup(batch.data, batch.blocks))
        }
      } else {
        for (const block of localBlocks) {
          keepNonEmpty(
            parseSingleBlock(
              data.subarray(block.offset, block.offset + block.length),
            ),
          )
        }
      }
    })
    return chunks
  }

  private async _readBigWigFeaturesAsArrays(
    blocks: Block[],
    request: CoordRequest,
    opts: Options = {},
  ): Promise<BigWigFeatureArrays> {
    const chunks = await this._readBlocksAsArrays(
      blocks,
      opts,
      (data, localBlocks) =>
        decompressAndParseBigWigBlocks(
          data,
          localBlocks,
          this.uncompressBufSize,
          request.start,
          request.end,
        ),
      blockData => parseBigWigBlockAsArrays(blockData, request),
    )
    return { ...packBigWigChunks([chunks]).packed, isSummary: false }
  }

  private async _readSummaryFeaturesAsArrays(
    blocks: Block[],
    request: CoordRequest,
    opts: Options = {},
  ): Promise<SummaryFeatureArrays> {
    const chunks = await this._readBlocksAsArrays(
      blocks,
      opts,
      (data, localBlocks) =>
        decompressAndParseSummaryBlocks(
          data,
          localBlocks,
          this.uncompressBufSize,
          request.chrId,
          request.start,
          request.end,
        ),
      blockData => parseSummaryBlockAsArrays(blockData, request),
    )
    return { ...packSummaryChunks([chunks]).packed, isSummary: true }
  }
}
