import assert from 'node:assert/strict'
import test from 'node:test'

import { judgeBudget } from './budget-judge.ts'

const task = 'Rename the local constant.'

const menu = {
	policy: 'balanced',
	targets: [
		{ model: 'astra', effort: 'max' },
		{ model: 'sol', effort: 'medium' },
		{ model: 'luna', effort: 'low' }
	]
} as const

const reply = {
	model: 'typesafe/jev-1.14-20261014',
	usage: { input_tokens: 702, output_tokens: 155 },
	answers: {
		target: {
			type: 'choice',
			choice: 'astra_max',
			confidence: 0.19,
			probabilities: { astra_max: 0.4, sol_medium: 0.35, luna_low: 0.25 }
		},
		next_review_steps: { type: 'choice', choice: '3', confidence: 0.7 },
		gain: { type: 'noul', noul: 1 },
		rework: { type: 'noul', noul: 0.7 },
		feedback: {
			type: 'choice',
			choice: 'correction',
			confidence: 0.98,
			probabilities: { correction: 0.99, ordinary: 0.01 }
		},
		risk: { type: 'noul', noul: 0.6 },
		continuation: { type: 'noul', noul: 0 },
		context: { type: 'noul', noul: 0.2 },
		rounds: {
			type: 'choice',
			choice: 'few',
			confidence: 0.8,
			probabilities: { one: 0.1, few: 0.9, several: 0, many: 0 }
		}
	}
}

void test('one credential-free request yields interaction and routing signals with billed tokens', async (t) => {
	const sent: Request[] = []
	t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(new Request(input, init))
		return Promise.resolve(Response.json(reply))
	})
	const text = 'x'.repeat(4000)
	const { signals, feedback, tokens, ms } = await judgeBudget(text, menu)
	assert.equal(feedback, 'correction')
	assert.deepEqual(signals, {
		recommended: { model: 'astra', effort: 'max' },
		review: 3,
		gain: 1,
		rework: 0.7,
		risk: 0.6,
		continuation: 0,
		context: 0.2,
		rounds: 'few'
	})
	assert.equal(tokens, 702)
	assert.ok(Number.isInteger(ms) && ms >= 0)
	assert.equal(sent.length, 1)
	const [request] = sent
	assert.ok(request)
	assert.equal(request.url, 'http://127.0.0.1:3425/v1/systemone')
	assert.equal(request.method, 'POST')
	assert.equal(request.redirect, 'error')
	assert.equal(request.credentials, 'omit')
	assert.equal(request.headers.get('content-type'), 'application/json')
	assert.equal(request.headers.has('authorization'), false)
	assert.equal(request.headers.has('cookie'), false)
	const { model, state, questions } = await request.json()
	assert.equal(model, 'openrouter/~typesafe/jev-latest')
	assert.equal(state.request, text)
	assert.deepEqual(Object.keys(state.shortUsdPerMillion).sort(), [
		'astra',
		'deepseek',
		'luna',
		'sol',
		'terra'
	])
	for (const family of ['astra', 'sol', 'terra', 'luna', 'deepseek']) {
		const { input, cached, output } = state.shortUsdPerMillion[family]
		assert.ok(output > input && input > cached && cached > 0)
	}
	assert.deepEqual(Object.keys(questions.next_review_steps.criteria), [
		'1',
		'2',
		'3',
		'5',
		'8',
		'13',
		'21',
		'34',
		'end'
	])
	assert.deepEqual(Object.keys(questions).sort(), Object.keys(reply.answers).sort())
	assert.deepEqual(Object.keys(questions.target.criteria), ['astra_max', 'sol_medium', 'luna_low'])
})

void test('ambiguous or inconsistent feedback cannot grant a correction', async (t) => {
	const answers = structuredClone(reply.answers)
	t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ ...reply, answers })))
	for (const [correction, ordinary] of [
		[0.5, 0.5],
		[0.1, 0.9],
		[0.9, 0.5],
		[1.1, -0.1]
	] as const) {
		answers.feedback.probabilities = { correction, ordinary }
		const verdict = await judgeBudget(task, menu)
		assert.equal(verdict.feedback, undefined)
		assert.deepEqual(verdict.signals.recommended, menu.targets[0])
	}
})

