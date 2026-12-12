import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import test from 'node:test'

import { DEFAULTS } from './config.ts'
import { loadedVersion } from './doctor.ts'
import { Evaluation } from './evaluation.ts'
import { testHarness } from './hooks.fixture.ts'
import { observer } from './telemetry.fixture.ts'
import { recordCall } from './telemetry.ts'

void test('one client per effective configuration; keys and URLs do not affect the fingerprint', async () => {
	const { telemetry, clients } = observer()
	telemetry.configure(DEFAULTS, 'omp')
	telemetry.configure(
		{ ...DEFAULTS, apiKey: 'private', baseUrl: 'https://private.invalid', model: 'private' },
		'omp'
	)
	assert.equal(clients.length, 1)
	assert.equal(clients[0]?.version, loadedVersion)
	assert.equal(clients[0]?.component, 'jev.native')
	assert.match(clients[0]?.configHash ?? '', /^[a-f0-9]{64}$/)
	telemetry.configure(DEFAULTS, 'omp', true)
	assert.equal(clients[0]?.closed, true)
	assert.notEqual(clients[0]?.configHash, clients[1]?.configHash)
	telemetry.configure({ ...DEFAULTS, mode: 'off' }, 'omp')
	assert.equal(telemetry.scope('test'), undefined)
	assert.equal(clients[1]?.closed, true)
	telemetry.configure(DEFAULTS, 'omp')
	await telemetry.close()
	telemetry.configure(DEFAULTS, 'omp')
	assert.equal(clients[2]?.closed, true)
	assert.equal(clients[3]?.closed, false)
	assert.equal(clients[0]?.configHash, clients[3]?.configHash)
	await telemetry.close()
})

void test('errors, answers and unknown fields never enter the call event; zeros and false survive', async () => {
	const { telemetry, events } = observer()
	telemetry.configure(DEFAULTS, 'omp')
	const scope = telemetry.scope('folder/private')
	recordCall(scope, 'route', 0, false, {
		strategy: 'compact',
		availableTools: 0,
		questions: 1,
		error: 'private',
		input: 'private',
		answers: { name: 'private' },
		sessionId: 'private'
	})
	recordCall(scope, 'private', 2, true, {})
	recordCall(scope, 'constructor', 2, true, {})
	recordCall(
		telemetry.scope(''),
		'delegate',
		7,
		true,
		{
			strategy: 'private',
			tracked: false,
			assistantMessages: 2,
			tools: ['private']
		},
		0
	)
	assert.deepEqual(events, [
		{
			name: 'jev.call',
			ids: { sessionId: `sha256.${hash('sha256', 'folder/private')}` },
			data: {
				operation: 'route',
				ok: false,
				duration_ms: 0,
				strategy: 'compact',
				available_tools: 0,
				questions: 1
			}
		},
		{
			name: 'jev.call',
			ids: {},
			data: {
				operation: 'delegate',
				ok: true,
				tracked: false,
				tokens: 0,
				assistant_messages: 2,
				duration_ms: 7
			}
		}
	])
	await telemetry.close()
})

void test('late calls retain their original run, unrelated sessions do not acquire it', async () => {
	const h = testHarness([], {}, [])
	const { telemetry, events } = observer()
	h.telemetry = telemetry
	telemetry.configure(h.config, 'pi')
	const evaluation = new Evaluation(h)
	const task = evaluation.begin('/private', 'full', [], 'private')
	telemetry.start(task, 'first')
	const late = telemetry.scope('first')
	evaluation.accept(task)
	assert.equal(telemetry.scope('other')?.ids.runId, undefined)
	task.kind = 'private'
	task.stop = 'private'
	task.trial.outcomes = { route: 'miss', prefetch: 'hit', delegate: 'skip' }
	evaluation.finish()
	assert.equal(telemetry.scope('first')?.ids.runId, undefined)
	evaluation.rate('fail')
	const next = evaluation.begin('/private', 'full', [], 'private')
	telemetry.start(next, 'first')
	recordCall(late, 'prefetch', 15, true, { candidates: 3, searchMs: 9, stateBytes: 7 }, 51)
	assert.equal(telemetry.scope('first')?.ids.runId, `jev.${next.id}`)
	assert.deepEqual(
		events.map((event) => event.name),
		['jev.task', 'jev.rating', 'jev.call']
	)
	for (const event of events)
		assert.deepEqual(event.ids, { runId: `jev.${task.id}`, sessionId: 'first' })
	assert.partialDeepStrictEqual(events[0]?.data, {
		kind: 'unknown',
		stop: 'unknown',
		route_outcome: 'miss',
		prefetch_outcome: 'hit',
		delegate_outcome: 'skip'
	})
	assert.doesNotMatch(JSON.stringify(events), /private|scope|answers/)
	evaluation.reset()
	assert.equal(telemetry.scope('first')?.ids.runId, undefined)
	await telemetry.close()
})
