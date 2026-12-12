import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { extractEvidence } from './extract.ts'

const source = 'app.log'

const goal = '提取首次异常、错误原因和关联请求'

function project(t: TestContext, content: string | Buffer) {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-extract-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	writeFileSync(join(cwd, source), content)
	return cwd
}

void test('a late first exception, its cause and the earlier exact trace survive a tight limit', async (t) => {
	const text = [
		'GET /unrelated traceId=abc-1234',
		'{"trace_id":"abc-123","requestId":"r1","path":"/payment"}',
		'GET /other request_id=abc-123',
		'INFO stream healthy\r\n'.repeat(20000) + 'before',
		'ERROR traceId=abc-123 java.lang.IllegalStateException: failed',
		'    at Main.main(Main.java:20)',
		'Caused by: java.io.IOException: socket closed',
		'ERROR java.lang.IllegalStateException: later',
		'ERROR timeout'
	].join('\r\n')
	const cwd = project(t, text)
	const result = await extractEvidence(cwd, { source, goal, limit: 3 })
	assert.equal(result.source, source)
	assert.equal(result.coverage.bytes, Buffer.byteLength(text))
	assert.equal(result.coverage.lines, 20009)
	assert.equal(result.matches, 4)
	assert.equal(result.related, 1)
	assert.equal(result.truncated, true)
	assert.deepEqual(
		result.snippets.map(({ line, kind }) => [line, kind]),
		[
			[2, 'related'],
			[20005, 'exception'],
			[20007, 'cause']
		]
	)
	assert.match(result.snippets[0]?.text ?? '', /payment/)
	assert.match(result.snippets[2]?.text ?? '', /socket closed$/)
})

void test('uses preceding request metadata when the stack line lacks an ID', async (t) => {
	const cwd = project(
		t,
		[
			'POST /orders X-Request-Id: REQ-42',
			'unrelated',
			'开始处理 请求编号：REQ-42',
			'订单异常',
			'错误原因：库存不足',
			'结束 req_id=REQ-42'
		].join('\n')
	)
	const result = await extractEvidence(cwd, {
		source,
		goal: 'Find first exception, root cause and related requests',
		limit: 6
	})
	assert.deepEqual(
		result.snippets.map((s) => s.line),
		[1, 3, 4, 5, 6]
	)
	assert.equal(result.snippets.find((s) => s.line === 4)?.kind, 'exception')
	assert.equal(result.snippets.find((s) => s.line === 5)?.kind, 'cause')
	assert.equal(result.truncated, false)
})

const checkout = { source, goal: '定位支付失败根因', terms: ['checkout'], context: 0 }

void test('follows a nested stack and gives the last cause priority over its wrappers', async (t) => {
	const text = [
		'ERROR requestId=A checkout failed',
		'Caused by: PaymentException',
		'    at Payment.charge(Payment.java:12)',
		'Caused by: SocketTimeoutException',
		'ERROR requestId=B unrelated failure',
		'Caused by: PermissionDeniedException'
	].join('\n')
	const cwd = project(t, text)
	const result = await extractEvidence(cwd, { ...checkout, limit: 3 })
	assert.deepEqual(
		result.snippets.map(({ line, kind }) => [line, kind]),
		[
			[1, 'error'],
			[2, 'cause'],
			[4, 'cause']
		]
	)
	assert.equal(result.matches, 1)
	assert.equal(result.related, 0)
	assert.equal(result.coverage.lines, 6)
	assert.equal(result.coverage.bytes, Buffer.byteLength(text))
	assert.equal(result.truncated, false)
	const tight = await extractEvidence(cwd, { ...checkout, limit: 2 })
	assert.deepEqual(
		tight.snippets.map((s) => s.line),
		[1, 4]
	)
	assert.equal(tight.truncated, true)
})