void test('review cadence is independent of rounds and absent or end disables it', async (t) => {
	let next_review_steps: typeof reply.answers.next_review_steps | undefined
	t.mock.method(globalThis, 'fetch', () =>
		Promise.resolve(Response.json({ ...reply, answers: { ...reply.answers, next_review_steps } }))
	)
	for (const choice of [undefined, 'end', '1', '2', '3', '5', '8', '13', '21', '34']) {
		next_review_steps = choice ? { ...reply.answers.next_review_steps, choice } : undefined
		const { signals, tokens } = await judgeBudget(task, menu)
		assert.equal(signals.review, !choice || choice === 'end' ? 0 : Number(choice))
		assert.equal(signals.rounds, 'few')
		assert.deepEqual(signals.recommended, menu.targets[0])
		assert.equal(tokens, 702)
	}
})

void test('reviews send only bounded action categories and approved counters', async (t) => {
	let body = ''
	t.mock.method(globalThis, 'fetch', (_: unknown, init: RequestInit) => {
		body = String(init.body)
		return Promise.resolve(Response.json(reply))
	})
	const counters = { completed: 9, since: 2, calls: 7, errors: 1, reads: 2, edits: 0 }
	const progress = {
		...counters,
		actions: ['other', 'search', 'read', 'private', 'run', 'edit'],
		trigger: 'implementation',
		payload: 'private'
	}
	const current = { ...menu.targets[1], id: 'private' }
	const usage = { input: 100, cached: 700, output: 80, data: 'private' }
	await judgeBudget(task, { ...menu, progress, current, usage, cacheSafe: false })
	assert.ok(!body.includes('private'))
	const { state } = JSON.parse(body)
	assert.deepEqual(state.progress, {
		...counters,
		actions: ['search', 'read', 'run', 'edit'],
		trigger: 'implementation'
	})
	assert.equal(JSON.parse(body).questions.feedback, undefined)
	assert.equal(state.current, 'sol_medium')
	assert.equal(state.cacheSafe, false)
	assert.deepEqual(state.usage, { input: 100, cached: 700, output: 80 })
	assert.equal(state.idleSeconds, undefined)
	assert.equal(state.prefixInputQuotes, undefined)
	await judgeBudget(task, { ...menu, progress: { ...progress, trigger: 'private', calls: -1 } })
	assert.ok(!body.includes('private'))
	assert.equal(JSON.parse(body).state.progress.calls, undefined)
})

void test('skip credentials, oversized and empty prompts and prior cancellation before dispatch', async (t) => {
	const transport = t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(reply)))
	for (const text of [
		'  ',
		'x'.repeat(4001),
		'export MY_API_KEY="example"',
		'AWS_SECRET_ACCESS_KEY=example',
		'{"password": "example"}',
		'Bearer fictitious-value',
		'-----BEGIN RSA PRIVATE KEY-----',
		'postgres://demo:example@localhost/db',
		'Use sk-proj-00000000000000',
		'Cookie: sid=example'
	]) {
		await assert.rejects(judgeBudget(text, menu), { message: 'Budget judge skipped' })
	}
	await assert.rejects(judgeBudget(task, menu, AbortSignal.abort('private')), {
		reason: 'cancelled'
	})
	assert.equal(transport.mock.callCount(), 0)
})

void test('reject fallback models, malformed probabilities, labels and usage as a whole', async (t) => {
	let payload: unknown
	t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(payload)))
	const { answers } = reply
	for (const invalid of [
		{ model: 'laya-rl-agent' },
		{ model: 'other/typesafe/jev-latest' },
		{ model: 'typesafe/jev-1.14-20261014-fallback' },
		{ model: null },
		{ usage: {} },
		{ usage: { input_tokens: -2 } },
		{ usage: { input_tokens: 2.5 } },
		{ answers: null },
		{ answers: { ...answers, gain: { type: 'noul', noul: '0.9' } } },
		{ answers: { ...answers, risk: { type: 'noul', noul: -0.1 } } },
		{ answers: { ...answers, context: { type: 'noul', noul: 1.1 } } },
		{ answers: { ...answers, continuation: undefined } },
		...[
			{ confidence: null },
			{ choice: 'toString' },
			{ choice: ['astra_max'] },
			{ choice: 'sol_medium' },
			{ probabilities: { astra_max: 1 } },
			{ probabilities: { astra_max: 0.6, sol_medium: 0.2, luna_low: 0.3 } },
			{ probabilities: { astra_max: 0.6, sol_medium: 0.5, luna_low: -0.1 } },
			{ probabilities: { astra_max: 0.6, sol_medium: 0.4, other: 0 } }
		].map((change) => ({ answers: { ...answers, target: { ...answers.target, ...change } } })),
		{ answers: { ...answers, next_review_steps: { ...answers.next_review_steps, choice: '4' } } },
		{ answers: { ...answers, rounds: { ...answers.rounds, choice: 'max' } } },
		{ answers: { ...answers, rounds: { ...answers.rounds, type: 'noul' } } }
	]) {
		payload = { ...reply, ...invalid }
		await assert.rejects(judgeBudget(task, menu), { message: 'Budget judge unavailable' })
	}
})

