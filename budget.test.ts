import assert from 'node:assert/strict'
import test from 'node:test'

import { fixture } from './budget.fixture.ts'

void test('off, shadow and active decisions are isolated and a replay does not classify twice', async (t) => {
	const { start, emit, control, state, judge, logs, recorder } = fixture(t)
	await start()
	await emit('agent_end')
	assert.equal(judge.mock.callCount(), 0)
	await control('shadow')
	await start()
	await emit('agent_end')
	assert.equal(state.auto, true)
	assert.equal(judge.mock.callCount(), 1)
	await control('auto')
	await start()
	assert.equal(state.effort, 'low')
	assert.equal(state.model.id, 'group/6-luna')
	assert.equal(state.auto, false)
	await emit('agent_end')
	await start('继续')
	await emit('agent_end')
	assert.equal(judge.mock.callCount(), 3)
	assert.equal(recorder.events.length, 3)
	assert.ok(recorder.events.every((e) => Object.values(e.data).every((v) => typeof v !== 'string')))
	assert.doesNotMatch(JSON.stringify([logs, recorder.events]), /PRIVATE_MARKER/)
	await control('off')
	assert.equal(state.auto, true)
})

void test('a cold start can switch again after one round when Jev chooses a different pair', async (t) => {
	const { start, control, state, logs, history, confidence, emit } = fixture(t)
	history.length = 0
	await control('auto')
	confidence.review = '1'
	await start()
	assert.equal(state.model.id, 'group/6-luna')
	assert.equal(state.effort, 'low')
	assert.partialDeepStrictEqual(logs.at(-1), { cold: true })
	confidence.choice = 'sol_high'
	await emit('message_end', {
		message: {
			role: 'assistant',
			stopReason: 'toolUse',
			content: [{ type: 'toolCall', id: 'a' }],
			usage: { input: 21, cacheRead: 0, cacheWrite: 0, output: 2 }
		}
	})
	await emit('tool_result', { toolCallId: 'a', toolName: 'read', isError: false })
	assert.partialDeepStrictEqual(logs.at(-1), {
		cold: false,
		steps_since_switch: 1,
		reason: 'judge'
	})
	assert.equal(state.model.id, 'group/6.2-sol')
	assert.equal(state.effort, 'high')
})

void test('advisor directly selects at startup and after all parallel calls, then preserves locks', async (t) => {
	const { start, control, emit, state, judge, logs, notices, recorder } = fixture(t)
	const targets = ['luna_low', 'astra_medium']
	judge.mock.mockImplementation((url: unknown) => {
		assert.equal(url, 'http://127.0.0.1:3425/v1/chat/completions')
		const target = targets.shift()
		assert.ok(target)
		return Promise.resolve(
			Response.json({
				model: 'opencode-go/deepseek-v4.1-flash',
				usage: { prompt_tokens: 100 },
				choices: [
					{
						finish_reason: 'stop',
						message: {
							content: JSON.stringify({ target, next_review_steps: targets.length ? '1' : 'end' })
						}
					}
				]
			})
		)
	})
	await control('advisor')
	await start('你前面理解错了，请重新核对。')
	assert.equal(state.model.id, 'group/6-luna')
	assert.equal(state.effort, 'low')
	assert.partialDeepStrictEqual(logs.at(-1), { reason: 'advisor', mode: 'advisor', applied: true })
	await emit('message_end', {
		message: {
			role: 'assistant',
			stopReason: 'toolUse',
			content: ['a', 'b'].map((id) => ({ type: 'toolCall', id, name: 'read' })),
			usage: { input: 21, cacheRead: 0, cacheWrite: 0, output: 2 }
		}
	})
	await emit('tool_result', { toolCallId: 'a', toolName: 'read', isError: false })
	assert.equal(judge.mock.callCount(), 1)
	await emit('tool_result', { toolCallId: 'b', toolName: 'read', isError: false })
	assert.equal(judge.mock.callCount(), 2)
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.effort, 'medium')
	assert.partialDeepStrictEqual(logs.at(-1), { reason: 'advisor', review: true, applied: true })
	assert.partialDeepStrictEqual(recorder.events.at(-1)?.data, { advisor: true })
	assert.doesNotMatch(JSON.stringify(logs), /你前面理解错了/)
	await emit('agent_end')
	await control('lock sol high')
	await emit('session_start')
	await start('继续')
	assert.equal(judge.mock.callCount(), 2)
	assert.equal(state.model.id, 'group/6.2-sol')
	assert.equal(state.effort, 'high')
	await emit('agent_end')
	await control('unlock')
	await control('status')
	assert.match(notices.at(-1) ?? '', /Budget advisor/)
	await control('off')
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.auto, true)
})

void test('forked advisor sessions require fresh opt-in before sending dialogue', async (t) => {
	const { control, start, emit, setSessionId, judge, notices } = fixture(t)
	await control('advisor')
	await control('lock medium')
	setSessionId('fork')
	await emit('session_branch')
	await start('Continue the parent task with its prior dialogue.')
	assert.equal(judge.mock.callCount(), 0)
	await control('status')
	assert.match(notices.at(-1) ?? '', /Budget off/)
})

