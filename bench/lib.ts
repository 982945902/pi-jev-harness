import { loadConfig } from '../config.ts'
import { ask, noul, noulOf, type Question } from '../jev.ts'

export type Arm = 'harness' | 'plain' | 'local' | 'judged'

export type Kind = 'named' | 'vague' | 'run'

type Fields = Record<string, string | number | boolean>

export type Prompt = { id: string; prompt: string; kind: Kind; expect: string[] | Fields }

export type Run = {
	id: string
	kind: Kind
	arm: Arm
	run: number
	wallMs: number
	modelCalls: number
	decisionRounds?: number
	modelCost?: number
	jsonValid?: boolean
	searchAttempts?: number
	searchUses?: number
	searchFallbacks?: number
	fallbackReasons?: string[]
	timedOut?: boolean
	runId?: string
	inputTokens: number
	cacheRead: number
	cacheWrite: number
	outputTokens: number
	toolCalls: number
	toolNames: string[]
	jevCalls: number
	jevErrors?: number
	jevTokens: number
	jevMs: number
	exitCode?: number
	stopReason?: string
	error?: string
	pass: boolean
	finalAnswer: string
	factScores: number[]
}

export type GradeCost = { tokens: number; ms: number }

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function executionFailure(run: Run): string | undefined {
	if (run.error) return run.error
	if (run.timedOut) return 'Pi timed out'
	if (run.exitCode !== undefined && run.exitCode !== 0) return `Pi exited with code ${run.exitCode}`
	if (run.stopReason === 'aborted' || run.stopReason === 'error') return run.stopReason
	if (run.stopReason && run.stopReason !== 'stop') return `incomplete response (${run.stopReason})`
	if (!run.finalAnswer.trim()) return 'empty assistant response'
	return undefined
}

function factQuestions(facts: string[]): Record<string, Question> {
	return Object.fromEntries(
		facts.map((_, index) => [
			`fact_${index}`,
			noul(
				`Does \`answer\` state fact ${index} in \`facts\`, in any wording? Judge only what the answer says, not whether it is true.`
			)
		])
	)
}

function scoreFields(run: Run, expected: Fields): number[] {
	const keys = Object.keys(expected)
	let parsed: unknown
	try {
		parsed = JSON.parse(run.finalAnswer)
		run.jsonValid = isRecord(parsed)
	} catch {
		return keys.map(() => 0)
	}
	if (!isRecord(parsed) || Object.keys(parsed).some((key) => !Object.hasOwn(expected, key)))
		return keys.map(() => 0)
	return keys.map((key) => Number(Object.hasOwn(parsed, key) && parsed[key] === expected[key]))
}

export async function gradeRuns(prompts: Prompt[], runs: Run[]): Promise<GradeCost> {
	const config = loadConfig()
	const byId = new Map(prompts.map((prompt) => [prompt.id, prompt]))
	let tokens = 0
	let ms = 0
	for (const run of runs) {
		const prompt = byId.get(run.id)
		if (!prompt) throw new Error(`no facts for prompt ${run.id}`)
		run.factScores = []
		run.pass = false
		if (!Array.isArray(prompt.expect)) run.jsonValid = false
		const failure = executionFailure(run)
		if (failure) {
			run.error = failure
			continue
		}
		if (Array.isArray(prompt.expect)) {
			const result = await ask(
				{ question: prompt.prompt, answer: run.finalAnswer, facts: prompt.expect },
				factQuestions(prompt.expect),
				config
			)
			if (!Number.isSafeInteger(result.inputTokens) || result.inputTokens < 0)
				throw new Error(`invalid grader usage for ${run.id}`)
			run.factScores = prompt.expect.map((_, index) => noulOf(result.answers, `fact_${index}`))
			tokens += result.inputTokens
			ms += result.ms
		} else run.factScores = scoreFields(run, prompt.expect)
		run.pass = run.factScores.length > 0 && run.factScores.every((score) => score >= 0.6)
	}
	return { tokens, ms }
}

function median(values: number[]): number {
	values.sort((first, second) => first - second)
	const middle = Math.floor(values.length / 2)
	const current = values[middle] ?? 0
	return values.length % 2 ? current : ((values[middle - 1] ?? 0) + current) / 2
}

