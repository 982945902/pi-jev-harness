import type { Family } from './budget-types.ts'

// USD per million tokens. Supply both price scenarios without predicting a cache hit.
export const prices = {
	astra: { input: 8, cached: 0.4, output: 40 },
	sol: { input: 2, cached: 0.1, output: 10 },
	terra: { input: 1, cached: 0.05, output: 5 },
	luna: { input: 0.1, cached: 0.01, output: 0.5 },
	deepseek: { input: 0.15, cached: 0.003, output: 0.6 }
} as const

/** Approximate input-only quotes for the current prefix, including the cold case on every model. */
export function prefixQuotes(models: readonly Family[], tokens: number, lastCached: number) {
	const reusable = Math.min(tokens, lastCached)
	return Object.fromEntries(
		models.map((model) => {
			const rate = prices[model]
			const scale = model !== 'deepseek' && tokens > 272000 ? 2 : 1
			const cold = tokens * rate.input * scale
			return [
				model,
				{
					uncachedUsd: cold / 1e6,
					reusingLastPrefixUsd:
						(((tokens - reusable) * rate.input + reusable * rate.cached) * scale) / 1e6
				}
			]
		})
	)
}
