import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type {
	ExecResult,
	ExtensionAPI,
	ExtensionContext,
	ToolResultEvent
} from '@earendil-works/pi-coding-agent'
import * as zod from '@oh-my-pi/omptype/zod'

import { activateFilteredTool, registerToolDiscovery } from './discover.ts'
import { Evaluation } from './evaluation.ts'
import { testHarness, testHost } from './hooks.fixture.ts'
import type { Answers, Result } from './jev.ts'
import { registerRouting } from './route.ts'
import { observer } from './telemetry.fixture.ts'
import { onToolResult } from './tools.ts'
import { DELEGATE_TOOL, DISCOVER_TOOL, type Harness } from './types.ts'

function fixture(t: TestContext, delegate = true, host: 'pi' | 'omp' = 'omp') {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-hooks-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	writeFileSync(join(cwd, 'engine.ts'), 'function startEngine() {}\n')
	const { api, active, handlers } = testHost()
	const calls: string[] = []
	const notices: string[] = []
	const logs: unknown[] = []
	const scores: Answers = {
		kind: { type: 'choice', choice: 'explore', confidence: 0.85, probabilities: {} },
		delegate_worthwhile: { type: 'noul', noul: 1 },
		use_edit: { type: 'noul', noul: 0.02 },
		f0: { type: 'noul', noul: 0.9 }
	}
	const h = testHarness(calls, scores, logs)
	const investigate = () => {
		calls.push('delegate')
		return Promise.resolve('engine.ts:1 starts the engine')
	}
	const evaluation = new Evaluation(h)
	registerRouting(h, api, delegate ? investigate : undefined, host, evaluation)
	const ctx = {
		cwd,
		hasUI: true,
		sessionManager: { getSessionId: () => 'trial' },
		ui: { notify: (text: string) => notices.push(text) }
	}
	const emit = (name: string, event: unknown, signal?: AbortSignal) => {
		const handler = handlers.get(name)
		assert.ok(handler)
		return handler(event, { ...ctx, signal })
	}
	const start = (signal?: AbortSignal) =>
		emit('before_agent_start', { prompt: 'find startEngine', systemPrompt: 'system' }, signal)
	return { calls, scores, active, notices, logs, h, start, emit, ctx, api, evaluation }
}

void test('shadow selection observes accepted OMP work without waiting or hiding tools', async (t) => {
	const { h, active, start, emit, logs } = fixture(t, false)
	h.config.toolSelection = 'shadow'
	h.config.routeStrategy = 'full'
	h.config.prefetch = false
	active.push('lookup', 'deploy', 'foldport_search')
	const initial = [...active]
	const deferred = Promise.withResolvers<Result | null>()
	const requests: string[][] = []
	const originalJev = h.jev
	h.jev = (what, state, questions, ctx, options) => {
		if (what !== 'tool_selection') return originalJev(what, state, questions, ctx, options)
		requests.push(Object.keys(questions))
		return deferred.promise
	}
	await start()
	await start()
	await emit('agent_start', {})
	await emit('message_start', { message: { role: 'user' } })
	assert.deepEqual(requests, [['use_deploy', 'use_lookup']])
	assert.deepEqual(active, initial)
	const requestId = 'a'.repeat(24)
	await emit('after_provider_response', { headers: { 'X-Foldport-Request-ID': requestId } })
	await emit('after_provider_response', { headers: { 'x-foldport-request-id': requestId } })
	await emit('after_provider_response', { headers: { 'x-foldport-request-id': 'unrelated' } })
	for (const toolName of ['read', 'lookup', 'lookup'])
		await emit('tool_execution_end', { toolName, isError: false })
	await emit('agent_end', { willContinue: true })
	await emit('agent_start', {})
	for (const toolName of ['deploy', 'new_tool'])
		await emit('tool_execution_end', { toolName, isError: false })
	await emit('agent_end', {})
	deferred.resolve({
		answers: { use_lookup: { type: 'noul', noul: 0.8 }, use_deploy: { type: 'noul', noul: 0 } },
		ms: 15,
		inputTokens: 42
	})
	await new Promise((resolve) => setImmediate(resolve))
	assert.deepEqual(
		logs.filter(
			(x) => typeof x === 'object' && x && 'what' in x && x.what === 'tool_selection_shadow'
		),
		[
			{
				what: 'tool_selection_shadow',
				sessionId: 'trial',
				requestIds: [requestId],
				candidateNames: ['deploy', 'lookup'],
				active: initial.length,
				candidates: 2,
				shortlisted: 2,
				actual: ['read', 'lookup', 'deploy', 'new_tool'],
				outside: ['new_tool'],
				used: ['lookup', 'deploy'],
				shortlistMissed: [],
				shortlistRecall: 1,
				schemaBytes: 80,
				shortlistSchemaBytes: 80,
				selected: ['lookup'],
				ms: 15,
				tokens: 42,
				cacheHit: false,
				status: 'ok',
				missed: ['deploy'],
				selectedSchemaBytes: 40,
				estimatedSchemaBytesSaved: 40,
				precision: 1,
				recall: 0.5
			}
		]
	)
})

