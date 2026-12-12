import assert from 'node:assert/strict'
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { ContextMemory } from './context.ts'
import { excerptsFor, termsIn } from './prefetch.ts'

function project(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'jev-context-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const cwd = join(root, 'project')
	mkdirSync(join(cwd, 'src'), { recursive: true })
	return { cwd, root, memory: new ContextMemory() }
}

void test('prefetch indexes only delivered matches, not headers, clipped text or other regions', (t) => {
	const { cwd, memory } = project(t)
	const path = './src/args:cli.ts'
	const lines = ['--verbose ' + 'x'.repeat(410) + 'clippedFlag', 'unreadFlag', '缓存失效']
	writeFileSync(join(cwd, path), lines.join('\n'))
	const parts = excerptsFor(
		cwd,
		[{ path, score: 1, matched: [{ term: '--verbose', at: 1, line: '--verbose' }] }],
		1,
		1
	)
	memory.remember(cwd, ['--verbose', 'clippedFlag', 'unreadFlag', 'args', '0001'], parts)
	const expected = ['./src/args:cli.ts:1-1']
	assert.deepEqual(memory.lookup(cwd, ['--verbose']), expected)
	assert.deepEqual(memory.lookup(cwd, termsIn('`./src/args:cli.ts`')), expected)
	for (const term of ['clippedFlag', 'unreadFlag', 'args', '0001', 'missing', '缓存失效']) {
		assert.deepEqual(memory.lookup(cwd, [term]), [])
		assert.deepEqual(memory.lookup(cwd, ['--verbose', term]), [])
	}
	assert.deepEqual(memory.lookup(cwd, []), [])
	memory.clear()
	assert.deepEqual(memory.lookup(cwd, ['--verbose']), [])
})

void test('disjoint excerpts retain their own anchors and never bridge undelivered lines', (t) => {
	const { cwd, memory } = project(t)
	const path = 'src/data.ts'
	writeFileSync(join(cwd, path), 'findRecord\n' + '\n'.repeat(40) + '缓存失效\n')
	const matched = [
		{ term: 'findRecord', at: 1, line: 'findRecord' },
		{ term: '缓存', at: 42, line: '缓存失效' }
	]
	const parts = excerptsFor(cwd, [{ path, score: 1, matched }], 1, 50)
	memory.remember(cwd, ['findRecord', '缓存'], parts)
	assert.deepEqual(memory.lookup(cwd, ['缓存']), ['./src/data.ts:27-42'])
	assert.deepEqual(memory.lookup(cwd, ['缓存', 'findRecord']), [
		'./src/data.ts:1-16',
		'./src/data.ts:27-42'
	])
	assert.deepEqual(memory.lookup(cwd, ['失效']), [])
})

void test('Pi offsets and continuation notices credit only verified symbols', (t) => {
	const { cwd, memory } = project(t)
	const path = 'src/engine.ts'
	const text = 'stopEngine()\r\nexport function startEngine() {}\r\nendEngine()\r\n'
	writeFileSync(join(cwd, path), text)
	memory.observeRead(
		cwd,
		{ path, offset: 2, limit: 1 },
		'export function startEngine() {}\r\n\n[2 more lines in file. Use offset=3 to continue.]'
	)
	assert.deepEqual(memory.lookup(cwd, ['startEngine']), ['./src/engine.ts:2-2'])
	assert.deepEqual(memory.lookup(cwd, termsIn('src/engine.ts')), ['./src/engine.ts:2-2'])
	assert.deepEqual(memory.lookup(cwd, ['stopEngine']), [])
	assert.deepEqual(memory.lookup(cwd, ['startEngine', 'endEngine']), [])
	memory.clear()
	memory.observeRead(
		cwd,
		{ path },
		'stopEngine()\n\n[Showing lines 1-1 of 4 (50KB limit). Use offset=2 to continue.]'
	)
	assert.deepEqual(memory.lookup(cwd, ['stopEngine']), ['./src/engine.ts:1-1'])
	assert.deepEqual(memory.lookup(cwd, ['startEngine']), [])
	memory.clear()
	memory.observeRead(cwd, { path: join(cwd, path) }, text)
	assert.deepEqual(memory.lookup(cwd, ['startEngine']), ['./src/engine.ts:1-3'])
})

