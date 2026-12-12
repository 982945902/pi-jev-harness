import assert from 'node:assert/strict'
import test from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { testHarness } from './hooks.fixture.ts'
import type { Answer, Answers } from './jev.ts'
import { registerVerify, type VerifyDetails } from './verify.ts'

type VerifyTool = {
	parameters: { parse: (input: unknown) => unknown }
	execute: (
		id: string,
		input: unknown,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: object
	) => Promise<{
		content: { text: string }[]
		details: VerifyDetails
	}>
}

function fixture(answers: Answers = {}) {
	const calls: string[] = []
	const logs: unknown[] = []
	const h = testHarness(calls, answers, logs)
	let tool: VerifyTool | undefined
	const api = {
		zod,
		registerTool(definition: unknown) {
			// SAFETY: registerVerify installs one tool. The runner parses every input with its OMP schema.
			tool = definition as VerifyTool
		}
	}
	// SAFETY: registration uses only the two supplied API members.
	registerVerify(api as ExtensionAPI, h)

	async function run(result: unknown, criteria: unknown[], signal?: AbortSignal) {
		assert.ok(tool)
		const input = tool.parameters.parse({ result, criteria })
		const { content, details } = await tool.execute('verify', input, signal, undefined, {})
		return { ...details, text: content[0]?.text ?? '' }
	}

	return { run, h, calls, logs }
}

function verdict(outcome: string, confidence = 0.95): Answer {
	return { type: 'choice', choice: outcome, confidence, probabilities: {} }
}

const semantic = {
	name: 'tone',
	op: 'semantic',
	path: '/review',
	expected: 'The review is positive.'
}

void test('local checks work offline and cite exact values, including escaped pointer keys', async () => {
	const { run, h, calls } = fixture()
	h.config.apiKey = ''
	const evidence = { 'a/b': [{ '~': 0, ok: false }, null], log: 'abc' }
	const numeric = '/a~1b/0/~0'
	const result = await run(evidence, [
		{ name: 'present', op: 'exists', path: '/a~1b/1' },
		{ name: 'null', op: 'eq', path: '/a~1b/1', expected: null },
		{ name: 'false', op: 'eq', path: '/a~1b/0/ok', expected: false },
		{ name: 'inclusive lower', op: 'gte', path: numeric, expected: 0 },
		{ name: 'inclusive upper', op: 'lte', path: numeric, expected: 0 },
		{ name: 'lower', op: 'gt', path: numeric, expected: -1 },
		{ name: 'upper', op: 'lt', path: numeric, expected: 1 },
		{ name: 'substring', op: 'contains', path: '/log', expected: 'bc' },
		{ name: 'member', op: 'contains', path: '/a~1b', expected: { ok: false, '~': 0 } },
		{ name: 'whole', op: 'eq', path: '', expected: evidence }
	])
	assert.equal(result.status, 'pass')
	assert.deepEqual(result.unmet, [])
	assert.deepEqual(result.unknown, [])
	assert.match(result.text, /"\/a~1b\/0\/~0" · gt -1 · observed 0/)
	assert.equal(result.checks[1]?.observed, 'null')
	assert.deepEqual(calls, [])
})

void test('missing, inherited and non-index properties never equal null or count as present', async () => {
	const { run } = fixture()
	const paths = [
		'/absent',
		'/toString',
		'/constructor',
		'/__proto__',
		'/a/length',
		'/a/01',
		'/a/-1',
		'/a/0/child',
		'/a/2'
	]
	const result = await run({ a: [null, false] }, [
		...paths.map((path) => ({ name: path, path, op: 'exists' })),
		{ name: 'missing', path: '/absent', op: 'eq', expected: null }
	])
	assert.equal(result.status, 'fail')
	assert.deepEqual(result.unmet, [...paths, 'missing'])
	assert.ok(result.checks.every((check) => check.observed === '<missing>'))
	const root = await run(null, [{ name: 'root', path: '', op: 'exists' }])
	assert.equal(root.status, 'pass')
})

