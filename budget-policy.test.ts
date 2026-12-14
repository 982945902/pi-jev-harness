import assert from 'node:assert/strict'
import test from 'node:test'

import { chooseBudget, isContinuation } from './budget-policy.ts'
import { levels, type Family, type Preferences, type Signals, type Target } from './budget-types.ts'

const current: Target = { model: 'astra', effort: 'xhigh' }

const prefs: Preferences = { mode: 'auto', policy: 'balanced', lock: {} }

const signals: Signals = {
	recommended: { model: 'sol', effort: 'medium' },
	gain: 0.1,
	risk: 0.1,
	continuation: 0,
	context: 0,
	rounds: 'one'
}

const models: Family[] = ['astra', 'luna', 'sol', 'terra']

const available = models.flatMap((model) => levels.map((effort) => ({ model, effort })))

const uncached = { input: 1000, cached: 0 }

const cold = { input: 0, cached: 0, cold: true }

const warm = { input: 1000, cached: 260000 }

void test('policy does not override a directly selected family or cap a valid max', () => {
	for (const policy of ['economy', 'balanced', 'quality'] as const) {
		for (const recommended of available) {
			const from = { model: recommended.model, effort: 'medium' } as const
			assert.deepEqual(
				chooseBudget(from, { ...prefs, policy }, { ...signals, recommended }, available, cold)
					.target,
				recommended
			)
		}
	}
})

void test('only a known empty session can set family and effort together', () => {
	const gate = { confirmations: 0, cooldown: 3 }
	assert.deepEqual(
		chooseBudget(current, prefs, signals, available, cold, gate).target,
		signals.recommended
	)
	for (const usage of [
		{ input: 0, cached: 0 },
		{ ...uncached, cold: false }
	]) {
		assert.deepEqual(chooseBudget(current, prefs, signals, available, usage, gate), {
			target: { model: 'astra', effort: 'medium' },
			reason: 'effort-first'
		})
	}
	const weak = { model: 'luna', effort: 'low' } as const
	assert.deepEqual(
		chooseBudget(weak, prefs, signals, available, cold, gate).target,
		signals.recommended
	)
})

void test('off abstains and shadow computes the same suggestion as auto', () => {
	const choose = (mode: Preferences['mode']) =>
		chooseBudget(current, { ...prefs, mode }, signals, available, cold)
	assert.deepEqual(choose('off').target, current)
	assert.deepEqual(choose('shadow'), choose('auto'))
})

void test('an explicit override takes precedence per axis without mutating the lock', () => {
	const locked: Preferences = { ...prefs, lock: { model: 'sol', effort: 'max' } }
	const followup = { ...signals, continuation: 1, risk: 1 }
	const choose = (p: Preferences) => chooseBudget(current, p, followup, available, warm)
	assert.deepEqual(choose({ ...locked, once: { model: 'terra' } }), {
		target: { model: 'terra', effort: 'max' },
		reason: 'once'
	})
	assert.deepEqual(choose({ ...locked, once: { effort: 'low' } }).target, {
		model: 'sol',
		effort: 'low'
	})
	assert.deepEqual(choose(locked), { target: { model: 'sol', effort: 'max' }, reason: 'lock' })
	assert.deepEqual(choose({ ...prefs, lock: { effort: 'medium' } }).target, {
		model: 'astra',
		effort: 'medium'
	})
})

void test('missing groups or unsupported efforts cannot be applied', () => {
	assert.equal(chooseBudget(current, prefs, signals, [], cold).reason, 'unavailable')
	assert.equal(
		chooseBudget(current, { ...prefs, lock: { model: 'terra' } }, signals, [current], cold).reason,
		'unavailable'
	)
})

