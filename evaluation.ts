import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import type { MessageEndEvent } from '@earendil-works/pi-coding-agent'

import { RoutingPolicy, type Stage, type Trial } from './policy.ts'
import type { Harness, Mode } from './types.ts'

const MAX_TASKS = 100

const MAX_BYTES = 1024 * 1024

const MAX_AGE_MS = 30 * 86400_000

export type Task = {
	id: string
	mode: Mode
	kind: string
	path: 'direct' | 'route' | 'prefetch' | 'delegate' | 'reuse'
	trial: Trial
	adaptive: boolean
	stop: string
	ms: number
	modelCalls: number
	tools: number
	toolErrors: number
	input: number
	output: number
	cacheRead: number
	cacheWrite: number
	jev: number
	delegate: number
	rating?: 'pass' | 'fail'
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTask(row: Record<string, unknown>): row is Record<string, unknown> & Task {
	return (
		typeof row.id === 'string' &&
		typeof row.stop === 'string' &&
		typeof row.adaptive === 'boolean' &&
		['on', 'log'].includes(String(row.mode)) &&
		['direct', 'route', 'prefetch', 'delegate', 'reuse'].includes(String(row.path)) &&
		record(row.trial) &&
		typeof row.trial.scope === 'string' &&
		record(row.trial.outcomes) &&
		[
			'ms',
			'input',
			'output',
			'cacheRead',
			'cacheWrite',
			'jev',
			'delegate',
			'tools',
			'modelCalls',
			'toolErrors'
		].every((key) => {
			const value = row[key]
			return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
		})
	)
}

/** Sessions share an append-only log. Ignore old formats, truncated writes and a partial first line. */
function recentEvents(file: string): Record<string, unknown>[] {
	let raw: string
	try {
		const fd = openSync(file, 'r')
		try {
			const size = fstatSync(fd).size
			const bytes = Buffer.allocUnsafe(Math.min(size, MAX_BYTES))
			const length = readSync(fd, bytes, 0, bytes.length, size - bytes.length)
			raw = bytes.toString('utf8', 0, length)
		} finally {
			closeSync(fd)
		}
	} catch {
		// The log may be absent or inaccessible on the first turn.
		return []
	}
	const now = Date.now()
	const events: Record<string, unknown>[] = []
	for (const line of raw.split('\n')) {
		if (!/"what"\s*:\s*"(?:task|rating|delegate)"/.test(line)) continue
		try {
			const row: unknown = JSON.parse(line)
			if (!record(row) || typeof row.at !== 'string') continue
			const age = now - Date.parse(row.at)
			if (age >= 0 && age < MAX_AGE_MS) events.push(row)
		} catch {
			// A concurrent process may still be appending the last line.
		}
	}
	return events
}

function applyRating(task: Task, rating: 'pass' | 'fail') {
	task.rating = rating
	if (rating === 'fail') {
		// Explicit negative feedback can veto a delivery. A pass cannot turn a timeout into a hit.
		for (const stage of ['route', 'prefetch', 'delegate'] as const) {
			if (task.trial.outcomes[stage] === 'hit') task.trial.outcomes[stage] = 'miss'
		}
	}
}

function summary(tasks: Task[]) {
	const rated = tasks.filter((task) => task.rating)
	const passed = rated.filter((task) => task.rating === 'pass').length
	const stopped = tasks.filter((task) => task.stop === 'stop').length
	const times = tasks.map((task) => task.ms).sort((a, b) => a - b)
	const median =
		((times[Math.floor((times.length - 1) / 2)] ?? 0) +
			(times[Math.floor(times.length / 2)] ?? 0)) /
		2
	const tokens = (key: 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'jev' | 'delegate') =>
		tasks.reduce((sum, task) => sum + task[key], 0)
	return `${tasks.length} tasks · ${stopped} normal stops · ${passed}/${rated.length} rated pass · ${median}ms p50 · tokens in/out ${tokens('input')}/${tokens('output')}, cache read/write ${tokens('cacheRead')}/${tokens('cacheWrite')}, Jev ${tokens('jev')}, delegate ${tokens('delegate')}`
}

/** One entry per accepted prompt, including its startup work, across all model/tool turns. */
export class Evaluation {
	readonly policy = new RoutingPolicy()
	readonly #h: Harness
	readonly #tasks: Task[] = []
	#latest: Task | undefined
	#current: Task | undefined

	constructor(h: Harness, file?: string, delegateModel = h.config.delegateModel) {
		this.#h = h
		if (!file) return
		const tasks = new Map<string, Task>()
		for (const row of recentEvents(file)) {
			if (row.what === 'delegate' && delegateModel)
				this.policy.seedDelegate(row, delegateModel, h.config.delegateBudgetMs)
			if (row.what === 'task' && isTask(row)) tasks.set(row.id, row)
			if (
				row.what === 'rating' &&
				typeof row.id === 'string' &&
				(row.rating === 'pass' || row.rating === 'fail')
			) {
				const task = tasks.get(row.id)
				if (task && !task.rating) applyRating(task, row.rating)
			}
		}
		for (const task of tasks.values()) this.#remember(task)
	}

	#remember(task: Task) {
		if (task.mode === 'on' && task.adaptive && task.stop === 'stop')
			this.policy.observe(task.trial, task)
		this.#tasks.push(task)
		if (this.#tasks.length > MAX_TASKS) this.#tasks.shift()
	}

	begin(cwd: string, strategy: string, terms: string[], prompt: string, hostModel?: string): Task {
		const { config, stats } = this.#h
		return {
			id: randomUUID(),
			mode: config.mode,
			kind: 'unknown',
			path: 'direct',
			trial: this.policy.start(config, cwd, strategy, terms, prompt, hostModel),
			adaptive: config.adaptive && config.mode === 'on',
			stop: 'unknown',
			ms: performance.now(),
			modelCalls: 0,
			tools: 0,
			toolErrors: 0,
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			jev: stats.jevTokens,
			delegate: stats.delegateTokens
		}
	}

	allows(task: Task, stage: Stage) {
		return !task.adaptive || this.policy.allows(task.trial, stage)
	}

	accept(task: Task, host: 'omp' | 'pi' = 'pi') {
		// A queued user message can be accepted without ending the enclosing OMP run.
		if (host === 'omp' && this.#current !== task) this.finish(task)
		this.#current = task
		this.#h.telemetry?.accept(task)
		this.#latest = undefined
		this.#h.stats.adaptiveSkips += Object.values(task.trial.outcomes).filter(
			(o) => o === 'skip'
		).length
		if (task.path === 'reuse') this.#h.stats.contextHits++
	}

	message({ message }: MessageEndEvent) {
		const task = this.#current
		if (!task || message.role !== 'assistant') return
		task.stop = message.stopReason
		task.modelCalls++
		for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const)
			task[key] += message.usage[key] ?? 0
	}

	tool(isError: boolean) {
		const task = this.#current
		if (!task) return
		task.tools++
		if (isError) task.toolErrors++
	}

	finish(next?: Task) {
		const task = this.#current
		if (!task) return
		this.#current = undefined
		// The next preparation has already consumed tokens by the time it is accepted.
		task.ms = Math.round((next?.ms ?? performance.now()) - task.ms)
		task.jev = (next?.jev ?? this.#h.stats.jevTokens) - task.jev
		task.delegate = (next?.delegate ?? this.#h.stats.delegateTokens) - task.delegate
		this.#remember(task)
		this.#latest = task
		this.#h.log({ what: 'task', ...task })
		this.#h.telemetry?.finish(task)
	}

	reset() {
		this.#h.telemetry?.reset()
		this.#current = undefined
		this.#latest = undefined
	}

	rate(rating: 'pass' | 'fail') {
		const task = this.#latest
		if (!task) return 'No completed task in this session.'
		if (task.rating) return `Already rated ${task.rating}.`
		applyRating(task, rating)
		this.#h.log({ what: 'rating', id: task.id, rating })
		this.#h.telemetry?.rate(task, rating)
		return `Recorded ${rating} for the last ${task.path} task.`
	}

	report() {
		if (!this.#tasks.length) return 'No recent task measurements.'
		const lines = [`Recent activity · ${summary(this.#tasks)}`]
		for (const path of ['direct', 'route', 'prefetch', 'delegate', 'reuse']) {
			const group = this.#tasks.filter((task) => task.path === path)
			if (group.length) lines.push(`${path} · ${summary(group)}`)
		}
		return lines.join('\n')
	}
}
