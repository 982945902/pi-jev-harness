import assert from 'node:assert/strict'
import test from 'node:test'

import { fixture, one, service, two } from './batch.fixture.ts'

void test('validates the whole request against the active read-only inventory', () => {
	const { rewrite, expand, enabled, h } = fixture()
	for (const name of [
		'bash',
		'other',
		'eval',
		'jev_execute',
		'mcp__demo_change',
		'mcp__demo_unknown',
		'missing'
	]) {
		assert.match(rewrite({ calls: [one, { ...two, name }] })?.reason ?? '', /read-only/)
	}
	for (const input of [
		{ calls: [one, one] },
		{ calls: [one], concurrency: 9 },
		{ calls: [one], timeoutMs: 0 },
		{ calls: [] },
		{ calls: [one], unknown: 1 }
	])
		assert.equal(rewrite(input)?.block, true)
	assert.equal(rewrite({ sources: [one, two] }, 'jev_lookup')?.block, true)
	assert.equal(rewrite({ sources: [one, two], joinBy: '/bad~2' }, 'jev_lookup')?.block, true)
	assert.equal(expand({ language: 'js', code: 'jev_batch({calls: []})' })?.block, true)
	assert.equal(expand({ language: 'js', code: 'const x = jev_batch({})' }), undefined)
	assert.equal(expand({ language: 'py', code: 'jev_batch({})' }), undefined)
	enabled.splice(enabled.indexOf(service), 1)
	assert.match(rewrite({ calls: [one, two] })?.reason ?? '', /read-only/)
	h.config.mode = 'log'
	assert.equal(rewrite({ calls: [one] })?.block, true)
	h.config.mode = 'off'
	assert.equal(rewrite({ calls: [one] })?.block, true)
})

void test('deduplicates nested reordered objects while preserving array order, opaque text and request order', async () => {
	const { run } = fixture()
	const done = Promise.withResolvers<string>()
	const path = '`); throw new Error("data only"); // ${x}'
	const calls = [
		one,
		{ ...two, args: { q: { a: 1, b: [2, 1] } } },
		{ ...two, id: 'alias', args: { q: { b: [2, 1], a: 1 } } },
		{ ...two, id: 'different', args: { q: { b: [1, 2], a: 1 } } },
		{ ...one, id: 'text', args: { path } }
	]
	let count = 0
	const { results, metrics } = await run(
		{ calls, concurrency: 2 },
		{
			read(args: { path: string }) {
				return args.path === path ? args.path : done.promise
			},
			[service]() {
				if (++count === 2) done.resolve('first')
				return { text: 'raw', details: { structuredContent: count } }
			}
		}
	)
	assert.equal(count, 2)
	assert.deepEqual(metrics, { requested: 5, unique: 4, dispatched: 4 })
	assert.deepEqual(
		results.map((item) => item.result),
		['first', 1, undefined, 2, path]
	)
	assert.equal(results[2]?.sharedWith, 'status')
})

void test('tool failures, explicit null, partial data and truncated results remain distinguishable', async () => {
	const { run } = fixture()
	const calls = [one, two, { ...two, id: 'nil', args: {} }, { ...one, id: 'long', args: {} }]
	const { results } = await run(
		{ calls, maxChars: 5 },
		{
			read({ path }: { path?: string }) {
				if (path) throw new Error('missing file')
				return '01234567'
			},
			[service]({ page }: { page?: number }) {
				return page
					? { hasError: true, text: 'page incomplete', details: { structuredContent: [2] } }
					: { text: 'fallback', details: { structuredContent: null } }
			}
		}
	)
	assert.deepEqual(
		results.map((item) => item.status),
		['error', 'error', 'ok', 'ok']
	)
	assert.equal(results[0]?.error, 'missing file')
	assert.deepEqual(results[1]?.result, [2])
	assert.equal(results[2]?.result, null)
	assert.equal(results[3]?.preview, '01234')
	assert.equal(results[3]?.omittedChars, 3)
})