void test('OMP raw, contextual and numbered reads preserve literal path colons', (t) => {
	const { cwd, memory } = project(t)
	const path = './src/arg:cli.ts'
	const text = 'beforeRead()\nstartEngine()\nstopEngine()\n'
	writeFileSync(join(cwd, path), text)
	for (const [selector, content] of [
		[':2-2:raw', 'startEngine()\n'],
		[':raw:2+1', 'startEngine()'],
		[':2', text],
		[':2-2', '1|beforeRead()\n2|startEngine()\n3|stopEngine()'],
		[':2', '[src/arg:cli.ts#1234]\n2:startEngine()']
	] as const) {
		memory.clear()
		memory.observeRead(cwd, { path: path + selector }, content)
		assert.deepEqual(memory.lookup(cwd, ['startEngine']), ['./src/arg:cli.ts:2-2'])
		assert.deepEqual(memory.lookup(cwd, ['beforeRead']), [])
	}
	memory.observeRead(cwd, { path: path + ':-1:raw' }, 'stopEngine()\n')
	assert.deepEqual(memory.lookup(cwd, ['stopEngine']), ['./src/arg:cli.ts:3-3'])
})

void test('a literal path colliding with a selector cannot be attributed to either file', (t) => {
	const { cwd, memory } = project(t)
	const path = 'src/record.ts'
	writeFileSync(join(cwd, path), 'parseRecord()\notherRecord()')
	writeFileSync(join(cwd, `${path}:1`), 'parseRecord()')
	memory.observeRead(cwd, { path: `${path}:1` }, 'parseRecord()')
	assert.deepEqual(memory.lookup(cwd, ['parseRecord']), [])
})

void test('malformed, ambiguous, stale or partial reads cannot prove a range', (t) => {
	const { cwd, memory } = project(t)
	const path = 'src/source.ts'
	const text = 'startEngine()\nstopEngine()'
	writeFileSync(join(cwd, path), text)
	for (const input of [
		null,
		{},
		{ path, offset: 0 },
		{ path, limit: 1.2 },
		{ path, rev: 'HEAD' },
		{ path: path + ':raw', offset: 1 }
	]) {
		memory.observeRead(cwd, input, text)
	}
	for (const output of [
		'startEngine()',
		'startEngine()\n…',
		'1:startEngine()\n2:bad()\n2:stopEngine()',
		'startEngine()\nstopEngine()\nextra'
	]) {
		memory.observeRead(cwd, { path }, output)
	}
	memory.observeRead(cwd, { path, offset: 2, limit: 1 }, 'startEngine()')
	assert.deepEqual(memory.lookup(cwd, [path]), [])
})

void test('ambiguous symbols, basenames and symbols in a different named file are misses', (t) => {
	const { cwd, memory } = project(t)
	mkdirSync(join(cwd, 'test'))
	const first = 'src/main.ts'
	const second = 'test/main.ts'
	const text = 'startEngine()'
	writeFileSync(join(cwd, first), text)
	writeFileSync(join(cwd, second), `${text}\nmockEngine()`)
	memory.observeRead(cwd, { path: first }, text)
	memory.observeRead(cwd, { path: second }, `${text}\nmockEngine()`)
	assert.deepEqual(memory.lookup(cwd, ['startEngine']), [])
	assert.deepEqual(memory.lookup(cwd, ['main.ts']), [])
	assert.deepEqual(memory.lookup(cwd, [first, 'mockEngine']), [])
	assert.deepEqual(memory.lookup(cwd, [first, 'startEngine']), ['./src/main.ts:1-1'])
})

