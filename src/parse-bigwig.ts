import type { BigWig } from './bigwig.ts'
import type { BigWigFeatureArrays, RequestOptions2 } from './types.ts'

/**
 * Reads all base-resolution features from every chromosome in a BigWig file,
 * skipping chromosomes with no data. Always reads base resolution, so it takes
 * no `scale` or `basesPerSpan`.
 *
 * @param bigwig - a `BigWig` instance
 * @param opts - optional `signal` for abort and `onProgress`, which runs from
 *   zero to total once per chromosome
 * @returns `Promise<BigWigFeatureArrays[]>` — one entry per chromosome that
 *   has data, in chromosome order
 */
export async function parseBigWig(
  bigwig: BigWig,
  opts: Pick<RequestOptions2, 'signal' | 'onProgress'> = {},
): Promise<BigWigFeatureArrays[]> {
  const { signal, onProgress } = opts
  const header = await bigwig.getHeader({ signal })
  const results: BigWigFeatureArrays[] = []
  for (const ref of Object.values(header.refsByNumber)) {
    const r = await bigwig.getFeaturesAsArrays(ref.name, 0, ref.length, {
      signal,
      onProgress,
    })
    if (!r.isSummary && r.starts.length > 0) {
      results.push(r)
    }
  }
  return results
}
