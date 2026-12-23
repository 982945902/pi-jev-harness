import assert from 'node:assert/strict'
import test from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'

import { correctionSchema } from './budget-feedback.ts'
import { fixture } from './budget.fixture.ts'

const request = { id: 'pick', args: { model: 'sol', effort: 'high' } }

const result = { toolName: 'jev_budget', toolCallId: 'pick', isError: false }

void test('correction tool schema includes DeepSeek', () => {
	const schema = correctionSchema(zod)
	assert.deepEqual(schema.parse({ model: 'deepseek', effort: 'max' }), {
		model: 'deepseek',
		effort: 'max'
	})
	assert.throws(() => schema.parse({ model: 'deepseek', effort: 'medium' }))
})

void test('a correction accepts a supported DeepSeek pair and rejects an unavailable effort', async (t) => {
	const { control, confidence, emit, state, models } = fixture(t)
	state.model = models.find((model) => model.id === 'opencode-go/deepseek-v4.1-flash')!
	state.effort = 'low'
	await control('auto')
	confidence.correction = true
	const prompt = '先前纠正的任务仍未完成，请继续修正。'
	await emit('input', { source: 'interactive', text: prompt })
	await emit('before_agent_start', { prompt })
	await emit('agent_start')
	await emit('message_start', { message: { role: 'user', content: prompt } })
	await emit('message_end', step('pick'))
	await assert.rejects(
		async () => emit('jev_budget', { id: 'pick', args: { model: 'deepseek', effort: 'medium' } }),
		/unavailable/
	)
	await emit('jev_budget', { id: 'pick', args: { model: 'deepseek', effort: 'high' } })
	await emit('tool_result', { ...result, toolCallId: 'pick' })
	assert.equal(state.model.id, 'opencode-go/deepseek-v4.1-flash')
	assert.equal(state.effort, 'high')
})

void test('correction choices cannot cross from the GPT group to DeepSeek', async (t) => {
	const { control, confidence, emit } = fixture(t)
	await control('auto')
	confidence.correction = true
	const prompt = '前一个实现不正确，请重做。'
	await emit('input', { source: 'interactive', text: prompt })
	await emit('before_agent_start', { prompt })
	await emit('agent_start')
	await emit('message_start', { message: { role: 'user', content: prompt } })
	await emit('message_end', step('pick'))
	await assert.rejects(
		async () => emit('jev_budget', { id: 'pick', args: { model: 'deepseek', effort: 'high' } }),
		/unavailable/
	)
})

void test('correction handoff with a model-only DeepSeek lock applies a supported pair', async (t) => {
	const { control, confidence, emit, state } = fixture(t)
	state.effort = 'medium'
	await control('auto')
	await control('lock deepseek')
	confidence.correction = true
	const prompt = '你之前误解了要求，请修正结果。'
	await emit('input', { source: 'interactive', text: prompt })
	await emit('before_agent_start', { prompt })
	await emit('agent_start')
	await emit('message_start', { message: { role: 'user', content: prompt } })
	assert.equal(state.model.id, 'opencode-go/deepseek-v4.1-flash')
	assert.equal(state.effort, 'low')
})

function step(...ids: string[]) {
	return {
		message: {
			role: 'assistant',
			stopReason: 'toolUse',
			content: ids.map((id) => ({
				type: 'toolCall',
				id,
				name: id === 'read' ? 'read' : 'jev_budget'
			})),
			usage: { input: 123, cacheRead: 21, cacheWrite: 0, output: 5 }
		}
	}
}

void test('one correction delegates to the main model without applying Jev’s suggested downgrade', async (t) => {
	const { control, confidence, emit, judge, state, logs, recorder } = fixture(t)
	await control('auto')
	confidence.correction = true
	confidence.review = '1'
	const prompt = '这是错的，PRIVATE_MARKER'
	await emit('input', { source: 'interactive', text: prompt })
	const prep = await emit('before_agent_start', { prompt })
	assert.ok(prep)
	assert.deepEqual(await emit('before_agent_start', { prompt }), prep)
	assert.match(JSON.stringify(prep), /jev_budget/)
	assert.doesNotMatch(JSON.stringify(prep), /PRIVATE_MARKER/)
	await emit('agent_start')
	await emit('message_start', { message: { role: 'user', content: prompt } })
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.effort, 'high')
	assert.partialDeepStrictEqual(logs.at(-1), { reason: 'handoff', feedback: 'correction' })
	await emit('message_end', step('read', 'pick'))
	await assert.rejects(async () => emit('jev_budget', { ...request, id: 'nested' }), /unavailable/)
	await emit('jev_budget', request)
	await emit('tool_result', result)
	assert.equal(state.model.id, 'group/6.3-astra')
	await emit('tool_result', { ...result, toolName: 'read', toolCallId: 'read' })
	assert.equal(state.model.id, 'group/6.2-sol')
	assert.equal(state.effort, 'high')
	assert.partialDeepStrictEqual(logs.at(-1), {
		reason: 'assistant',
		applied: true,
		judge_tokens: 0
	})
	assert.partialDeepStrictEqual(recorder.events.at(-1)?.data, { assistant_choice: true })
	await emit('message_end', step('pick2'))
	await assert.rejects(async () => emit('jev_budget', { ...request, id: 'pick2' }), /unavailable/)
	await emit('tool_result', { ...result, toolCallId: 'pick2' })
	assert.equal(judge.mock.callCount(), 1)
	await emit('agent_end')
	await emit('input', { source: 'interactive', text: 'ok' })
	confidence.correction = false
	assert.equal(await emit('before_agent_start', { prompt: 'ok' }), undefined)
})

