import type { TestContext } from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'

import { budgetModels, familyIds } from './budget-groups.ts'
import type { BudgetApi } from './budget-host.ts'
import { registerBudget } from './budget.ts'
import { testHarness } from './hooks.fixture.ts'
import { observer } from './telemetry.fixture.ts'

type TestModel = {
	id: string
	provider: string
	contextWindow: number
	thinking: { efforts: readonly string[] }
	compat: { supportsConfigurationUpdate: boolean }
}

function toolHandlers(events: Map<string, (event: unknown, ctx: unknown) => unknown>) {
	const registerTool: BudgetApi['registerTool'] = (def) => {
		events.set(def.name, (value, context) => {
			// SAFETY: these fixture calls provide the `id`, `args` and optional signal fields.
			const { id, args, signal } = value as { id: string; args: unknown; signal?: AbortSignal }
			// SAFETY: the test request uses the schema registered by this tool.
			const parsedArgs = args as never
			// SAFETY: the test harness passes the context object expected by budget tool handlers.
			const eventCtx = context as never
			return def.execute(id, parsedArgs, signal, undefined, eventCtx)
		})
	}
	return { registerTool }
}

function commandRegistration(
	events: Map<string, (event: unknown, ctx: unknown) => unknown>
): BudgetApi['registerCommand'] {
	return (name, options) =>
		events.set(name, (args, eventCtx) => {
			// SAFETY: the test adapter passes only its known command string and fixture context.
			return options.handler(String(args), eventCtx as never)
		})
}

function modelInventory(): TestModel[] {
	return familyIds
		.filter((family) => family !== 'terra')
		.map((family) => ({
			id: budgetModels[family].id,
			provider: budgetModels[family].provider,
			contextWindow: family === 'deepseek' ? 1_000_000 : 272000,
			thinking: { efforts: budgetModels[family].efforts },
			compat: { supportsConfigurationUpdate: true }
		}))
}

function initialState(models: TestModel[]) {
	return { model: models[0]!, effort: 'high', auto: true, fail: false, kind: 'main' }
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
	const m = modelInventory()
	const on = (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
		events.set(name, handler)
	}
	const state = initialState(m)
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
	const registerCommand = commandRegistration(events)
	const pi = {
		zod,
		getActiveTools: () => ['jev_budget'],
		...toolHandlers(events),
		// SAFETY: tests invoke stored handlers with the event context they declare.
		on: on as BudgetApi['on'],
		registerCommand,
		// SAFETY: the fixture stores only valid OMP effort strings in state.effort.
		getThinkingLevel: () => state.effort as ReturnType<BudgetApi['getThinkingLevel']>,
		setThinkingLevel: (v: string) => {
			state.auto = v === 'auto'
			state.effort = state.auto ? 'high' : v
			history.push({ type: 'thinking_level_change', configured: v })
		},
		setModel: async (next: unknown) => {
			if (state.fail || !next || typeof next !== 'object' || !('id' in next)) return false
			// SAFETY: test calls pass a model returned by this fixture's model registry.
			state.model = next as TestModel
			return true
		},
		appendEntry: (customType: string, data: unknown) =>
			history.push({ type: 'custom', customType, data: structuredClone(data) })
	}
	registerBudget(pi, h)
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
