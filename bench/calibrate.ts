import { loadConfig } from '../config.ts'
import {
	ask,
	choice,
	choiceOf,
	EVIDENCE_THRESHOLD,
	evidenceTest,
	noul,
	noulOf,
	score,
	scoreOf,
	type Answers,
	type Question
} from '../jev.ts'

// Frozen, reviewed snippets. Do not send the user's working tree or labels to the gateway.
// Each pair has one sufficient example and one nearby use with a missing fact.
const pairs = [
	[
		'context.ts',
		'What is the maximum number of cached ranges?',
		'const MAX_RANGES = 32',
		'if (this.#entries.size > MAX_RANGES) {'
	],
	[
		'verify.ts',
		'语义判定最低置信度是多少？',
		'const MIN_CONFIDENCE = 0.8',
		'if (confidence < MIN_CONFIDENCE) {'
	],
	[
		'execute.ts',
		'How many prepared calls can be selected at once?',
		'const MAX_PREPARED_CALLS = 8',
		'.max(MAX_PREPARED_CALLS)'
	],
	[
		'bindings.ts',
		'单次调用最多可以有多少个引用？',
		"if (refs.length >= 32) throw new Error('Too many references in one call (32 maximum).')",
		'refs.push({ id, slot, path, target: [...target] })'
	],
	[
		'tools.ts',
		'How many characters of the tail are kept?',
		'const tailChars = 500',
		'const cut = full.length - headChars - tailChars'
	],
	[
		'loop.ts',
		'Which hash algorithm is used on tool results?',
		"const digest = createHash('sha256').update(event.isError ? 'error' : 'ok')",
		"call.digest = digest.digest('hex')"
	],
	[
		'policy.ts',
		'How many rated tasks does each side need for a cost comparison?',
		'if (attempted.length < 3 || skipped.length < 3) return false',
		"const group = item.trial.outcomes[stage] === 'skip' ? skipped : attempted"
	],
	[
		'loop.ts',
		'重复调用时依据什么判断有进展？',
		'if (earlier && latest) check.progress = earlier !== latest',
		'const latest = repeats.at(-2)?.digest'
	],
	[
		'verify.ts',
		'What status is returned when the array is empty?',
		"if (!total) return { status: 'unknown', reason: 'Array is empty' }",
		"if (unknown) return { status: 'unknown', reason: 'Incomplete evidence' }"
	],
	[
		'tools.ts',
		'What decision does the guard make when there is no UI?',
		'if (ctx.hasUI) {\n const ok = await ctx.ui.confirm(`jev-harness: ${reason}`, what)\n if (ok) return undefined\n}\nh.stats.guardBlocked++\nreturn {block: true, reason}',
		'h.stats.guardAsked++'
	]
] as const

const samples = pairs.flatMap(([path, task, positive, negative], index) =>
	[positive, negative].map((snippet, n) => ({
		id: `q${2 * index + n}`,
		path,
		task,
		snippet,
		label: n === 0
	}))
)

type Method = 'choice' | 'noul' | 'score'

function testQuestion(method: Method, text: string): Question {
	if (method === 'choice') return choice(text, { yes: 'Yes', no: 'No' })
	if (method === 'score') return score(text, ['Unrelated', 'Related but incomplete', 'Sufficient'])
	return noul(text)
}

function prediction(answers: Answers, id: string, method: Method) {
	if (method === 'noul') {
		const value = noulOf(answers, id)
		return { value, positive: value >= 0.5, accepted: value >= EVIDENCE_THRESHOLD }
	}
	if (method === 'choice') {
		const { choice: winner, confidence } = choiceOf(answers, id)
		const answer = answers[id]
		const value = answer?.type === 'choice' ? answer.probabilities?.[winner] : undefined
		if (
			(winner !== 'yes' && winner !== 'no') ||
			value === undefined ||
			!Number.isFinite(value) ||
			!(value >= 0 && value <= 1)
		)
			throw new Error('Invalid binary choice')
		return {
			value,
			confidence,
			positive: winner === 'yes',
			accepted: winner === 'yes' && confidence >= 0.6
		}
	}
	const { score: value, confidence } = scoreOf(answers, id)
	if (
		!Number.isFinite(value) ||
		!Number.isFinite(confidence) ||
		!(value >= 0 && value <= 2 && confidence >= 0 && confidence <= 1)
	)
		throw new Error('Invalid score')
	return { value, confidence, positive: value >= 1.5, accepted: value >= 1.5 && confidence >= 0.6 }
}

async function measure(method: Method, size: number, context: 'short' | 'noise' | 'reverse') {
	const config = loadConfig()
	const order = context === 'reverse' ? samples.toReversed() : samples
	// This stress condition deliberately leaks other candidates' evidence into state, not their labels.
	const state = context === 'noise' ? { unrelated: samples.map((s) => s.snippet).join('\n') } : {}
	const readings = []
	let tokens = 0
	let ms = 0
	for (let i = 0; i < order.length; i += size) {
		const group = order.slice(i, i + size)
		const questions = Object.fromEntries(
			group.map(({ id, task, path, snippet }) => [
				id,
				testQuestion(method, evidenceTest(task, `${path}\n${snippet}`))
			])
		)
		const result = await ask(state, questions, config)
		tokens += result.inputTokens
		ms += result.ms
		for (const { id, label, path } of group)
			readings.push({ id, label, path, ...prediction(result.answers, id, method) })
	}
	const selected = readings.filter((r) => r.accepted)
	return {
		method,
		size,
		context,
		requests: Math.ceil(samples.length / size),
		tokens,
		ms,
		total: readings.length,
		correct: readings.filter((r) => r.label === r.positive).length,
		accepted: selected.length,
		falseAccepts: selected.filter((r) => !r.label).length,
		readings
	}
}

export async function calibrate() {
	const cases = []
	for (const [method, size, context] of [
		['noul', 1, 'short'],
		['noul', 20, 'short'],
		['noul', 20, 'reverse'],
		['noul', 20, 'noise'],
		['choice', 20, 'short'],
		['score', 20, 'short']
	] as const)
		cases.push(await measure(method, size, context))
	return {
		model: loadConfig().model ?? 'jev-latest',
		threshold: EVIDENCE_THRESHOLD,
		samples,
		cases
	}
}
