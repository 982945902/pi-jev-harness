import assert from 'node:assert/strict'
import test from 'node:test'

import { fixture } from './budget.fixture.ts'

function delivery(text: string) {
	return {
		message: {
			role: 'user',
			attribution: 'user',
			steering: true,
			content: [{ type: 'text', text }]
		}
	}
}

function tools(...ids: string[]) {
	return {
		message: {
			role: 'assistant',
			stopReason: 'toolUse',
			usage: { input: 19, cacheRead: 830, cacheWrite: 0, output: 12 },
			content: ids.map((id) => ({
				type: 'toolCall',
				name: id === 'pick' ? 'jev_budget' : 'read',
				id
			}))
		}
	}
}

function result(id: string) {
	return { toolCallId: id, toolName: id === 'pick' ? 'jev_budget' : 'read', isError: false }
}

void test('the host becomes non-idle before direct startup without turning it into steering', async (t) => {
	const { control, emit, ctx, judge, logs } = fixture(t)
	await control('auto')
	const prompt = '初次提问'
	await emit('input', { source: 'rpc', text: prompt })
	ctx.isIdle = () => false
	await emit('before_agent_start', { prompt })
	await emit('agent_start')
	await emit('message_start', { message: { role: 'user', content: prompt } })
	assert.equal(
		JSON.parse(String(judge.mock.calls[0]?.arguments[1]?.body)).state.progress,
		undefined
	)
	assert.partialDeepStrictEqual(logs.at(-1), { trigger: 'start', review: false })
})

void test('a human correction during an automated task delegates once and can raise effort after parallel tools', async (t) => {
	const { emit, control, judge, ctx, state, confidence, logs } = fixture(t)
	await control('auto')
	await emit('agent_start')
	ctx.isIdle = () => false
	for (const text of [
		'[Intercom peer message] From joyme-watch',
		'[JoyME Watch Notification] PRIVATE',
		'[async-result] PRIVATE'
	]) {
		await emit('input', { source: 'rpc', text })
		await emit('before_agent_start', { prompt: text })
		await emit('message_start', delivery(text))
	}
	const prompt = '感觉不行，要重新分析为什么性能差距这么大'
	await emit('input', { source: 'interactive', text: prompt })
	assert.equal(judge.mock.callCount(), 0)
	confidence.correction = true
	const prepare = () => emit('before_agent_start', { prompt })
	const [notice, replay] = await Promise.all([prepare(), prepare()])
	assert.deepEqual(notice, replay)
	assert.match(JSON.stringify(notice), /jev-budget-correction/)
	assert.equal(judge.mock.callCount(), 1)
	const body = JSON.parse(String(judge.mock.calls[0]?.arguments[1]?.body))
	assert.equal(body.questions.feedback.type, 'choice')
	assert.equal(body.questions.rework.type, 'noul')
	assert.equal(body.state.request, prompt)
	assert.equal(logs.length, 0)
	await emit('message_start', {
		message: { role: 'user', attribution: 'agent', content: 'PRIVATE' }
	})
	await emit('message_start', delivery(prompt))
	assert.partialDeepStrictEqual(logs.at(-1), {
		reason: 'handoff',
		trigger: 'steering',
		review: false
	})
	await emit('message_end', tools('pick', 'read'))
	await emit('jev_budget', { id: 'pick', args: { model: 'astra', effort: 'xhigh' } })
	await emit('tool_result', result('pick'))
	assert.equal(state.effort, 'high')
	await emit('tool_result', result('read'))
	assert.equal(state.effort, 'xhigh')
	assert.partialDeepStrictEqual(logs.at(-1), { reason: 'assistant', applied: true })
})

void test('a new task in the queue gets fresh judgment and later reviews use only its latest text', async (t) => {
	const { emit, control, start, judge, ctx, state, confidence, logs } = fixture(t)
	await control('auto')
	confidence.review = '1'
	await start('PRIVATE_ORIGINAL')
	ctx.isIdle = () => false
	await emit('message_end', tools('a', 'b'))
	ctx.hasPendingMessages = () => true
	const prompt = '排查并行执行的性能差异'
	await emit('input', { source: 'rpc', text: prompt })
	await emit('tool_result', result('a'))
	await emit('tool_result', result('b'))
	assert.equal(judge.mock.callCount(), 1)
	assert.equal(state.effort, 'low')
	await emit('agent_end', { willContinue: true })
	confidence.choice = 'sol_high'
	await emit('before_agent_start', { prompt })
	assert.equal(state.model.id, 'group/6.2-sol')
	assert.equal(state.effort, 'high')
	await emit('message_start', delivery(prompt))
	ctx.hasPendingMessages = () => false
	const body = (i: number) => JSON.parse(String(judge.mock.calls[i]?.arguments[1]?.body))
	assert.partialDeepStrictEqual(body(1).state, {
		request: prompt,
		usage: { cached: 830 },
		progress: { trigger: 'steering', calls: 2, completed: 1 }
	})
	assert.ok(body(1).questions.feedback)
	assert.doesNotMatch(JSON.stringify(body(1)), /PRIVATE_ORIGINAL/)
	assert.partialDeepStrictEqual(logs.at(-1), {
		reason: 'judge',
		trigger: 'steering',
		feedback: 'ordinary',
		review: false
	})
	await emit('message_end', tools('c'))
	await emit('tool_result', result('c'))
	assert.equal(body(2).state.request, prompt)
	assert.equal(body(2).questions.feedback, undefined)
	assert.equal(body(2).state.progress.completed, 1)
})

