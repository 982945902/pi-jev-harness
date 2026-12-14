import { hash } from 'node:crypto'
import {
	appendFileSync,
	copyFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { loadConfig } from '../config.ts'
import { ask, noul, noulOf } from '../jev.ts'
import { gradeRuns, type Prompt } from './lib.ts'
import { runArm } from './runner.ts'

const astra = 'gpt-6.3-astra'

const sol = 'gpt-6.2-sol'

const luna = 'gpt-6-luna'

const ratesByModel: Record<string, [number, number, number]> = {
	[astra]: [8, 0.4, 40],
	[sol]: [2, 0.1, 10],
	[luna]: [0.1, 0.01, 0.5]
}

const arms = ['A', 'B', 'C', 'D'] as const

type Score = { routine: number; tokens: number; ms: number; unavailable: boolean }

type Effort = 'high' | 'medium' | 'low'

// Inputs are independent read-only benchmark tasks. Never run this on follow-up messages.
export function planEffort(prompt: string, routine: number) {
	const named = /\b[\w-]+\.ts\b/.test(prompt)
	const easy = Number.isFinite(routine) && routine >= 0.8 && routine <= 1
	const local: Effort = named ? 'low' : 'medium'
	const level: Effort = easy ? local : 'high'
	const candidate = named ? luna : sol
	return {
		A: { model: astra, effort: 'high' },
		B: { model: astra, effort: local },
		C: { model: astra, effort: level },
		D: { model: easy ? candidate : astra, effort: level },
		E: { model: sol, effort: 'medium' }
	} as const
}

async function classify(task: string): Promise<Score> {
	const start = performance.now()
	try {
		const verdict = await ask(
			{ task },
			{
				routine: noul(
					'Can a careful reader answer this via direct lookup or simple local code navigation without complex reasoning?'
				)
			},
			{ ...loadConfig(), timeoutMs: 1500 }
		)
		return {
			routine: noulOf(verdict.answers, 'routine'),
			tokens: verdict.inputTokens,
			ms: verdict.ms,
			unavailable: false
		}
	} catch {
		return { routine: 0, tokens: 0, ms: Math.round(performance.now() - start), unavailable: true }
	}
}

// This benchmark keeps each request far below the long-context tier.
export function shortCost(model: string, input: number, cached: number, output: number) {
	if (input + cached > 272000) throw new Error('Expected a short independent task')
	const rates = ratesByModel[model]
	if (!rates || !Object.hasOwn(ratesByModel, model)) throw new Error('Unknown model')
	return (rates[0] * input + rates[1] * cached + rates[2] * output) / 1e6
}

async function measure(
	task: Prompt,
	repo: string,
	revision: string,
	file: string,
	offset: number,
	solOnly: boolean
) {
	const score = solOnly ? null : await classify(task.prompt)
	const plans = planEffort(task.prompt, score?.routine ?? 0)
	const sequence = solOnly ? (['E'] as const) : [...arms.slice(offset), ...arms.slice(0, offset)]
	for (const arm of sequence) {
		const { model, effort } = plans[arm]
		const routing = arm === 'C' || arm === 'D' ? score : null
		const start = new Date().toISOString()
		const r = await runArm(
			{ repo, model: `magpie/codex/${model}`, comparison: { timeoutMs: 90000, effort } },
			task,
			'plain',
			1
		)
		await gradeRuns([task], [r])
		const usd =
			shortCost(model, r.inputTokens + r.cacheWrite, r.cacheRead, r.outputTokens) +
			((routing?.tokens ?? 0) * 0.042) / 1e6
		const row = {
			revision,
			id: task.id,
			arm,
			model,
			effort,
			routing,
			start,
			end: new Date().toISOString(),
			pass: r.pass,
			valid: r.jsonValid,
			error: !!r.error,
			timedOut: r.timedOut,
			ms: r.wallMs + (routing?.ms ?? 0),
			rounds: r.decisionRounds,
			calls: r.modelCalls,
			input: r.inputTokens,
			write: r.cacheWrite,
			cached: r.cacheRead,
			output: r.outputTokens,
			usd
		}
		appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 })
		const status = r.pass ? 'pass' : 'incorrect'
		process.stdout.write(
			`${task.id} ${arm} ${model} ${effort} ${r.error ? 'execution error' : status} ${row.ms}ms $${usd.toFixed(4)}\n`
		)
		if (r.error && !r.modelCalls) throw new Error('No model response, stopping before more trials')
	}
}

async function main() {
	const root = resolve(import.meta.dirname, '..')
	if (
		!process.argv[2] ||
		process.argv[2].startsWith('-') ||
		process.argv.length > 4 ||
		(process.argv[3] && process.argv[3] !== '--sol-only')
	)
		throw new Error('Usage: node bench/effort.ts <new-output.jsonl> [--sol-only]')
	const solOnly = process.argv[3] === '--sol-only'
	const file = process.argv[2]
	appendFileSync(file, '', { flag: 'wx', mode: 0o600 })
	// SAFETY: the checked-in exact-answer corpus is the sole source of prompts.
	const tasks = JSON.parse(
		readFileSync(join(root, 'bench/prompts.search.json'), 'utf8')
	) as Prompt[]
	const repo = mkdtempSync(join(tmpdir(), 'jev-effort-'))
	try {
		const files = readdirSync(root)
			.filter((f) => f.endsWith('.ts') && !/(?:\.(?:test|fixture)|^bench|^try)\.ts$/.test(f))
			.sort()
		for (const f of files) copyFileSync(join(root, f), join(repo, f))
		const revision = hash(
			'sha256',
			JSON.stringify(files.map((f) => [f, hash('sha256', readFileSync(join(repo, f)))]))
		)
		const queue = tasks.entries()
		let stopped = false

		async function worker() {
			try {
				for (const [i, task] of queue) {
					if (stopped) return
					await measure(task, repo, revision, file, i % 4, solOnly)
				}
			} finally {
				stopped = true
			}
		}

		const results = await Promise.allSettled([worker(), worker()])
		for (const result of results) if (result.status === 'rejected') throw result.reason
	} finally {
		rmSync(repo, { recursive: true, force: true })
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