void test('a temporary override spans willContinue and restores a resumed lock', async (t) => {
	const { start, emit, control, state, judge } = fixture(t)
	await control('sol medium')
	await emit('session_start')
	await start()
	await emit('agent_end')
	assert.equal(state.model.id, 'group/6.2-sol')
	await control('once astra xhigh')
	await start()
	await emit('agent_end', { willContinue: true })
	assert.equal(state.effort, 'xhigh')
	assert.equal(state.model.id, 'group/6.3-astra')
	await emit('agent_start')
	await emit('agent_end')
	assert.equal(state.effort, 'medium')
	assert.equal(state.model.id, 'group/6.2-sol')
	assert.equal(await start('@max check'), 'check')
	assert.equal(state.effort, 'max')
	await emit('agent_end')
	assert.equal(state.effort, 'medium')
	await control('unlock')
	assert.equal(state.auto, true)
	assert.equal(judge.mock.callCount(), 0)
})

void test('native change, subagents, and company routes cannot be overridden', async (t) => {
	const { start, emit, control, state, judge, pi } = fixture(t)
	await control('auto')
	pi.setThinkingLevel('medium')
	await start()
	assert.equal(state.effort, 'medium')
	await emit('agent_end')
	await control('auto')
	state.kind = 'sub'
	await start()
	await emit('agent_end')
	state.kind = 'main'
	state.model = { ...state.model, id: 'joycode/GLM-5.3' }
	await start()
	await emit('agent_end')
	assert.equal(state.model.id, 'joycode/GLM-5.3')
	assert.equal(judge.mock.callCount(), 0)
})

void test('failed model change retains effort; manual commands and unavailable judgments do not trigger auto twice', async (t) => {
	const { start, emit, control, state, judge, notices } = fixture(t)
	await control('once terra medium')
	assert.match(notices.at(-1) ?? '', /Unavailable/)
	state.fail = true
	await control('once sol low')
	await start()
	assert.equal(state.effort, 'high')
	assert.equal(state.model.id, 'group/6.3-astra')
	await emit('agent_end')
	await control('auto')
	judge.mock.mockImplementation(() => Promise.reject(new Error('offline')))
	await start()
	assert.equal(state.effort, 'high')
	assert.equal(state.auto, false)
	assert.equal(judge.mock.callCount(), 1)
})