void test('dequeued batches preserve paragraphs, repeated text and independent later feedback without judging withdrawn drafts', async (t) => {
	const { emit, control, judge, logs, confidence } = fixture(t)
	await control('auto')
	await emit('agent_start')
	const first = '重新检查\n\n还缺一项'
	const second = '继续'
	for (const text of ['PRIVATE_WITHDRAWN', first, second, second])
		await emit('input', { source: 'rpc', text })
	const prompt = [first, second, second].join('\n\n')
	confidence.correction = true
	await emit('before_agent_start', { prompt })
	await emit('message_start', delivery(first))
	await emit('message_start', delivery(second))
	assert.equal(logs.length, 0)
	await emit('message_start', delivery(second))
	assert.equal(logs.length, 1)
	assert.equal(JSON.parse(String(judge.mock.calls[0]?.arguments[1]?.body)).state.request, prompt)
	await emit('input', { source: 'interactive', text: second })
	confidence.correction = false
	assert.equal(await emit('before_agent_start', { prompt: second }), undefined)
	await emit('message_start', delivery(second))
	assert.equal(judge.mock.callCount(), 2)
	await assert.rejects(
		async () => emit('jev_budget', { id: 'pick', args: { model: 'astra', effort: 'high' } }),
		/unavailable/
	)
	await emit('agent_end')
	await emit('before_agent_start', { prompt: 'PRIVATE_WITHDRAWN' })
	assert.equal(judge.mock.callCount(), 2)
})

void test('interactive follow-ups match the full queue item even when OMP splits a numbered list', async (t) => {
	const { emit, control, judge } = fixture(t)
	await control('auto')
	await emit('agent_start')
	for (const prefix of ['=>', '->', '/queue']) {
		await emit('input', {
			source: 'interactive',
			text: `${prefix} 1. PRIVATE_WITHDRAWN\n2. 重新分析\n   注意版本差异`
		})
		const prompt = '重新分析\n   注意版本差异'
		await emit('before_agent_start', { prompt })
		await emit('message_start', delivery(prompt))
	}
	assert.deepEqual(
		judge.mock.calls.map((call) => JSON.parse(String(call.arguments[1]?.body)).state.request),
		Array(3).fill('重新分析\n   注意版本差异')
	)
})

void test('unmatched batches, extensions, images and stale submissions never reach the judge', async (t) => {
	const { emit, control, judge } = fixture(t)
	await control('auto')
	await emit('agent_start')
	for (const event of [
		{ source: 'extension', text: 'from agent' },
		{ source: 'rpc', text: 'image', images: [{}] },
		{ source: 'interactive', text: '/budget status' }
	]) {
		await emit('input', event)
		await emit('before_agent_start', { prompt: event.text })
	}
	await emit('input', { source: 'interactive', text: 'real' })
	await emit('before_agent_start', { prompt: 'real\n\nPRIVATE' })
	await emit('session_switch')
	await emit('before_agent_start', { prompt: 'real' })
	assert.equal(judge.mock.callCount(), 0)
})

void test('manual one-shot, full lock and native changes remain authoritative while busy', async (t) => {
	for (const mode of ['once sol xhigh', 'sol xhigh', 'native']) {
		const { emit, control, start, judge, pi, state } = fixture(t)
		await control(mode === 'native' ? 'auto' : mode)
		await start()
		const prompt = '还是错了'
		await emit('input', { source: 'rpc', text: prompt })
		if (mode === 'native') pi.setThinkingLevel('medium')
		await emit('before_agent_start', { prompt })
		await emit('message_start', delivery(prompt))
		assert.equal(state.effort, mode === 'native' ? 'medium' : 'xhigh')
		assert.equal(judge.mock.callCount(), mode === 'native' ? 1 : 0)
		await emit('agent_end')
		if (mode.startsWith('once')) assert.equal(state.effort, 'high')
	}
})