void test('no coercion, substring folding, partial equality, or inclusive strict comparisons', async () => {
	const { run, calls } = fixture()
	const rows = [
		{ name: 'string', path: '/text', op: 'eq', expected: 42 },
		{ name: 'numeric', path: '/text', op: 'gte', expected: 0 },
		{ name: 'strict upper', path: '/value', op: 'lt', expected: 42 },
		{ name: 'strict lower', path: '/value', op: 'gt', expected: 42 },
		{ name: 'wrong operand', path: '/text', op: 'contains', expected: 4 },
		{ name: 'wrong type', path: '/value', op: 'contains', expected: '4' },
		{ name: 'case', path: '/message', op: 'contains', expected: 'ok' },
		{ name: 'partial', path: '/rows', op: 'contains', expected: { id: 1 } }
	]
	const result = await run(
		{ text: '42', value: 42, message: 'OK', rows: [{ id: 1, active: true }] },
		rows
	)
	assert.deepEqual(
		result.unmet,
		rows.map((rule) => rule.name)
	)
	assert.match(result.text, /gte 0 · observed "42" · Requires a numeric field/)
	assert.deepEqual(calls, [])
})

void test('only selected semantic evidence and tests are batched, exact outcomes remain authoritative', async () => {
	const { run, h, logs } = fixture()
	const sent: unknown[] = []
	const controller = new AbortController()
	h.jev = (_what, state, questions, _ctx, options) => {
		sent.push(state)
		assert.equal(options?.signal, controller.signal)
		assert.deepEqual(Object.keys(questions), ['c1', 'c3'])
		assert.doesNotMatch(JSON.stringify(questions), /private/)
		return Promise.resolve({
			answers: { c0: verdict('pass'), c1: verdict('pass'), c3: verdict('fail') },
			inputTokens: 1,
			ms: 1
		})
	}
	const result = await run(
		{ review: 'Good', nested: { value: 'Bad', private: 123 }, id: 'private', ratings: [0, 2] },
		[
			{ name: 'id', op: 'eq', path: '/id', expected: 'different' },
			{ ...semantic, name: 'private label' },
			{ ...semantic, name: 'missing', path: '/other' },
			{ ...semantic, path: '/nested/value' },
			{ name: 'ratings', path: '/ratings', field: '', quantifier: 'all', op: 'gte', expected: 0 }
		],
		controller.signal
	)
	assert.deepEqual(sent, [
		{
			c1: { test: semantic.expected, evidence: 'Good' },
			c3: { test: semantic.expected, evidence: 'Bad' }
		}
	])
	assert.deepEqual(
		result.checks.map((check) => check.status),
		['fail', 'pass', 'unknown', 'fail', 'pass']
	)
	assert.equal(result.status, 'fail')
	assert.deepEqual(result.unmet, ['id', 'tone'])
	assert.deepEqual(result.unknown, ['missing'])
	assert.deepEqual(logs, [])
})

void test('absent, malformed and uncertain semantic decisions cannot establish pass or fail', async () => {
	const { run, calls } = fixture({
		c0: verdict('pass', 0.79),
		c1: verdict('fail', 0.2),
		c2: verdict('unknown'),
		c3: verdict('invented'),
		c4: verdict('pass', NaN),
		c5: { type: 'noul', noul: 1 },
		c6: verdict('pass', 1.2)
	})
	const criteria = Array.from({ length: 8 }, (_, i) => ({ ...semantic, name: `test${i}` }))
	const result = await run({ review: 'Good' }, criteria)
	assert.equal(result.status, 'unknown')
	assert.deepEqual(
		result.unknown,
		criteria.map((c) => c.name)
	)
	assert.deepEqual(result.unmet, [])
	assert.equal(calls.length, 1)
	assert.doesNotMatch(result.text, /invented/)
	assert.equal(result.checks[0]?.confidence, 0.79)
	assert.match(result.text, /Semantic confidence 0\.79 below 0\.8/)
	assert.match(result.checks[2]?.reason ?? '', /ambiguous evidence/)
	assert.equal(result.checks[4]?.confidence, undefined)
})

void test('a close semantic decision cannot pass by rounding up to the confidence threshold', async () => {
	const { run } = fixture({ c0: verdict('pass', 0.7999), c1: verdict('fail', 0.8) })
	const result = await run({ review: 'Mixed' }, [semantic, { ...semantic, name: 'secondary' }])
	assert.deepEqual(result.unknown, ['tone'])
	assert.deepEqual(result.unmet, ['secondary'])
	assert.match(result.text, /0\.7999 below 0\.8/)
	assert.equal(result.checks[1]?.confidence, 0.8)
})