const metrics = [
	'wallMs',
	'inputTokens',
	'outputTokens',
	'cacheRead',
	'cacheWrite',
	'jevTokens',
	'toolCalls'
] as const

function row(scope: string, label: string, runs: Run[], baseline?: Run[]): string {
	const deltas = baseline !== undefined
	const differences = (read: (run: Run) => number) =>
		runs.map((run, index) => {
			const other = baseline?.[index]
			return read(run) - (other ? read(other) : 0)
		})
	const count = (predicate: (run: Run) => boolean) =>
		runs.filter(predicate).length - (baseline?.filter(predicate).length ?? 0)
	const pass = count((run) => run.pass)
	const cells = [
		scope,
		label,
		runs.length,
		`${((pass * 100) / runs.length).toFixed(1)}${deltas ? ' pp' : '%'}`,
		count((run) => !run.pass && !run.error),
		count((run) => !!run.error),
		...metrics.map((key) => median(differences((run) => run[key])))
	]
	return `| ${cells.join(' | ')} |`
}

function pairKey(run: Run): string {
	return JSON.stringify([run.id, run.run])
}

function rows(scope: string, runs: Run[]): string[] {
	const harness = runs.filter((run) => run.arm === 'harness')
	const plain = runs.filter((run) => run.arm === 'plain')
	const lines: string[] = []
	if (harness.length) lines.push(row(scope, 'harness', harness))
	if (plain.length) lines.push(row(scope, 'plain', plain))
	if (harness.length && plain.length) {
		const byKey = new Map(plain.map((run) => [pairKey(run), run]))
		const matched: Run[] = []
		const baseline: Run[] = []
		for (const run of harness) {
			const other = byKey.get(pairKey(run))
			if (!other) continue
			matched.push(run)
			baseline.push(other)
		}
		if (matched.length) lines.push(row(scope, 'paired Δ', matched, baseline))
		else lines.push(`| ${scope} | paired Δ | 0 | — | — | — | — | — | — | — | — | — | — |`)
	}
	return lines
}

function tokenCost(tokens: number): string {
	return `${tokens} ($${((tokens / 1_000_000) * 0.042).toFixed(6)} at $0.042/M)`
}

export function report(runs: Run[], grader?: GradeCost): string {
	const byId = new Map<string, Run[]>()
	for (const run of runs) {
		const group = byId.get(run.id)
		if (group) group.push(run)
		else byId.set(run.id, [run])
	}
	const lines = [
		`${runs.length} runs across ${byId.size} prompts. Medians per arm. Paired Δ = median of harness − plain by prompt and repetition.`,
		'Only complete pairs contribute to Δ. Pass Δ uses percentage points. Misses are graded failures. Errors are execution failures and count against pass rate.',
		'',
		'| Scope | Arm | n | Pass | Misses | Errors | Wall ms | Input | Output | Cache read | Cache write | Jev tokens | Tools |',
		'| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
		...rows('All', runs)
	]
	for (const kind of ['named', 'vague', 'run'])
		lines.push(
			...rows(
				kind,
				runs.filter((run) => run.kind === kind)
			)
		)
	for (const [id, group] of byId) lines.push(...rows(id.replaceAll('|', '\\|'), group))
	lines.push('', `Run Jev tokens: ${tokenCost(runs.reduce((sum, run) => sum + run.jevTokens, 0))}`)
	lines.push(`Grader Jev tokens: ${grader ? tokenCost(grader.tokens) : 'not recorded'}`)
	const measured = runs.filter((run) => run.arm === 'harness' && run.jevErrors !== undefined)
	if (measured.length) {
		const failures = measured.reduce((sum, run) => sum + (run.jevErrors ?? 0), 0)
		const calls = measured.reduce((sum, run) => sum + run.jevCalls, 0)
		lines.push(
			`Jev request failures: ${failures}/${calls} across ${measured.length} measured harness runs`
		)
	}
	for (const run of runs) {
		if (run.pass) continue
		const reason = run.error ?? `fact check failed [${run.factScores.join(', ')}]`
		lines.push(`- ${run.id} #${run.run} ${run.arm}: ${reason}`)
	}
	return lines.join('\n')
}
