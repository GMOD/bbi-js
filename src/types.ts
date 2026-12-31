/**
 * Which on-disk block layout an index points at: base-resolution BigWig
 * sections, BigBed records, or zoom-level summary records.
 */
export type BlockType = 'bigwig' | 'bigbed' | 'summary'

/** A zoom level entry from the BigWig file header. */
export interface ZoomLevel {
  reductionLevel: number
  dataOffset: number
  indexOffset: number
}

/** A single feature returned by `getFeatures`. */
export interface Feature {
  /** 0-based half-open start coordinate. */
  start: number
  /** 0-based half-open end coordinate. */
  end: number
  /** Signal score (BigWig only; a BED score stays in `rest`). */
  score?: number
  /** Raw tab-delimited BED columns 4+ (BigBed only). */
  rest?: string
  /** Minimum score in a summary interval (zoom data only). */
  minScore?: number
  /** Maximum score in a summary interval (zoom data only). */
  maxScore?: number
  /** True when the feature comes from a zoom/summary level. */
  summary?: boolean
  /** Stable ID derived from the file offset; used to deduplicate exact copies (BigBed only). */
  uniqueId?: string
  /** Extra-index column that matched during a `searchExtraIndex` call (BigBed only). */
  field?: number
  /** Header id of the record's chromosome, for BigBed blocks read without a region. */
  chromId?: number
  /** Chromosome name of a `searchExtraIndex` hit (BigBed only). */
  refName?: string
}

/** A query region for the multi-region readers: 0-based, half-open. */
export interface Region {
  refName: string
  start: number
  end: number
}

/** Summary statistics stored in the BigWig file header. */
export interface Statistics {
  scoreSum: number
  basesCovered: number
  scoreSumSquares: number
  scoreMin: number
  scoreMax: number
}

/** Chromosome metadata from the BigWig/BigBed header. */
export interface RefInfo {
  name: string
  id: number
  length: number
}

/** Raw parsed BigWig/BigBed file header (without chromosome maps). */
export interface BigWigHeader {
  magic: number
  version: number
  /** autoSql schema string (BigBed only; empty string for BigWig). */
  autoSql: string
  totalSummary: Statistics
  asOffset: number
  zoomLevels: ZoomLevel[]
  fieldCount: number
  numZoomLevels: number
  unzoomedIndexOffset: number
  totalSummaryOffset: number
  unzoomedDataOffset: number
  definedFieldCount: number
  uncompressBufSize: number
  chromosomeTreeOffset: number
  extHeaderOffset: number
  fileType: 'bigwig' | 'bigbed'
}

/** BigWig/BigBed file header including chromosome name and ID maps. Returned by `getHeader()`. */
export interface BigWigHeaderWithRefNames extends BigWigHeader {
  /** Map from chromosome name → internal integer ID. */
  refsByName: Record<string, number>
  /** Map from internal integer ID → `RefInfo`. */
  refsByNumber: Record<number, RefInfo>
}

/**
 * Options accepted by all data-fetching methods. Per-request HTTP headers are
 * deliberately absent: block reads are cached by file offset, so headers that
 * vary per request cannot be honored. Set them on the filehandle instead, e.g.
 * `new RemoteFile(url, { headers })`.
 */
export interface RequestOptions {
  signal?: AbortSignal
}

/**
 * Download-progress callback. Called as data blocks are fetched, with cumulative
 * downloaded bytes and the total bytes to fetch — both known up front since
 * block byte sizes come from the R-tree index. Reported at block-group
 * granularity (adjacent blocks coalesce into one read). Mirrors the equivalent
 * callbacks in @gmod/bam, @gmod/cram, and @gmod/tabix.
 *
 * Every read method calls this at least once, starting at `(0, totalBytes)` and
 * ending at `(totalBytes, totalBytes)`. A query that overlaps no blocks (unknown
 * refName, empty region) reports the single call `(0, 0)`, so guard against a
 * zero total before dividing.
 */
export type ProgressCallback = (
  bytesDownloaded: number,
  totalBytes: number,
) => void

/** Options for `getFeatures` / `getFeaturesMulti` / `getFeaturesAsArrays`. */
export interface RequestOptions2 extends RequestOptions {
  /**
   * Pixels per base pair — selects the zoom level whose
   * `reductionLevel <= 2 / scale`. Omit for base-resolution data.
   */
  scale?: number
  /** Bases per pixel — inverse of `scale`. Use one or the other. */
  basesPerSpan?: number
  /** Opt-in download-progress reporting; see {@link ProgressCallback}. */
  onProgress?: ProgressCallback
}

/**
 * Typed-array result for base-resolution BigWig features (`isSummary: false`).
 * A position past 2^31 wraps negative in `starts` and `ends`; `>>> 0` reads it
 * back.
 */
export interface BigWigFeatureArrays {
  starts: Int32Array
  ends: Int32Array
  scores: Float32Array
  isSummary: false
}

/**
 * Typed-array result for zoom/summary BigWig features (`isSummary: true`).
 * `starts` and `ends` wrap as {@link BigWigFeatureArrays}' do.
 */
export interface SummaryFeatureArrays {
  starts: Int32Array
  ends: Int32Array
  scores: Float32Array
  minScores: Float32Array
  maxScores: Float32Array
  isSummary: true
}

/**
 * Multi-region typed-array result. Rather than one object per region, all
 * regions share one backing set of typed arrays; `regionOffsets[i]..
 * regionOffsets[i + 1]` is the half-open slice belonging to region `i`. Pull a
 * single region out with e.g. `starts.subarray(regionOffsets[i],
 * regionOffsets[i + 1])` — no copy. `regionOffsets` has length `regions.length
 * + 1`.
 */
export interface BigWigFeatureArraysMulti extends BigWigFeatureArrays {
  regionOffsets: number[]
}

/** Multi-region counterpart of {@link SummaryFeatureArrays}; see {@link BigWigFeatureArraysMulti} for the `regionOffsets` layout. */
export interface SummaryFeatureArraysMulti extends SummaryFeatureArrays {
  regionOffsets: number[]
}
