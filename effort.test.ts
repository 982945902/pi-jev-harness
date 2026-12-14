import assert from 'node:assert/strict'
import test from 'node:test'

import { planEffort, shortCost } from './bench/effort.ts'

void test('effort-only arms keep Astra and cheap tiers require a sufficiently routine task', () => {
	const direct = planEffort('Inspect tools.ts', 0.8)
	assert.deepEqual(direct.C, { model: 'gpt-6.3-astra', effort: 'low' })
	assert.deepEqual(direct.D, { model: 'gpt-6-luna', effort: 'low' })
	assert.deepEqual(planEffort('找到工具定义', 0.9).D, { model: 'gpt-6.2-sol', effort: 'medium' })
	for (const score of [0.799, NaN, 1.001, 0]) {
		const complex = planEffort('Inspect tools.ts', score)
		assert.deepEqual(complex.C, complex.A)
		assert.deepEqual(complex.D, complex.A)
		assert.deepEqual(complex.E, { model: 'gpt-6.2-sol', effort: 'medium' })
		assert.equal(complex.B.effort, 'low')
	}
})

void test('cache reads are charged once, and short-task comparisons reject out-of-range usage', () => {
	assert.equal(shortCost('gpt-6.3-astra', 2000, 178000, 500), 0.1072)
	assert.equal(shortCost('gpt-6.2-sol', 180000, 0, 500), 0.365)
	assert.equal(shortCost('gpt-6-luna', 180000, 0, 500), 0.01825)
	assert.throws(() => shortCost('gpt-6.3-astra', 1, 272000, 0))
	assert.throws(() => shortCost('other', 1, 10, 0))
})