void test('shadow ignores resets and excludes malformed predictions from recall', async (t) => {
	const { h, active, start, emit, logs } = fixture(t, false)
	h.config.toolSelection = 'shadow'
	h.config.prefetch = false
	active.push('lookup')
	await start()
	await emit('agent_start', {})
	await emit('session_tree', {})
	await emit('agent_end', {})
	await start()
	await emit('agent_start', {})
	await emit('agent_end', {})
	await new Promise((resolve) => setImmediate(resolve))
	const rows = logs.filter(
		(x) => typeof x === 'object' && x && 'what' in x && x.what === 'tool_selection_shadow'
	)
	assert.equal(rows.length, 1)
	assert.match(JSON.stringify(rows), /unavailable/)
	assert.doesNotMatch(JSON.stringify(rows), /recall|startEngine/)
})

void test('concurrent and sequential replays reuse one turn until the user message is accepted', async (t) => {
	const { start, emit, calls, h, notices } = fixture(t)
	const [first, concurrent] = await Promise.all([start(), start()])
	assert.deepEqual(concurrent, first)
	assert.deepEqual(await start(), first)
	assert.match(String(first?.message?.content), /function startEngine/)
	assert.match(String(first?.message?.content), /engine.ts:1 starts the engine/)
	assert.deepEqual(calls.sort(), ['delegate', 'route'])
	assert.equal(notices.length, 1)
	assert.equal(h.stats.turns, 1)
	assert.equal(h.stats.replays, 2)
	assert.equal(h.sent.size, 0)
	await emit('message_start', { message: { role: 'user' } })
	assert.equal(h.stats.prefetched, 1)
	const next = await start()
	assert.doesNotMatch(String(next?.message?.content), /function startEngine/)
	assert.equal(h.stats.turns, 2)
})

void test('a follow-up reuses verified evidence with zero searches or Jev calls until a file changes', async (t) => {
	const { start, emit, h, calls, ctx, api } = fixture(t)
	assert.ok(api.exec)
	const search = t.mock.fn(api.exec)
	api.exec = search
	await start()
	await emit('agent_start', {})
	await emit('message_start', { message: { role: 'user' } })
	await emit('agent_end', {})
	assert.equal(h.stats.prefetched, 1)
	const content = String(
		(await emit('before_agent_start', { prompt: 'explain startEngine', systemPrompt: 'system' }))
			?.message?.content
	)
	assert.match(content, /engine\.ts:1-1/)
	assert.doesNotMatch(content, /function startEngine|starts the engine/)
	await emit('agent_start', {})
	await emit('agent_end', {})
	assert.equal(h.stats.contextHits, 1)
	assert.equal(search.mock.callCount(), 1)
	assert.deepEqual(calls, ['route', 'delegate'])
	writeFileSync(join(ctx.cwd, 'engine.ts'), 'function startEngine() { return true }\n')
	assert.match(String((await start())?.message?.content), /return true/)
	assert.equal(search.mock.callCount(), 2)
})

