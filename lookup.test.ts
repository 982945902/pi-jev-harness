import assert from 'node:assert/strict'
import test from 'node:test'

import { fixture, one, service, two } from './batch.fixture.ts'

const request = { sources: [one, two], joinBy: '/id', compare: ['/status'] }

void test('requested keys are matched before clipping and paths identify original rows', async () => {
	const { run } = fixture()
	const record = { id: 42, status: 'paid' }
	const rows = Array.from({ length: 10 }, (_, id) => ({ id, status: 'open' }))
	const tools = {
		read: () => JSON.stringify([record]),
		[service]: () => JSON.stringify([...rows, record])
	}
	const targeted = await run({ ...request, keys: [42] }, tools)
	assert.deepEqual(targeted.groups, [
		{
			key: 42,
			missing: [],
			unknown: [],
			duplicates: [],
			status: 'pass',
			differences: [],
			unresolved: [],
			records: [
				{ source: 'file', path: '/0', value: record },
				{ source: 'status', path: '/10', value: record }
			]
		}
	])
	assert.equal(targeted.sources[1]?.filtered, 10)
	assert.equal(targeted.sources[1]?.omitted, 0)
	const plain = await run(request, tools)
	const group = plain.groups.find((g) => g.key === 42)
	assert.deepEqual(group?.missing, [])
	assert.deepEqual(group?.unknown, ['status'])
	assert.equal(group?.status, 'unknown')
})

void test('typed key comparison distinguishes conflicting values, duplicates and confirmed absence', async () => {
	const { run } = fixture()
	const sources = [one, { ...two, fields: { status: '/orderState' } }]
	const data = await run(
		{ ...request, sources, keys: [4, '4', false, 0, 5] },
		{
			read: () =>
				JSON.stringify([
					{ id: 4, status: 'paid' },
					{ id: '4', status: 1 },
					{ id: false, status: null },
					{ id: 0 }
				]),
			[service]: () => ({
				details: {
					structuredContent: [
						{ id: 4, orderState: 'paid' },
						{ id: 4, orderState: 'paid' },
						{ id: '4', orderState: '1' },
						{ id: false, orderState: null },
						{ id: 0, orderState: 'open' }
					]
				}
			})
		}
	)
	assert.deepEqual(
		data.groups.map((g) => g.status),
		['unknown', 'fail', 'pass', 'unknown', 'unknown']
	)
	assert.deepEqual(data.groups[0]?.duplicates, ['status'])
	assert.deepEqual(data.groups[1]?.differences, ['/status'])
	assert.deepEqual(data.groups[3]?.unresolved, ['/status'])
	assert.deepEqual(data.groups[4]?.missing, ['file', 'status'])
	assert.deepEqual(data.groups[4]?.unknown, [])
})

void test('a timeout cannot certify missing, even when no matching record was received', async () => {
	const { run } = fixture()
	const data = await run(
		{ ...request, keys: [42] },
		{
			read: () => JSON.stringify([{ id: 42, status: 'paid' }]),
			[service]: () => Promise.withResolvers<string>().promise
		},
		{
			setTimeout(fn: () => void) {
				setImmediate(fn)
			}
		}
	)
	assert.equal(data.sources[1]?.status, 'timeout')
	assert.deepEqual(data.groups[0]?.missing, [])
	assert.deepEqual(data.groups[0]?.unknown, ['status'])
	assert.equal(data.groups[0]?.status, 'unknown')
})

void test('incomplete upstream pages and over-budget records never produce a match or false absence', async () => {
	const { run } = fixture()
	const sources = [one, { ...two, path: '/rows' }]
	const row = { id: 42, status: 'paid' }
	for (const result of [
		{ hasMore: true, rows: [row] },
		{ truncated: true, rows: [] },
		{ rows: [{ ...row, note: 'x'.repeat(400) }] },
		{ rows: [row, row] }
	]) {
		const data = await run(
			{ ...request, sources, keys: [42], maxChars: 180, limit: 1 },
			{ read: () => JSON.stringify([row]), [service]: () => JSON.stringify(result) }
		)
		assert.equal(data.groups[0]?.status, 'unknown')
		assert.deepEqual(data.groups[0]?.missing, [])
		assert.deepEqual(data.groups[0]?.unknown, ['status'])
	}
})

void test('field comparisons ignore member order and preserve array order', async () => {
	const { run, rewrite } = fixture()
	for (const key of [
		{ keys: [] },
		{ keys: [42, 42] },
		{ keys: [null] },
		{ compare: ['/bad~'] },
		{ compare: ['/id', '/id'] }
	])
		assert.equal(rewrite({ ...request, ...key }, 'jev_lookup')?.block, true)
	const output = await run(
		{ ...request, compare: ['/a~1b', '/list'] },
		{
			read: () => JSON.stringify({ id: 0, 'a/b': { x: 1, y: 2 }, list: [2, 1] }),
			[service]: () => JSON.stringify({ id: 0, 'a/b': { y: 2, x: 1 }, list: [1, 2] })
		}
	)
	assert.deepEqual(output.groups[0]?.differences, ['/list'])
})
