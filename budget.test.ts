import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { BudgetApi } from './budget-host.ts'
import { levels } from './budget-types.ts'
import { registerBudget } from './budget.ts'
import { testHarness } from './hooks.fixture.ts'
import { observer } from './telemetry.fixture.ts'

function host() {
	const events = new Map<string, (event: unknown, ctx: unknown) => unknown>()
	const logs: unknown[] = []
	const notices: string[] = []
	const h = testHarness([], {}, logs)
	const recorder = observer()
	h.telemetry = recorder.telemetry
	h.telemetry.configure(h.config, 'omp')
	const history: object[] = [{ type: 'message', message: { role: 'user' } }]
	const efforts: readonly string[] = levels
	const m = ['group/6.3-astra', 'group/6.2-sol', 'group/6-luna'].map((id) => ({
		id,
		provider: 'foldport',
		contextWindow: 272000,
		thinking: { efforts },
		compat: { supportsConfigurationUpdate: true }
	}))
	const state = { model: m[0]!, effort: 'high', auto: true, fail: false, kind: 'main' }
	const ctx = {
		agent: {
			get kind() {
				return state.kind
			}
		},
		models: { current: () => state.model, list: () => m },
		sessionManager: { getSessionId: () => 'dev', getBranch: () => history },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: 1024 }),
		ui: { notify: (s: string) => notices.push(s) }
	}
	const pi = {
		on: (name: string, handler: (e: unknown, ctx: unknown) => unknown) => events.set(name, handler),
		registerCommand: (name: string, cmd: { handler: (e: unknown, ctx: unknown) => unknown }) =>
			events.set(name, cmd.handler),
		getThinkingLevel: () => state.effort,
		setThinkingLevel: (v: string) => {
			state.auto = v === 'auto'
			state.effort = state.auto ? 'high' : v
			history.push({ type: 'thinking_level_change', configured: v })
		},
		setModel: async (next: typeof state.model) => {
			if (state.fail) return false
			state.model = next
			return true
		},
		appendEntry: (customType: string, data: unknown) =>
			history.push({ type: 'custom', customType, data: structuredClone(data) })
	}
	// SAFETY: the handlers are invoked below with the event contexts each hook requires.
	registerBudget(pi as BudgetApi, h)
	return { events, state, history, notices, h, logs, recorder, pi, ctx }
}

function fixture(t: TestContext) {
	const { events, state, history, notices, h, logs, recorder, pi, ctx } = host()
	const confidence = { value: 0.9, review: 'end' }
	const menus: string[][] = []
	const judge = t.mock.method(globalThis, 'fetch', (_: unknown, opts: RequestInit) => {
		const ids = Object.keys(JSON.parse(String(opts.body)).questions.target.criteria)
		menus.push(ids)
		const choice = ids.includes('luna_low') ? 'luna_low' : ids[0]!
		const winning = ids.length === 2 ? 0.6 : 0.44
		const probabilities = Object.fromEntries(
			ids.map((id) => [id, id === choice ? winning : (1 - winning) / (ids.length - 1)])
		)
		return Promise.resolve(
			Response.json({
				model: 'typesafe/jev-1.14',
				usage: { input_tokens: 50 },
				answers: {
					target: { type: 'choice', confidence: confidence.value, choice, probabilities },
					rounds: { type: 'choice', confidence: 0.9, choice: 'one' },
					next_review_steps: { type: 'choice', confidence: 0.9, choice: confidence.review },
					...Object.fromEntries(
						['gain', 'risk', 'context', 'continuation'].map((k) => [k, { type: 'noul', noul: 0 }])
					)
				}
			})
		)
	})
	const emit = (name: string, event: unknown = {}) => events.get(name)!(event, ctx)
	const control = (arg: string) => emit('budget', arg)

	async function start(text = 'copy PRIVATE_MARKER') {
		const result = await emit('input', { source: 'interactive', text })
		const prompt = result && typeof result === 'object' && 'text' in result ? result.text : text
		await Promise.all([
			emit('before_agent_start', { prompt }),
			emit('before_agent_start', { prompt })
		])
		await emit('agent_start')
		await emit('message_start', { message: { role: 'user' } })
		return prompt
	}

	return {
		start,
		control,
		state,
		judge,
		emit,
		history,
		notices,
		h,
		logs,
		recorder,
		pi,
		confidence,
		menus,
		ctx
	}
}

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
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.auto, false)
	await emit('agent_end')
	await start('继续')
	await emit('agent_end')
	assert.equal(judge.mock.callCount(), 2)
	assert.equal(recorder.events.length, 3)
	assert.ok(recorder.events.every((e) => Object.values(e.data).every((v) => typeof v !== 'string')))
	assert.doesNotMatch(JSON.stringify([logs, recorder.events]), /PRIVATE_MARKER/)
	await control('off')
	assert.equal(state.auto, true)
})