void test('verified manual reads expire on compaction, edits, session changes and directory switches', async (t) => {
	for (const change of [
		'session_compact',
		'session_tree',
		'session_start',
		'edit',
		'cwd',
		'opt-out'
	]) {
		const { start, emit, h, ctx } = fixture(t, false)
		const read = {
			toolName: 'read',
			input: { path: 'engine.ts' },
			content: [{ type: 'text', text: 'function startEngine() {}\n' }]
		}
		await start()
		await emit('agent_start', {})
		await emit('session_compact', {})
		await emit('tool_result', read)
		await emit('agent_end', {})
		assert.match(String((await start())?.message?.content), /Earlier project context/)
		await emit('agent_start', {})
		await emit('agent_end', {})
		if (change === 'cwd') ctx.cwd = tmpdir()
		else if (change === 'opt-out') h.config.reuseContext = false
		else if (change === 'edit') await emit('tool_result', { toolName: 'edit' })
		else await emit(change, {})
		assert.doesNotMatch(
			String((await start())?.message?.content),
			/Earlier project context/,
			change
		)
	}
})

void test('OMP pauses and Pi retries yield a single task including usage and recovered tool errors', async (t) => {
	for (const host of ['omp', 'pi'] as const) {
		const { start, emit, h, logs, evaluation } = fixture(t, true, host)
		const { telemetry, events } = observer()
		h.telemetry = telemetry
		telemetry.configure(h.config, host)
		await start()
		await start()
		await emit('agent_start', {})
		const usage = { input: 11, output: 5, cacheRead: 71, cacheWrite: 3 }
		await emit('message_end', { message: { role: 'assistant', stopReason: 'toolUse', usage } })
		await emit('tool_execution_end', { isError: true })
		await emit('message_end', { message: { role: 'toolResult', isError: true } })
		await emit('agent_end', host === 'omp' ? { willContinue: true, awaitingAsyncWork: true } : {})
		assert.match(evaluation.report(), /No recent/)
		await emit('agent_start', {})
		h.stats.jevTokens += 7
		h.stats.delegateTokens += 19
		await emit('tool_execution_end', { isError: false })
		await emit('message_end', { message: { role: 'assistant', stopReason: 'stop', usage } })
		await emit('agent_end', {})
		if (host === 'pi') await emit('agent_settled', {})
		await emit('agent_end', {})
		assert.match(evaluation.report(), /1 tasks · 1 normal stops · 0\/0 rated pass/)
		assert.match(
			evaluation.report(),
			/in\/out 22\/10, cache read\/write 142\/6, Jev 7, delegate 19/
		)
		assert.match(evaluation.rate('pass'), /Recorded pass/)
		assert.match(evaluation.rate('fail'), /Already rated pass/)
		assert.match(evaluation.report(), /1\/1 rated pass/)
		const rows = logs.filter((line) => typeof line === 'object')
		assert.equal(rows.length, 2)
		assert.match(JSON.stringify(rows[0]), /"modelCalls":2,"tools":2,"toolErrors":1/)
		assert.doesNotMatch(JSON.stringify(rows), /startEngine|engine\.ts|offline/)
		assert.deepEqual(
			events.map((event) => event.name),
			['jev.task', 'jev.rating']
		)
		assert.partialDeepStrictEqual(events[0]?.data, {
			model_calls: 2,
			tools: 2,
			tool_errors: 1,
			route_outcome: 'hit',
			kind: 'explore',
			jev_tokens: 7,
			delegate_tokens: 19,
			cache_read: 142,
			cache_write: 6
		})
		assert.deepEqual(events[0]?.ids, events[1]?.ids)
		assert.equal(events[0]?.ids.sessionId, 'trial')
		assert.match(events[0]?.ids.runId ?? '', /^jev\.[a-f0-9-]+$/)
		await emit('session_shutdown', {})
		assert.match(evaluation.rate('pass'), /No completed task/)
	}
})