void test('offline, cancelled, or unavailable semantic review preserves exact results', async () => {
	const { run, calls, h } = fixture({ c0: verdict('pass') })
	const result = { review: 'Nice' }
	const criteria = [semantic, { name: 'local', path: '/review', op: 'exists' }]
	assert.equal((await run(result, criteria, AbortSignal.abort())).status, 'unknown')
	h.config.apiKey = ''
	const offline = await run(result, criteria)
	assert.equal(offline.status, 'unknown')
	assert.deepEqual(offline.unknown, ['tone'])
	assert.deepEqual(calls, [])
	h.config.apiKey = 'offline'
	assert.equal((await run(result, criteria)).status, 'pass')
	h.jev = () => Promise.resolve(null)
	assert.equal((await run(result, criteria)).status, 'unknown')
	for (const mode of ['off', 'log'] as const) {
		h.config.mode = mode
		await assert.rejects(run(result, criteria), /mode on/)
	}
})

void test('no judgment on missing, empty, null or oversized evidence, exact checks use the full field', async () => {
	const { run, calls } = fixture()
	const review = 'a'.repeat(2100) + 'end'
	const result = await run({ review, blank: ' ', nil: null }, [
		semantic,
		{ ...semantic, name: 'nil', path: '/nil' },
		{ ...semantic, name: 'blank', path: '/blank' },
		{ ...semantic, name: 'absent', path: '/absent' },
		{ name: 'suffix', op: 'contains', path: '/review', expected: 'end' }
	])
	assert.deepEqual(result.unknown, ['tone', 'nil', 'blank', 'absent'])
	assert.deepEqual(result.unmet, [])
	assert.match(result.text, /… · Field exceeds 2048/)
	assert.ok(result.text.length < 1000)
	assert.deepEqual(calls, [])
})

const ready = {
	name: 'all ready',
	path: '/items',
	quantifier: 'all',
	field: '/state',
	op: 'eq',
	expected: 'ready'
}

