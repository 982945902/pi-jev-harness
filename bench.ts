import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { calibrate } from './bench/calibrate.ts'
import { comparisonReport } from './bench/comparison.ts'
import { checkAssignments, design, exportTrials } from './bench/experiment.ts'
import {
	executionFailure,
	gradeRuns,
	isRecord,
	report,
	type Arm,
	type GradeCost,
	type Kind,
	type Prompt,
	type Run
} from './bench/lib.ts'
import { runArm } from './bench/runner.ts'

type RunOptions = {
	repo: string
	prompts: string
	runs: number
	model?: string
	tools?: string
	arms: Arm[]
	parallel: number
	out: string
	only?: Set<string>
	comparison?: { repoRev: string; model: string; timeoutMs: number }
}

type Options =
	| RunOptions
	| { regrade: string; prompts?: string }
	| { report: string }
	| { calibrate: true; out: string }

type StoredRun = Omit<Run, 'factScores'> & { factScores?: number[] }

function isText(value: unknown): value is string {
	return typeof value === 'string' && !!value.trim()
}

function isKind(value: unknown): value is Kind {
	return value === 'named' || value === 'vague' || value === 'run'
}

function isPrompt(value: unknown): value is Prompt {
	return (
		isRecord(value) &&
		isText(value.id) &&
		isText(value.prompt) &&
		isKind(value.kind) &&
		(Array.isArray(value.expect)
			? value.expect.length > 0 && value.expect.every(isText)
			: isRecord(value.expect) &&
				Object.keys(value.expect).length > 0 &&
				Object.entries(value.expect).every(
					([key, field]) =>
						isText(key) && (isText(field) || typeof field === 'boolean' || Number.isFinite(field))
				))
	)
}

function stringOption(value: string | boolean | undefined, flag: string): string {
	if (typeof value === 'string' && value) return value
	throw new Error(`${flag} needs a value`)
}

function numberOption(value: string | boolean | undefined, flag: string, fallback: number): number {
	if (value === undefined) return fallback
	const number = Number(value)
	if (Number.isInteger(number) && number > 0) return number
	throw new Error(`${flag} must be a positive integer`)
}

function armOptions(
	values: Record<string, string | boolean | undefined>
): Pick<RunOptions, 'arms' | 'comparison'> {
	const arm = stringOption(values.arm, '--arm')
	if (arm === 'abc') {
		if (values.tools !== undefined)
			throw new Error('--arm abc fixes the tool allowlist; omit --tools')
		const timeoutMs = numberOption(values['timeout-ms'], '--timeout-ms', 60_000)
		if (timeoutMs > 2147483647) throw new Error('--timeout-ms exceeds the timer limit')
		return {
			arms: ['plain', 'local', 'judged'],
			comparison: {
				model: stringOption(values.model, '--model'),
				repoRev: stringOption(values['repo-rev'], '--repo-rev'),
				timeoutMs
			}
		}
	}
	if (arm !== 'both' && arm !== 'harness' && arm !== 'plain')
		throw new Error('--arm must be both, harness, plain, or abc')
	if (values['timeout-ms'] !== undefined || values['repo-rev'] !== undefined)
		throw new Error('--timeout-ms and --repo-rev require --arm abc')
	return { arms: arm === 'both' ? ['harness', 'plain'] : [arm] }
}

function parseOptions(): Options {
	const { values } = parseArgs({
		options: {
			repo: { type: 'string' },
			prompts: { type: 'string' },
			runs: { type: 'string', default: '3' },
			model: { type: 'string' },
			tools: { type: 'string' },
			arm: { type: 'string', default: 'both' },
			calibrate: { type: 'boolean' },
			'repo-rev': { type: 'string' },
			'timeout-ms': { type: 'string' },
			parallel: { type: 'string', default: '2' },
			out: { type: 'string', default: 'bench/results' },
			only: { type: 'string' },
			regrade: { type: 'string' },
			report: { type: 'string' }
		}
	})
	if (values.calibrate) {
		if (values.regrade || values.report) throw new Error('choose only one benchmark action')
		return { calibrate: true, out: resolve(stringOption(values.out, '--out')) }
	}
	if (values.report !== undefined) {
		if (values.regrade !== undefined) throw new Error('choose either --report or --regrade')
		return { report: resolve(stringOption(values.report, '--report')) }
	}
	if (values.regrade !== undefined)
		return {
			regrade: resolve(stringOption(values.regrade, '--regrade')),
			...(values.prompts !== undefined
				? { prompts: resolve(stringOption(values.prompts, '--prompts')) }
				: {})
		}
	const only =
		typeof values.only === 'string' ? new Set(values.only.split(',').filter(Boolean)) : undefined
	return {
		repo: resolve(stringOption(values.repo, '--repo')),
		prompts: resolve(stringOption(values.prompts, '--prompts')),
		runs: numberOption(values.runs, '--runs', 3),
		...(typeof values.model === 'string' ? { model: values.model } : {}),
		...(values.tools !== undefined ? { tools: stringOption(values.tools, '--tools') } : {}),
		...armOptions(values),
		parallel: numberOption(values.parallel, '--parallel', 2),
		out: resolve(stringOption(values.out, '--out')),
		...(only ? { only } : {})
	}
}

