import assert from 'node:assert/strict'
import test from 'node:test'

import { comparisonReport } from './bench/comparison.ts'
import type { Run } from './bench/lib.ts'

function sample(arm: Run['arm'], rounds: number, changes: Partial<Run> = {}): Run {
	return {
		id: 'lookup',
		kind: 'named',
		arm,
		run: 1,
		wallMs: 120,
		modelCalls: rounds + 1,
		decisionRounds: rounds,
		inputTokens: 200,
		outputTokens: 20,
		cacheRead: 10,
		cacheWrite: 0,
		modelCost: 0.002,
		toolCalls: rounds,
		toolNames: Array<string>(rounds).fill('read'),
		searchAttempts: Number(arm !== 'plain'),
		searchUses: Number(arm !== 'plain'),
		searchFallbacks: 0,
		jevCalls: Number(arm === 'judged'),
		jevErrors: 0,
		jevTokens: arm === 'judged' ? 1000 : 0,
		jevMs: arm === 'judged' ? 50 : 0,
		pass: true,
		jsonValid: true,
		finalAnswer: '{"value":1}',
		factScores: [1],
		...changes
	}
}

void test('sums rounds across repetitions, counting parallel calls once and separating A→B', () => {
	const report = comparisonReport([
		sample('plain', 4),
		sample('local', 2),
		sample('judged', 6, { run: 2 }),
		sample('plain', 12, { run: 2 }),
		sample('local', 8, { run: 2 }),
		sample('judged', 1, { toolCalls: 3, toolNames: ['read', 'read', 'read'] })
	])
	assert.ok(report.includes('A→B | 2 | 0.0 pp | 0 | 0 | 2 | 16 → 10 | 37.5%'))
	assert.ok(report.includes('B→C primary | 2 | 0.0 pp | 0 | 0 | 2 | 10 → 7 | 30.0%'))
	assert.ok(report.includes('lookup | 2 | pass / 12 | pass / 8 | pass / 6 | -2'))
	assert.ok(report.includes('met on this sample'))
})

void test('reports zero baseline as unavailable even when C used search', () => {
	const report = comparisonReport([sample('plain', 3), sample('local', 0), sample('judged', 1)])
	assert.ok(report.includes('0 → 1 | unavailable'))
	assert.ok(report.includes('insufficient data (zero B rounds)'))
})

void test('never pairs different IDs or repeats, and retains incomplete assignments', () => {
	const report = comparisonReport([
		sample('plain', 5),
		sample('local', 4),
		sample('judged', 1),
		sample('local', 50, { run: 2 }),
		sample('judged', 1, { run: 3 }),
		sample('judged', 1, { id: 'other', run: 2 })
	])
	assert.ok(report.includes('B→C primary | 1 | 0.0 pp | 0 | 0 | 1 | 4 → 1 | 75.0%'))
	assert.ok(report.includes('lookup | 2 | missing | pass / 50 | missing'))
	assert.ok(report.includes('other | 2 | missing | missing | pass / 1'))
	assert.ok(report.includes('insufficient data'))
})

void test('invalid, absent and failed answers cannot produce savings or count as passes', () => {
	const failures = [
		{ finalAnswer: 'bad', jsonValid: false },
		{ finalAnswer: '' },
		{ timedOut: true },
		{ exitCode: 1 },
		{ factScores: [] }
	]
	const report = comparisonReport(
		failures.flatMap((changes, index) => [
			sample('plain', 6, { run: index + 1 }),
			sample('local', 4, { run: index + 1 }),
			sample('judged', 0, { run: index + 1, ...changes })
		])
	)
	assert.ok(report.includes('C judged | 5 | 0 (0.0%) | 0 | 0 | 1 | 1 | 2 | 1 |'))
	assert.ok(report.includes('B→C primary | 5 | -100.0 pp | 5 | 0 | 0 | 0 → 0 | unavailable'))
	assert.ok(report.includes('insufficient data'))
})

void test('a matching improvement cannot hide a regression, and both-correct rounds stand alone', () => {
	const miss = { pass: false, finalAnswer: '{"value":0}', factScores: [0] }
	const report = comparisonReport([
		sample('plain', 6),
		sample('local', 6),
		sample('judged', 1, miss),
		sample('plain', 7, { run: 2 }),
		sample('local', 7, { run: 2, ...miss }),
		sample('judged', 1, { run: 2 }),
		sample('plain', 4, { run: 3 }),
		sample('local', 4, { run: 3 }),
		sample('judged', 4, { run: 3 })
	])
	assert.ok(report.includes('B→C primary | 3 | 0.0 pp | 1 | 1 | 3 | 17 → 6 | 64.7%'))
	assert.ok(report.includes('B→C both correct | 1 | 0.0 pp | 0 | 0 | 1 | 4 → 4 | 0.0%'))
	assert.ok(report.includes('lookup | 1 | pass / 6 | pass / 6 | miss / 1 | -5 | regression'))
	assert.ok(report.includes('lookup | 2 | pass / 7 | miss / 7 | pass / 1 | -6 | improvement'))
	assert.ok(report.includes('not met (B pass → C failure)'))
})

void test('fallback remains in C with costs but an attempt alone cannot earn credit', () => {
	const report = comparisonReport([
		sample('plain', 6),
		sample('local', 5),
		sample('judged', 2, { searchUses: 0, searchFallbacks: 1 })
	])
	assert.ok(report.includes('5 → 2 | 60.0%'))
	assert.ok(report.includes('2 | 2 | 3 | 1 | 0 | 1 |'))
	assert.ok(
		report.includes('C judged | 120 | 200 | 20 | 10 | 0 | 0.002000 | 1 | 0 | 50 | 1000 | 0.000042')
	)
	assert.ok(report.includes('insufficient data (no C search use)'))
})

void test('partial measurements do not turn into zero rounds or qualify a subset for credit', () => {
	const unmeasured = sample('judged', 2, { run: 2 })
	delete unmeasured.decisionRounds
	const report = comparisonReport([
		sample('plain', 6),
		sample('local', 4),
		sample('judged', 2),
		sample('plain', 7, { run: 2 }),
		sample('local', 6, { run: 2 }),
		unmeasured
	])
	assert.ok(report.includes('B→C primary | 2 | 0.0 pp | 0 | 0 | 1 | 4 → 2 | 50.0%'))
	assert.ok(report.includes('insufficient data'))
})

void test('resampling pairs clusters repeats by case and does not claim certainty for uniform passes', () => {
	const rows = Array.from({ length: 20 }, (_, n) => {
		const key = { id: `q${n % 10}`, run: 1 + Math.floor(n / 10) }
		return [sample('plain', 3, key), sample('local', 2, key), sample('judged', n % 2 ? 1 : 2, key)]
	}).flat()
	const report = comparisonReport(rows)
	assert.match(report, /95%, 10 cases/)
	assert.match(report, /pass Δ uninformative/)
	assert.match(report, /40 → 30 \| 25.0%/)
})

void test('a Jev error blocks credit even when the final answers are correct', () => {
	const report = comparisonReport([
		sample('plain', 5),
		sample('local', 5),
		sample('judged', 2, { jevCalls: 2, jevErrors: 1 })
	])
	assert.ok(report.includes('not met (Jev errors)'))
})
