import type { Signals } from './budget-types.ts'
import { choice, choiceOf, noul, noulOf, type Answers } from './jev.ts'

const endpoint = 'http://127.0.0.1:3425/v1/systemone'

const model = 'openrouter/~typesafe/jev-latest'

const timeoutMs = 1500

// OMP auto-thinking with max enabled. Estimate volume separately from difficulty.
const effort: Record<Signals['level'], string> = {
	low: 'One obvious solution, mechanically applied: target, mapping, or fix given.',
	medium:
		'A few candidates in a localized area, or one small trap: which line breaks a test, one boundary case.',
	high: 'Several viable designs or candidate causes: API shape, policy choice, a known cause whose fix needs a design choice.',
	xhigh:
		'Open cause of flaky, concurrent, or stale behavior; solutions that are easy to get subtly wrong (races, invariants, cross-version compatibility).',
	max: 'An open cause of flaky, concurrent, or stale behavior, or a solution that is easy to get subtly wrong (races, invariants, cross-version compatibility), plus at least one of: no reproduction to work from, irreversible or data-loss operation, or a live cutover that must stay correct while running. Difficulty alone is insufficient.'
}

const rounds: Record<Signals['rounds'], string> = {
	one: '1',
	few: '2-4',
	several: '5-15',
	many: '16 or more'
}

const questions = {
	level: choice(
		"The state is a user's request to a coding agent. Judge how open-ended its problem is: whether the fix or design is given, or which causes or designs remain open. Choose the reasoning effort that needs, judging inherent difficulty rather than phrasing politeness or verbosity. Volume of work never raises it. If torn between levels, choose the lower one, except that a request meeting the max conditions takes max.",
		effort
	),
	gain: noul(
		'Would a more capable reasoning model substantially improve correctness on this request?'
	),
	risk: noul(
		'Could an incorrect action here cause serious data loss, double charges, or a service outage?'
	),
	continuation: noul(
		'Is this a short follow-up that needs previous instructions to determine what work to do? Do not classify a self-contained request as a follow-up.'
	),
	context: noul('Does solving this request require knowing earlier turns in the conversation?'),
	rounds: choice(
		'Estimate assistant calls needed by a coding agent to carry out this request.',
		rounds
	)
}

// Skip obvious credentials locally. Never send a partial request for classification.
const credentials = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
	/\bBearer\s+\S+|\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/i,
	/(?:authorization|cookie|api[ _-]?key|token|secret(?:_access_key)?|password|passwd|pwd)["']?\s*[:=]\s*\S/i,
	/\b[a-z][\w+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i,
	/\b(?:sk-[\w-]{12,}|sk_(?:live|test)_\w+|gh[pousr]_\w{12,}|github_pat_\w+|xox[baprs]-[\w-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/
]

function selected<K extends string>(answers: Answers, key: string, criteria: Record<K, string>): K {
	const { choice: label, confidence } = choiceOf(answers, key)
	if (key === 'level' && confidence < 0.5) throw new Error('Uncertain effort')
	if (typeof label !== 'string' || !Object.hasOwn(criteria, label))
		throw new Error('Invalid choice')
	// SAFETY: only the keys of the corresponding closed criteria map are accepted.
	return label as K
}

async function classify(text: string, signal: AbortSignal) {
	const response = await fetch(endpoint, {
		method: 'POST',
		redirect: 'error',
		credentials: 'omit',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ model, state: { request: text }, questions }),
		signal
	})
	if (!response.ok) throw new Error('Judge unavailable')
	// SAFETY: check the served identity and usage here and validate every consumed answer below.
	const result = (await response.json()) as {
		model: string
		usage: { input_tokens: number }
		answers: Answers
	}
	const { model: served, usage, answers } = result
	if (
		typeof served !== 'string' ||
		!/^typesafe\/jev-(?:latest|\d+(?:\.\d+)*(?:-\d{8})?)$/.test(served)
	) {
		throw new Error('Unexpected judge model')
	}
	const tokens = usage.input_tokens
	if (!Number.isSafeInteger(tokens) || tokens <= 0) throw new Error('Invalid usage')
	const signals: Signals = {
		level: selected(answers, 'level', effort),
		gain: noulOf(answers, 'gain'),
		risk: noulOf(answers, 'risk'),
		continuation: noulOf(answers, 'continuation'),
		context: noulOf(answers, 'context'),
		rounds: selected(answers, 'rounds', rounds)
	}
	return { signals, tokens }
}

export async function judgeBudget(
	text: string,
	signal?: AbortSignal
): Promise<{ signals: Signals; ms: number; tokens: number }> {
	if (
		signal?.aborted ||
		text.length > 4000 ||
		!text.trim() ||
		credentials.some((re) => re.test(text))
	) {
		throw new Error('Budget judge skipped')
	}
	const started = performance.now()
	const deadline = new AbortController()
	const timer = setTimeout(() => deadline.abort(), timeoutMs)
	const stop = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
	// Also bound the caller's wait if a transport ignores abort while reading the body.
	const cancelled = Promise.withResolvers<never>()
	stop.addEventListener('abort', cancelled.reject, { once: true })
	try {
		const { signals, tokens } = await Promise.race([classify(text, stop), cancelled.promise])
		const elapsed = performance.now() - started
		if (stop.aborted || elapsed >= timeoutMs) throw new Error('Judge expired')
		return { signals, tokens, ms: Math.round(elapsed) }
	} catch {
		// Transport errors, invalid JSON and abort reasons can include request content.
		deadline.abort()
		throw new Error('Budget judge unavailable')
	} finally {
		clearTimeout(timer)
		stop.removeEventListener('abort', cancelled.reject)
	}
}