void test('manual failures influence only the matching automatic task profile and survive restart', async (t) => {
	const { h, start, emit, evaluation, logs, ctx, calls, scores } = fixture(t)
	scores.delegate_worthwhile = { type: 'noul', noul: 0 }
	h.config.prefetch = false
	for (let i = 0; i < 6; i++) {
		await start()
		await emit('agent_start', {})
		await emit('message_end', {
			message: { role: 'assistant', stopReason: 'stop', usage: { input: 41, output: 7 } }
		})
		await emit('agent_end', {})
		evaluation.rate('fail')
	}
	const path = join(ctx.cwd, 'trial.log')
	const at = new Date().toISOString()
	const rows = logs
		.filter((line) => typeof line === 'object' && line !== null)
		.map((line) => JSON.stringify({ at, ...line }))
	writeFileSync(path, ['broken', ...rows, '{"what":"task"'].join('\n'))
	const restored = new Evaluation(h, path)
	assert.match(restored.report(), /0\/6 rated pass/)
	const trial = (prompt: string) => restored.begin(ctx.cwd, 'compact', ['startEngine'], prompt)
	assert.equal(restored.allows(trial('find startEngine'), 'route'), false)
	assert.equal(restored.allows(trial('fix startEngine'), 'route'), true)
	assert.equal(
		restored.allows(
			restored.begin(ctx.cwd, 'compact', ['startEngine'], 'find startEngine', 'other'),
			'route'
		),
		true
	)
	assert.equal(await start(), undefined)
	await emit('agent_start', {})
	assert.equal(calls.length, 6)
	assert.equal(h.stats.adaptiveSkips, 1)
	h.config.adaptive = false
	assert.equal(await start(), undefined)
	assert.equal(calls.length, 7)
})

void test('cancelling a prepared turn never marks its excerpts as delivered', async (t) => {
	const { start, emit, h, calls } = fixture(t, false)
	const controller = new AbortController()
	await start(controller.signal)
	controller.abort()
	await emit('message_start', { message: { role: 'user' } })
	assert.equal(h.sent.size, 0)
	assert.match(String((await start())?.message?.content), /function startEngine/)
	assert.deepEqual(calls, [])
})

void test('weak or unknown routes leave tools alone and preserve an independent excerpt', async (t) => {
	for (const [choice, confidence] of [
		['explore', 0.49],
		['unclear', 0.3],
		['unclear', 0.95],
		['unknown', 1]
	] as const) {
		const { start, scores, h, calls, active } = fixture(t)
		h.config.routeStrategy = 'full'
		scores.kind = { type: 'choice', choice, confidence, probabilities: {} }
		const content = String((await start())?.message?.content)
		assert.match(content, /function startEngine/)
		assert.doesNotMatch(content, /route suggestion/)
		assert.ok(active.includes('edit'))
		assert.equal(h.stats.routeAbstained, 1)
		assert.ok(!calls.includes('delegate'))
	}
})

void test('full routing keeps tool discovery and restores hidden tools after agent end', async (t) => {
	const { start, emit, h, active } = fixture(t, false)
	h.config.routeStrategy = 'full'
	const result = await start()
	assert.match(result?.systemPrompt ?? '', /hidden: edit/)
	assert.deepEqual(active, ['read', DISCOVER_TOOL, DELEGATE_TOOL])
	await emit('agent_end', {})
	assert.ok(active.includes('edit'))
})

function discoveryInvoker(api: ExtensionAPI, h: Harness) {
	type Discovery = {
		parameters: { parse(input: unknown): unknown }
		execute(
			id: string,
			input: unknown,
			signal: undefined,
			update: undefined,
			context: object
		): Promise<{
			details: { tools: { name: string }[]; activated?: string; hidden?: string[] }
		}>
	}

	let registered: Discovery | undefined
	registerToolDiscovery(
		{
			...api,
			zod,
			registerTool(tool: unknown) {
				// SAFETY: registerToolDiscovery installs this tool and invoke parses through its schema.
				registered = tool as Discovery
			}
		},
		h
	)
	return (input: { query: string; activate?: boolean }) => {
		assert.ok(registered)
		return registered.execute(
			'discover',
			registered.parameters.parse(input),
			undefined,
			undefined,
			{}
		)
	}
}