void test('continuation inherits both axes, risk blocks downgrades and raises weak choices', () => {
	const easy = { ...signals, recommended: { model: 'luna', effort: 'low' } } as const
	for (const extra of [{ continuation: 0.95 }, { context: 0.9 }, { risk: 0.9 }]) {
		assert.deepEqual(
			chooseBudget(current, prefs, { ...easy, ...extra }, available, cold).target,
			current
		)
	}
	const weak: Target = { model: 'luna', effort: 'low' }
	assert.deepEqual(
		chooseBudget(weak, { ...prefs, policy: 'economy' }, { ...easy, risk: 1 }, available, warm)
			.target,
		{
			model: 'luna',
			effort: 'high'
		}
	)
})

void test('a warm prefix is worth retaining until enough rounds amortize a cold start', () => {
	const choose = (task: Partial<Signals>, usage = warm) =>
		chooseBudget(
			{ model: 'astra', effort: 'low' },
			prefs,
			{ ...signals, recommended: { model: 'sol', effort: 'low' }, ...task },
			available,
			usage
		)
	assert.deepEqual(choose({}), {
		target: { model: 'astra', effort: 'low' },
		reason: 'cache',
		savings: (112000 - 522000) / 112000
	})
	assert.equal(choose({ rounds: 'few' }).target.model, 'astra')
	assert.equal(choose({ rounds: 'several' }).target.model, 'sol')
	assert.equal(choose({ rounds: 'many' }).target.model, 'sol')
	assert.equal(choose({}, { input: 200000, cached: 1000 }).target.model, 'sol')
	const sol: Target = { model: 'sol', effort: 'low' }
	const economy: Preferences = { ...prefs, policy: 'economy' }
	const easy = { ...signals, recommended: { model: 'luna', effort: 'low' } } as const
	assert.equal(chooseBudget(sol, economy, easy, available, warm).target.model, 'sol')
	const longer = { ...easy, rounds: 'few' } as const
	assert.equal(chooseBudget(sol, economy, longer, available, warm).target.model, 'luna')
	assert.equal(
		chooseBudget(sol, economy, { ...longer, context: 0.6 }, available, warm).target.model,
		'sol'
	)
	assert.equal(
		chooseBudget({ ...sol, model: 'terra' }, economy, easy, available, warm).target.model,
		'terra'
	)
	assert.equal(
		chooseBudget(current, { ...prefs, lock: { model: 'sol' } }, signals, available, warm).target
			.model,
		'sol'
	)
})

const floor = { model: 'astra', effort: 'low' } as const

const cheaper = { ...signals, recommended: { model: 'sol', effort: 'low' } } as const

void test('warm savings require two confirmations and no cooldown, even after a cache miss', () => {
	const choose = (confirmations: number, cooldown: number) =>
		chooseBudget(floor, prefs, cheaper, available, uncached, { confirmations, cooldown })
	assert.deepEqual(choose(1, 0), { target: floor, reason: 'confirm', savings: 0.75 })
	assert.deepEqual(choose(2, 1), { target: floor, reason: 'cooldown', savings: 0.75 })
	assert.deepEqual(choose(2, 0), {
		target: cheaper.recommended,
		reason: 'balanced',
		savings: 0.75
	})
})

void test('each policy requires its minimum savings after one prefix rebuild, even without a gate', () => {
	for (const [policy, input, cached, savings] of [
		['economy', 83, 240, 0.15],
		['balanced', 43, 90, 0.3],
		['quality', 9, 10, 0.5]
	] as const) {
		const choose = (prefix: number) =>
			chooseBudget(floor, { ...prefs, policy }, cheaper, available, { input, cached: prefix })
		assert.deepEqual(choose(cached), { target: cheaper.recommended, reason: policy, savings })
		assert.equal(choose(cached + 1).reason, 'cache')
		assert.deepEqual(choose(cached + 1).target, floor)
	}
	const quality = { ...prefs, policy: 'quality' } as const
	const luna = { model: 'luna', effort: 'low' } as const
	const exact = chooseBudget(
		cheaper.recommended,
		quality,
		{ ...signals, recommended: luna },
		available,
		{
			input: 1,
			cached: 18
		}
	)
	assert.deepEqual(exact, { target: luna, reason: 'quality', savings: 0.5 })
})