void test('a new incident closes the stack even before its first cause', async (t) => {
	for (const boundary of [
		'ERROR unrelated failure',
		'INFO requestId=B started',
		'ERROR another failure reason: invalid token',
		'Caused by: WrongRequestException req_id=B traceId=T',
		'    at Payment.retry() traceId=other requestId=A'
	]) {
		const cwd = project(t, `ERROR checkout requestId=A traceId=T\n${boundary}\nCaused by: Denied`)
		const result = await extractEvidence(cwd, checkout)
		assert.deepEqual(
			result.snippets.map((s) => s.line),
			[1],
			boundary
		)
	}
})

void test('a tagged cause binds subsequent untagged stack lines to one request', async (t) => {
	const cwd = project(
		t,
		[
			'ERROR checkout',
			'Caused by: PaymentException requestId=A',
			'    ... 3 more',
			'Caused by: Timeout',
			'Caused by: PermissionDeniedException requestId=B',
			'Caused by: unrelated'
		].join('\n')
	)
	const result = await extractEvidence(cwd, checkout)
	assert.deepEqual(
		result.snippets.map((s) => s.line),
		[1, 2, 4]
	)
})

void test('a request ID learned on the stack disambiguates a shared trace', async (t) => {
	const cwd = project(
		t,
		[
			'ERROR checkout traceId=T',
			'Caused by: outer traceId=T requestId=A',
			'Caused by: timeout requestId=A',
			'Caused by: denied traceId=T requestId=B',
			'Caused by: unrelated'
		].join('\n')
	)
	const result = await extractEvidence(cwd, checkout)
	assert.deepEqual(
		result.snippets.map((s) => s.line),
		[1, 2, 3]
	)
	assert.equal(result.related, 1)
})

void test('a shared ID survives nested direct matches without double-counting a line', async (t) => {
	const cwd = project(
		t,
		[
			'POST /pay req_id=A',
			'ERROR checkout requestId=A',
			'Caused by: checkout rejected requestId=A',
			'Caused by: checkout timeout'
		].join('\n')
	)
	const result = await extractEvidence(cwd, { ...checkout, limit: 3 })
	assert.deepEqual(
		result.snippets.map((s) => s.line),
		[1, 2, 4]
	)
	assert.equal(result.matches, 3)
	assert.equal(result.related, 2)
	assert.equal(result.truncated, true)
	const all = await extractEvidence(cwd, { ...checkout, limit: 4 })
	assert.deepEqual(
		all.snippets.map((s) => s.line),
		[1, 2, 3, 4]
	)
	assert.equal(all.truncated, false)
})

void test('the anonymous cause window stays fixed while exact IDs can match farther away', async (t) => {
	const cwd = project(
		t,
		'ERROR checkout reqId=A\n' + 'Caused by: wrapper\n'.repeat(100) + 'Caused by: outside'
	)
	const result = await extractEvidence(cwd, { ...checkout, limit: 2 })
	assert.deepEqual(
		result.snippets.map((s) => s.line),
		[1, 101]
	)
	assert.equal(result.truncated, true)
	const remote = project(
		t,
		'ERROR checkout reqId=A\n' + 'INFO unrelated\n'.repeat(120) + 'requestId=A root cause: timeout'
	)
	const exact = await extractEvidence(remote, { ...checkout, limit: 2 })
	assert.deepEqual(
		exact.snippets.map((s) => [s.line, s.kind]),
		[
			[1, 'error'],
			[122, 'cause']
		]
	)
	assert.equal(exact.related, 1)
})

void test('literal alternatives keep rare matches after many common lines and ignore regex syntax', async (t) => {
	const cwd = project(t, 'common\n'.repeat(20000) + 'ERROR x42\nrare X[42]\n')
	const result = await extractEvidence(cwd, {
		source,
		goal: 'Find common or rare items',
		terms: ['common', 'x[42]'],
		limit: 2,
		context: 0
	})
	assert.equal(result.matches, 20001)
	assert.equal(result.truncated, true)
	assert.deepEqual(
		result.snippets.map((s) => s.line),
		[1, 20002]
	)
})

