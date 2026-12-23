import { budgetModels, type Family } from './budget-groups.ts'

export function modelPrices(models: readonly Family[]) {
	return Object.fromEntries(models.map((model) => [model, budgetModels[model].price]))
}

/** Approximate input-only quotes for the current prefix, including the cold case on every model. */
export function prefixQuotes(models: readonly Family[], tokens: number, lastCached: number) {
	const reusable = Math.min(tokens, lastCached)
	return Object.fromEntries(
		models.map((model) => {
			const rate = budgetModels[model].price
			const longContext = budgetModels[model].longContext
			const scale = longContext && tokens > longContext.threshold ? longContext.multiplier : 1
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
