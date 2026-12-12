import { hash } from 'node:crypto'

import type { Config } from './types.ts'

export type Stage = 'route' | 'prefetch' | 'delegate'

type Outcome = 'hit' | 'miss' | 'skip'

export type Trial = {
	scope: string
	outcomes: Partial<Record<Stage, Outcome>>
}

type Measurement = {
	ms: number
	input: number
	output: number
	jev: number
	delegate: number
	rating?: 'pass' | 'fail'
}

type Observation = { trial: Trial; task?: Measurement }

const WINDOW = 12

const MIN_ATTEMPTS = 6

const COOLDOWN = 4

function median(tasks: Measurement[], metric: (task: Measurement) => number) {
	const values = tasks.map(metric).sort((a, b) => a - b)
	return (
		((values[Math.floor((values.length - 1) / 2)] ?? 0) +
			(values[Math.floor(values.length / 2)] ?? 0)) /
		2
	)
}

// Compare recent rated tasks only. An expensive stage can still earn its place through better answers.
function higherCost(sample: Observation[], stage: Stage) {
	const attempted: Measurement[] = []
	const skipped: Measurement[] = []
	for (let i = sample.length - 1; i >= 0; i--) {
		const item = sample[i]
		if (!item?.task?.rating) continue
		const group = item.trial.outcomes[stage] === 'skip' ? skipped : attempted
		if (group.length < WINDOW) group.push(item.task)
	}
	if (attempted.length < 3 || skipped.length < 3) return false
	const passRate = (tasks: Measurement[]) =>
		tasks.filter((t) => t.rating === 'pass').length / tasks.length
	if (passRate(attempted) > passRate(skipped)) return false
	const duration = (t: Measurement) => t.ms
	const tokens = (t: Measurement) => t.input + t.output + t.jev + t.delegate
	return (
		median(attempted, duration) > median(skipped, duration) * 1.2 &&
		median(attempted, tokens) > median(skipped, tokens) * 1.2
	)
}

/** Only automatic work is eligible. Each stage backs off and probes independently. */
export class RoutingPolicy {
	readonly #windows = new Map<string, Observation[]>()
	readonly #legacy: Observation[] = []

	seedDelegate(entry: Record<string, unknown>, model: string, budget: number) {
		if (
			entry.trigger !== 'route' ||
			entry.model !== model ||
			entry.tracked ||
			entry.reason === 'cancelled'
		)
			return
		if (typeof entry.ms !== 'number' || !Number.isFinite(entry.ms) || entry.ms < 0) return
		// A timeout under a smaller budget is not evidence against the current budget.
		if (entry.reason === 'budget' && entry.ms < budget) return
		if (entry.reason !== 'budget' && entry.reason !== 'failed' && !entry.tokens) return
		this.#legacy.push({
			trial: {
				scope: 'legacy',
				outcomes: { delegate: entry.reason || entry.ms > budget ? 'miss' : 'hit' }
			}
		})
		if (this.#legacy.length > WINDOW) this.#legacy.shift()
	}

	start(
		config: Config,
		cwd: string,
		strategy: string,
		terms: string[],
		prompt: string,
		hostModel?: string
	): Trial {
		let profile = terms.some((term) => /[A-Z_./]/.test(term)) ? 'code' : 'prose'
		if (
			/\b(?:change|fix|edit|implement|add|remove|refactor)\b|改动|修改|修复|实现一下|新增|重构/i.test(
				prompt
			)
		)
			profile = 'change'
		else if (/\b(?:run|execute|test|build)\b|执行|运行|编译|跑一下/i.test(prompt)) profile = 'run'
		const scope = hash(
			'sha256',
			JSON.stringify([
				cwd,
				profile,
				strategy,
				hostModel,
				config.model,
				config.baseUrl,
				config.delegateModel,
				config.timeoutMs,
				config.routeBudgetMs,
				config.delegateBudgetMs,
				config.prefetchBudgetMs
			])
		).slice(0, 20)
		return { scope, outcomes: {} }
	}

	allows(trial: Trial, stage: Stage): boolean {
		const sample =
			this.#windows.get(`${trial.scope}:${stage}`) ?? (stage === 'delegate' ? this.#legacy : [])
		let recovered = false
		let attempts = 0
		let hits = 0
		let skipped = 0
		for (let i = sample.length - 1; i >= 0 && attempts < WINDOW; i--) {
			const outcome = sample[i]?.trial.outcomes[stage]
			if (outcome === 'skip') {
				if (!attempts) skipped++
				continue
			}
			if (!attempts && outcome === 'hit') recovered = true
			attempts++
			if (outcome === 'hit') hits++
		}
		if (attempts < MIN_ATTEMPTS || skipped >= COOLDOWN) return true
		if ((recovered || hits * 4 > attempts) && !higherCost(sample, stage)) return true
		trial.outcomes[stage] = 'skip'
		return false
	}

	observe(trial: Trial, task: Measurement) {
		const { scope, outcomes } = trial
		for (const stage of ['route', 'prefetch', 'delegate'] as const) {
			const outcome = outcomes[stage]
			if (outcome !== 'hit' && outcome !== 'miss' && outcome !== 'skip') continue
			const key = `${scope}:${stage}`
			let sample = this.#windows.get(key)
			if (!sample) {
				sample = stage === 'delegate' ? [...this.#legacy] : []
				this.#windows.set(key, sample)
			}
			sample.push({ trial, task })
			if (sample.length > WINDOW * (COOLDOWN + 1)) sample.shift()
		}
	}
}
