import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import test from 'node:test'
import { createEventBus } from '@earendil-works/pi-coding-agent'

import { Evaluation } from './evaluation.ts'
import { testHarness, testHost } from './hooks.fixture.ts'
import { registerRouting } from './route.ts'
import { observer } from './telemetry.fixture.ts'
import { recordCall } from './telemetry.ts'

const channel = 'agent-telemetry:run:v1'

const user = { message: { role: 'user' } }

function fixture(host: 'omp' | 'pi' = 'omp', sessionId = 'session') {
	const { api, handlers } = testHost()
	const bus = createEventBus()
	api.events = bus
	const logs: unknown[] = []
	const h = testHarness([], {}, logs)
	h.config.route = h.config.prefetch = false
	const { events, telemetry } = observer()
	h.telemetry = telemetry
	telemetry.configure(h.config, host)
	const evaluation = new Evaluation(h)
	const reset = registerRouting(h, api, undefined, host, evaluation)
	const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId } }
	const emit = (name: string, event: object = {}) => {
		const handler = handlers.get(name)
		assert.ok(handler)
		return handler(event, ctx)
	}
	const prepare = (prompt = 'first') => emit('before_agent_start', { prompt, systemPrompt: '' })
	const publish = (phase: string, runId: string, session = sessionId) => {
		bus.emit(channel, Object.freeze({ phase, runId, sessionId: session }))
	}
	return { events, logs, h, telemetry, evaluation, publish, bus, emit, prepare, reset }
}

for (const publisherFirst of [true, false]) {
	const order = publisherFirst ? 'publisher first' : 'Jev first'
	void test(`OMP ${order}: startup snapshots, continuation and ratings retain their own IDs`, async () => {
		const { telemetry, events, logs, prepare, publish, evaluation, emit } = fixture()
		await prepare()
		const early = telemetry.scope('session')
		await prepare()
		if (publisherFirst) publish('start', 'omp.1')
		await emit('agent_start')
		if (!publisherFirst) publish('start', 'omp.1')
		await emit('message_start', user)
		const current = telemetry.scope('session')
		assert.match(current?.ids.runId ?? '', /^jev\.[0-9a-f-]+$/)
		assert.equal(current?.ids.parentRunId, 'omp.1')
		assert.equal(early?.ids.runId, current?.ids.runId)
		assert.equal(early?.ids.parentRunId, undefined)
		await emit('agent_end', { willContinue: true })
		await emit('agent_start')
		assert.deepEqual(telemetry.scope('session')?.ids, current?.ids)
		if (publisherFirst) publish('end', 'omp.1')
		await emit('agent_end')
		if (!publisherFirst) publish('end', 'omp.1')
		await prepare('second')
		publish('start', 'omp.2')
		assert.match(evaluation.rate('pass'), /Recorded pass/)
		await emit('agent_start')
		recordCall(early, 'route', 3, true, {})
		recordCall(current, 'verify', 9, true, {})
		await emit('agent_end')
		assert.deepEqual(
			events.map((e) => [e.name, e.ids.parentRunId]),
			[
				['jev.task', 'omp.1'],
				['jev.rating', 'omp.1'],
				['jev.call', undefined],
				['jev.call', 'omp.1'],
				['jev.task', 'omp.2']
			]
		)
		for (const event of events.slice(0, 4)) assert.equal(event.ids.runId, current?.ids.runId)
		assert.notEqual(events[4]?.ids.runId, current?.ids.runId)
		assert.doesNotMatch(JSON.stringify(logs), /parentRunId|parent_run_id|omp\.[12]/)
	})

	void test(`OMP ${order}: interrupted agent_start does not attach the previous run to a new task`, async () => {
		const { telemetry, events, emit, prepare, publish } = fixture()
		await prepare()
		publish('start', 'old')
		await emit('agent_start')
		const late = telemetry.scope('session')
		await prepare('queued')
		if (!publisherFirst) await emit('agent_start')
		publish('end', 'old')
		publish('start', 'new')
		if (publisherFirst) await emit('agent_start')
		publish('end', 'old')
		assert.equal(telemetry.scope('session')?.ids.parentRunId, 'new')
		await emit('agent_end')
		recordCall(late, 'delegate', 17, true, {})
		assert.deepEqual(
			events.map((e) => e.ids.parentRunId),
			['old', 'new', 'old']
		)
	})
}

