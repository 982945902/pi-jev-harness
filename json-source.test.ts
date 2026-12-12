import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { readProjectJson } from './json-source.ts'

void test('JSON snapshots accept a complete document at the byte limit and reject oversized or broken documents', async (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'jev-json-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const path = join(dir, 'sample.json')
	const bytes = 4 * 1024 * 1024
	const sample = '[1]'.padEnd(bytes, ' ')
	writeFileSync(path, sample)
	assert.deepEqual(await readProjectJson(dir, 'sample.json'), [1])
	writeFileSync(path, sample + ' ')
	await assert.rejects(readProjectJson(dir, 'sample.json'), /4 MiB/)
	writeFileSync(path, Buffer.from([34, 255, 34]))
	await assert.rejects(readProjectJson(dir, 'sample.json'), /UTF-8/)
	writeFileSync(path, '{"incomplete":')
	await assert.rejects(readProjectJson(dir, 'sample.json'), /complete UTF-8/)
	writeFileSync(path, '{}')
	symlinkSync(path, join(dir, 'alias.json'))
	await assert.rejects(readProjectJson(dir, 'alias.json'), /symlink|symbolic|project/i)
	await assert.rejects(readProjectJson(dir, 'sample.json', AbortSignal.abort()), {
		name: 'AbortError'
	})
})