void test('explicit activation reopens only an exact tool hidden by this turn', async (t) => {
	const { start, emit, h, active, api } = fixture(t, false)
	h.config.routeStrategy = 'full'
	active.push('not_enabled')
	api.getActiveTools()
	active.pop()
	await start()
	assert.ok(!active.includes('edit'))
	const invoke = discoveryInvoker(api, h)
	assert.deepEqual((await invoke({ query: 'edit' })).details.hidden, ['edit'])
	assert.ok(!active.includes('edit'))
	assert.equal((await invoke({ query: 'edi', activate: true })).details.activated, undefined)
	assert.deepEqual((await invoke({ query: 'not_enabled', activate: true })).details.tools, [])
	assert.equal((await invoke({ query: 'edit', activate: true })).details.activated, 'edit')
	assert.ok(active.includes('edit'))
	await emit('agent_end', {})
	assert.equal(h.toolFilter, undefined)
	assert.deepEqual(active, ['read', DISCOVER_TOOL, DELEGATE_TOOL, 'edit'])
})

void test('activation and restoration respect external changes to the active set', async (t) => {
	const { start, emit, h, active, api } = fixture(t, false)
	h.config.routeStrategy = 'full'
	await start()
	active.splice(active.indexOf('read'), 1)
	assert.equal(await activateFilteredTool(api, h, 'edit'), undefined)
	await emit('agent_end', {})
	assert.deepEqual(active, [DISCOVER_TOOL, DELEGATE_TOOL])
})

function canaryFixture(t: TestContext) {
	const host = fixture(t, false)
	const { active, h } = host
	h.config.route = false
	h.config.prefetch = false
	h.config.toolSelection = 'shadow'
	active.push('lookup', 'archive', 'deploy', 'web_search')
	h.jev = (what) => {
		host.calls.push(what)
		return Promise.resolve({
			answers: {
				use_archive: { type: 'noul', noul: 0 },
				use_lookup: { type: 'noul', noul: 1 },
				use_deploy: { type: 'noul', noul: 0 },
				use_web_search: { type: 'noul', noul: 0 }
			},
			inputTokens: 12,
			ms: 2
		})
	}
	return {
		...host,
		baseline: [...active],
		optIn: () => {
			h.toolSelectionSession = 'trial'
		}
	}
}

void test('session canary filters once, reopens exact tools and restores the ordered baseline', async (t) => {
	const { h, api, active, baseline, start, emit, optIn, calls, logs } = canaryFixture(t)
	assert.equal(await start(), undefined)
	assert.deepEqual(active, baseline)
	assert.deepEqual(calls, [])
	await emit('agent_end', {})
	optIn()
	assert.match((await start())?.systemPrompt ?? '', /jev_find_tools/)
	await start()
	assert.deepEqual(calls, ['tool_selection'])
	assert.deepEqual(
		active,
		baseline.filter((name) => !['archive', 'deploy'].includes(name))
	)
	await emit('agent_start', {})
	const invoke = discoveryInvoker(api, h)
	assert.deepEqual((await invoke({ query: 'archive' })).details.hidden, ['archive'])
	assert.equal((await invoke({ query: 'arch', activate: true })).details.activated, undefined)
	assert.equal((await invoke({ query: 'Archive', activate: true })).details.activated, undefined)
	assert.equal((await invoke({ query: 'archive', activate: true })).details.activated, 'archive')
	await emit('tool_execution_end', { toolName: 'archive', isError: false })
	await emit('agent_end', { willContinue: true })
	assert.ok(!active.includes('deploy'))
	await emit('agent_end', {})
	assert.deepEqual(active, baseline)
	assert.equal(h.toolFilter, undefined)
	assert.equal(h.toolSelectionSession, 'trial')
	assert.ok(logs.some((entry) => JSON.stringify(entry).includes('"usedAfterOpening":["archive"]')))
	await start()
	assert.ok(!active.includes('deploy'))
	await emit('session_start', {})
	assert.deepEqual(active, baseline)
	assert.equal(h.toolSelectionSession, undefined)
	await start()
	assert.deepEqual(active, baseline)
})

