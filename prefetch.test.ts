import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { relevanceQuestions } from './jev.ts'
import {
	definitionExcerpt,
	discoverFiles,
	excerptsFor,
	localSearch,
	rankFiles,
	termsIn
} from './prefetch.ts'
import type { Excerpt } from './types.ts'

function project(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), 'jev-prefetch-'))
	t.after(() => rmSync(cwd, { recursive: true, force: true }))
	mkdirSync(join(cwd, 'src'))
	const sent = new Map<string, Excerpt>()
	const scans: string[][] = []
	const rg = localSearch(cwd)
	const search = (args: string[]) => {
		scans.push(args)
		return rg(args)
	}
	return { cwd, sent, scans, search }
}

void test('a single scan matches Chinese prompts, literal flags and filenames containing colons', async (t) => {
	const { cwd, sent, scans, search } = project(t)
	writeFileSync(join(cwd, 'src/args:cli.ts'), '缓存失效\n--verbose\n')
	const terms = termsIn('帮我看看缓存失效 `--verbose`')
	const files = await discoverFiles(cwd, terms, search, sent)
	assert.equal(scans.length, 1)
	assert.ok(files && files.length === 1)
	const [file] = files
	assert.ok(file?.path.endsWith('args:cli.ts'))
	assert.ok(file?.matched.some((hit) => hit.term === '--verbose' && hit.at === 2))
	assert.ok(file?.matched.some((hit) => hit.at === 1 && /\p{Script=Han}/u.test(hit.term)))
	const chinese = await discoverFiles(cwd, termsIn('缓存失效'), search, sent)
	assert.equal(chinese?.[0]?.path, file?.path)
})

void test('Chinese technical terms survive segmentation into individual characters', async (t) => {
	const { cwd, sent, search } = project(t)
	writeFileSync(join(cwd, 'store.ts'), '// 缓存过期时间\n')
	const files = await discoverFiles(cwd, termsIn('缓存失效逻辑在哪里实现？'), search, sent)
	assert.ok(files?.[0]?.matched.some((hit) => hit.term === '缓存'))
})

void test('a missing match is empty while a failed search remains an error', async (t) => {
	const { cwd, sent, search } = project(t)
	writeFileSync(join(cwd, 'store.ts'), 'const store = new Map()\n')
	assert.deepEqual(await discoverFiles(cwd, ['absent'], search, sent), [])
	await assert.rejects(search(['--no-config', '--unknown-jev-option']), { code: 2 })
})

void test('an explicit directory must match before the named-file shortcut suppresses search', async (t) => {
	const { cwd, sent, scans, search } = project(t)
	writeFileSync(join(cwd, 'src/parser.ts'), 'export function parser() {}')
	for (const prompt of ['read src/parser.ts', 'read `./src/parser.ts`', 'read parser.ts']) {
		assert.equal(await discoverFiles(cwd, termsIn(prompt), search, sent), null)
	}
	assert.ok(scans.every((args) => args.includes('--files')))
	const found = await discoverFiles(cwd, termsIn('read wrong/parser.ts'), search, sent)
	assert.ok(found?.[0]?.path.endsWith('src/parser.ts'))
})

void test('machine-wide directories never invoke a project search', async () => {
	for (const cwd of ['/', tmpdir(), '/tmp', homedir()]) {
		const files = await discoverFiles(
			cwd,
			['engine'],
			() => assert.fail('unexpected scan'),
			new Map()
		)
		assert.deepEqual(files, [])
	}
})

void test('common terms do not crowd out a rare matching file', async (t) => {
	const { cwd, search, sent } = project(t)
	for (let i = 0; i < 24; i++) writeFileSync(join(cwd, `common${i}.ts`), 'shared\n')
	writeFileSync(join(cwd, 'unique.ts'), 'shared\nuniqueSymbol\n')
	const files = await discoverFiles(cwd, ['shared', 'uniqueSymbol'], search, sent)
	assert.deepEqual(
		files?.map((file) => file.matched.map((hit) => hit.term)),
		[['uniqueSymbol']]
	)
})