function selectPrompts(parsed: unknown, only?: Set<string>): Prompt[] {
	if (!Array.isArray(parsed) || !parsed.every(isPrompt))
		throw new Error('expected benchmark prompts with an id, kind, prompt and nonempty facts')
	if (new Set(parsed.map((prompt) => prompt.id)).size !== parsed.length)
		throw new Error('duplicate prompt id')
	const prompts = only ? parsed.filter((prompt) => only.has(prompt.id)) : parsed
	if (only && prompts.length !== only.size)
		throw new Error('unknown prompt id in selection or saved runs')
	if (!prompts.length) throw new Error('no prompts selected')
	return prompts
}

function readPrompts(path: string, only?: Set<string>): Prompt[] {
	return selectPrompts(JSON.parse(readFileSync(path, 'utf8')), only)
}

function isCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isStoredRun(value: unknown): value is StoredRun {
	return (
		isRecord(value) &&
		isText(value.id) &&
		isKind(value.kind) &&
		(value.arm === 'harness' ||
			value.arm === 'plain' ||
			value.arm === 'local' ||
			value.arm === 'judged') &&
		(value.decisionRounds === undefined || isCount(value.decisionRounds)) &&
		(value.timedOut === undefined || typeof value.timedOut === 'boolean') &&
		(value.jsonValid === undefined || typeof value.jsonValid === 'boolean') &&
		(value.runId === undefined || isText(value.runId)) &&
		(value.modelCost === undefined ||
			(typeof value.modelCost === 'number' &&
				Number.isFinite(value.modelCost) &&
				value.modelCost >= 0)) &&
		[value.searchAttempts, value.searchUses, value.searchFallbacks].every(
			(n) => n === undefined || isCount(n)
		) &&
		isCount(value.run) &&
		value.run > 0 &&
		isCount(value.wallMs) &&
		isCount(value.modelCalls) &&
		isCount(value.inputTokens) &&
		isCount(value.cacheRead) &&
		isCount(value.cacheWrite) &&
		isCount(value.outputTokens) &&
		isCount(value.toolCalls) &&
		Array.isArray(value.toolNames) &&
		value.toolNames.every(isText) &&
		isCount(value.jevCalls) &&
		(value.jevErrors === undefined ||
			(isCount(value.jevErrors) && value.jevErrors <= value.jevCalls)) &&
		isCount(value.jevTokens) &&
		isCount(value.jevMs) &&
		(value.exitCode === undefined || Number.isSafeInteger(value.exitCode)) &&
		(value.stopReason === undefined || isText(value.stopReason)) &&
		(value.error === undefined || isText(value.error)) &&
		typeof value.finalAnswer === 'string' &&
		typeof value.pass === 'boolean' &&
		(value.factScores === undefined ||
			(Array.isArray(value.factScores) &&
				value.factScores.every((score) => typeof score === 'number' && score >= 0 && score <= 1)))
	)
}

function readStored(path: string) {
	const record: unknown = JSON.parse(readFileSync(path, 'utf8'))
	if (!isRecord(record) || !Array.isArray(record.runs) || !record.runs.length)
		throw new Error(`${path} must contain benchmark runs`)
	const seen = new Set<string>()
	const kinds = new Map<string, Kind>()
	const runs = record.runs.map((stored: unknown, index): Run => {
		if (!isStoredRun(stored)) throw new Error(`${path} has an invalid run at index ${index}`)
		const key = JSON.stringify([stored.id, stored.run, stored.arm])
		if (seen.has(key)) throw new Error(`duplicate run ${key}`)
		seen.add(key)
		if (kinds.has(stored.id) && kinds.get(stored.id) !== stored.kind)
			throw new Error(`conflicting kinds for ${stored.id}`)
		kinds.set(stored.id, stored.kind)
		const run = { ...stored, factScores: stored.factScores ?? [] }
		const failure = executionFailure(run)
		if (failure) return { ...run, error: failure, pass: false, factScores: [] }
		return run
	})
	let grader: GradeCost | undefined
	if (record.grader !== undefined) {
		const cost = record.grader
		if (!isRecord(cost) || !isCount(cost.tokens) || !isCount(cost.ms))
			throw new Error('invalid grader cost')
		grader = { tokens: cost.tokens, ms: cost.ms }
	}
	if (record.experiment || runs.some((run) => run.arm === 'local' || run.arm === 'judged'))
		checkAssignments(record.experiment, runs)
	return { record, runs, grader }
}

