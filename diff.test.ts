import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { registerDiff, type DiffDetails } from './diff.ts'
import { testHarness } from './hooks.fixture.ts'

type Tool = {
	parameters: { parse: (input: unknown) => unknown }
	execute: (
		id: string,
		input: unknown,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: { cwd: string }
	) => Promise<{ content: { text: string }[]; details: DiffDetails }>
}

function fixture(t: TestContext, before: unknown, after: unknown) {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-diff-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	writeFileSync(join(cwd, 'before.json'), JSON.stringify(before))
	writeFileSync(join(cwd, 'after.json'), JSON.stringify(after))
	const calls: string[] = []
	const h = testHarness(calls, {}, [])
	let tool: Tool | undefined
	const api = {
		zod,
		registerTool(definition: unknown) {
			// SAFETY: registerDiff installs one tool, executed with its parsed schema below.
			tool = definition as Tool
		}
	}
	// SAFETY: only zod and registerTool are used during registration.
	registerDiff(api as ExtensionAPI, h)

	async function run(options: object = {}, signal?: AbortSignal) {
		assert.ok(tool)
		const input = tool.parameters.parse({ before: 'before.json', after: 'after.json', ...options })
		const { content, details } = await tool.execute('diff', input, signal, undefined, { cwd })
		return { ...details, text: content[0]?.text ?? '' }
	}

	return { run, calls, h }
}

void test('matches typed IDs after reordering and cites original nested positions', async (t) => {
	const { run, calls } = fixture(
		t,
		{ 'a/b': [{ id: 1, x: null }, { id: '1', x: 1, timestamp: 45 }, { id: false }, { id: 0 }] },
		{ 'a/b': [{ id: '1', timestamp: 50, x: 1 }, { id: true }, { id: 1 }, { id: 0 }] }
	)
	const result = await run({ path: '/a~1b', key: '/id', ignore: ['/timestamp'] })
	assert.deepEqual(result.counts, { added: 1, removed: 1, changed: 1, unchanged: 2, ambiguous: 0 })
	assert.deepEqual(
		result.rows.map((row) => [row.kind, row.key, row.before?.pointer, row.after?.pointer]),
		[
			['changed', { value: 1 }, '/a~1b/0', '/a~1b/2'],
			['removed', { value: false }, '/a~1b/2', undefined],
			['added', { value: true }, undefined, '/a~1b/1']
		]
	)
	assert.deepEqual(calls, [])
})

void test('isolates duplicate groups and each record without a usable key', async (t) => {
	const { run } = fixture(
		t,
		[{ id: 'x' }, { id: 'x' }, {}, { id: null }, { id: 'y' }],
		[{ id: 'x' }, { id: 'y' }, { id: 'y' }, { id: {} }]
	)
	const result = await run({ key: '/id' })
	assert.deepEqual(result.counts, { added: 0, removed: 0, changed: 0, unchanged: 0, ambiguous: 5 })
	assert.deepEqual(
		result.rows.map((row) => [row.reason, row.before?.count, row.after?.count]),
		[
			['missing', 1, undefined],
			['invalid', 1, undefined],
			['invalid', undefined, 1],
			['duplicate', 2, 1],
			['duplicate', 1, 2]
		]
	)
})

void test('compares object properties, respects escaped ignores and preserves null versus absence', async (t) => {
	const { run } = fixture(
		t,
		{ 'a~/': null, drop: 1, meta: { 'x/y': 'ignored', items: [0, 1] }, n: 3 },
		{ meta: { items: [1, 1] }, n: '3', new: null }
	)
	const result = await run({ ignore: ['/drop', '/meta/x~1y', '/meta/items/0'] })
	assert.deepEqual(result.counts, { added: 1, removed: 1, changed: 1, unchanged: 1, ambiguous: 0 })
	assert.deepEqual(result.rows[0]?.before, { pointer: '/a~0~1', count: 1, sample: { value: null } })
	assert.deepEqual(result.rows[1]?.before?.sample, { value: 3 })
	assert.deepEqual(result.rows[1]?.after?.sample, { value: '3' })
})

void test('counts beyond the evidence limit and compares beyond preview boundaries', async (t) => {
	const prefix = 'x'.repeat(10000)
	const { run } = fixture(t, { first: prefix, second: 1 }, { first: prefix + 'a', third: 1 })
	const result = await run({ limit: 1 })
	assert.deepEqual(result.counts, { added: 1, removed: 1, changed: 1, unchanged: 0, ambiguous: 0 })
	assert.equal(result.truncated, true)
	assert.equal(result.rows.length, 1)
	assert.match(result.text, /truncated/)
	assert.ok(result.text.length < 1000)
	assert.ok(JSON.stringify(result.rows).length < 1000)
})

void test('rejects mismatched shapes, invalid pointers, cancellation and disabled mode', async (t) => {
	const { run, h } = fixture(t, [], {})
	await assert.rejects(run(), /key/)
	await assert.rejects(run({ key: '/id' }), /key/)
	await assert.rejects(run({ path: '/missing' }), /Expected object/)
	await assert.rejects(run({ ignore: ['/x~2'] }))
	await assert.rejects(run({}, AbortSignal.abort()), { name: 'AbortError' })
	h.config.mode = 'off'
	await assert.rejects(run(), /mode on/)
})
