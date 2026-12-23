import assert from 'node:assert/strict'
import test from 'node:test'

import { command, prefix, restore } from './budget-commands.ts'
import type { Preferences, Target } from './budget-types.ts'

const current: Target = { model: 'sol', effort: 'medium' }

const initial: Preferences = { mode: 'off', policy: 'balanced', lock: {} }

void test('policy changes preserve the selected mode and manual constraints', () => {
	const economical = command(initial, 'economy', current)
	assert.deepEqual(economical, { ...initial, policy: 'economy' })
	const shadow = command(economical, 'shadow', current)
	assert.deepEqual(command(shadow, 'quality', current), {
		...economical,
		mode: 'shadow',
		policy: 'quality'
	})
	const locked = command(shadow, 'lock high', current)
	assert.deepEqual(command(locked, 'balanced', current), { ...locked, policy: 'balanced' })
})

void test('advisor consent is bound to the session that enabled it', () => {
	const optedIn = command(initial, 'advisor', current, 'parent')
	assert.equal(restore(optedIn, 'parent')?.mode, 'advisor')
	assert.equal(restore(optedIn, 'child')?.mode, 'off')
	const locked = command(optedIn, 'lock medium', current)
	assert.equal(locked.resume, 'advisor')
	const forked = restore(locked, 'child')
	assert.equal(forked?.mode, 'off')
	assert.equal(forked?.resume, undefined)
	assert.equal(restore(locked, 'parent')?.mode, 'advisor')
})

void test('replacing a lock releases the other axis and remembers the original mode', () => {
	for (const mode of ['off', 'shadow', 'auto', 'advisor'] as const) {
		const start = { ...initial, mode, ...(mode === 'advisor' && { advisorSessionId: 'test' }) }
		const model = command(start, 'lock sol', current)
		assert.equal(model.mode, mode === 'advisor' ? 'advisor' : 'auto')
		assert.deepEqual(model.lock, { model: 'sol' })
		const effort = command(model, 'lock high', current)
		assert.deepEqual(effort.lock, { effort: 'high' })
		const full = command(effort, 'lock sol medium', current)
		assert.deepEqual(full.lock, current)
		assert.deepEqual(full, command(start, ' sol\tmedium ', current))
		const saved = restore(JSON.parse(JSON.stringify(full)), mode === 'advisor' ? 'test' : undefined)
		assert.deepEqual(saved, full)
		assert.deepEqual(command(full, 'unlock', current), start)
	}
})

void test('explicit mode changes suspend locks and remove stale overrides', () => {
	const locked = command(initial, 'astra max', current)
	const pending = command(locked, 'once luna low', current)
	for (const mode of ['off', 'shadow'] as const) {
		const suspended = command(pending, mode, current)
		assert.deepEqual(suspended, { ...initial, mode, lock: locked.lock })
		assert.deepEqual(command(suspended, 'unlock', current), { ...initial, mode })
		const active = command(suspended, 'auto', current)
		assert.deepEqual(active, { ...initial, mode: 'auto', lock: locked.lock })
		assert.deepEqual(command(active, 'unlock', current), { ...initial, mode: 'auto' })
	}
})

void test('once overrides can be replaced and cancelled without changing the lock', () => {
	const locked = command(initial, 'lock terra', current)
	const pending = command(locked, 'once astra xhigh', current)
	assert.deepEqual(pending.once, { model: 'astra', effort: 'xhigh' })
	assert.deepEqual(command(pending, 'once luna', current).once, { model: 'luna' })
	assert.deepEqual(command(pending, 'once max', current).once, { effort: 'max' })
	assert.deepEqual(command(pending, 'cancel', current), locked)
	assert.equal(locked.once, undefined)
	assert.deepEqual(pending.lock, { model: 'terra' })
})

void test('relative adjustments use current effort and stop at low and max', () => {
	const pending = command(initial, 'once astra xhigh', current)
	assert.deepEqual(command(pending, 'up', current), { ...initial, once: { effort: 'high' } })
	assert.deepEqual(command(pending, 'down', current), { ...initial, once: { effort: 'low' } })
	assert.deepEqual(command(initial, 'up', { ...current, effort: 'max' }).once, { effort: 'max' })
	assert.deepEqual(command(initial, 'down', { ...current, effort: 'low' }).once, { effort: 'low' })
})

void test('malformed commands never select a partial match', () => {
	for (const args of [
		'',
		'  ',
		'/budget sol medium',
		'auto quality',
		'shadow x',
		'off now',
		'economy low',
		'lock',
		'once',
		'lock sol bad',
		'once high sol',
		'lock sol medium extra',
		'sol',
		'high',
		'sol high extra',
		'astra sol',
		'constructor max',
		'lock __proto__',
		'once toString',
		'lock group/6.3-astra',
		'up twice',
		'down 2',
		'cancel lock',
		'unlock sol'
	])
		assert.throws(() => command(initial, args, current), /budget/, args)
})

void test('only an exact leading alias followed by whitespace and a message is consumed', () => {
	assert.deepEqual(prefix('@astra  复核\n  保留格式  '), {
		target: { model: 'astra' },
		text: '复核\n  保留格式  '
	})
	assert.deepEqual(prefix('@sol\ttask'), { target: { model: 'sol' }, text: 'task' })
	assert.deepEqual(prefix('@max\ntask'), { target: { effort: 'max' }, text: 'task' })
	assert.deepEqual(prefix('@xhigh @sol task'), { target: { effort: 'xhigh' }, text: '@sol task' })
	for (const text of [
		'@astra',
		'@sol \n  ',
		' @sol task',
		'x@sol task',
		'text\n@max task',
		'@sol: task',
		'@Sol task',
		'@solar task',
		'@sol.example task',
		'@auto task',
		'@constructor task'
	])
		assert.equal(prefix(text), undefined, text)
})

void test('restoring preferences validates all saved choices and discards unrelated fields', () => {
	const pending = command(command(initial, 'lock medium', current), 'once astra', current)
	assert.deepEqual(restore({ ...pending, unrelated: true }), pending)
	assert.deepEqual(restore(initial), initial)
	for (const value of [
		null,
		[],
		{},
		{ mode: 'auto', policy: 'quality' },
		{ ...initial, policy: 'cheap' },
		{ ...initial, mode: 'on' },
		{ ...initial, lock: [] },
		{ ...initial, lock: null },
		{ ...initial, lock: { model: 'constructor' } },
		{ ...initial, lock: { effort: 'maxx' } },
		{ ...initial, lock: { level: 'low' } },
		{ ...initial, once: {} },
		{ ...initial, once: null },
		{ ...initial, once: { model: 'sol', effort: 1 } },
		{ ...pending, resume: 'manual' },
		{ ...initial, resume: 'auto' },
		{ ...pending, mode: 'off' },
		{ ...initial, mode: 'advisor', advisorSessionId: 7 }
	])
		assert.equal(restore(value), undefined)
})
