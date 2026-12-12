import assert from 'node:assert/strict'
import test from 'node:test'
import type { ExtensionContext, ToolResultEvent } from '@earendil-works/pi-coding-agent'

import { testHarness } from './hooks.fixture.ts'
import { observer } from './telemetry.fixture.ts'
import { onToolCall, onToolResult } from './tools.ts'

function poll(accept = true) {
	const requests: string[] = []
	const h = testHarness(
		requests,
		{
			stuck: { type: 'noul', noul: 0.92 },
			wrong_approach: { type: 'noul', noul: 0.2 }
		},
		[]
	)
	h.config.loop = true
	h.config.trim = false
	h.task = 'private goal'
	const { telemetry, events } = observer(accept)
	h.telemetry = telemetry
	telemetry.configure(h.config, 'omp')
	// SAFETY: these hooks use the session ID and headless flag, not the host UI.
	const ctx = { sessionManager: { getSessionId: () => 'trial' }, hasUI: false } as ExtensionContext
	const toolName = 'private-tool'
	const input = { query: 'private query' }
	const call = (id: string) =>
		onToolCall(h, { type: 'tool_call', toolName, input, toolCallId: id }, ctx)
	const result = (id: string, text: string, isError = false) => {
		const content: ToolResultEvent['content'] = [{ type: 'text', text }]
		return onToolResult(
			h,
			{ type: 'tool_result', toolCallId: id, toolName, input, details: {}, isError, content },
			ctx
		)
	}
	return { call, result, h, requests, events }
}

void test('overlapping polls compare results by invocation ID, not arrival order', async () => {
	const { call, result, requests, events } = poll()
	await call('1')
	await call('2')
	await result('2', 'private 80%')
	assert.equal(await call('3'), undefined)
	await result('3', 'private 90%')
	await result('1', 'private 90%')
	assert.equal(await call('4'), undefined)
	assert.deepEqual(requests, [])
	assert.deepEqual(
		events.map((event) => event.data),
		[
			{ repeat_count: 3, judged: false, blocked: false },
			{ repeat_count: 4, progress: true, judged: false, blocked: false }
		]
	)
	await result('4', 'private 90%')
	assert.equal((await call('5'))?.block, true)
	assert.equal(requests.length, 1)
	assert.equal(events[2]?.name, 'experimental.jev.loop')
	assert.deepEqual(events[2]?.data, {
		repeat_count: 5,
		progress: false,
		judged: true,
		stuck: true,
		blocked: true
	})
	assert.doesNotMatch(JSON.stringify(events), /private|90%|digest/)
})

void test('log mode records a verdict without blocking; no extra judgment on the same turn', async () => {
	const { h, call, result, events, requests } = poll()
	h.config.mode = 'log'
	await call('a')
	await result('a', 'queued')
	await call('b')
	await result('b', 'queued')
	assert.equal(await call('c'), undefined)
	await result('c', 'queued')
	assert.equal(await call('d'), undefined)
	assert.deepEqual(requests, ['tool_call'])
	assert.deepEqual(
		events.map((event) => event.data),
		[{ repeat_count: 3, progress: false, judged: true, stuck: true, blocked: false }]
	)
})

void test('a recovered request is progress even if text is unchanged; the independent guard still runs', async () => {
	const { h, call, result, events } = poll()
	await call('a')
	await result('a', 'retry', true)
	await call('b')
	await result('b', 'retry')
	h.config.guard = true
	h.jev = (_what, _state, questions) => {
		assert.equal(questions.stuck, undefined)
		return Promise.resolve({
			answers: { secrets: { type: 'noul', noul: 1 } },
			inputTokens: 2,
			ms: 1
		})
	}
	assert.match((await call('c'))?.reason ?? '', /No one is here/)
	assert.equal(h.stats.guardBlocked, 1)
	assert.deepEqual(events[0]?.data, {
		repeat_count: 3,
		progress: true,
		judged: false,
		blocked: false
	})
})

void test('a rejected event never overrides the loop verdict or an unavailable judge', async () => {
	for (const offline of [true, false]) {
		const { h, call, result, events } = poll(false)
		if (offline) h.jev = () => Promise.resolve(null)
		await call('a')
		await result('a', 'queued')
		await call('b')
		await result('b', 'queued')
		assert.equal((await call('c'))?.block, offline ? undefined : true)
		assert.equal(events.length, 0)
	}
})