void test('session canary fails open on invalid, empty, timed-out or aborted predictions', async (t) => {
	for (const failure of ['invalid', 'empty', 'timeout', 'abort']) {
		await t.test(failure, async (subtest) => {
			const { h, start, baseline, active, optIn } = canaryFixture(subtest)
			const controller = new AbortController()
			const budget = new AbortController()
			if (failure === 'timeout') subtest.mock.method(AbortSignal, 'timeout', () => budget.signal)
			h.jev = () => {
				if (failure === 'abort') controller.abort()
				if (failure === 'timeout') budget.abort()
				if (failure === 'abort' || failure === 'timeout') return new Promise(() => {})
				const answers: Answers =
					failure === 'invalid'
						? {}
						: Object.fromEntries(
								['archive', 'deploy', 'lookup', 'web_search'].map((name) => [
									`use_${name}`,
									{ type: 'noul', noul: 0 }
								])
							)
				return Promise.resolve({ answers, ms: 0, inputTokens: 1 })
			}
			optIn()
			assert.equal(await start(controller.signal), undefined)
			assert.deepEqual(active, baseline)
			assert.equal(h.toolFilter, undefined)
		})
	}
})

void test('canary preserves explicitly named tools and skips a changed active inventory', async (t) => {
	const { h, emit, start, optIn, baseline, active } = canaryFixture(t)
	optIn()
	await emit('before_agent_start', { prompt: 'Use deploy', systemPrompt: 'system' })
	assert.deepEqual(
		active,
		baseline.filter((name) => name !== 'archive')
	)
	await emit('agent_end', {})
	const result = h.jev
	h.jev = (...args) => {
		active.push('new_tool')
		return result(...args)
	}
	assert.equal(await start(), undefined)
	assert.deepEqual(active, [...baseline, 'new_tool'])
	await emit('agent_end', {})
	assert.deepEqual(active, [...baseline, 'new_tool'])
})

void test('canary restores a partial failed apply and handles an in-flight activation at shutdown', async (t) => {
	const { h, api, start, emit, active, baseline, optIn } = canaryFixture(t)
	const set = api.setActiveTools
	api.setActiveTools = (names) => {
		if (names.length < baseline.length) {
			set(names.filter((name) => name !== 'read'))
			throw new Error('partial host failure')
		}
		return set(names)
	}
	optIn()
	assert.equal(await start(), undefined)
	assert.deepEqual(active, baseline)
	await emit('agent_end', {})
	api.setActiveTools = set
	await start()
	const entered = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	Object.assign(api, {
		async setActiveTools(names: string[]) {
			if (!names.includes('deploy')) {
				entered.resolve()
				await release.promise
			}
			set(names)
		}
	})
	const activation = activateFilteredTool(api, h, 'archive')
	await entered.promise
	const shutdown = emit('session_shutdown', {})
	release.resolve()
	assert.equal(await activation, undefined)
	await shutdown
	assert.deepEqual(active, baseline)
	assert.equal(h.toolSelectionSession, undefined)
})

void test('log mode gathers judgments without sending data to the model or delegate', async (t) => {
	const { emit, h, calls, notices } = fixture(t)
	h.config.mode = 'log'
	assert.equal(
		await emit('before_agent_start', { prompt: 'find function', systemPrompt: 'system' }),
		undefined
	)
	await emit('message_start', { message: { role: 'user' } })
	assert.deepEqual(calls.sort(), ['prefetch', 'route'])
	assert.equal(h.sent.size, 0)
	assert.deepEqual(notices, [])
})

void test('compact routing does no work without an eligible automatic delegate', async (t) => {
	const { ctx, start, calls, h } = fixture(t)
	h.config.autoDelegate = false
	assert.doesNotMatch(String((await start())?.message?.content), /route suggestion/)
	ctx.cwd = tmpdir()
	h.config.autoDelegate = true
	assert.equal(await start(), undefined)
	assert.deepEqual(calls, [])
})