void test('system tokens alone allow a direct cold start and start a five-step cooldown', async (t) => {
	const { start, control, state, logs, history, confidence, emit } = fixture(t)
	history.length = 0
	await control('auto')
	confidence.review = '1'
	await start()
	assert.equal(state.model.id, 'group/6-luna')
	assert.equal(state.effort, 'low')
	assert.partialDeepStrictEqual(logs.at(-1), { cold: true })
	await emit('message_end', {
		message: {
			role: 'assistant',
			stopReason: 'toolUse',
			content: [{ type: 'toolCall', id: 'a' }],
			usage: { input: 21, cacheRead: 0, cacheWrite: 0, output: 2 }
		}
	})
	await emit('tool_result', { toolCallId: 'a', toolName: 'read', isError: false })
	assert.partialDeepStrictEqual(logs.at(-1), { cold: false, cooldown: 4 })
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

void test('a plurality below 50% chooses a pair and keeps raw and applied decisions separate', async (t) => {
	const { start, control, state, logs, recorder, confidence, notices, menus } = fixture(t)
	confidence.value = 0.19
	await control('auto')
	await start()
	await control('status')
	assert.equal(menus.length, 1)
	assert.deepEqual(
		menus[0],
		['astra', 'sol', 'luna'].flatMap((m) =>
			['low', 'medium', 'high', 'xhigh', 'max'].map((e) => `${m}_${e}`)
		)
	)
	assert.equal(state.effort, 'low')
	assert.partialDeepStrictEqual(logs.at(-1), {
		reason: 'effort-first',
		action: 'effort',
		judge_tokens: 50,
		judge_confidence: 0.19,
		judge_top: 0.44,
		judge_candidates: 15,
		recommended: { model: 'luna', effort: 'low' },
		selected_model: 'astra'
	})
	assert.partialDeepStrictEqual(recorder.events[0]?.data, {
		fallback: false,
		judge_model: 1,
		selected_model: 4,
		judge_candidates: 15
	})
	assert.match(notices.at(-1) ?? '', /15 choices, top 0\.44/)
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
	assert.deepEqual(menus[1], ['astra_low', 'sol_low'])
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

void test('one parallel step, fresh usage, confirmation and no replay or payload leaks', async (t) => {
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
		progress: { calls: 2, completed: 1, trigger: 'interval' }
	})
	assert.partialDeepStrictEqual(logs.at(-1), { review: true, completed_rounds: 1, action: 'model' })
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
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(logs.length, 1)
})

void test('warm effort needs cache support unless the user explicitly adjusts it', async (t) => {
	const { start, emit, control, state, history } = fixture(t)
	state.model.compat.supportsConfigurationUpdate = false
	history.push({
		type: 'message',
		message: { role: 'assistant', usage: { input: 1000, cacheWrite: 0, cacheRead: 90000 } }
	})
	await control('auto')
	await start()
	assert.equal(state.effort, 'high')
	await emit('agent_end')
	await control('down')
	await start()
	assert.equal(state.effort, 'medium')
	await emit('agent_end')
	assert.equal(state.effort, 'high')
})
