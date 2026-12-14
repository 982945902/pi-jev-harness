import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { BudgetApi } from './budget-host.ts'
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
	const history: object[] = []
	const m = ['group/6.3-astra', 'group/6.2-sol', 'group/6-luna'].map((id) => ({
		id,
		provider: 'foldport',
		contextWindow: 272000,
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
	const judge = t.mock.method(globalThis, 'fetch', () =>
		Promise.resolve(
			Response.json({
				model: 'typesafe/jev-1.14',
				usage: { input_tokens: 50 },
				answers: {
					level: { type: 'choice', confidence: 0.9, choice: 'low' },
					rounds: { type: 'choice', confidence: 0.9, choice: 'one' },
					...Object.fromEntries(
						['gain', 'risk', 'context', 'continuation'].map((k) => [k, { type: 'noul', noul: 0 }])
					)
				}
			})
		)
	)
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

	return { start, control, state, judge, emit, history, notices, h, logs, recorder, pi }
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