void test('a rejected judgment keeps measured usage and identifies the failure stage', async (t) => {
	const transport = t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(reply)))
	for (const [payload, reason] of [
		[{ ...reply, model: 'other' }, 'model'],
		[{ ...reply, answers: {} }, 'answers']
	] as const) {
		transport.mock.mockImplementation(() => Promise.resolve(Response.json(payload)))
		await assert.rejects(judgeBudget(task, menu), {
			reason,
			info: { http: 200, tokens: 702, candidates: 3 }
		})
	}
	transport.mock.mockImplementation(() => Promise.resolve(Response.json({ ...reply, usage: {} })))
	await assert.rejects(judgeBudget(task, menu), {
		reason: 'usage',
		info: { http: 200, candidates: 3 }
	})
	transport.mock.mockImplementation(() => Promise.resolve(new Response('private', { status: 429 })))
	await assert.rejects(judgeBudget(task, menu), {
		reason: 'http',
		info: { http: 429, candidates: 3 }
	})
	transport.mock.mockImplementation(() => Promise.resolve(new Response('private')))
	await assert.rejects(judgeBudget(task, menu), {
		reason: 'json',
		info: { http: 200, candidates: 3 }
	})
	const target = {
		...reply.answers.target,
		probabilities: { astra_max: 0.4, sol_medium: 0.4, luna_low: 0.2 }
	}
	transport.mock.mockImplementation(() =>
		Promise.resolve(Response.json({ ...reply, answers: { ...reply.answers, target } }))
	)
	await assert.rejects(judgeBudget(task, menu), {
		reason: 'tie',
		info: {
			http: 200,
			tokens: 702,
			confidence: 0.19,
			top: 0.4,
			gap: 0,
			sum: 1,
			candidates: 3,
			feedback: 'correction'
		}
	})
})

void test('transport, HTTP and JSON errors do not expose private content', async (t) => {
	const transport = t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('private')))

	function sanitized(error: unknown) {
		assert.ok(error instanceof Error)
		assert.equal(error.message, 'Budget judge unavailable')
		assert.equal(error.cause, undefined)
		return true
	}

	await assert.rejects(judgeBudget(task, menu), sanitized)
	for (const status of [307, 500, 200]) {
		transport.mock.mockImplementation(() => Promise.resolve(new Response('private', { status })))
		await assert.rejects(judgeBudget(task, menu), sanitized)
	}
})

void test('caller cancellation aborts an in-flight request without leaking the reason', async (t) => {
	const caller = new AbortController()
	let received: AbortSignal | null | undefined
	t.mock.method(globalThis, 'fetch', (_: unknown, init: RequestInit) => {
		received = init.signal
		return new Promise<Response>(() => {})
	})
	const result = judgeBudget(task, menu, caller.signal)
	caller.abort(new Error('private'))
	assert.ok(received?.aborted)
	await assert.rejects(result, { reason: 'cancelled', message: 'Budget judge unavailable' })
})

void test('1500 ms deadline covers a stalled body even if the transport ignores abort', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] })
	const reading = Promise.withResolvers<void>()
	const response = new Response()
	t.mock.method(response, 'json', () => {
		reading.resolve()
		return new Promise<unknown>(() => {})
	})
	let received: AbortSignal | null | undefined
	t.mock.method(globalThis, 'fetch', (_: unknown, init: RequestInit) => {
		received = init.signal
		return Promise.resolve(response)
	})
	const result = judgeBudget(task, menu)
	await reading.promise
	t.mock.timers.tick(1499)
	assert.equal(received?.aborted, false)
	t.mock.timers.tick(1)
	assert.equal(received?.aborted, true)
	await assert.rejects(result, { reason: 'timeout', info: { http: 200, candidates: 3 } })
})
