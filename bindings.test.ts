import assert from 'node:assert/strict'
import test from 'node:test'

import { fixture, one, service, two } from './batch.fixture.ts'

const ref = { $ref: 'file', path: '/items' }

const metrics = { ...two, args: { inputs: [ref] } }

void test('validates dependencies, filter and output IDs before dispatch', () => {
	const { rewrite } = fixture()
	for (const invalid of [
		{ ...ref, $ref: 'status' },
		{ ...ref, $ref: 'missing' },
		{ ...ref, path: '/bad~3' },
		{ ...ref, unrelated: true },
		{ ...ref, path: null }
	]) {
		assert.equal(rewrite({ calls: [one, { ...two, args: { data: invalid } }] })?.block, true)
	}
	assert.equal(rewrite({ calls: [metrics, one] })?.block, true)
	for (const output of [
		{ source: 'missing' },
		{ source: 'file', filter: { field: '/cpu', gt: 1, lt: 100 } },
		{ source: 'file', filter: { field: '/cpu' } },
		{ source: 'file', path: '/bad~' }
	]) {
		assert.equal(rewrite({ calls: [one], output })?.block, true)
	}
})

void test('references use complete upstream values and filter output without returning intermediate data', async () => {
	const { run } = fixture()
	const ids = [0, null, false, { $ref: 'not-a-call' }]
	const output = { source: 'status', path: '/rows', filter: { field: '/cpu', gt: 80 } }
	const data = await run(
		{ calls: [one, metrics], output, maxChars: 200 },
		{
			read: () => JSON.stringify({ padding: 'x'.repeat(5000), items: ids }),
			[service]({ inputs }: { inputs: unknown[] }) {
				assert.deepEqual(structuredClone(inputs), [ids])
				return {
					details: {
						structuredContent: { rows: [{ cpu: 80 }, { cpu: 99 }, { cpu: 'high' }, { other: 1 }] }
					}
				}
			}
		}
	)
	assert.equal(data.metrics.dispatched, 2)
	assert.deepEqual(data.output, {
		source: 'status',
		path: '/rows',
		status: 'partial',
		total: 4,
		matched: 1,
		unknown: 2,
		omitted: 0,
		records: [{ path: '/rows/1', value: { cpu: 99 } }]
	})
	assert.equal(Object.hasOwn(data, 'results'), false)
})

void test('an unrelated task can run before a delayed dependency, aliases preserve cells and chained results', async () => {
	const { run } = fixture()
	const release = Promise.withResolvers<string>()
	const events: string[] = []
	const calls = [
		one,
		{ ...one, id: 'copy' },
		{ ...two, args: { id: { $ref: 'copy', path: '/a~1b' } } },
		{ id: 'validation', name: 'jev_verify', args: { result: { $ref: 'status', path: '/n' } } },
		{ ...one, id: 'later', args: { path: 'two' } }
	]
	const data = await run(
		{ calls, concurrency: 2, output: { source: 'validation', path: '/checked' } },
		{
			read({ path }: { path: string }) {
				events.push(path)
				if (path === 'two') release.resolve('{"a/b":null}')
				return release.promise
			},
			[service]({ id }: { id: unknown }) {
				events.push('status')
				assert.equal(id, null)
				return { details: { structuredContent: { n: false } } }
			},
			jev_verify({ result }: { result: boolean }) {
				events.push('check')
				return { details: { checked: result } }
			}
		}
	)
	assert.deepEqual(events, ['one.json:raw', 'two', 'status', 'check'])
	assert.deepEqual(data.metrics, { requested: 5, unique: 4, dispatched: 4 })
	assert.deepEqual(data.output, {
		source: 'validation',
		path: '/checked',
		status: 'ok',
		value: false
	})
})

void test('unavailable inputs skip only downstream calls and report their cause', async () => {
	const { run } = fixture()
	for (const failed of [
		{ hasError: true, text: 'failed', details: { structuredContent: { items: [] } } },
		'{}',
		'invalid',
		JSON.stringify({ items: 'a'.repeat(128001) })
	]) {
		const calls = [
			one,
			metrics,
			{ ...two, id: 'next', args: { data: { $ref: 'status' } } },
			{ ...one, id: 'sibling', args: { path: 'other' } }
		]
		const data = await run(
			{ calls },
			{ read: ({ path }: { path: string }) => (path === 'other' ? 'healthy' : failed) }
		)
		assert.equal(data.metrics.dispatched, 2)
		assert.deepEqual(
			data.results.slice(1).map((x) => x.status),
			['skipped', 'skipped', 'ok']
		)
		assert.match(data.results[2]?.error ?? '', /Dependency status skipped/)
		assert.equal(data.results[3]?.result, 'healthy')
	}
})

void test('code evidence survives the bridge and output selectors honor clipping and missing paths', async () => {
	const { run } = fixture()
	const calls = [{ id: 's', name: 'jev_search', args: { goal: 'find startEngine' } }]
	const evidence = { path: 'engine.ts', content: 'function startEngine() {}' }
	const tools = { jev_search: () => ({ text: 'Search summary', details: { files: [evidence] } }) }
	const { results } = await run({ calls }, tools)
	assert.deepEqual(results[0]?.result, { files: [evidence] })
	const missing = await run({ calls, output: { source: 's', path: '/no' } }, tools)
	assert.equal(missing.output.status, 'error')
	const capped = await run(
		{
			calls,
			maxChars: 12,
			output: { source: 's', path: '/files', filter: { field: '/path', eq: 'engine.ts' } }
		},
		tools
	)
	assert.equal(capped.output.omitted, 1)
	assert.equal(capped.output.status, 'partial')
})