void test('general Chinese and English keywords select original lines and merge overlapping context', async (t) => {
	const cwd = project(t, 'start\r\n缓存失效\r\n\r\n缓存失效\r\nRelease notes\r\nend\r\n')
	const result = await extractEvidence(cwd, { source, goal: '提取缓存失效' })
	assert.equal(result.matches, 2)
	assert.equal(result.coverage.lines, 6)
	assert.deepEqual(
		result.snippets.map((s) => s.text),
		['start', '缓存失效', '', '缓存失效', 'Release notes']
	)
	const english = await extractEvidence(cwd, { source, goal: 'Find Release notes', context: 0 })
	assert.deepEqual(
		english.snippets.map((s) => s.line),
		[5]
	)
	const absent = await extractEvidence(cwd, { source, goal: 'Find deployment status' })
	assert.deepEqual(absent.snippets, [])
	assert.equal(absent.truncated, false)
})

void test('split Unicode survives decoding and the snippet centers on the match', async (t) => {
	const cwd = project(t, 'x'.repeat(65530) + '\r\nabc𠮷重要内容' + '𠮷'.repeat(500) + '\n')
	const result = await extractEvidence(cwd, { source, goal: '提取', terms: ['𠮷重要'], context: 0 })
	assert.equal(result.coverage.lines, 2)
	assert.equal(result.snippets[0]?.line, 2)
	assert.match(result.snippets[0]?.text ?? '', /^abc𠮷重要内容𠮷+…$/u)
	assert.equal(result.truncated, true)
})

void test('reports partial search of a giant line without losing the next line', async (t) => {
	const cwd = project(t, 'a'.repeat(1000000) + 'hidden\n' + 'b'.repeat(1000) + 'visible')
	const result = await extractEvidence(cwd, { source, goal: 'Find hidden and visible', context: 0 })
	assert.equal(result.coverage.clippedLines, 1)
	assert.equal(result.coverage.lines, 2)
	assert.equal(result.matches, 1)
	assert.equal(result.truncated, true)
	assert.equal(result.snippets[0]?.line, 2)
	assert.match(result.snippets[0]?.text ?? '', /^…b{1,400}visible$/)
})

void test('a single-line budget always retains the exception over earlier context', async (t) => {
	const cwd = project(
		t,
		'GET / reqId=r1\nFailed request\nRangeError: bad reqId=r1\nCaused by: code 32'
	)
	const result = await extractEvidence(cwd, { source, goal, limit: 1 })
	assert.deepEqual(
		result.snippets.map((s) => s.line),
		[3]
	)
	assert.equal(result.truncated, true)
})

void test('rejects missing, non-file and escaping sources including parent symlinks', async (t) => {
	const cwd = project(t, 'text')
	symlinkSync(source, join(cwd, 'alias'))
	symlinkSync(cwd, join(cwd, 'link'))
	for (const path of ['absent', '.', '../app.log', join(cwd, source), 'alias', 'link/app.log']) {
		await assert.rejects(
			extractEvidence(cwd, { source: path, goal }),
			/ENOENT|regular file|relative path|symbolic link/
		)
	}
})

void test('rejects malformed UTF-8 and binary content even after enough matches', async (t) => {
	for (const bytes of [Buffer.from([0xff, 0xfa]), Buffer.from('ERROR\n'.repeat(12000) + '\0')]) {
		const cwd = project(t, bytes)
		await assert.rejects(extractEvidence(cwd, { source, goal, limit: 1 }), /binary/)
	}
})

void test('supports cancellation before and during extraction', async (t) => {
	const cwd = project(t, 'INFO line\n'.repeat(20000))
	const controller = new AbortController()
	const run = () => extractEvidence(cwd, { source, goal }, controller.signal)
	const pending = run()
	controller.abort()
	await assert.rejects(pending, { name: 'AbortError' })
	await assert.rejects(run(), { name: 'AbortError' })
})