void test('only an independent correction can delegate when model choices tie', async (t) => {
	const { control, confidence, emit, state, judge, logs, recorder } = fixture(t)
	await control('auto')
	confidence.tie = true
	for (const correction of [false, true]) {
		confidence.correction = correction
		const prompt = correction ? '你漏了我说的第二个要求。' : '好的'
		await emit('input', { source: 'interactive', text: prompt })
		const notice = await emit('before_agent_start', { prompt })
		assert.equal(Boolean(notice), correction)
		await emit('agent_start')
		await emit('message_start', { message: { role: 'user', content: prompt } })
		assert.equal(state.model.id, 'group/6.3-astra')
		assert.equal(state.effort, 'high')
		assert.partialDeepStrictEqual(logs.at(-1), {
			reason: correction ? 'handoff' : 'tie',
			judge_failure: 'tie',
			judge_gap: 0
		})
		assert.partialDeepStrictEqual(recorder.events.at(-1)?.data, {
			user_correction: correction,
			judge_failure: 12
		})
		await emit('message_end', step('pick'))
		if (correction) {
			await emit('jev_budget', { id: 'pick', args: { model: 'astra', effort: 'xhigh' } })
			await emit('tool_result', result)
			assert.equal(state.effort, 'xhigh')
		} else await assert.rejects(async () => emit('jev_budget', request), /unavailable/)
		await emit('agent_end')
	}
	assert.equal(judge.mock.callCount(), 2)
})

void test('user steering revokes a queued choice before the final parallel result', async (t) => {
	for (const message of [
		{ role: 'user', steering: true, content: 'stop' },
		{ role: 'custom', customType: 'collab-prompt', attribution: 'user' }
	]) {
		const { control, confidence, emit, state, start } = fixture(t)
		await control('auto')
		confidence.correction = true
		await start()
		await emit('message_end', step('pick', 'read'))
		await emit('jev_budget', request)
		await emit('tool_result', result)
		await emit('message_start', { message })
		await emit('tool_result', { toolName: 'read', toolCallId: 'read', isError: false })
		assert.equal(state.model.id, 'group/6.3-astra')
		await assert.rejects(async () => emit('jev_budget', { ...request, id: 'later' }), /unavailable/)
	}
})

void test('eager tool execution waits for a matching main call and the last parallel result', async (t) => {
	const { control, confidence, emit, start, state } = fixture(t)
	await control('auto')
	confidence.correction = true
	await start()
	await emit('jev_budget', { ...request, id: 'unrelated' })
	await emit('message_end', step('read'))
	await emit('tool_result', { ...result, toolCallId: 'unrelated' })
	await emit('tool_result', { ...result, toolCallId: 'read', toolName: 'read' })
	assert.equal(state.model.id, 'group/6.3-astra')
	await emit('jev_budget', request)
	await emit('message_end', step('pick', 'other'))
	await emit('tool_result', result)
	assert.equal(state.model.id, 'group/6.3-astra')
	await emit('tool_result', { ...result, toolCallId: 'other', toolName: 'read' })
	assert.equal(state.model.id, 'group/6.2-sol')
	await emit('message_end', step('another'))
	await assert.rejects(async () => emit('jev_budget', { ...request, id: 'another' }), /unavailable/)
})

void test('ordinary, shadow, disabled tool, one-shot and full locks never grant model control', async (t) => {
	const { control, confidence, emit, pi } = fixture(t)
	for (const op of ['auto', 'shadow', 'sol high', 'once sol high', 'auto']) {
		await control(op)
		await emit('input', { source: 'interactive', text: 'test' })
		assert.equal(await emit('before_agent_start', { prompt: 'test' }), undefined)
		await emit('agent_start')
		await emit('message_end', step('pick'))
		await assert.rejects(async () => emit('jev_budget', request), /unavailable/)
		await emit('agent_end')
		confidence.correction = true
		if (op.startsWith('once')) pi.getActiveTools = () => []
	}
})

void test('partial locks constrain the selectable pairs and are checked before applying', async (t) => {
	const { control, confidence, emit, start, state, ctx } = fixture(t)
	await control('lock astra')
	confidence.correction = true
	await start()
	await emit('message_end', step('pick'))
	await assert.rejects(async () => emit('jev_budget', request), /unavailable/)
	await emit('jev_budget', { id: 'pick', args: { model: 'astra', effort: 'max' } })
	ctx.hasPendingMessages = () => true
	await emit('tool_result', result)
	assert.equal(state.effort, 'high')
})

void test('failed, cancelled, stale and oversized choices cannot override the active model', async (t) => {
	for (const mode of ['tool error', 'aborted', 'changed', 'switch', 'too long']) {
		const { control, confidence, emit, start, state, pi, ctx } = fixture(t)
		await control('auto')
		confidence.correction = true
		await start()
		const signal = new AbortController()
		await emit('message_end', step('pick'))
		await emit('jev_budget', { ...request, signal: signal.signal })
		if (mode === 'changed') pi.setThinkingLevel('medium')
		if (mode === 'aborted') signal.abort()
		if (mode === 'switch') await emit('session_switch')
		if (mode === 'too long') ctx.getContextUsage = () => ({ tokens: 271999 })
		await emit('tool_result', { ...result, isError: mode === 'tool error' })
		assert.equal(state.model.id, 'group/6.3-astra')
		assert.equal(state.effort, mode === 'changed' ? 'medium' : 'high')
	}
})