void test('quantifiers count all rows offline and bound witnesses and counterexamples', async () => {
	const { run, calls, h } = fixture()
	h.config.apiKey = ''
	const suffix = 'a'.repeat(2000) + 'waiting'
	const items = Array.from({ length: 35 }, (_, i) => ({ state: i < 30 ? 'ready' : suffix }))
	const result = await run({ items }, [
		ready,
		{ ...ready, name: 'one waiting', quantifier: 'any', op: 'contains', expected: 'waiting' },
		{ ...ready, name: 'none waiting', quantifier: 'none', expected: suffix },
		{ ...ready, name: 'no errors', quantifier: 'none', expected: 'error' },
		{ ...ready, name: 'some error', quantifier: 'any', expected: 'error' }
	])
	assert.deepEqual(result.unmet, ['all ready', 'none waiting', 'some error'])
	assert.deepEqual(result.unknown, [])
	assert.equal(result.checks[0]?.rows?.matched, 30)
	assert.equal(result.checks[1]?.rows?.matched, 5)
	for (const check of result.checks.slice(0, 3)) {
		const paths = check.rows?.examples.map((e) => e.path)
		assert.deepEqual(paths, ['/items/30/state', '/items/31/state', '/items/32/state'])
	}
	assert.match(result.text, /30\/35 matched, 5 unmatched, 0 unknown/)
	assert.match(result.text, /"\/items\/30\/state" · observed "a+…/)
	assert.ok(result.text.length < 3000)
	assert.deepEqual(calls, [])
})

void test('false, null and absence differ, decisive failures outrank incomplete rows and semantics', async () => {
	const { run } = fixture({ c0: verdict('pass'), c4: verdict('unknown') })
	const path = '/a~1b'
	const field = '/~0/0/'
	const rule = { ...ready, path, field, expected: false }
	const rows = [{ '~': [{ '': false }] }, { '~': [{ '': null }] }, { '~': [{}] }]
	const result = await run({ 'a/b': rows, review: 'Mixed' }, [
		rule,
		{ ...rule, name: 'no null', quantifier: 'none', expected: null },
		{ name: 'present', path, field, quantifier: 'all', op: 'exists' },
		{ name: 'absent', path, field: '/toString', quantifier: 'none', op: 'exists' },
		semantic
	])
	assert.equal(result.status, 'fail')
	assert.deepEqual(result.unmet, ['all ready', 'no null', 'present'])
	assert.deepEqual(result.unknown, ['tone'])
	const [all, none, present] = result.checks.map((c) => c.rows)
	assert.equal(all?.matched, 1)
	assert.equal(all?.unknown, 1)
	assert.equal(none?.examples[0]?.observed, 'null')
	assert.equal(none?.examples[0]?.path, '/a~1b/1/~0/0/')
	assert.equal(present?.matched, 2)
	assert.equal(present?.examples[0]?.observed, '<missing>')
	assert.equal(present?.examples[0]?.path, '/a~1b/2/~0/0/')
})

void test('empty, absent, and non-array inputs cannot satisfy any quantifier', async () => {
	const { run } = fixture()
	const rules = ['all', 'any', 'none'].map((name) => ({ ...ready, name, quantifier: name }))
	for (const evidence of [{ items: [] }, {}, { items: null }, { items: { state: 'ready' } }]) {
		const result = await run(evidence, rules)
		assert.deepEqual(result.unknown, ['all', 'any', 'none'])
		assert.ok(result.checks.every((c) => c.rows?.total === 0 && !c.rows.examples.length))
	}
})

void test('unavailable operands cannot prove a negative or hide behind a match', async () => {
	const { run } = fixture()
	const evidence = { items: [{ state: 'ready' }, {}], numbers: [0, '2'], tags: [[], null] }
	const result = await run(evidence, [
		ready,
		{ ...ready, name: 'one', quantifier: 'any' },
		{ ...ready, name: 'no failures', quantifier: 'none', expected: 'error' },
		{ name: 'no positive', path: '/numbers', quantifier: 'none', op: 'gt', expected: 0 },
		{ name: 'no tag', path: '/tags', quantifier: 'none', op: 'contains', expected: 'error' }
	])
	assert.deepEqual(result.unknown, ['all ready', 'one', 'no failures', 'no positive', 'no tag'])
	const values = result.checks.map((c) => c.rows?.examples[0]?.observed)
	assert.deepEqual(values, ['<missing>', '<missing>', '<missing>', '"2"', 'null'])
	const absent = { name: 'none', path: '', quantifier: 'none', op: 'exists' }
	assert.equal((await run(Array<unknown>(1), [absent])).status, 'unknown')
	const flag = { name: 'flag', path: '', quantifier: 'any', op: 'eq', expected: false }
	const root = await run([0, false, null, 'false'], [flag])
	assert.equal(root.status, 'pass')
	assert.equal(root.checks[0]?.rows?.examples[0]?.path, '/1')
})

void test('rejects invalid requests before any semantic export', async () => {
	const { run, calls } = fixture()
	for (const invalid of [
		{ ...ready, op: 'semantic' },
		{ ...ready, quantifier: 'most' },
		{ ...ready, field: '/bad~2' },
		{ ...ready, field: 'state' },
		{ ...ready, field: '/' + 'x'.repeat(160) },
		{ op: 'exists', field: '' },
		{ op: 'eq' },
		{ op: 'exists', expected: null },
		{ op: 'gt', expected: '2' },
		{ op: 'semantic', expected: ' ' },
		{ op: 'semantic', expected: 'a'.repeat(401) },
		{ op: 'eval', expected: 'return true' },
		{ op: 'exists', path: 'a.b' },
		{ op: 'exists', path: '/bad~2' },
		{ op: 'exists', name: semantic.name }
	]) {
		await assert.rejects(
			run({ review: 'Good' }, [semantic, { name: 'invalid', path: '', ...invalid }])
		)
	}
	await assert.rejects(run({ items: [] }, [semantic, ready], AbortSignal.abort()), {
		name: 'AbortError'
	})
	await assert.rejects(run({}, []))
	await assert.rejects(
		run(
			{},
			Array.from({ length: 13 }, (_, i) => ({ ...semantic, name: String(i) }))
		)
	)
	await assert.rejects(run({ review: 'a'.repeat(128_000) }, [semantic]), /128000/)
	await assert.rejects(run({ review: Infinity }, [semantic]), /finite/)
	assert.deepEqual(calls, [])
})