void test('changed revisions, sibling membership, moves, deletes and cwd changes invalidate evidence', (t) => {
	const { cwd, root, memory } = project(t)
	const path = 'src/config.ts'
	const file = join(cwd, path)
	const text = 'loadConfig()'
	writeFileSync(file, text)
	memory.observeRead(cwd, { path }, text)
	assert.deepEqual(memory.lookup(root, ['loadConfig']), [])
	assert.deepEqual(memory.lookup(cwd, ['loadConfig']), ['./src/config.ts:1-1'])
	const old = statSync(file)
	writeFileSync(file, 'saveConfig()')
	utimesSync(file, old.atime, old.mtime)
	assert.deepEqual(memory.lookup(cwd, ['loadConfig']), [])
	writeFileSync(file, text)
	utimesSync(join(cwd, 'src'), 1, 1)
	memory.observeRead(cwd, { path }, text)
	writeFileSync(join(cwd, 'src/sibling.ts'), text)
	assert.deepEqual(memory.lookup(cwd, ['loadConfig']), [])
	memory.observeRead(cwd, { path }, text)
	renameSync(file, file + '.bak')
	assert.deepEqual(memory.lookup(cwd, [path]), [])
	renameSync(file + '.bak', file)
	memory.observeRead(cwd, { path }, text)
	rmSync(file)
	assert.deepEqual(memory.lookup(cwd, ['loadConfig']), [])
})

void test('rejects traversal, external, virtual, symlinked, oversized and binary files', (t) => {
	const { cwd, root, memory } = project(t)
	const text = 'outsideSource()'
	const outside = join(root, 'outside.ts')
	writeFileSync(outside, text)
	writeFileSync(join(cwd, 'src/index.ts'), text)
	symlinkSync(outside, join(cwd, 'link.ts'))
	symlinkSync(join(cwd, 'src'), join(cwd, 'linked'))
	writeFileSync(join(cwd, 'binary.ts'), `${text}\n\0`)
	writeFileSync(join(cwd, 'large.ts'), `${text}\n${'x'.repeat(205000)}`)
	for (const path of [
		outside,
		'../outside.ts',
		'src/../src/index.ts',
		'local://src/index.ts',
		'link.ts',
		'linked/index.ts',
		'binary.ts',
		'large.ts'
	]) {
		memory.observeRead(cwd, { path, limit: 1 }, text)
		assert.deepEqual(memory.lookup(cwd, ['outsideSource']), [])
	}
	memory.observeRead(cwd, { path: 'src/index.ts' }, text)
	renameSync(join(cwd, 'src'), join(cwd, 'moved'))
	symlinkSync(join(cwd, 'moved'), join(cwd, 'src'))
	assert.deepEqual(memory.lookup(cwd, ['outsideSource']), [])
})

void test('recently used ranges survive eviction, misses do not refresh them', (t) => {
	const { cwd, memory } = project(t)
	const path = 'src/values.ts'
	const lines = Array.from({ length: 33 }, (_, i) => `valueNumber${i}`)
	writeFileSync(join(cwd, path), lines.join('\n'))
	for (const [i, line] of lines.entries()) {
		if (i === 32) {
			assert.deepEqual(memory.lookup(cwd, ['valueNumber0']), ['./src/values.ts:1-1'])
			assert.deepEqual(memory.lookup(cwd, ['valueNumber1', 'newValue']), [])
		}
		memory.observeRead(cwd, { path, offset: i + 1, limit: 1 }, line)
	}
	assert.deepEqual(memory.lookup(cwd, ['valueNumber0']), ['./src/values.ts:1-1'])
	assert.deepEqual(memory.lookup(cwd, ['valueNumber1']), [])
	assert.deepEqual(memory.lookup(cwd, ['valueNumber32']), ['./src/values.ts:33-33'])
})
