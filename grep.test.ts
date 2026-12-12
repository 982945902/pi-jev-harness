import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createGrepTool } from '@earendil-works/pi-coding-agent'
import * as zod from '@oh-my-pi/omptype/zod'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { registerJevGrep } from './grep.ts'
import { testHarness } from './hooks.fixture.ts'

type GrepTool = {
	parameters: { parse(input: unknown): unknown }
	execute(
		id: string,
		input: unknown,
		signal: undefined,
		update: undefined,
		ctx: { cwd: string }
	): Promise<{ content: { text: string }[]; details?: unknown }>
}

function fixture(cwd: string, factory = createGrepTool) {
	const calls: string[] = []
	const h = testHarness(
		calls,
		{
			f0: { type: 'noul', noul: 0.6 },
			f1: { type: 'noul', noul: 0.7 },
			f2: { type: 'noul', noul: 0.9 }
		},
		[]
	)
	let tool: GrepTool | undefined
	const api = {
		zod,
		registerTool(definition: unknown) {
			// SAFETY: the fixture uses the registered tool's own input parser.
			tool = definition as GrepTool
		}
	}
	// SAFETY: this tool only needs the schema builder and registration API.
	registerJevGrep(api as ExtensionAPI, h, factory)

	async function run() {
		assert.ok(tool)
		const input = tool.parameters.parse({ goal: 'locate openWarehouse', pattern: 'openWarehouse' })
		return tool.execute('grep', input, undefined, undefined, { cwd })
	}

	return { run, calls }
}

void test('Pi grep ranks distinct visible files and retains every original line', async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-grep-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	const { run, calls } = fixture(cwd)
	writeFileSync(
		join(cwd, 'worker:input.ts'),
		'openWarehouse(1)\nopenWarehouse(2)\nopenWarehouse(3)\n'
	)
	writeFileSync(join(cwd, 'more.ts'), 'openWarehouse(4)\n')
	assert.equal((await run()).content.length, 1)
	assert.equal(calls.length, 0)
	writeFileSync(join(cwd, 'last.ts'), 'openWarehouse(5)\n')
	const [ranking, original] = (await run()).content
	assert.deepEqual(calls, ['grep_rank'])
	assert.match(ranking?.text ?? '', /Jev ranked 3 files/)
	assert.match(ranking?.text ?? '', /worker:input\.ts/)
	assert.doesNotMatch(ranking?.text ?? '', /openWarehouse\(3\)/)
	assert.match(original?.text ?? '', /worker:input\.ts:3: openWarehouse\(3\)/)
})

void test('OMP headers preserve scoped file names, original results and limit notices', async () => {
	const text =
		'# src/\n## a.ts\n*3|openWarehouse(1)\n## b.ts\n*8|openWarehouse(2)\n## c.ts\n*2|openWarehouse(3)\n[match limit reached]'
	const details = { files: ['src/a.ts', 'src/b.ts', 'src/c.ts'], matchLimitReached: 3 }
	const { run } = fixture('.', (cwd) => ({
		...createGrepTool(cwd),
		execute: async () => ({ content: [{ type: 'text', text }], details })
	}))
	const result = await run()
	assert.match(result.content[0]?.text ?? '', /1\. "src\/c\.ts"\n   \*2\|openWarehouse\(3\)/)
	assert.equal(result.content[1]?.text, text)
	assert.deepEqual(result.details, details)
})
