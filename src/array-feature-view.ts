import type { BigWigFeatureArrays, SummaryFeatureArrays } from './types.ts'

/**
 * Single-feature view into an `ArrayFeatureView`. Exposes a JBrowse-compatible
 * `Feature`-style `get(key)` interface and a `toJSON()` method.
 *
 * Valid keys for `get()`: `start`, `end`, `score`, `refName`, `source`,
 * `summary`, `minScore`, `maxScore`. A base-resolution record is its own bin,
 * so its `minScore` and `maxScore` are its `score`.
 */
export class BigWigFeature {
  private view: ArrayFeatureView
  private i: number

  constructor(view: ArrayFeatureView, i: number) {
    this.view = view
    this.i = i
  }

  /** @internal */
  get(key: 'refName' | 'source'): string
  /** @internal */
  get(key: 'start' | 'end' | 'score' | 'minScore' | 'maxScore'): number
  /** @internal */
  get(key: 'summary'): boolean
  /**
   * Returns the value of `key` for this feature.
   * Valid keys: `start`, `end`, `score`, `refName`, `source`, `summary`,
   * `minScore`, `maxScore`.
   */
  // any (not unknown) so this stays structurally assignable to jbrowse's
  // Feature interface, which has `get(name: string): any` as its fallback.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get(key: string): any
  get(key: string) {
    return this.view.get(this.i, key)
  }

  /** @internal */
  id() {
    return this.view.id(this.i)
  }

  /** Returns a plain-object representation of this feature. */
  toJSON() {
    const { view, i } = this
    return {
      start: view.start(i),
      end: view.end(i),
      score: view.score(i),
      refName: view.refName,
      source: view.source,
      uniqueId: view.id(i),
      summary: view.isSummary,
      minScore: view.minScore(i),
      maxScore: view.maxScore(i),
    }
  }
}

/**
 * Wraps a `BigWigFeatureArrays` or `SummaryFeatureArrays` result and exposes
 * a JBrowse-compatible `Feature`-style interface. Use `view.get(i, key)` to
 * read individual feature fields, or iterate with `view.length`. Over
 * base-resolution arrays, `minScores` and `maxScores` are `scores`.
 */
export class ArrayFeatureView {
  public readonly starts: Int32Array
  public readonly ends: Int32Array
  public readonly scores: Float32Array
  public readonly minScores: Float32Array
  public readonly maxScores: Float32Array
  public readonly isSummary: boolean
  public readonly source: string
  public readonly refName: string

  /**
   * @param arrays - typed arrays result from `getFeaturesAsArrays`
   * @param source - source identifier (e.g. track name) attached to each feature
   * @param refName - chromosome name attached to each feature
   */
  constructor(
    arrays: BigWigFeatureArrays | SummaryFeatureArrays,
    source: string,
    refName: string,
  ) {
    this.starts = arrays.starts
    this.ends = arrays.ends
    this.scores = arrays.scores
    this.isSummary = arrays.isSummary
    this.minScores = arrays.isSummary ? arrays.minScores : arrays.scores
    this.maxScores = arrays.isSummary ? arrays.maxScores : arrays.scores
    this.source = source
    this.refName = refName
  }

  /** Number of features in this view. */
  get length() {
    return this.starts.length
  }

  /** @internal */
  start(i: number): number {
    return this.starts[i]! >>> 0
  }

  /** @internal */
  end(i: number): number {
    return this.ends[i]! >>> 0
  }

  /** @internal */
  score(i: number): number {
    return this.scores[i]!
  }

  /** @internal */
  minScore(i: number): number {
    return this.minScores[i]!
  }

  /** @internal */
  maxScore(i: number): number {
    return this.maxScores[i]!
  }

  /** @internal */
  id(i: number) {
    return `${this.source}:${this.refName}:${this.start(i)}-${this.end(i)}`
  }

  /** @internal */
  get(i: number, key: 'refName' | 'source'): string
  /** @internal */
  get(
    i: number,
    key: 'start' | 'end' | 'score' | 'minScore' | 'maxScore',
  ): number
  /** @internal */
  get(i: number, key: 'summary'): boolean
  /**
   * Returns the value of `key` for feature at index `i`.
   * Valid keys: `start`, `end`, `score`, `refName`, `source`, `summary`,
   * `minScore`, `maxScore`.
   */
  get(i: number, key: string): string | number | boolean | undefined
  get(i: number, key: string) {
    switch (key) {
      case 'start':
        return this.start(i)
      case 'end':
        return this.end(i)
      case 'score':
        return this.scores[i]
      case 'refName':
        return this.refName
      case 'source':
        return this.source
      case 'minScore':
        return this.minScores[i]
      case 'maxScore':
        return this.maxScores[i]
      case 'summary':
        return this.isSummary
      default:
        return undefined
    }
  }
}
