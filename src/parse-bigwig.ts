import type { BigWig } from './bigwig.ts'
import type { BigWigFeatureArrays, RequestOptions2 } from './types.ts'

/**
 * Reads all base-resolution features from every chromosome in a BigWig file,
 * skipping chromosomes with no data. Always reads base resolution, so it takes
 * no `scale` or `basesPerSpan`.
 *
 * @param bigwig - a `BigWig` instance
 * @param opts - optional `signal` for abort and `onProgress`, which runs once
 *   from zero to the total bytes across every chromosome
 * @returns `Promise<BigWigFeatureArrays[]>` — one entry per chromosome that
 *   has data, in chromosome order
 */
export async function parseBigWig(
  bigwig: BigWig,
  opts?: Pick<RequestOptions2, 'signal' | 'onProgress'>,
): Promise<BigWigFeatureArrays[]> {
  const { signal, onProgress } = opts ?? {}
  const header = await bigwig.getHeader({ signal })
  const refs = Object.values(header.refsByNumber)
  // Sized one chromosome at a time, as the reads below go, so a file with
  // thousands of scaffolds sends no burst of index reads; the reads below then
  // find those index nodes cached unless the index outgrows the node cache
  const sizes: number[] = []
  if (onProgress) {
    for (const ref of refs) {
      sizes.push(
        await bigwig.getRegionByteSize(ref.name, 0, ref.length, { signal }),
      )
    }
  }
  const total = sizes.reduce((a, b) => a + b, 0)
  onProgress?.(0, total)

  const results: BigWigFeatureArrays[] = []
  let done = 0
  for (const [i, ref] of refs.entries()) {
    const before = done
    const r = await bigwig.getFeaturesAsArrays(ref.name, 0, ref.length, {
      signal,
      onProgress: onProgress
        ? downloaded => {
            onProgress(before + downloaded, total)
          }
        : undefined,
    })
    done += sizes[i] ?? 0
    if (!r.isSummary && r.starts.length > 0) {
      results.push(r)
    }
  }
  return results
}
