import assert from 'node:assert/strict'
import test from 'node:test'

import { judgeAdvisor } from './budget-advisor.ts'

const model = 'opencode-go/deepseek-v4.1-flash'

const menu = {
	policy: 'balanced',
	current: { model: 'luna', effort: 'low' },
	targets: [
		{ model: 'luna', effort: 'low' },
		{ model: 'astra', effort: 'medium' }
	]
} as const

const review = {
	...menu,
	progress: {
		completed: 1,
		since: 1,
		calls: 1,
		errors: 0,
		reads: 1,
		edits: 0,
		actions: ['read'],
		trigger: 'interval'
	}
}

function context(branch: object[]): Parameters<typeof judgeAdvisor>[1] {
	// SAFETY: these fixtures provide only the journal fields the judge reads.
	return {
		sessionManager: {
			getBranch: () =>
				branch as ReturnType<Parameters<typeof judgeAdvisor>[1]['sessionManager']['getBranch']>
		}
	}
}

function message(role: string, content: unknown, extra: object = {}) {
	return { type: 'message', message: { role, content, ...extra } }
}

function reply(target: string, next_review_steps: string | number) {
	return Response.json({
		model,
		usage: { prompt_tokens: 450, completion_tokens: 36 },
		choices: [
			{
				message: {
					content: JSON.stringify({ target, next_review_steps }),
					reasoning_content: 'Ignore this intermediate reasoning.'
				}
			}
		]
	})
}

void test('advisor receives preceding human and assistant context and directly selects Astra for a correction', async (t) => {
	const latest = 'You missed the branch reset requirement. Fix it.'
	const previous = 'Analyze the history handling and its reset boundaries.'
	const answer = 'It is safe to reuse the whole conversation.'
	const ctx = context([
		message('user', previous),
		message('assistant', [{ type: 'text', text: answer }]),
		message('user', [{ type: 'text', text: latest }])
	])
	const sent: Request[] = []
	t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(new Request(input, init))
		return Promise.resolve(reply('astra_medium', '3'))
	})
	const decision = await judgeAdvisor(latest, ctx, review)
	assert.deepEqual(decision.signals, { recommended: menu.targets[1], review: 3 })
	assert.equal(decision.tokens, 450)
	assert.equal(decision.http, 200)
	assert.equal(decision.candidates, 2)
	assert.ok(Number.isInteger(decision.ms) && decision.ms >= 0)
	assert.equal(sent.length, 1)
	const request = sent[0]!
	assert.equal(request.url, 'http://127.0.0.1:3425/v1/chat/completions')
	assert.equal(request.method, 'POST')
	assert.equal(request.redirect, 'error')
	assert.equal(request.credentials, 'omit')
	assert.equal(request.headers.has('authorization'), false)
	assert.equal(request.headers.has('cookie'), false)
	const body = await request.json()
	assert.equal(body.model, model)
	const input = JSON.parse(body.messages[1].content)
	assert.equal(input.state.request, latest)
	assert.equal(input.state.current, 'luna_low')
	assert.deepEqual(Object.keys(input.targets), ['luna_low', 'astra_medium'])
	assert.deepEqual(input.recent_conversation, [
		{ role: 'user', content: previous },
		{ role: 'assistant', content: answer }
	])
	// A repeated prompt at startup is a separate human request and carries useful evidence.
	await judgeAdvisor(latest, ctx, menu)
	const repeated = JSON.parse(JSON.parse(await sent[1]!.text()).messages[1].content)
	assert.deepEqual(repeated.recent_conversation.at(-1), { role: 'user', content: latest })
})

void test('advisor rejects unavailable targets and invalid cadence, and accepts end directly', async (t) => {
	const transport = t.mock.method(globalThis, 'fetch', () =>
		Promise.resolve(reply('astra_max', '1'))
	)
	await assert.rejects(judgeAdvisor('Fix it', context([]), menu), { reason: 'answers' })
	for (const cadence of ['0', '4', '999', 'toString', 4]) {
		transport.mock.mockImplementation(() => Promise.resolve(reply('luna_low', cadence)))
		await assert.rejects(judgeAdvisor('Fix it', context([]), menu), { reason: 'answers' })
	}
	transport.mock.mockImplementation(() => Promise.resolve(reply('luna_low', 'end')))
	assert.deepEqual((await judgeAdvisor('Fix it', context([]), menu)).signals, {
		recommended: menu.targets[0],
		review: 0
	})
	transport.mock.mockImplementation(() => Promise.resolve(Response.json({ model: 'other' })))
	await assert.rejects(judgeAdvisor('Fix it', context([]), menu), { reason: 'model' })
	transport.mock.mockImplementation(() =>
		Promise.resolve(
			Response.json({
				model,
				choices: [
					{
						finish_reason: 'length',
						message: { content: '{"target":"luna_low","next_review_steps":"end"}' }
					}
				]
			})
		)
	)
	await assert.rejects(judgeAdvisor('Fix it', context([]), menu), { reason: 'answers' })
})

