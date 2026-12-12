import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import * as zod from '@oh-my-pi/omptype/zod'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { testHarness } from './hooks.fixture.ts'
import { localSearch } from './prefetch.ts'
import { registerSearch } from './search.ts'

type SearchTool = {
	parameters: { parse(input: unknown): unknown }
	execute(
		id: string,
		input: unknown,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: { cwd: string }
	): Promise<{ content: { text: string }[]; details: { files: { content: string }[] } }>
}

function project(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-search-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	const calls: string[] = []
	const scans: string[] = []
	const h = testHarness(calls, {}, [])
	h.config.apiKey = ''
	const exec: ExtensionAPI['exec'] = async (command, args, options) => {
		assert.equal(command, 'rg')
		const root = options?.cwd
		assert.ok(root)
		scans.push(root)
		const stdout = await localSearch(root)(args)
		return { code: stdout ? 0 : 1, stdout, stderr: '', killed: false }
	}
	let tool: SearchTool | undefined
	const host = {
		zod,
		exec,
		registerTool(registered: unknown) {
			// SAFETY: only the Zod-based search tool is registered, and its parsed input is passed to execute.
			tool = registered as SearchTool
		}
	}
	// SAFETY: the fixture provides all host methods used by jev_search, including the OMP parser.
	registerSearch(host as ExtensionAPI, h)

	async function run(input: unknown, root = cwd, signal?: AbortSignal) {
		assert.ok(tool)
		const args = tool.parameters.parse(input)
		const result = await tool.execute('search', args, signal, undefined, { cwd: root })
		const text = result.content[0]?.text
		assert.ok(text)
		return { text, details: result.details }
	}

	function put(path: string, text: string) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true })
		writeFileSync(join(cwd, path), text)
	}

	return { h, cwd, put, run, scans, calls }
}

void test('Chinese goal finds Chinese text and English code under a project-relative scope without Jev', async (t) => {
	const { put, run, scans, calls, cwd } = project(t)
	put('src/http.ts', 'const requestTimeoutMs = 4000\nclient.send({ timeout: requestTimeoutMs })\n')
	put('src/notes:api.md', '超过期限时\n请求超时，请稍后再试\n')
	put('src/flags.ts', 'const MAX_TIMEOUT = 8000\n')
	put('other.ts', 'const requestTimeoutMs = 10')
	const { text, details } = await run({
		goal: '找到请求超时的完整处理逻辑',
		scope: 'src',
		rerank: true,
		limit: 2
	})
	assert.match(text, /--- src\/http.ts:1-2\n.*requestTimeoutMs/)
	assert.match(text, /--- src\/notes:api.md:1-2\n.*\n.*请求超时/)
	assert.doesNotMatch(text, /other\.ts|flags\.ts/)
	assert.ok(!text.includes(cwd))
	assert.partialDeepStrictEqual(details, {
		scope: 'src',
		ranking: 'local',
		truncated: true,
		candidates: 3
	})
	assert.deepEqual(scans, [join(cwd, 'src')])
	assert.deepEqual(calls, [])
})

