import assert from 'node:assert/strict'
import test from 'node:test'

import { testHarness, testHost } from './hooks.fixture.ts'
import { operationTimeout, registerLoopGuard, repeatingTail } from './loop-guard.ts'

void test('reasoning repetitions span chunks but cannot span messages or interrupt log-only work', () => {
	const h = testHarness([], {}, [])
	const { api, handlers } = testHost()
	h.config.loopGuard = 'block'
	h.config.mode = 'log'
	registerLoopGuard(api, h)
	let stops = 0
	const ctx = { sessionManager: { getSessionId: () => 's' }, abort: () => stops++ }
	const emit = (n: number) =>
		handlers.get('message_update')!(
			{ assistantMessageEvent: { type: 'thinking_delta', delta: 'abcde'.repeat(n) } },
			ctx
		)
	emit(1000)
	assert.equal(stops, 0)
	h.config.mode = 'on'
	handlers.get('message_start')!({}, ctx)
	emit(450)
	handlers.get('message_start')!({}, ctx)
	emit(450)
	assert.equal(stops, 0)
	emit(450)
	emit(900)
	assert.equal(stops, 1)
	assert.equal(repeatingTail('a'.repeat(3950) + 'b'.repeat(50)), false)
})
void test('invalid operation overrides preserve each original deadline', () => {
	const h = testHarness([], {}, [])
	h.config.operationTimeoutMs = { tool_selection: 500, budget_advisor: -1 }
	assert.equal(operationTimeout(h.config, 'tool_selection'), 500)
	assert.equal(operationTimeout(h.config, 'budget_advisor', 15000), 15000)
	assert.equal(operationTimeout(h.config, 'other'), h.config.timeoutMs)
})
