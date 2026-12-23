import type { TestContext } from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'

import type { BudgetApi } from './budget-host.ts'
import { levels } from './budget-types.ts'
import { registerBudget } from './budget.ts'
import { testHarness } from './hooks.fixture.ts'
import { observer } from './telemetry.fixture.ts'

function toolHandlers(events: Map<string, (event: unknown, ctx: unknown) => unknown>) {
	return {
		registerTool(def: {
			name: string
			execute: (
				id: string,
				args: unknown,
				signal: AbortSignal | undefined,
				update: undefined,
				ctx: unknown
			) => unknown
		}) {
			events.set(def.name, (value, context) => {
				// SAFETY: only tests construct these typed host invocations.
				const { id, args, signal } = value as { id: string; args: unknown; signal?: AbortSignal }
				return def.execute(id, args, signal, undefined, context)
			})
		}
	}
}

function modelInventory(efforts: readonly string[]) {
	const ids = ['group/6.3-astra', 'group/6.2-sol', 'group/6-luna']
	return [
		...ids.map((id) => ({
			id,
			provider: 'foldport',
			contextWindow: 272000,
			thinking: { efforts },
			compat: { supportsConfigurationUpdate: true }
		})),
		{
			id: 'opencode-go/deepseek-v4.1-flash',
			provider: 'foldport',
			contextWindow: 1_000_000,
			thinking: { efforts: ['low', 'high', 'max'] },
			compat: { supportsConfigurationUpdate: true }
		}
	]
}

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
	const m = modelInventory(efforts)
	const state = { model: m[0]!, effort: 'high', auto: true, fail: false, kind: 'main' }
	const session = { id: 'dev' }
	const ctx = {
		agent: {
			get kind() {
				return state.kind
			}
		},
		models: { current: () => state.model, list: () => m },
		sessionManager: { getSessionId: () => session.id, getBranch: () => history },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => ({ tokens: 1024 }),
		ui: { notify: (s: string) => notices.push(s) }
	}
	const pi = {
		zod,
		getActiveTools: () => ['jev_budget'],
		...toolHandlers(events),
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
	return { events, state, history, notices, h, logs, recorder, pi, ctx, session, models: m }
}

function fakeJudge(t: TestContext) {
	const confidence = {
		value: 0.9,
		review: 'end',
		choice: 'luna_low',
		correction: false,
		tie: false
	}
	const menus: string[][] = []
	const judge = t.mock.method(globalThis, 'fetch', (_: unknown, opts: RequestInit) => {
		const ids = Object.keys(JSON.parse(String(opts.body)).questions.target.criteria)
		menus.push(ids)
		const choice = ids.includes(confidence.choice) ? confidence.choice : ids[0]!
		const winning = ids.length === 2 ? 0.6 : 0.44
		const probabilities = Object.fromEntries(
			ids.map((id) => [id, id === choice ? winning : (1 - winning) / (ids.length - 1)])
		)
		if (confidence.tie) {
			const other = ids.find((id) => id !== choice)
			if (!other) throw new Error('A tie requires two candidates')
			for (const id of ids) probabilities[id] = id === choice || id === other ? 0.5 : 0
		}
		return Promise.resolve(
			Response.json({
				model: 'typesafe/jev-1.14',
				usage: { input_tokens: 50 },
				answers: {
					target: { type: 'choice', confidence: confidence.value, choice, probabilities },
					rounds: { type: 'choice', confidence: 0.9, choice: 'one' },
					next_review_steps: { type: 'choice', confidence: 0.9, choice: confidence.review },
					rework: { type: 'noul', noul: 0.75 },
					feedback: {
						type: 'choice',
						choice: confidence.correction ? 'correction' : 'ordinary',
						confidence: 1,
						probabilities: {
							correction: Number(confidence.correction),
							ordinary: Number(!confidence.correction)
						}
					},
					...Object.fromEntries(
						['gain', 'risk', 'context', 'continuation'].map((k) => [k, { type: 'noul', noul: 0 }])
					)
				}
			})
		)
	})
	return { judge, confidence, menus }
}

export function fixture(t: TestContext) {
	const { events, state, history, notices, h, logs, recorder, pi, ctx, session, models } = host()
	const { judge, confidence, menus } = fakeJudge(t)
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
		await emit('message_start', { message: { role: 'user', content: prompt } })
		return prompt
	}

	return {
		start,
		control,
		setSessionId: (id: string) => (session.id = id),
		state,
		models,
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