void test('a named file does not suppress cross-file search; prefer declaration and call over imports', async (t) => {
	const { put, run, h, calls } = project(t)
	h.config.apiKey = 'offline'
	put('src/engine.ts', 'startEngine()\nexport function startEngine() {\n  return connect()\n}\n')
	put(
		'src/caller.ts',
		'import { startEngine } from "./engine"\n' + '\n'.repeat(35) + 'startEngine()\n'
	)
	put('src/another.ts', 'startEngine()\n')
	const input = { goal: 'Find startEngine in src/engine.ts', rerank: true }
	const { text } = await run(input)
	assert.match(text, /--- src\/engine.ts:2-4\n.*function startEngine/)
	assert.match(text, /--- src\/caller.ts:\d+-37[\s\S]*37  startEngine\(\)/)
	assert.doesNotMatch(text, /import \{/)
	const top = await run({ ...input, limit: 1 })
	assert.match(top.text, /return connect/)
	assert.partialDeepStrictEqual(top.details, {
		files: [{ path: 'src/engine.ts', declaration: { symbol: 'startEngine', line: 2 } }]
	})
	assert.doesNotMatch(top.text, /caller\.ts|another\.ts/)
	assert.match(top.details.files[0]?.content ?? '', /return connect/)
	assert.deepEqual(calls, [])
})

void test('a late declaration outranks earlier uses even across the candidate cutoff', async (t) => {
	const { put, run } = project(t)
	for (let i = 0; i < 14; i++) put(`caller${i}.ts`, 'connectClient()\n')
	put('zDefinition.ts', 'export function connectClient() { return open() }\n')
	const { text } = await run({ goal: 'connectClient', limit: 1 })
	assert.match(text, /--- zDefinition\.ts:1-1\n.*function connectClient/)
	assert.match(text, /candidate cap reached/)
})

void test('literal terms include flags and regexp metacharacters and repeated searches are fresh', async (t) => {
	const { put, run } = project(t)
	put('args.ts', 'const flag = "--trace[2]"\n')
	put('unrelated.ts', 'const flag = "--trace2"\n')
	const input = { goal: '看看', terms: ['--trace[2]'] }
	const first = await run(input)
	assert.match(first.text, /--- args\.ts:1-1/)
	assert.doesNotMatch(first.text, /unrelated/)
	put('args.ts', 'newLine\n--trace[2]\n')
	assert.match((await run(input)).text, /2  --trace\[2\]/)
})

void test('explains empty query vs absent matches vs capped common matches', async (t) => {
	const { put, run, scans } = project(t)
	assert.match((await run({ goal: '怎么看？' })).text, /No searchable keywords/)
	assert.deepEqual(scans, [])
	for (let n = 0; n < 26; n++) put(`common${n}.ts`, 'shared\n')
	assert.match((await run({ goal: 'unmatchedValue' })).text, /No eligible literal matches/)
	const { text, details } = await run({ goal: 'shared', limit: 1 })
	assert.match(text, /candidate cap reached/)
	assert.match(text, /--- common0\.ts:1-1/)
	assert.partialDeepStrictEqual(details, {
		truncated: true,
		candidates: 12,
		files: [{ path: 'common0.ts', ranges: [{ start: 1, end: 1 }] }]
	})
})

void test('blocks shared roots, traversal and symlinks while allowing a named project in a shared root', async (t) => {
	const { cwd, put, run, scans } = project(t)
	put('src/code.ts', 'allowedValue()')
	put('outside/hit.ts', 'allowedValue("private data")')
	symlinkSync(join(cwd, 'outside'), join(cwd, 'src', 'link'), 'dir')
	symlinkSync(join(cwd, 'outside', 'hit.ts'), join(cwd, 'src', 'copy.ts'))
	const goal = 'allowedValue'
	await assert.rejects(run({ goal }, tmpdir()), /shared root/)
	for (const scope of ['../outside', cwd, 'src/link', 'src/code.ts'])
		await assert.rejects(run({ goal, scope }))
	assert.deepEqual(scans, [])
	const scoped = await run({ goal, scope: join(basename(cwd), 'src') }, dirname(cwd))
	assert.ok(scoped.text.includes(`${basename(cwd)}/src/code.ts:1-1`))
	assert.doesNotMatch(scoped.text, /private data/)
})

void test('only an explicitly requested ambiguous subset may send a bounded ranking request', async (t) => {
	const { h, put, run, calls } = project(t)
	for (const name of ['a', 'b']) put(`${name}.ts`, 'fetchData()\nprivateContext()\n')
	h.config.apiKey = 'offline'
	const input = { goal: 'fetchData', limit: 1 }
	assert.match((await run(input)).text, /--- a\.ts/)
	await run({ ...input, rerank: true, limit: 2 })
	assert.equal(calls.length, 0)
	h.jev = (what, state) => {
		calls.push(what)
		assert.doesNotMatch(JSON.stringify(state), /privateContext/)
		return Promise.resolve({
			answers: { f0: { type: 'noul', noul: 0.1 }, f1: { type: 'noul', noul: 0.9 } },
			inputTokens: 1,
			ms: 1
		})
	}
	const ranked = await run({ ...input, rerank: true })
	assert.match(ranked.text, /--- b\.ts/)
	assert.partialDeepStrictEqual(ranked.details, { ranking: 'Jev' })
	assert.deepEqual(calls, ['search_rank'])
	h.jev = () => Promise.resolve(null)
	const fallback = await run({ ...input, rerank: true })
	assert.match(fallback.text, /Jev unavailable or inconclusive/)
	assert.match(fallback.text, /--- a\.ts/)
})

void test('a direct witness can outrank the first hit; isolated reviews never send sibling evidence as state', async (t) => {
	const { put, run, h, calls } = project(t)
	for (let i = 0; i < 7; i++) put(`s${i}.ts`, `openWarehouse(${i})\n// sample${i}\n`)
	const input = { goal: 'openWarehouse', limit: 1, judge: true }
	assert.match((await run(input)).text, /--- s0.ts/)
	assert.equal(calls.length, 0)
	h.config.apiKey = 'offline'
	h.jev = (what, state, questions) => {
		calls.push(what)
		assert.deepEqual(state, {})
		assert.equal(Object.keys(questions).length, 6)
		assert.match(questions.f1?.instructions ?? '', /sample1/)
		assert.doesNotMatch(questions.f1?.instructions ?? '', /sample0/)
		return Promise.resolve({
			answers: Object.fromEntries(
				Object.keys(questions).map((key) => [
					key,
					{ type: 'noul', noul: key === 'f1' ? 0.8 : 0.15 }
				])
			),
			ms: 4,
			inputTokens: 32
		})
	}
	const { details, text } = await run(input)
	assert.partialDeepStrictEqual(details, {
		decision: { status: 'accepted', path: 's1.ts' },
		files: [{ path: 's1.ts' }]
	})
	assert.match(text, /sample1/)
	assert.deepEqual(calls, ['search_rank'])
})

void test('a single follow-up widens the same definition within a shared deadline', async (t) => {
	const { put, run, h } = project(t)
	put('worker.ts', 'export function loadBudget(){\n' + '// queued\n'.repeat(18) + 'return 42\n}\n')
	h.config.apiKey = 'offline'
	const signals: AbortSignal[] = []
	h.jev = (_what, _state, questions, _ctx, options) => {
		assert.ok(options?.signal)
		signals.push(options.signal)
		const extra = questions.f0?.instructions.includes('return 42')
		return Promise.resolve({
			answers: { f0: { type: 'noul', noul: extra ? 0.94 : 0.55 } },
			ms: 1,
			inputTokens: 1
		})
	}
	const result = await run({ goal: 'loadBudget', judge: true })
	assert.equal(signals.length, 2)
	assert.equal(signals[0], signals[1])
	assert.match(result.text, /return 42/)
	assert.partialDeepStrictEqual(result.details, { decision: { status: 'expanded' } })
})

void test('conflicting, missing or unavailable scores leave the local answer intact', async (t) => {
	const { put, run, h } = project(t)
	put('a.ts', 'readStatus(1)')
	put('b.ts', 'readStatus(2)')
	h.config.apiKey = 'offline'
	const input = { goal: 'readStatus', judge: true, limit: 1 }
	for (const [a, b, reason] of [
		[0.86, 0.94, 'ambiguous'],
		[0.2, 1.01, 'invalid'],
		[0.3, 0.45, 'insufficient']
	] as const) {
		h.jev = () =>
			Promise.resolve({
				answers: { f0: { type: 'noul', noul: a }, f1: { type: 'noul', noul: b } },
				ms: 1,
				inputTokens: 1
			})
		assert.partialDeepStrictEqual((await run(input)).details, {
			decision: { status: 'abstained', reason },
			files: [{ path: 'a.ts' }]
		})
	}
	h.jev = () => Promise.resolve(null)
	assert.match((await run(input)).text, /abstained \(unavailable\)/)
	h.config.timeoutMs = 1
	h.jev = async (_what, _state, _questions, _ctx, options) => {
		assert.ok(options?.signal)
		await new Promise((resolve) => setTimeout(resolve, 10))
		return null
	}
	assert.match((await run(input)).text, /abstained \(budget\)/)
})

void test('a changed or cancelled snippet is never promoted as reviewed', async (t) => {
	const { put, run, h, cwd } = project(t)
	put('s.ts', 'queryStatus(1)')
	h.config.apiKey = 'offline'
	const input = { goal: 'queryStatus', judge: true }
	h.jev = () => {
		put('s.ts', 'queryStatus(12345)')
		return Promise.resolve({ answers: { f0: { type: 'noul', noul: 0.99 } }, ms: 1, inputTokens: 1 })
	}
	const { text } = await run(input)
	assert.match(text, /abstained \(changed\)/)
	assert.match(text, /queryStatus\(12345\)/)
	const controller = new AbortController()
	h.jev = () => {
		controller.abort()
		return Promise.resolve(null)
	}
	await assert.rejects(run(input, cwd, controller.signal), { name: 'AbortError' })
})

void test('mode, cancellation and schema guards reject before spawning rg', async (t) => {
	const { h, run, scans, cwd } = project(t)
	const goal = 'signalHandler'
	for (const input of [{ goal, limit: 7 }, { goal, terms: ['a\nb'] }, { goal: '  ' }])
		await assert.rejects(run(input))
	await assert.rejects(run({ goal }, cwd, AbortSignal.abort()), { name: 'AbortError' })
	for (const mode of ['off', 'log'] as const) {
		h.config.mode = mode
		await assert.rejects(run({ goal }), /requires Jev mode on/)
	}
	assert.deepEqual(scans, [])
})