void test('a plurality below 50% applies the selected pair directly', async (t) => {
	const { start, control, state, logs, recorder, confidence, notices, menus } = fixture(t)
	confidence.value = 0.19
	await control('auto')
	await start()
	await control('status')
	assert.equal(menus.length, 1)
	assert.deepEqual(
		menus[0],
		['astra', 'sol', 'luna']
			.flatMap((m) => ['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `${m}_${e}`))
			.concat(['deepseek_low', 'deepseek_high', 'deepseek_max'])
	)
	assert.equal(state.effort, 'low')
	assert.partialDeepStrictEqual(logs.at(-1), {
		reason: 'judge',
		action: 'model',
		judge_tokens: 50,
		judge_confidence: 0.19,
		judge_top: 0.44,
		judge_candidates: 18,
		recommended: { model: 'luna', effort: 'low' },
		selected_model: 'luna'
	})
	assert.partialDeepStrictEqual(recorder.events[0]?.data, {
		fallback: false,
		selected_effort: 1,
		selected_model: 1,
		judge_candidates: 18
	})
	assert.match(notices.at(-1) ?? '', /18 choices, top 0\.44/)
	assert.doesNotMatch(JSON.stringify([logs, recorder.events, notices]), /PRIVATE_MARKER/)
})

void test('locks narrow the menu and unsupported levels and small contexts stay out', async (t) => {
	const { start, control, emit, ctx, menus } = fixture(t)
	const m = ctx.models.list()
	m[1]!.thinking.efforts = ['low', 'high']
	m[2]!.contextWindow = 2000
	await control('lock sol')
	await start()
	await emit('agent_end')
	assert.deepEqual(menus[0], ['sol_low', 'sol_high'])
	await control('lock low')
	await start()
	await emit('agent_end')
	assert.deepEqual(menus[1], ['astra_low', 'sol_low', 'deepseek_low'])
})

void test('registry failure skips dispatch and preserves current effort', async (t) => {
	const { start, control, ctx, logs, judge } = fixture(t)
	await control('auto')
	ctx.models.list = () => {
		throw new Error('private registry detail')
	}
	await start()
	assert.equal(judge.mock.callCount(), 0)
	assert.partialDeepStrictEqual(logs.at(-1), { reason: 'policy', judge_tokens: 0 })
	assert.doesNotMatch(JSON.stringify(logs), /private registry/)
})

void test('one parallel step, fresh usage, switch history and no replay or payload leaks', async (t) => {
	const { start, control, emit, confidence, judge, state, logs } = fixture(t)
	confidence.review = '1'
	await control('auto')
	await start()
	assert.equal(state.effort, 'low')
	await emit('message_end', {
		message: {
			role: 'assistant',
			stopReason: 'toolUse',
			content: ['a', 'b'].map((id) => ({ type: 'toolCall', id })),
			usage: { input: 700, cacheRead: 0, cacheWrite: 10, output: 11 }
		}
	})
	const result = (toolCallId: string) =>
		emit('tool_result', {
			toolCallId,
			toolName: 'read',
			isError: false,
			content: [{ text: 'PRIVATE_TOOL_CONTENT' }]
		})
	await result('b')
	await result('b')
	assert.equal(judge.mock.callCount(), 1)
	await result('a')
	await result('a')
	assert.equal(judge.mock.callCount(), 2)
	assert.equal(state.model.id, 'group/6-luna')
	const body = String(judge.mock.calls[1]?.arguments[1]?.body)
	assert.doesNotMatch(body, /PRIVATE_TOOL_CONTENT/)
	assert.partialDeepStrictEqual(JSON.parse(body).state, {
		usage: { input: 710, cached: 0, output: 11 },
		previousRecommendation: 'luna_low',
		stepsSinceSwitch: 1,
		current: 'luna_low',
		progress: { calls: 2, completed: 1, trigger: 'interval' }
	})
	assert.partialDeepStrictEqual(logs.at(-1), { review: true, completed_rounds: 1, action: 'hold' })
	await emit('agent_end')
	await result('a')
	assert.equal(judge.mock.callCount(), 2)
})

void test('shadow catches repeat errors without applying changes; pending user input suppresses review', async (t) => {
	const { start, control, emit, judge, state, ctx, logs } = fixture(t)
	await control('shadow')
	await start()
	for (const id of ['1', '2', '3', '4']) {
		if (id === '3') ctx.hasPendingMessages = () => true
		await emit('message_end', {
			message: {
				role: 'assistant',
				stopReason: 'toolUse',
				content: [{ type: 'toolCall', id }],
				usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }
			}
		})
		await emit('tool_result', { toolCallId: id, toolName: 'bash', isError: true })
	}
	assert.equal(judge.mock.callCount(), 2)
	assert.equal(state.auto, true)
	assert.partialDeepStrictEqual(logs.at(-1), {
		trigger: 'errors',
		applied: false,
		completed_rounds: 2
	})
})

void test('interrupted review cannot change the next task', async (t) => {
	const { start, control, emit, judge, state, confidence, logs } = fixture(t)
	confidence.review = '1'
	await control('auto')
	await start()
	const response = Promise.withResolvers<Response>()
	judge.mock.mockImplementation(() => response.promise)
	await emit('message_end', {
		message: {
			role: 'assistant',
			stopReason: 'toolUse',
			content: [{ type: 'toolCall', id: 'z' }],
			usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 2 }
		}
	})
	const pending = emit('tool_result', { toolCallId: 'z', toolName: 'read', isError: false })
	await emit('agent_end')
	await pending
	assert.equal(judge.mock.callCount(), 2)
	assert.equal(state.model.id, 'group/6-luna')
	assert.equal(logs.length, 1)
})

void test('warm and stale prefixes supply measurements without vetoing the judge', async (t) => {
	const { start, control, state, logs, history, judge, ctx, emit, recorder, confidence } =
		fixture(t)
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 14) })
	state.model.compat.supportsConfigurationUpdate = false
	ctx.getContextUsage = () => ({ tokens: 100000 })
	history.push({
		type: 'message',
		timestamp: new Date(Date.now() - 4 * 3600000).toISOString(),
		message: {
			role: 'assistant',
			usage: { input: 1000, cacheRead: 90000, cacheWrite: 0, output: 50 }
		}
	})
	await control('auto')
	await control('economy')
	await start()
	const request = (i: number) => JSON.parse(String(judge.mock.calls[i]?.arguments[1]?.body)).state
	assert.partialDeepStrictEqual(request(0), {
		contextTokens: 100000,
		idleSeconds: 14400,
		idleSource: 'assistant-entry',
		cacheSafe: false,
		freshSession: false,
		usage: { cached: 90000 },
		prefixInputQuotes: { astra: { uncachedUsd: 0.8, reusingLastPrefixUsd: 0.116 } }
	})
	assert.equal(state.model.id, 'group/6-luna')
	await emit('agent_end', { willContinue: true })
	t.mock.timers.tick(8000)
	await emit('agent_end')
	t.mock.timers.tick(2100)
	confidence.choice = 'astra_medium'
	await emit('input', { source: 'interactive', text: '继续' })
	t.mock.timers.tick(4200)
	await emit('before_agent_start', { prompt: '继续' })
	await emit('agent_start')
	await emit('message_start', { message: { role: 'user', content: '继续' } })
	assert.partialDeepStrictEqual(request(1), {
		idleSeconds: 2,
		idleSource: 'task-end',
		stepsSinceSwitch: 0
	})
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.effort, 'medium')
	assert.partialDeepStrictEqual(logs.at(-1), { reason: 'judge', idle_ms: 2100, applied: true })
	assert.ok(Object.keys(recorder.events.at(-1)!.data).length <= 32)
	await emit('agent_end')
	confidence.choice = 'astra_low'
	await start()
	assert.equal(state.effort, 'low')
})