void test('the deadline caps concurrency and distinguishes queued work from calls already sent', async () => {
	const { run } = fixture()
	const calls = ['a', 'b', 'c', 'd'].map((id) => ({ ...one, id, args: { path: id } }))
	const dispatched: string[] = []
	const { results, metrics } = await run(
		{ calls, concurrency: 2, timeoutMs: 50 },
		{
			read({ path }: { path: string }) {
				dispatched.push(path)
				return Promise.withResolvers<string>().promise
			}
		},
		{
			performance: { now: () => 0 },
			setTimeout(fn: () => void, ms: number) {
				assert.equal(ms, 50)
				queueMicrotask(fn)
			}
		}
	)
	assert.deepEqual(dispatched, ['a', 'b'])
	assert.equal(metrics.dispatched, 2)
	assert.deepEqual(
		results.map((item) => item.status),
		['timeout', 'timeout', 'skipped', 'skipped']
	)
})

void test('host cancellation propagates instead of dispatching the next job', async () => {
	const { run } = fixture()
	let calls = 0
	await assert.rejects(
		run(
			{ calls: [one, two], concurrency: 1 },
			{
				read() {
					throw Object.assign(new Error('cancelled'), { name: 'ToolAbortError' })
				},
				[service]() {
					calls++
				}
			}
		),
		/cancelled/
	)
	assert.equal(calls, 0)
})

void test('joins by typed values, retains duplicate rows, and identifies missing fields and unmatched evidence', async () => {
	const { run } = fixture()
	const sources = [
		{ ...one, path: '/x~1y', fields: { name: '/n~0' } },
		{ ...two, key: '/order' }
	]
	const response = await run(
		{ sources, joinBy: '/id' },
		{
			read: () =>
				JSON.stringify({
					'x/y': [{ id: 0, 'n~': null }, { id: '0' }, { id: null, 'n~': 'missing' }]
				}),
			[service]: () => ({
				details: {
					structuredContent: [
						{ order: 0, ok: false },
						{ order: 0, ok: true }
					]
				}
			})
		}
	)
	assert.deepEqual(
		response.groups.map((group) => [group.key, group.missing]),
		[
			[0, []],
			['0', ['status']]
		]
	)
	assert.deepEqual(response.groups[0]?.records, [
		{ source: 'file', path: '/x~1y/0', value: { name: null } },
		{ source: 'status', path: '/0', value: { order: 0, ok: false } },
		{ source: 'status', path: '/1', value: { order: 0, ok: true } }
	])
	assert.deepEqual(response.groups[1]?.records, [
		{ source: 'file', path: '/x~1y/1', value: {}, missing: ['name'] }
	])
	assert.deepEqual(response.unmatched, [
		{ source: 'file', path: '/x~1y/2', value: { name: 'missing' } }
	])
	assert.equal(response.sources[0]?.status, 'partial')
})

void test('reuses one response across projections and identifies failures without dropping other sources', async () => {
	const { run } = fixture()
	const sources = [
		{ ...one, path: '/jobs' },
		{ ...one, id: 'failed', path: '/failed' },
		{ ...one, id: 'missing', path: '/none' },
		two
	]
	const output = await run(
		{ sources, joinBy: '/id', limit: 1 },
		{
			read: () => ({
				text: JSON.stringify({ jobs: [{ id: false }, { id: true }], failed: { id: false } })
			}),
			[service]: () => 'missing JSON'
		}
	)
	assert.equal(output.metrics.dispatched, 2)
	assert.deepEqual(
		output.sources.map((s) => s.status),
		['partial', 'ok', 'error', 'error']
	)
	assert.equal(output.sources[0]?.omitted, 1)
	assert.deepEqual(
		output.groups.map(({ key, missing, unknown }) => [key, missing, unknown]),
		[[false, [], ['file', 'missing', 'status']]]
	)
})