function regradePrompts(embedded: unknown, runs: Run[], override?: string): Prompt[] {
	const ids = new Set(runs.map((run) => run.id))
	if (override) return readPrompts(override, ids)
	if (embedded !== undefined) return selectPrompts(embedded, ids)
	return readPrompts(resolve(import.meta.dirname, 'bench/prompts.jev-snake.json'), ids)
}

async function runJobs(options: RunOptions, prompts: Prompt[]): Promise<Run[]> {
	const jobs = prompts.flatMap((prompt) =>
		Array.from({ length: options.runs }, (_, run) => ({ prompt, run: run + 1 }))
	)
	const results: Run[] = []
	let next = 0

	async function worker(): Promise<void> {
		while (next < jobs.length) {
			const job = jobs[next]
			next++
			if (!job) continue
			const start = options.comparison ? (next - 1) % options.arms.length : 0
			for (let i = 0; i < options.arms.length; i++) {
				const arm = options.arms[(start + i) % options.arms.length]!
				results.push(await runArm(options, job.prompt, arm, job.run))
			}
		}
	}

	await Promise.all(Array.from({ length: Math.min(options.parallel, jobs.length) }, worker))
	return results
}

async function main(): Promise<void> {
	const options = parseOptions()
	if ('calibrate' in options) {
		mkdirSync(options.out, { recursive: true })
		const result = await calibrate()
		const output = resolve(options.out, `calibration-${Date.now()}.json`)
		writeFileSync(output, `${JSON.stringify(result, null, '\t')}\n`, { mode: 0o600 })
		console.table(result.cases.map(({ readings: _readings, ...summary }) => summary))
		console.log(`Calibrated ${result.model}: ${output}`)
		return
	}
	if ('report' in options) {
		const { runs, grader, record } = readStored(options.report)
		if (record.gradingIncomplete)
			throw new Error('grading incomplete, use --regrade before reporting')
		console.log(record.experiment ? comparisonReport(runs) : report(runs, grader))
		return
	}
	if ('regrade' in options) {
		const { record, runs } = readStored(options.regrade)
		const prompts = regradePrompts(record.prompts, runs, options.prompts)
		if (record.experiment && prompts.some((p) => Array.isArray(p.expect)))
			throw new Error('ABC requires exact JSON object answers')
		const grader = await gradeRuns(prompts, runs)
		delete record.gradingIncomplete
		writeFileSync(
			options.regrade,
			`${JSON.stringify({ ...record, prompts, runs, grader }, null, '\t')}\n`
		)
		if (record.experiment) exportTrials(options.regrade, record.experiment, runs, prompts)
		console.log(`Regraded: ${options.regrade}`)
		console.log(record.experiment ? comparisonReport(runs) : report(runs, grader))
		return
	}
	await benchmark(options)
}

async function benchmark(options: RunOptions) {
	if (!existsSync(options.repo)) throw new Error(`repo not found: ${options.repo}`)
	const prompts = readPrompts(options.prompts, options.only)
	const abc = options.comparison
	const experiment = abc && design(abc.model, abc.repoRev, abc.timeoutMs, prompts, options.runs)
	mkdirSync(options.out, { recursive: true })
	const runs = await runJobs(options, prompts)
	const timestamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
	const output = resolve(options.out, `${timestamp}.json`)
	const record = {
		experiment,
		options: { ...options, only: options.only ? [...options.only] : undefined },
		prompts,
		runs
	}
	let grader: GradeCost
	try {
		grader = await gradeRuns(prompts, runs)
	} catch (error) {
		writeFileSync(output, `${JSON.stringify({ ...record, gradingIncomplete: true }, null, '\t')}\n`)
		console.error(`Grading interrupted. Recover with node bench.ts --regrade ${output}`)
		throw error
	}
	writeFileSync(output, `${JSON.stringify({ ...record, grader }, null, '\t')}\n`)
	console.log(`Raw runs: ${output}`)
	if (experiment) exportTrials(output, experiment, runs, prompts)
	console.log(experiment ? comparisonReport(runs) : report(runs, grader))
	if (runs.some((run) => run.error)) process.exitCode = 1
}

void main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error))
	process.exitCode = 1
})
