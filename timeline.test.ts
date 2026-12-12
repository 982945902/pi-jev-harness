import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { testHarness } from './hooks.fixture.ts'
import { registerTimeline, type TimelineDetails } from './timeline.ts'

type TimelineTool = {
	parameters: { parse: (input: unknown) => unknown }
	execute: (
		id: string,
		input: unknown,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: { cwd: string }
	) => Promise<{ content: { text: string }[]; details: TimelineDetails }>
}

const deploy = { id: 'deploy', source: 'deploy.json', time: '/at' }

const metrics = { id: 'metrics', source: 'metrics.json', time: '/at' }

function fixture(t: TestContext, files: Record<string, unknown>) {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-timeline-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	for (const [name, data] of Object.entries(files))
		writeFileSync(join(cwd, name), JSON.stringify(data))
	const calls: string[] = []
	const h = testHarness(calls, {}, [])
	let tool: TimelineTool | undefined
	const api = {
		zod,
		registerTool(definition: unknown) {
			// SAFETY: registerTimeline installs one tool. All inputs pass through its OMP parser.
			tool = definition as TimelineTool
		}
	}
	// SAFETY: registration only needs zod and registerTool.
	registerTimeline(api as ExtensionAPI, h)

	async function run(input: object, signal?: AbortSignal) {
		assert.ok(tool)
		const { content, details } = await tool.execute(
			'timeline',
			tool.parameters.parse(input),
			signal,
			undefined,
			{ cwd }
		)
		return { ...details, text: content[0]?.text ?? '' }
	}

	return { run, h, calls }
}

void test('orders offset and epoch timestamps, cites original rows and never looks ahead', async (t) => {
	const { run, calls } = fixture(t, {
		'deploy.json': {
			'release/events': [
				{ at: '1970-01-01T08:00:02+08:00', tag: 'second', extra: 'private' },
				{ at: '1969-12-31T19:00:00-05:00', tag: 'first' }
			]
		},
		'metrics.json': [{ at: 3000 }, { at: 1999 }],
		'alerts.json': ['1970-01-01T00:00:02.500Z']
	})
	const result = await run({
		sources: [
			{ ...deploy, path: '/release~1events', value: '/tag' },
			metrics,
			{ id: 'alerts', source: 'alerts.json', time: '' }
		],
		windowMs: 2000
	})
	assert.deepEqual(
		result.events.map(({ id, index, timeMs }) => [id, index, timeMs]),
		[
			['deploy', 1, 0],
			['metrics', 1, 1999],
			['deploy', 0, 2000],
			['alerts', 0, 2500],
			['metrics', 0, 3000]
		]
	)
	assert.deepEqual(result.events[0]?.preceding, [])
	assert.deepEqual(result.events[1]?.preceding, [
		{ id: 'deploy', index: 1, timeMs: 0, deltaMs: 1999 }
	])
	assert.deepEqual(result.events[4]?.preceding, [
		{ id: 'deploy', index: 0, timeMs: 2000, deltaMs: 1000 },
		{ id: 'alerts', index: 0, timeMs: 2500, deltaMs: 500 }
	])
	assert.equal(result.events[2]?.value, '"second"')
	assert.doesNotMatch(JSON.stringify(result), /private/)
	assert.match(result.text, /"deploy"\[1\] 1999 ms earlier/)
	assert.deepEqual(calls, [])
})

void test('ties retain input order, exclude simultaneous matches and respect the inclusive time window', async (t) => {
	const { run } = fixture(t, {
		'deploy.json': [{ at: 100 }, { at: 100 }, { at: 90 }],
		'metrics.json': [{ at: 100 }, { at: 110 }, { at: 111 }]
	})
	const result = await run({ sources: [deploy, metrics], windowMs: 10 })
	assert.deepEqual(
		result.events.map((e) => e.index),
		[2, 0, 1, 0, 1, 2]
	)
	assert.deepEqual(
		result.sources.map((s) => s.duplicateTimes),
		[1, 0]
	)
	assert.deepEqual(result.events[3]?.preceding, [
		{ id: 'deploy', index: 2, timeMs: 90, deltaMs: 10 }
	])
	assert.deepEqual(result.events[4]?.preceding, [
		{ id: 'deploy', index: 1, timeMs: 100, deltaMs: 10 }
	])
	assert.deepEqual(result.events[5]?.preceding, [])
})

void test('caps by global time after scanning late rows and counts omitted and invalid rows independently', async (t) => {
	const { run } = fixture(t, {
		'deploy.json': [{ at: 400 }, { at: 400 }, { at: 300 }, { at: 100 }, { at: 0 }, {}],
		'metrics.json': [{ at: 50 }, { at: -1 }, { at: null }]
	})
	const result = await run({ sources: [deploy, metrics], windowMs: 100, limit: 3 })
	assert.deepEqual(
		result.events.map((e) => e.timeMs),
		[-1, 0, 50]
	)
	assert.equal(result.omitted, 4)
	assert.deepEqual(
		result.sources.map(({ rows, invalid, duplicateTimes, omitted }) => [
			rows,
			invalid,
			duplicateTimes,
			omitted
		]),
		[
			[6, 1, 1, 4],
			[3, 1, 0, 0]
		]
	)
	assert.match(result.text, /4 valid events omitted/)
})

void test('rejects ambiguous, normalized and malformed dates while distinguishing missing and null previews', async (t) => {
	const invalid = [
		null,
		true,
		'12',
		'2024-01-01',
		'2024-01-01T01:00:00',
		'2023-02-29T00:00:00Z',
		'2024-02-30T00:00:00+01:00',
		'2024-03-01T24:00:00Z',
		'2024-03-01T01:00:00+26:00',
		'2024-03-01T00:00:00Z '
	]
	const { run } = fixture(t, {
		'deploy.json': [
			...invalid.map((at) => ({ at })),
			{ at: '2024-02-29T00:00:00Z', note: null },
			{ at: '2024-02-29T00:00:00.1Z' },
			{ at: '2024-02-29T00:00:01Z', note: 'a'.repeat(5000) }
		],
		'metrics.json': []
	})
	const result = await run({ sources: [{ ...deploy, value: '/note' }, metrics], windowMs: 0 })
	assert.equal(result.sources[0]?.invalid, invalid.length)
	assert.deepEqual(
		result.events.map((e) => e.timeMs),
		[1709164800000, 1709164800100, 1709164801000]
	)
	assert.equal(result.events[0]?.value, 'null')
	assert.equal(result.events[1]?.value, '<missing>')
	assert.equal(result.events[2]?.clipped, true)
	assert.doesNotMatch(JSON.stringify(result), /a{161}/)
})

void test('requires distinct labels, valid pointers and local arrays and honors cancellation and mode', async (t) => {
	const { run, h } = fixture(t, { 'deploy.json': [], 'metrics.json': {} })
	const input = { sources: [deploy, metrics], windowMs: 1 }
	await assert.rejects(
		run({ ...input, sources: [deploy, { ...metrics, id: deploy.id }] }),
		/unique/
	)
	await assert.rejects(
		run({ ...input, sources: [deploy, { ...metrics, time: '/~9' }] }),
		/JSON Pointer/
	)
	await assert.rejects(
		run({ ...input, sources: [deploy, { ...metrics, source: '../outside.json' }] }),
		/relative path/
	)
	await assert.rejects(run(input), /array.*metrics.json/)
	await assert.rejects(run(input, AbortSignal.abort()), { name: 'AbortError' })
	h.config.mode = 'log'
	await assert.rejects(run(input), /mode on/)
})