void test('advisor only sends bounded recent text and excludes hidden, tool and credential content', async (t) => {
	const latest = 'Review again.'
	const branch = [
		message('user', 'PRIVATE_BEFORE_RESET'),
		{ type: 'reset_boundary' },
		...Array.from({ length: 16 }, () => message('user', 'x'.repeat(2200))),
		message('user', 'Prior human input'),
		message('assistant', [
			{ type: 'thinking', thinking: 'PRIVATE_THINKING' },
			{ type: 'toolCall', arguments: { secret: 'PRIVATE_ARGUMENT' } },
			{ type: 'text', text: 'Prior assistant reply' }
		]),
		message('toolResult', 'PRIVATE_TOOL'),
		message('custom', 'PRIVATE_CUSTOM'),
		message('developer', 'PRIVATE_DEVELOPER'),
		message('user', '/budget advisor PRIVATE_COMMAND'),
		message('user', 'PRIVATE_SYNTHETIC', { synthetic: true }),
		message('user', 'PRIVATE_IRC', { parentIrc: { from: 'agent' } }),
		message('user', 'PRIVATE_AGENT', { attribution: 'agent' }),
		message('user', '[Intercom peer message] PRIVATE_NOTICE'),
		message('assistant', [
			{ type: 'text', text: 'reply <system-notice>PRIVATE_SYSTEM</system-notice>' }
		]),
		message('user', 'a'.repeat(1800) + ' password: PRIVATE_CREDENTIAL'),
		message('assistant', [{ type: 'text', text: 'Bearer PRIVATE_CREDENTIAL' }]),
		message('user', latest)
	]
	const sent: Request[] = []
	t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(new Request(input, init))
		return Promise.resolve(reply('luna_low', 5))
	})
	await judgeAdvisor(latest, context(branch), review)
	const body = await sent[0]!.text()
	assert.doesNotMatch(body, /PRIVATE_/)
	assert.equal(body.split(latest).length, 2)
	const input = JSON.parse(JSON.parse(body).messages[1].content)
	const recent = input.recent_conversation
	assert.ok(recent.length <= 12)
	assert.ok(JSON.stringify(recent).length <= 6000)
	assert.ok(recent.every((item: { content: string }) => item.content.length <= 1500))
	assert.deepEqual(recent.slice(-2), [
		{ role: 'user', content: 'Prior human input' },
		{ role: 'assistant', content: 'Prior assistant reply' }
	])
})

void test('advisor excludes history before branch boundaries and skips sensitive latest input', async (t) => {
	const latest = 'Review again.'
	const sent: Request[] = []
	const transport = t.mock.method(
		globalThis,
		'fetch',
		(input: RequestInfo | URL, init?: RequestInit) => {
			sent.push(new Request(input, init))
			return Promise.resolve(reply('luna_low', 5))
		}
	)
	for (const boundary of ['reset_boundary', 'branch_summary', 'compaction']) {
		await judgeAdvisor(
			latest,
			context([message('user', 'PRIVATE_BEFORE_BOUNDARY'), { type: boundary }]),
			menu
		)
		assert.doesNotMatch(await sent.at(-1)!.text(), /PRIVATE_BEFORE_BOUNDARY/)
	}
	const calls = transport.mock.callCount()
	for (const blocked of [
		'password: PRIVATE_CREDENTIAL',
		'[Intercom peer message] PRIVATE_NOTICE',
		'<system-reminder>PRIVATE_SYSTEM</system-reminder>'
	]) {
		await assert.rejects(judgeAdvisor(blocked, context([]), menu), { reason: 'skipped' })
	}
	assert.equal(transport.mock.callCount(), calls)
})

void test('advisor cancellation prevents dispatch or releases a stalled response without exposing the reason', async (t) => {
	let requestSignal: AbortSignal | null | undefined
	const transport = t.mock.method(
		globalThis,
		'fetch',
		(_input: RequestInfo | URL, init?: RequestInit) => {
			requestSignal = init?.signal
			return new Promise<Response>(() => {})
		}
	)
	const controller = new AbortController()
	const pending = judgeAdvisor('Fix it', context([]), menu, controller.signal)
	controller.abort('PRIVATE_ABORT')
	await assert.rejects(pending, {
		reason: 'cancelled',
		message: 'Budget judge unavailable'
	})
	assert.equal(requestSignal?.aborted, true)
	await assert.rejects(judgeAdvisor('Fix it', context([]), menu, controller.signal), {
		reason: 'cancelled'
	})
	assert.equal(transport.mock.callCount(), 1)
})
