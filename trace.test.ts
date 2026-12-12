import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { testHarness } from './hooks.fixture.ts'
import { localSearch } from './prefetch.ts'
import { registerTrace } from './trace.ts'

type Tool = {
	parameters: { parse(value: unknown): unknown }
	execute(
		id: string,
		args: unknown,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: { cwd: string }
	): Promise<{ content: { text: string }[]; details: unknown }>
}

function project(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-trace-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	const calls: string[] = []
	const h = testHarness(calls, {}, [])
	h.config.apiKey = ''
	const scans: string[] = []
	const exec: ExtensionAPI['exec'] = async (command, args, options) => {
		assert.equal(command, 'rg')
		const root = options?.cwd
		assert.ok(root)
		scans.push(root)
		const stdout = await localSearch(root)(args)
		return { code: stdout ? 0 : 1, stdout, stderr: '', killed: false }
	}
	let tool: Tool | undefined
	const host = {
		zod,
		exec,
		registerTool(value: unknown) {
			// SAFETY: the only registered tool receives its own parsed parameters below.
			tool = value as Tool
		}
	}
	// SAFETY: this fixture provides the OMP parser, registration and real ripgrep execution.
	registerTrace(host as ExtensionAPI, h)

	async function run(input: unknown, root = cwd, signal?: AbortSignal) {
		assert.ok(tool)
		const result = await tool.execute('trace', tool.parameters.parse(input), signal, undefined, {
			cwd: root
		})
		const text = result.content[0]?.text
		assert.ok(text)
		return { text, details: result.details }
	}

	function put(path: string, text: string) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true })
		writeFileSync(join(cwd, path), text)
	}

	return { h, cwd, scans, calls, run, put }
}

void test('reports exact JS/TS sites and independent two-hop paths in both directions', async (t) => {
	const { run, put, calls } = project(t)
	put(
		'src/config.ts',
		'export async function loadConfig(\n  path: string\n): Promise<string> {\n  return parseConfig(path)\n}'
	)
	put('src/parse.ts', 'export const parseConfig = (s: string) => decode(s)')
	put(
		'src/main.js',
		'throw new Error("do not run")\nfunction main() {\n  loadConfig("in")\n  sibling()\n}'
	)
	put('src/start.mjs', 'const start = () => { main() }')
	put('src/other.js', 'function other() { parseConfig() }')
	put('src/decode.cts', 'function decode(s: string) { return tail(s) }')
	const { text, details } = await run({ symbol: 'loadConfig', direction: 'both', depth: 2 })
	assert.partialDeepStrictEqual(details, {
		verified: false,
		truncated: false,
		edges: [
			{
				caller: 'main',
				callee: 'loadConfig',
				depth: 1,
				path: 'src/main.js',
				line: 3,
				column: 3,
				text: '  loadConfig("in")',
				cycle: false
			},
			{ caller: 'loadConfig', callee: 'parseConfig', depth: 1, line: 4 },
			{ caller: 'start', callee: 'main', depth: 2 },
			{ caller: 'parseConfig', callee: 'decode', depth: 2 }
		]
	})
	assert.match(text, /Unverified/)
	assert.match(text, /src\/decode.cts:1:10/)
	assert.doesNotMatch(text, /sibling|other|-> tail/)
	assert.deepEqual(calls, [])
	const incoming = await run({ symbol: 'loadConfig', direction: 'callers', depth: 1 })
	assert.match(incoming.text, /main -> loadConfig/)
	assert.doesNotMatch(incoming.text, /start|parseConfig/)
	const outgoing = await run({ symbol: 'loadConfig', direction: 'callees' })
	assert.match(outgoing.text, /parseConfig -> decode/)
	assert.doesNotMatch(outgoing.text, /main ->/)
})

void test('ignores comments, literals, member calls and longer identifiers, leaving bare calls unattributed at top level', async (t) => {
	const { run, put } = project(t)
	put(
		'code.ts',
		[
			'// function $go() { fake() }',
			'/* $go()',
			'   } */',
			'function ignore() {',
			'  const s = "escaped \\" $go()"',
			"  const t = '$go()'",
			'  const msg = `a',
			'    $go()`',
			'  obj.$go(); x$go(); $goNow(); obj?.$go()',
			'}',
			'function $go() {}',
			'const outer = () => { function inner() { $go() } }',
			'$go()'
		].join('\r\n')
	)
	const { details, text } = await run({ symbol: '$go', direction: 'callers' })
	assert.deepEqual((text.match(/-> \$go/g) ?? []).length, 2)
	assert.partialDeepStrictEqual(details, {
		nodes: [{ symbol: '$go', status: 'candidate', definitions: [{ line: 11 }] }],
		edges: [
			{ caller: 'inner', line: 12 },
			{ caller: null, line: 13 }
		]
	})
})

