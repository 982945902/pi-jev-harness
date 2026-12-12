import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

import { expandReadMany } from './read-many.ts'

async function run(source: string, read: (args: { path: string }) => unknown) {
	const code = expandReadMany(source)
	assert.ok(typeof code === 'string', source)
	const lines: string[] = []
	await runInNewContext(`(async () => { ${code} })()`, {
		tool: { read },
		print(line: string) {
			lines.push(line)
		}
	})
	return lines
}

function blocked(source: string, reason: RegExp) {
	const result = expandReadMany(source)
	assert.ok(result && typeof result === 'object' && result.block, source)
	assert.match(result.reason, reason, source)
}

void test('passes JSON paths and selectors unchanged to native read, including repeated paths', async () => {
	const paths = [
		'src/a.ts:1-30,45',
		'src/b.ts:12-20:raw',
		`paths: ['a',], maxCharsPerPath: 5,}`,
		'\\"trim?"\n',
		'"]); print("injected"); //',
		'src/a.ts:1-30,45'
	]
	const calls: string[] = []
	const lines = await run(`read_many(${JSON.stringify(paths)})`, ({ path }) => {
		calls.push(path)
		return { text: 'file body' }
	})
	assert.deepEqual(calls, paths)
	assert.deepEqual(
		lines,
		paths.map((path) => `${JSON.stringify(path)}\nfile body`)
	)
})

void test('accepts a trailing argument comma and escaped quotes in single-quoted paths', async () => {
	const read = ({ path }: { path: string }) => path
	assert.deepEqual(await run('read_many(["a","b"],)', read), ['"a"\na', '"b"\nb'])
	const source = String.raw`read_many (['it\'s "quoted"', 'a\"b', 'src\\', 'a\\\'b', '\u0061,]',], );`
	const paths = [`it's "quoted"`, 'a"b', 'src\\', `a\\'b`, 'a,]']
	assert.deepEqual(
		await run(source, read),
		paths.map((path) => `${JSON.stringify(path)}\n${path}`)
	)
})

void test('supports literal preview options and truncates only successful reads', async () => {
	const source = `read_many({
		paths: ['lines', 'long', 'exact', 'denied', 'sync', 'async', 'later',],
		maxCharsPerPath: 4,
	},)`
	const lines = await run(source, ({ path }) => {
		switch (path) {
			case 'lines':
				return { text: 'a\nbcde' }
			case 'long':
				return 'abcdef'
			case 'exact':
				return 'abcd'
			case 'denied':
				return { hasError: true, text: 'read approval denied\nreason' }
			case 'sync':
				throw new Error('read unavailable')
			case 'async':
				return Promise.reject(new Error('read failed'))
			default:
				return 'ok'
		}
	})
	assert.deepEqual(lines, [
		'"lines"\na\n\n[read_many preview: 4 characters omitted. Read a narrower range for more.]',
		'"long"\nabcd\n[read_many preview: 2 characters omitted. Read a narrower range for more.]',
		'"exact"\nabcd',
		'"denied"\nread approval denied\nreason',
		'"sync"\nError: read unavailable',
		'"async"\nError: read failed',
		'"later"\nok'
	])
})

void test('caps in-flight reads at four and refills available slots without reordering output', async () => {
	const first = Promise.withResolvers<void>()
	const paths = Array.from({ length: 12 }, (_, index) => `file${index}`)
	let active = 0
	let peak = 0
	let finished = 0
	const pending = run(`read_many(${JSON.stringify(paths)})`, async ({ path }) => {
		active++
		peak = Math.max(peak, active)
		if (path === paths[0]) await first.promise
		else await Promise.resolve()
		active--
		finished++
		return `contents of ${path}`
	})
	await setImmediate()
	const finishedBeforeFirst = finished
	first.resolve()
	const lines = await pending
	assert.equal(peak, 4)
	assert.equal(finishedBeforeFirst, paths.length - 1)
	assert.deepEqual(
		lines,
		paths.map((path) => `"${path}"\ncontents of ${path}`)
	)
})

void test('rejects expressions and malformed arguments with literal and computed path guidance', () => {
	for (const args of [
		'',
		'  ',
		'files',
		'[path]',
		'["a" + "b"]',
		'[`a${value}`]',
		'[...files]',
		'["a"], ["b"]',
		"['bad\\'quote]",
		'["a",,]',
		'{paths:["a"],maxCharsPerPath:limit()}',
		'{["paths"]:["a"],maxCharsPerPath:5}'
	]) {
		blocked(`read_many(${args})`, /literal.*tool\.read/)
	}
})

void test('rejects empty or invalid paths and invalid preview limits', () => {
	for (const args of [
		'[]',
		'[""]',
		'["a", "   "]',
		'["a",null]',
		'[1]',
		'null',
		'"x"',
		'{paths:[],maxCharsPerPath:4}',
		'{maxCharsPerPath:4}'
	]) {
		blocked(`read_many(${args})`, /non-empty path/)
	}
	blocked('read_many({paths:["a"]})', /positive integer/)
	for (const limit of ['-1', '0', '1.5', '9007199254740992', '"5"', 'null']) {
		blocked(`read_many({"paths":["a"],"maxCharsPerPath":${limit}})`, /positive integer/)
	}
})

void test('leaves ordinary JavaScript and embedded calls alone', () => {
	for (const code of [
		'',
		'await tool.read({ path })',
		'print(read_many(["a"]))',
		'const data = read_many(["a"])',
		'read_many(["a"]); const n = 1'
	]) {
		assert.equal(expandReadMany(code), undefined)
	}
})