void test('a stalled router gives way to an independent prefetch without hiding tools or delegating', async (t) => {
	const { start, h, active, calls } = fixture(t)
	const budget = new AbortController()
	const timeout = AbortSignal.timeout
	t.mock.method(AbortSignal, 'timeout', (ms: number) =>
		ms === h.config.routeBudgetMs ? budget.signal : timeout(ms)
	)
	const judge = h.jev
	h.jev = (what, ...args) => {
		if (what !== 'route') return judge(what, ...args)
		budget.abort()
		return Promise.withResolvers<null>().promise
	}
	const content = String((await start())?.message?.content)
	assert.match(content, /function startEngine/)
	assert.doesNotMatch(content, /route suggestion/)
	assert.deepEqual(calls, [])
	assert.ok(active.includes('edit'))
	assert.equal(h.stats.routeTimeouts, 1)
})

void test('deadline stops discovery even when the host ignores cancellation', async (t) => {
	const { api, h, start, calls } = fixture(t, false)
	const budget = new AbortController()
	const timeout = AbortSignal.timeout
	t.mock.method(AbortSignal, 'timeout', (ms: number) =>
		ms === h.config.prefetchBudgetMs ? budget.signal : timeout(ms)
	)
	api.exec = () => {
		budget.abort()
		return Promise.withResolvers<ExecResult>().promise
	}
	assert.equal(await start(), undefined)
	assert.deepEqual(calls, [])
	assert.equal(h.stats.prefetchTimeouts, 1)
	assert.equal(h.stats.errors, 0)
})

function outputFixture() {
	const text = `start\n${'x'.repeat(7000)}\nsummary: 12 passed`
	const answers: Answers = {
		keep: { type: 'choice', choice: 'head', confidence: 0.9, probabilities: {} },
		succeeded: { type: 'noul', noul: 1 },
		relevant: { type: 'noul', noul: 0.6 }
	}
	const calls: string[] = []
	const h = testHarness(calls, answers, [])
	// SAFETY: only text, input and isError on the bash result are consumed by the hook.
	const event = {
		toolName: 'bash',
		content: [{ type: 'text', text }],
		input: {},
		isError: false
	} as ToolResultEvent
	// SAFETY: an absent model is permitted for this hook, which has no other host dependencies.
	const ctx = {} as ExtensionContext
	return { event, h, text, calls, answers, ctx }
}

void test('compresses repetitive logs while retaining the first and last lines and accurate savings', async () => {
	const { event, h, text, ctx } = outputFixture()
	const result = await onToolResult(h, event, ctx)
	const compact = result?.content[0]?.text
	assert.ok(compact && compact.startsWith('start\n') && compact.endsWith('summary: 12 passed'))
	assert.equal(h.stats.charsSaved, text.length - compact.length)
	assert.equal(h.stats.trimmed, 1)
})

void test('failed commands and mixed image results bypass judgment entirely', async () => {
	const { event, h, calls, ctx } = outputFixture()
	event.isError = true
	assert.equal(await onToolResult(h, event, ctx), undefined)
	event.isError = false
	event.content.push({ type: 'image', data: 'AA==', mimeType: 'image/png' })
	assert.equal(await onToolResult(h, event, ctx), undefined)
	assert.deepEqual(calls, [])
})

void test('log mode, malformed and unsuccessful judgments preserve output and count no savings', async () => {
	const { event, h, answers, ctx } = outputFixture()
	h.config.mode = 'log'
	assert.equal(await onToolResult(h, event, ctx), undefined)
	h.config.mode = 'on'
	for (const noul of [0.1, Number.NaN, 2]) {
		answers.succeeded = { type: 'noul', noul }
		assert.equal(await onToolResult(h, event, ctx), undefined)
	}
	assert.equal(h.stats.charsSaved, 0)
	assert.equal(h.stats.trimmed, 0)
})