void test('symbol lookup discards format noise and distinguishes a declaration from imports and longer names', async (t) => {
	const { cwd, search, sent } = project(t)
	for (let i = 0; i < 12; i++) writeFileSync(join(cwd, `format${i}.ts`), 'JSON.stringify(value)\n')
	writeFileSync(join(cwd, 'src/cache.ts'), 'export class EntryCache {\n  size = 20\n}\n')
	writeFileSync(join(cwd, 'src/caller.ts'), 'import { EntryCache } from "./cache"\n')
	writeFileSync(join(cwd, 'similar.ts'), 'class EntryCacheV2 {}\n')
	const terms = termsIn('查找 EntryCache 的实现，返回 JSON 对象')
	const files = await discoverFiles(cwd, terms, search, sent)
	assert.ok(files)
	assert.deepEqual(
		files.map((file) => file.path),
		['./src/cache.ts', './src/caller.ts']
	)
	const part = definitionExcerpt(cwd, files, 2)
	assert.equal(part?.path, './src/cache.ts')
	assert.match(part?.content ?? '', /size = 20/)
	assert.deepEqual(part?.ranges, [{ start: 1, end: 2 }])
	writeFileSync(join(cwd, 'src/cache.ts'), 'const item = new EntryCache()\n')
	assert.equal(definitionExcerpt(cwd, files, 30), null)
})

void test('multiple identifiers or competing declarations require ranking', async (t) => {
	const { cwd, search, sent } = project(t)
	writeFileSync(
		join(cwd, 'one.ts'),
		'export function checkValue() {}\nconst parseValue = () => 0\n'
	)
	writeFileSync(join(cwd, 'two.ts'), 'function checkValue() {}\n')
	for (const terms of [['checkValue'], ['checkValue', 'parseValue']]) {
		const files = await discoverFiles(cwd, terms, search, sent)
		assert.ok(files && files.length === 2)
		assert.equal(definitionExcerpt(cwd, files, 30), null)
	}
})

void test('ranker can abstain on a single weak match and ignores invalid scores independently', async (t) => {
	const { cwd, search, sent } = project(t)
	writeFileSync(join(cwd, 'weak.ts'), 'incidental')
	const files = await discoverFiles(cwd, ['incidental'], search, sent)
	assert.ok(files?.[0])
	const { first } = relevanceQuestions([files[0].path])
	assert.ok(first?.type === 'choice')
	assert.equal(first.criteria.f0, files[0].path)
	assert.ok(first.criteria.none)
	const no = rankFiles(files, {
		first: { type: 'choice', choice: 'none', confidence: 0.99, probabilities: {} },
		f0: { type: 'noul', noul: 0.05 }
	})
	assert.deepEqual(excerptsFor(cwd, no, 2, 10), [])
	const valid = { ...files[0], path: 'other.ts' }
	const ranked = rankFiles([...files, valid], {
		first: { type: 'choice', choice: 'f0', confidence: 1, probabilities: {} },
		f0: { type: 'noul', noul: 2 },
		f1: { type: 'noul', noul: 0.9 }
	})
	assert.deepEqual(
		ranked.map((file) => file.path),
		['other.ts']
	)
})

void test('a vanished top candidate yields its slot to a match beyond 64 KiB', async (t) => {
	const { cwd, search, sent } = project(t)
	const deleted = join(cwd, 'a.ts')
	writeFileSync(deleted, 'lateMatch')
	writeFileSync(
		join(cwd, 'b.ts'),
		`${'a'.repeat(90)}\n`.repeat(1000) + 'lateMatch\nsecondHit\nlast\n'
	)
	const files = await discoverFiles(cwd, ['lateMatch', 'secondHit'], search, sent)
	assert.equal(files?.length, 2)
	rmSync(deleted)
	const ranked = (files ?? []).map((file) => ({
		...file,
		score: file.path.endsWith('a.ts') ? 1 : 0.9
	}))
	ranked.sort((a, b) => b.score - a.score)
	const [excerpt] = excerptsFor(cwd, ranked, 1, 5)
	assert.ok(excerpt?.hasMoreLines)
	assert.deepEqual(excerpt.ranges, [{ start: 999, end: 1003 }])
	assert.match(excerpt.content, /1001  lateMatch\n1002  secondHit/)
})

void test('unchanged delivered lines are skipped while distant and changed code remains eligible', async (t) => {
	const { cwd, search, sent } = project(t)
	const path = join(cwd, 'src/engine.ts')
	writeFileSync(path, 'firstTerm\noverlap\n' + '\n'.repeat(90) + 'secondTerm\n')
	const files = await discoverFiles(cwd, ['firstTerm'], search, sent)
	assert.ok(files?.[0])
	const [part] = excerptsFor(cwd, [{ ...files[0], score: 1 }], 1, 120)
	assert.ok(part)
	sent.set(part.path, part)
	assert.deepEqual(await discoverFiles(cwd, ['overlap'], search, sent), [])
	const next = await discoverFiles(cwd, ['secondTerm'], search, sent)
	assert.equal(next?.[0]?.matched[0]?.at, 93)
	writeFileSync(path, 'updated firstTerm\n')
	const updated = await discoverFiles(cwd, ['firstTerm'], search, sent)
	assert.equal(updated?.[0]?.matched[0]?.line, 'updated firstTerm')
})
