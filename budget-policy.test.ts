import assert from 'node:assert/strict'
import test from 'node:test'

import { chooseBudget, isContinuation } from './budget-policy.ts'
import type { Family, Preferences, Signals, Target } from './budget-types.ts'

const current: Target = { model: 'astra', effort: 'xhigh' }

const prefs: Preferences = { mode: 'auto', policy: 'balanced', lock: {} }

const signals: Signals = {
	level: 'medium',
	gain: 0.1,
	risk: 0.1,
	continuation: 0,
	context: 0,
	rounds: 'one'
}

const available: Family[] = ['astra', 'luna', 'sol', 'terra']

const cold = { input: 1000, cached: 0 }

const warm = { input: 1000, cached: 260000 }

void test('policies increase the budget for harder tasks and stronger expected gains', () => {
	const choose = (policy: Preferences['policy'], task: Partial<Signals>) =>
		chooseBudget(
			{ ...current, effort: 'low' },
			{ ...prefs, policy },
			{ ...signals, ...task },
			available,
			cold
		).target
	assert.equal(choose('economy', { level: 'low' }).model, 'luna')
	assert.deepEqual(choose('economy', {}), { model: 'astra', effort: 'medium' })
	assert.equal(choose('balanced', { level: 'low' }).model, 'terra')
	assert.equal(choose('balanced', { level: 'high', gain: 0.9 }).model, 'astra')
	assert.equal(choose('quality', { level: 'high' }).model, 'astra')
	assert.equal(choose('economy', { level: 'low', gain: 0.9 }).model, 'sol')
	for (const policy of ['economy', 'balanced', 'quality'] as const) {
		assert.equal(choose(policy, { level: 'max' }).effort, policy === 'quality' ? 'max' : 'xhigh')
	}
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

void test('missing groups fall back in capability order, never silently substitute a lock', () => {
	const economy: Preferences = { ...prefs, policy: 'economy' }
	const choose = (models: Family[], p = economy) =>
		chooseBudget({ ...current, effort: 'low' }, p, { ...signals, level: 'low' }, models, cold)
	assert.equal(choose(['astra', 'sol'], prefs).target.model, 'sol')
	assert.equal(choose(['luna', 'terra'], prefs).target.model, 'terra')
	assert.deepEqual(choose([]).target, { ...current, effort: 'low' })
	assert.deepEqual(choose(['astra', 'sol'], { ...prefs, lock: { model: 'terra' } }), {
		target: { ...current, effort: 'low' },
		reason: 'unavailable'
	})
})

void test('continuation inherits both axes, risk blocks downgrades and raises weak choices', () => {
	const easy = { ...signals, level: 'low' } as const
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
			effort: 'xhigh'
		}
	)
})

void test('a warm prefix is worth retaining until enough rounds amortize a cold start', () => {
	const choose = (task: Partial<Signals>, usage = warm) =>
		chooseBudget(
			{ model: 'astra', effort: 'low' },
			prefs,
			{ ...signals, level: 'low', ...task },
			['astra', 'sol'],
			usage
		)
	assert.deepEqual(choose({}), { target: { model: 'astra', effort: 'low' }, reason: 'cache' })
	assert.equal(choose({ rounds: 'few' }).target.model, 'astra')
	assert.equal(choose({ rounds: 'several' }).target.model, 'sol')
	assert.equal(choose({ rounds: 'many' }).target.model, 'sol')
	assert.equal(choose({}, { input: 200000, cached: 1000 }).target.model, 'sol')
	assert.equal(choose({ level: 'low' }).target.model, 'astra')
	const sol: Target = { model: 'sol', effort: 'low' }
	const economy: Preferences = { ...prefs, policy: 'economy' }
	const easy = { ...signals, level: 'low' } as const
	assert.equal(chooseBudget(sol, economy, easy, available, warm).target.model, 'luna')
	assert.equal(
		chooseBudget(sol, economy, { ...easy, context: 0.6 }, available, warm).target.model,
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

void test('change effort first and switch only on a subsequent independent task at the boundary', () => {
	for (const policy of ['economy', 'balanced', 'quality'] as const) {
		const p = { ...prefs, policy }
		const simple = { ...signals, level: 'low' } as const
		const down = chooseBudget(current, p, simple, available, cold)
		assert.deepEqual(down.target, { model: 'astra', effort: 'low' })
		assert.notEqual(chooseBudget(down.target, p, simple, available, cold).target.model, 'astra')
		const hard = { ...signals, level: 'xhigh', gain: 1 } as const
		const up = chooseBudget({ model: 'luna', effort: 'medium' }, p, hard, available, cold)
		assert.deepEqual(up.target, { model: 'luna', effort: policy === 'quality' ? 'max' : 'xhigh' })
		assert.notEqual(chooseBudget(up.target, p, hard, available, cold).target.model, 'luna')
	}
})

void test('an automatic model change never also changes effort, even at a boundary', () => {
	for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
		for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
			for (const model of available) {
				for (const policy of ['economy', 'balanced', 'quality'] as const) {
					const d = chooseBudget(
						{ model, effort },
						{ ...prefs, policy },
						{ ...signals, level },
						available,
						cold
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
