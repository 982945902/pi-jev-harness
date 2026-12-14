import assert from 'node:assert/strict'
import test from 'node:test'

import { judgeBudget } from './budget-judge.ts'

const task = 'Rename the local constant.'

const reply = {
	model: 'typesafe/jev-1.14-20261014',
	usage: { input_tokens: 702, output_tokens: 155 },
	answers: {
		level: {
			type: 'choice',
			choice: 'max',
			confidence: 0.89,
			probabilities: { low: 0, medium: 0, high: 0, xhigh: 0.05, max: 0.95 }
		},
		gain: { type: 'noul', noul: 1 },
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

void test('one credential-free request yields six independent signals and billed input tokens', async (t) => {
	const sent: Request[] = []
	t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(new Request(input, init))
		return Promise.resolve(Response.json(reply))
	})
	const text = 'x'.repeat(4000)
	const { signals, tokens, ms } = await judgeBudget(text)
	assert.deepEqual(signals, {
		level: 'max',
		gain: 1,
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
	assert.deepEqual(state, { request: text })
	assert.deepEqual(Object.keys(questions).sort(), Object.keys(reply.answers).sort())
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
		await assert.rejects(judgeBudget(text), { message: 'Budget judge skipped' })
	}
	await assert.rejects(judgeBudget(task, AbortSignal.abort('private')), {
		message: 'Budget judge skipped'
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
		{ answers: { ...answers, level: { ...answers.level, confidence: null } } },
		{ answers: { ...answers, level: { ...answers.level, confidence: 0.49 } } },
		{ answers: { ...answers, level: { ...answers.level, choice: 'toString' } } },
		{ answers: { ...answers, level: { ...answers.level, choice: ['max'] } } },
		{ answers: { ...answers, rounds: { ...answers.rounds, choice: 'max' } } },
		{ answers: { ...answers, rounds: { ...answers.rounds, type: 'noul' } } }
	]) {
		payload = { ...reply, ...invalid }
		await assert.rejects(judgeBudget(task), { message: 'Budget judge unavailable' })
	}
})

void test('transport, HTTP and JSON errors do not expose private content', async (t) => {
	const transport = t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('private')))

	function sanitized(error: unknown) {
		assert.ok(error instanceof Error)
		assert.equal(error.message, 'Budget judge unavailable')
		assert.equal(error.cause, undefined)
		return true
	}

	await assert.rejects(judgeBudget(task), sanitized)
	for (const status of [307, 500, 200]) {
		transport.mock.mockImplementation(() => Promise.resolve(new Response('private', { status })))
		await assert.rejects(judgeBudget(task), sanitized)
	}
})

void test('caller cancellation aborts an in-flight request without leaking the reason', async (t) => {
	const caller = new AbortController()
	let received: AbortSignal | null | undefined
	t.mock.method(globalThis, 'fetch', (_: unknown, init: RequestInit) => {
		received = init.signal
		return new Promise<Response>(() => {})
	})
	const result = judgeBudget(task, caller.signal)
	caller.abort(new Error('private'))
	assert.ok(received?.aborted)
	await assert.rejects(result, { message: 'Budget judge unavailable' })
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
	const result = judgeBudget(task)
	await reading.promise
	t.mock.timers.tick(1499)
	assert.equal(received?.aborted, false)
	t.mock.timers.tick(1)
	assert.equal(received?.aborted, true)
	await assert.rejects(result, { message: 'Budget judge unavailable' })
})
