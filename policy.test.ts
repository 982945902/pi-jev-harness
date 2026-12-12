import assert from 'node:assert/strict'
import test from 'node:test'

import { RoutingPolicy, type Trial } from './policy.ts'

const usage = { ms: 50, input: 10, output: 10, jev: 30, delegate: 0 }

void test('a stage backs off at 25%, retries on the fifth opportunity and recovers on success', () => {
	const policy = new RoutingPolicy()
	const query = (): Trial => ({ scope: 'project', outcomes: {} })
	for (let i = 0; i < 8; i++) {
		assert.equal(policy.allows(query(), 'prefetch'), true)
		policy.observe({ scope: 'project', outcomes: { prefetch: i < 2 ? 'hit' : 'miss' } }, usage)
	}
	for (let i = 0; i < 4; i++) {
		const task = query()
		assert.equal(policy.allows(task, 'prefetch'), false)
		assert.equal(policy.allows(task, 'route'), true)
		assert.equal(policy.allows({ scope: 'elsewhere', outcomes: {} }, 'prefetch'), true)
		policy.observe(task, usage)
	}
	const probe = query()
	assert.equal(policy.allows(probe, 'prefetch'), true)
	probe.outcomes.prefetch = 'hit'
	policy.observe(probe, usage)
	assert.equal(policy.allows(query(), 'prefetch'), true)
})

void test('only comparable automatic legacy delegate attempts seed a cold project', () => {
	const policy = new RoutingPolicy()
	const entry = { trigger: 'route', model: 'chosen', reason: 'budget', ms: 12001 }
	for (const override of [
		{ trigger: 'tool' },
		{ reason: 'cancelled' },
		{ model: 'other' },
		{ tracked: true },
		{ ms: 4000 },
		{ ms: -1 }
	]) {
		policy.seedDelegate({ ...entry, ...override }, 'chosen', 12000)
	}
	for (let i = 0; i < 5; i++) policy.seedDelegate(entry, 'chosen', 12000)
	assert.equal(policy.allows({ scope: 'a', outcomes: {} }, 'delegate'), true)
	policy.seedDelegate(entry, 'chosen', 12000)
	for (let i = 0; i < 4; i++) {
		const task: Trial = { scope: 'a', outcomes: {} }
		assert.equal(policy.allows(task, 'delegate'), false)
		policy.observe(task, usage)
	}
	assert.equal(policy.allows({ scope: 'a', outcomes: {} }, 'delegate'), true)
	assert.equal(policy.allows({ scope: 'b', outcomes: {} }, 'delegate'), false)
	policy.observe({ scope: 'a', outcomes: { delegate: 'miss' } }, usage)
	assert.equal(policy.allows({ scope: 'a', outcomes: {} }, 'delegate'), false)
})

void test('higher latency and token use trigger backoff only with enough ratings and no quality gain', () => {
	for (const scenario of [
		'both',
		'latency',
		'tokens',
		'quality',
		'missing feedback',
		'few controls'
	]) {
		const policy = new RoutingPolicy()
		const task: Trial = { scope: 'project', outcomes: {} }
		for (let i = 0; i < 6; i++)
			policy.observe(
				{ ...task, outcomes: { route: 'hit' } },
				{
					...usage,
					ms: scenario === 'tokens' ? 60 : 100,
					jev: scenario === 'latency' ? 40 : 100,
					...(scenario === 'missing feedback' ? {} : { rating: 'pass' })
				}
			)
		for (let i = 0; i < (scenario === 'few controls' ? 2 : 3); i++) {
			policy.observe(
				{ ...task, outcomes: { route: 'skip' } },
				{ ...usage, rating: scenario === 'quality' ? 'fail' : 'pass' }
			)
		}
		assert.equal(policy.allows(task, 'route'), scenario !== 'both', scenario)
	}
})