void test('marks mutual and recursive cycles once without turning converging branches into cycles', async (t) => {
	const { run, put } = project(t)
	put(
		'graph.js',
		'function root(){ a(); b(); root() }\nfunction a(){ shared(); back() }\nfunction b(){ shared() }\nfunction back(){ a() }\nfunction shared(){}'
	)
	const { text, details } = await run({ symbol: 'root', depth: 4, direction: 'callees' })
	assert.equal(text.match(/->/g)?.length, 7)
	assert.equal(text.match(/ cycle\]/g)?.length, 3)
	assert.partialDeepStrictEqual(details, {
		edges: [
			{ caller: 'root', callee: 'root', cycle: true },
			{ caller: 'a', callee: 'shared', cycle: false },
			{ caller: 'a', callee: 'back', cycle: true },
			{ caller: 'b', callee: 'shared', cycle: false },
			{ caller: 'back', callee: 'a', cycle: true }
		]
	})
})

void test('surfaces ambiguous roots and leaves, never invents a resolved branch, and refreshes scoped evidence', async (t) => {
	const { run, put } = project(t)
	put('a/run.js', 'function run(){ work(); missing() }')
	put('a/work.ts', 'function work(){ first() }')
	put('b/work.ts', 'function work(){ second() }')
	const ambiguous = await run({ symbol: 'work' })
	assert.match(ambiguous.text, /work \[ambiguous\]/)
	assert.partialDeepStrictEqual(ambiguous.details, {
		nodes: [{ definitions: [{ path: 'a/work.ts' }, { path: 'b/work.ts' }] }],
		edges: []
	})
	const graph = await run({ symbol: 'run' })
	assert.match(graph.text, /missing \[unresolved\]/)
	assert.doesNotMatch(graph.text, /work ->/)
	const scoped = await run({ symbol: 'run', scope: 'a' })
	assert.match(scoped.text, /work -> first/)
	put('a/work.ts', 'function work(){ changed() }')
	assert.match((await run({ symbol: 'work', scope: 'a' })).text, /work -> changed/)
	assert.match((await run({ symbol: 'absent' })).text, /absent \[unresolved\]/)
})

void test('caps fan-out, source sampling and evidence length', async (t) => {
	const { run, put } = project(t)
	put('root.js', `function root(){ ${' '.repeat(400)}a(); b(); c() }`)
	const capped = await run({ symbol: 'root', limit: 1 })
	assert.partialDeepStrictEqual(capped.details, {
		truncated: true,
		limits: ['long lines', 'call site limit']
	})
	assert.equal(capped.text.match(/->/g)?.length, 1)
	assert.ok(!capped.text.includes(' '.repeat(201)))
	for (let i = 0; i < 50; i++) put(`src/${i}.js`, 'run()')
	const many = await run({ symbol: 'run' })
	assert.partialDeepStrictEqual(many.details, { truncated: true, files: 48, limits: ['file cap'] })
})

void test('retains project, ignore, mode, cancellation and input boundaries', async (t) => {
	const { cwd, h, run, put, scans } = project(t)
	put('src/work.js', 'function work(){}')
	put('elsewhere/omit.ts', 'function omit(){ work() }')
	for (const sub of ['dist', 'node_modules', '.hidden', 'ignored'])
		put(`src/${sub}/omit.ts`, 'function skip(){ work() }')
	put('src/.ignore', 'ignored/')
	symlinkSync(join(cwd, 'elsewhere'), join(cwd, 'src/link'), 'dir')
	symlinkSync(join(cwd, 'elsewhere/omit.ts'), join(cwd, 'src/link.ts'))
	const symbol = 'work'
	for (const scope of [cwd, '../', 'src/link', 'src/work.js'])
		await assert.rejects(run({ symbol, scope }))
	await assert.rejects(run({ symbol }, tmpdir()), /shared root/)
	for (const input of [
		{ symbol: 'a.b' },
		{ symbol: '.*' },
		{ symbol, direction: 'next' },
		{ symbol, depth: 5 },
		{ symbol, limit: 25 }
	])
		await assert.rejects(run(input))
	await assert.rejects(run({ symbol }, cwd, AbortSignal.abort()), { name: 'AbortError' })
	for (const mode of ['off', 'log'] as const) {
		h.config.mode = mode
		await assert.rejects(run({ symbol }), /requires Jev mode on/)
	}
	assert.deepEqual(scans, [])
	h.config.mode = 'on'
	const { text } = await run({ symbol, scope: 'src' })
	assert.match(text, /src\/work.js:1/)
	assert.doesNotMatch(text, /omit|skip|->/)
})
