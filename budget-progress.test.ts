import assert from 'node:assert/strict'
import test from 'node:test'

import { ProgressTracker } from './budget-progress.ts'

const meter = { input: 100, cached: 900, output: 2, cold: false }

function step(t: ProgressTracker, id: string, toolName: string, interval = 0, isError = false) {
	t.begin([id], meter)
	return t.complete({ toolCallId: id, toolName, isError }, interval)
}

void test('discrete intervals count only completed main tool rounds, then reset', () => {
	for (const interval of [1, 2, 3, 5, 8, 13, 21, 34]) {
		const t = new ProgressTracker()
		for (let i = 1; i < interval; i++) assert.equal(step(t, String(i), 'bash', interval), undefined)
		const p = step(t, 'last', 'bash', interval)
		assert.equal(p?.since, interval)
		assert.equal(p?.trigger, 'interval')
		assert.equal(t.progress.since, 0)
		assert.equal(step(t, 'last', 'bash', 1), undefined)
		assert.equal(step(t, 'after', 'unknown-tool-private', 1)?.completed, interval + 1)
		assert.equal(p?.actions.at(-1), 'run')
	}
})

void test('task phase and human intervention wake only at a completed step', () => {
	const t = new ProgressTracker()
	assert.equal(step(t, 'a', 'find'), undefined)
	assert.equal(step(t, 'b', 'edit')?.trigger, 'implementation')
	assert.equal(step(t, 'c', 'edit'), undefined)
	for (const trigger of ['steering', 'compact'] as const) {
		t.interrupt(trigger)
		assert.equal(step(t, trigger, 'read')?.trigger, trigger)
	}
	for (let n = 0; n < 7; n++) assert.equal(step(t, String(n), 'read'), undefined)
	assert.equal(step(t, 'z', 'read')?.trigger, 'mechanical')
})

void test('nested results cannot close an incomplete round or duplicate a review', () => {
	const t = new ProgressTracker()
	t.begin(['a', 'b'], meter)
	for (const id of ['nested', 'b', 'b'])
		assert.equal(t.complete({ toolCallId: id, toolName: 'read', isError: true }, 1), undefined)
	const p = t.complete({ toolCallId: 'a', toolName: 'edit', isError: false }, 1)
	assert.equal(p?.calls, 2)
	assert.equal(p?.errors, 1)
	assert.equal(p?.completed, 1)
	assert.equal(t.complete({ toolCallId: 'a', toolName: 'edit', isError: false }, 1), undefined)
})