void test('multiple accepted messages in one run have distinct tasks and non-overlapping token totals', async () => {
	const { h, emit, prepare, events, publish, telemetry, evaluation } = fixture()
	await emit('agent_start')
	publish('start', 'shared')
	await prepare()
	h.stats.jevTokens = 5
	await emit('message_start', user)
	const first = telemetry.scope('session')
	await emit('tool_execution_end', { isError: false })
	await prepare('next')
	await prepare('replacement')
	h.stats.jevTokens = 12
	await emit('message_start', user)
	await emit('message_start', user)
	assert.equal(telemetry.scope('session')?.ids.parentRunId, 'shared')
	await emit('agent_end')
	evaluation.rate('fail')
	assert.deepEqual(
		events.map((e) => [e.name, e.ids.parentRunId, e.data.jev_tokens, e.data.tools]),
		[
			['jev.task', 'shared', 5, 1],
			['jev.task', 'shared', 7, 0],
			['jev.rating', 'shared', undefined, undefined]
		]
	)
	assert.equal(first?.ids.runId, events[0]?.ids.runId)
	assert.notEqual(first?.ids.runId, events[1]?.ids.runId)
	assert.deepEqual(events[2]?.ids, events[1]?.ids)
})

void test('session tokenization, malformed broadcasts, mismatched end and prior parent cleanup', async () => {
	const privateId = '/private/session'
	const sid = `sha256.${hash('sha256', privateId)}`
	const { prepare, emit, bus, publish, telemetry, events } = fixture('omp', privateId)
	await prepare()
	await emit('message_start', user)
	for (const event of [
		null,
		{},
		'start',
		{ phase: 'start', sessionId: sid, runId: 9 },
		{ phase: 'start', sessionId: sid, runId: '/private/id' }
	])
		bus.emit(channel, event)
	publish('start', 'wrong', 'sibling')
	publish('other', 'wrong', sid)
	assert.equal(telemetry.scope(privateId)?.ids.parentRunId, undefined)
	publish('start', 'real', sid)
	publish('end', 'real', 'sibling')
	publish('start', 'sibling', 'sibling')
	assert.equal(telemetry.scope('sibling')?.ids.runId, undefined)
	assert.equal(telemetry.scope(privateId)?.ids.parentRunId, 'real')
	await emit('agent_end')
	await prepare('after end')
	await emit('agent_start')
	await emit('agent_end')
	assert.deepEqual(
		events.map((e) => [e.ids.sessionId, e.ids.parentRunId]),
		[
			[sid, 'real'],
			[sid, undefined]
		]
	)
	assert.doesNotMatch(JSON.stringify(events), /private/)
})

void test('session reset and shutdown discard live association and detach the listener', async () => {
	const { prepare, emit, reset, publish, telemetry, events } = fixture()
	for (const boundary of ['session_start', 'session_tree', 'switch', 'session_shutdown']) {
		await prepare('prior')
		await emit('agent_start')
		publish('start', 'stale')
		await emit('agent_end', { willContinue: true })
		if (boundary === 'switch') await reset()
		else await emit(boundary)
		if (boundary === 'session_shutdown') publish('start', 'detached')
		await prepare(boundary)
		await emit('agent_start')
		assert.equal(telemetry.scope('session')?.ids.parentRunId, undefined)
		await emit('agent_end')
	}
	assert.equal(events.length, 4)
})

void test('Pi ignores OMP broadcasts and waits for agent_settled', async () => {
	const { prepare, emit, events, publish } = fixture('pi')
	await prepare()
	publish('start', 'other')
	await emit('agent_start')
	await emit('agent_end')
	assert.equal(events.length, 0)
	await emit('agent_settled')
	assert.equal(events.length, 1)
	assert.match(events[0]?.ids.runId ?? '', /^jev\./)
	assert.equal(events[0]?.ids.parentRunId, undefined)
})