void test('output is projected per round and long pricing starts above 272000 input tokens', () => {
	const choose = (cached: number, output: number) =>
		chooseBudget(floor, prefs, cheaper, available, { input: 72000, cached, output })
	assert.equal(choose(200000, 0).reason, 'cache')
	assert.deepEqual(choose(200000, 5000), {
		target: cheaper.recommended,
		reason: 'balanced',
		savings: (856000 - 594000) / 856000
	})
	const long = choose(200001, 5000)
	assert.equal(long.reason, 'cache')
	assert.ok(Math.abs(long.savings! - (1612000.8 - 1163004) / 1612000.8) < 1e-12)
	const few = chooseBudget(floor, prefs, { ...cheaper, rounds: 'few' }, available, {
		...warm,
		output: 5000
	})
	assert.equal(few.savings, (936000 - 728000) / 936000)
})

void test('risk, continuation and explicit choices take precedence over savings', () => {
	const gate = { confirmations: 0, cooldown: 2 }
	const urgent = { ...cheaper, risk: 1 }
	const weak = { model: 'terra', effort: 'max' } as const
	assert.deepEqual(chooseBudget(weak, prefs, urgent, available, warm, gate).target, {
		model: 'sol',
		effort: 'max'
	})
	assert.deepEqual(chooseBudget(current, prefs, urgent, available, cold, gate).target, current)
	assert.deepEqual(
		chooseBudget(floor, prefs, { ...cheaper, continuation: 1 }, available, uncached, gate).target,
		floor
	)
	assert.deepEqual(
		chooseBudget(floor, { ...prefs, lock: { model: 'sol' } }, cheaper, available, warm, gate),
		{ target: cheaper.recommended, reason: 'lock' }
	)
})

void test('change effort first and switch only on a subsequent independent task at the boundary', () => {
	for (const policy of ['economy', 'balanced', 'quality'] as const) {
		const p = { ...prefs, policy }
		const simple = { ...signals, recommended: { model: 'luna', effort: 'low' } } as const
		const down = chooseBudget(current, p, simple, available, uncached)
		assert.deepEqual(down.target, { model: 'astra', effort: 'low' })
		assert.notEqual(chooseBudget(down.target, p, simple, available, uncached).target.model, 'astra')
		const hard = { ...signals, recommended: { model: 'astra', effort: 'max' }, gain: 1 } as const
		const up = chooseBudget({ model: 'luna', effort: 'medium' }, p, hard, available, uncached)
		assert.deepEqual(up.target, { model: 'luna', effort: 'max' })
		assert.notEqual(chooseBudget(up.target, p, hard, available, uncached).target.model, 'luna')
	}
})

void test('a warm automatic model change never also changes effort, even at a boundary', () => {
	for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
		for (const recommended of available) {
			for (const model of models) {
				for (const policy of ['economy', 'balanced', 'quality'] as const) {
					const d = chooseBudget(
						{ model, effort },
						{ ...prefs, policy },
						{ ...signals, recommended },
						available,
						uncached
					)
					if (d.target.model !== model) assert.equal(d.target.effort, effort)
				}
			}
		}
	}
})

void test('only standalone short confirmations and continuation requests inherit the task', () => {
	for (const prompt of [
		' 继续！',
		'同意，推进吧',
		'好的，继续。',
		'继续、同意，推进吧',
		'OK, go ahead!',
		'keep going'
	]) {
		assert.equal(isContinuation(prompt), true, prompt)
	}
	for (const prompt of [
		'',
		'。',
		'继续删除生产数据库',
		'同意，先检查新需求',
		'continue with the migration',
		'go ahead?'
	]) {
		assert.equal(isContinuation(prompt), false, prompt)
	}
})
