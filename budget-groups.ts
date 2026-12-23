export const familyIds = ['astra', 'sol', 'luna', 'terra', 'deepseek'] as const

export type Family = (typeof familyIds)[number]

export const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export type Level = (typeof levels)[number]

type Price = { input: number; cached: number; output: number }

type ModelConfig = {
	provider: string
	id: string
	label: string
	code: number
	efforts: readonly Level[]
	price: Price
	longContext?: { threshold: number; multiplier: number }
}

type GroupConfig = { label: string; prompt: string; models: readonly Family[] }

export const budgetModels: Record<Family, ModelConfig> = {
	astra: {
		provider: 'foldport',
		id: 'group/6.3-astra',
		label: 'GPT-6.3 Astra',
		code: 4,
		efforts: levels,
		price: { input: 8, cached: 0.4, output: 40 },
		longContext: { threshold: 272000, multiplier: 2 }
	},
	sol: {
		provider: 'foldport',
		id: 'group/6.2-sol',
		label: 'GPT-6.2 Sol',
		code: 3,
		efforts: levels,
		price: { input: 2, cached: 0.1, output: 10 },
		longContext: { threshold: 272000, multiplier: 2 }
	},
	luna: {
		provider: 'foldport',
		id: 'group/6-luna',
		label: 'GPT-6 Luna',
		code: 1,
		efforts: levels,
		price: { input: 0.1, cached: 0.01, output: 0.5 },
		longContext: { threshold: 272000, multiplier: 2 }
	},
	terra: {
		provider: 'foldport',
		id: 'group/6.1-terra',
		label: 'GPT-6.1 Terra',
		code: 2,
		efforts: levels,
		price: { input: 1, cached: 0.05, output: 5 },
		longContext: { threshold: 272000, multiplier: 2 }
	},
	deepseek: {
		provider: 'foldport',
		id: 'opencode-go/deepseek-v4.1-flash',
		label: 'DeepSeek V4.1 Flash',
		code: 5,
		efforts: ['low', 'high', 'max'],
		price: { input: 0.15, cached: 0.003, output: 0.6 }
	}
}

export const budgetGroups = {
	gpt: {
		label: 'Foldport GPT family',
		models: ['astra', 'sol', 'luna', 'terra'],
		prompt:
			'This group has several sibling models. Choose a model and effort within the group using task needs, price and cache continuity. A real correction or difficult correctness problem may justify Astra. The Astra medium≈90%-high capability note applies only after Astra is selected; it must not pull selection toward Astra.'
	},
	deepseek: {
		label: 'DeepSeek V4.1 Flash',
		models: ['deepseek'],
		prompt:
			'This is a single-model group with no sibling model to switch to. Control its cost and capability through its configured effort levels only: low, high and max. Do not apply GPT-family model preferences.'
	}
} as const satisfies Record<string, GroupConfig>

export function groupFor(model: Family) {
	return Object.values(budgetGroups).find((group) =>
		group.models.some((member) => member === model)
	)
}

export function groupGuidance(available: readonly Family[]) {
	return Object.values(budgetGroups)
		.map((group) => {
			const models = group.models.filter((model) => available.includes(model))
			if (!models.length) return undefined
			return `${group.label}: ${group.prompt} Available models: ${models.map((model) => budgetModels[model].label).join(', ')}.`
		})
		.filter((prompt): prompt is string => prompt !== undefined)
		.join('\n')
}

export function targetDescription(model: Family) {
	const group = groupFor(model)
	return `${group?.label ?? 'Model'} / ${budgetModels[model].label}`
}
