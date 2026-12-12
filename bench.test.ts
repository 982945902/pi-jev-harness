import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { offline, trialCli } from './bench.fixture.ts'
import { isRecord, type Prompt, type Run } from './bench/lib.ts'

const prompt: Prompt = {
	id: 'custom',
	kind: 'named',
	prompt: 'Read the example',
	expect: ['tail fact']
}

const sample: Run = {
	id: prompt.id,
	kind: prompt.kind,
	arm: 'harness',
	run: 1,
	wallMs: 200,
	modelCalls: 1,
	inputTokens: 40,
	outputTokens: 20,
	cacheRead: 30,
	cacheWrite: 10,
	toolCalls: 1,
	toolNames: ['read'],
	jevCalls: 1,
	jevTokens: 42,
	jevMs: 50,
	pass: true,
	finalAnswer: 'tail fact',
	factScores: [1]
}

function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), 'bench-test-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const agent = join(dir, '.pi', 'agent')
	mkdirSync(agent, { recursive: true })
	writeFileSync(
		join(agent, 'jev-harness.json'),
		JSON.stringify({
			apiKey: 'offline',
			baseUrl: 'https://offline.invalid',
			model: 'offline-judge'
		})
	)
	const saved = join(dir, 'saved.json')
	const prompts = join(dir, 'prompts.json')
	const output = join(dir, 'results')
	const run = (...args: string[]) =>
		spawnSync(
			process.execPath,
			[
				'--import',
				`data:text/javascript,${encodeURIComponent(offline)}`,
				join(import.meta.dirname, 'bench.ts'),
				...args
			],
			{ cwd: dir, encoding: 'utf8', env: { HOME: dir, PATH: dir, TMPDIR: dir }, timeout: 5000 }
		)
	const live = () =>
		run(
			'--repo',
			dir,
			'--prompts',
			prompts,
			'--runs',
			'1',
			'--parallel',
			'2',
			'--out',
			output,
			'--tools',
			'read,grep,find,ls'
		)
	const result = () => {
		const [name] = readdirSync(output)
		assert.ok(name)
		const record: unknown = JSON.parse(readFileSync(join(output, name), 'utf8'))
		assert.ok(isRecord(record) && Array.isArray(record.runs) && record.runs.every(isRecord))
		return { runs: record.runs, grader: record.grader }
	}
	return { dir, saved, prompts, run, live, result }
}

void test('report matches id and repetition, separates reads from input and keeps misses distinct from errors', (t) => {
	const { saved, run } = fixture(t)
	const plain = {
		...sample,
		arm: 'plain',
		wallMs: 100,
		inputTokens: 10,
		jevTokens: 0,
		pass: false,
		factScores: [0]
	}
	const data = JSON.stringify({
		runs: [
			{ ...sample, id: 'other', inputTokens: 1000 },
			{ ...plain, run: 3, inputTokens: 700 },
			{ ...sample, run: 2, inputTokens: 400, stopReason: 'aborted' },
			plain,
			sample,
			{ ...plain, run: 2, inputTokens: 200 }
		]
	})
	writeFileSync(saved, data)
	const out = run('--report', saved)
	assert.equal(out.status, 0, out.stderr)
	assert.ok(
		out.stdout.includes('| All | harness | 3 | 66.7% | 0 | 1 | 200 | 400 | 20 | 30 | 10 | 42 | 1 |')
	)
	assert.ok(
		out.stdout.includes(
			'| All | paired Δ | 2 | 50.0 pp | -2 | 1 | 100 | 115 | 0 | 0 | 0 | 42 | 0 |'
		)
	)
	assert.match(out.stdout, /custom #2 harness: aborted/)
	assert.match(out.stdout, /custom #1 plain: fact check failed/)
	assert.match(out.stdout, /Grader Jev tokens: not recorded/)
	assert.equal(readFileSync(saved, 'utf8'), data)
	writeFileSync(saved, JSON.stringify({ runs: [sample, { ...plain, run: 2 }] }))
	const unmatched = run('--report', saved)
	assert.equal(unmatched.status, 0, unmatched.stderr)
	assert.ok(unmatched.stdout.includes('| All | paired Δ | 0 | — |'))
})

void test('report rejects malformed metrics and ambiguous duplicate runs', (t) => {
	const { saved, run } = fixture(t)
	for (const runs of [
		[{ ...sample, cacheWrite: '0' }],
		[{ ...sample, run: 0 }],
		[sample, sample]
	]) {
		writeFileSync(saved, JSON.stringify({ runs }))
		const out = run('--report', saved)
		assert.equal(out.status, 1)
		assert.match(out.stderr, /invalid run|duplicate run/)
	}
})

void test('regrade uses embedded facts or explicit override and rejects a malformed verdict without overwriting', (t) => {
	const { saved, prompts, run } = fixture(t)
	writeFileSync(saved, JSON.stringify({ prompts: [prompt], runs: [sample] }))
	const embedded = run('--regrade', saved)
	assert.equal(embedded.status, 0, embedded.stderr)
	assert.match(embedded.stdout, /100\.0%/)
	writeFileSync(prompts, JSON.stringify([{ ...prompt, expect: ['another fact'] }]))
	const overridden = run('--regrade', saved, '--prompts', prompts)
	assert.equal(overridden.status, 0, overridden.stderr)
	assert.match(overridden.stdout, /fact check failed \[0\]/)
	const before = readFileSync(saved, 'utf8')
	writeFileSync(prompts, JSON.stringify([{ ...prompt, expect: ['malformed'] }]))
	const malformed = run('--regrade', saved, '--prompts', prompts)
	assert.equal(malformed.status, 1)
	assert.match(malformed.stderr, /expected a noul probability/)
	assert.equal(readFileSync(saved, 'utf8'), before)
})

void test('legacy regrade skips failed executions even with old passing scores and partial text', (t) => {
	const { saved, run } = fixture(t)
	const legacy = { ...sample, id: 'named-tick-loop' }
	writeFileSync(
		saved,
		JSON.stringify({
			runs: [
				{ ...legacy, exitCode: 9 },
				{ ...legacy, run: 2, stopReason: 'error' },
				{ ...legacy, run: 3, stopReason: 'aborted' },
				{ ...legacy, run: 4, finalAnswer: '  ' },
				{ ...legacy, run: 5, stopReason: 'length' }
			]
		})
	)
	const out = run('--regrade', saved)
	assert.equal(out.status, 0, out.stderr)
	assert.match(out.stdout, /5 \| 0\.0% \| 0 \| 5/)
	assert.match(out.stdout, /incomplete response \(length\)/)
	assert.match(out.stdout, /Grader Jev tokens: 0 /)
})

void test('parallel children use unique logs, charge only Jev attempts, and grade the full answer', (t) => {
	const { dir, prompts, live, result } = fixture(t)
	writeFileSync(prompts, JSON.stringify([prompt, { ...prompt, id: 'second', prompt: 'second' }]))
	writeFileSync(
		join(dir, 'pi'),
		`#!${process.execPath}
const fs = require('node:fs')
const args = process.argv
if (args[args.indexOf('--tools')+1] !== 'read,grep,find,ls') process.exit(1)
const log = process.env.PI_JEV_BENCH_LOG
if (log) {
	fs.appendFileSync('logs', log + '\\n')
	const tokens = args.includes('second') ? 22 : 11
	const entries = [
		{what:'prefetch',questions:2,ms:10,error:'timeout'},
		{what:'prefetch',questions:2,ms:15,tokens},
		{what:'delegate',tokens:{input:700},ms:20},
		{what:'summary',tokens:900,ms:20}
	]
	fs.writeFileSync(log, entries.map(x=>JSON.stringify(x)).join('\\n')+'\\n{')
}
const end = (text) => console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text}],usage:{input:10,output:5,cacheRead:3,cacheWrite:1}}}))
end('intermediate')
console.log(JSON.stringify({type:'tool_execution_start',toolName:'read'}))
end('x'.repeat(2100)+'tail fact')
`,
		{ mode: 0o700 }
	)
	const out = live()
	assert.equal(out.status, 0, out.stderr)
	const logs = readFileSync(join(dir, 'logs'), 'utf8').trim().split('\n')
	assert.equal(new Set(logs).size, 2)
	assert.ok(logs.every((path) => !existsSync(path)))
	const { runs, grader } = result()
	assert.equal(runs.length, 4)
	assert.ok(isRecord(grader))
	assert.equal(grader.tokens, 28)
	assert.match(out.stdout, /Jev request failures: 2\/4 across 2 measured harness runs/)
	for (const row of runs) {
		assert.equal(row.pass, true)
		assert.deepEqual(
			[row.inputTokens, row.outputTokens, row.cacheRead, row.cacheWrite, row.toolCalls],
			[20, 10, 6, 2, 1]
		)
		const tokens = row.id === 'second' ? 22 : 11
		assert.deepEqual(
			[row.jevCalls, row.jevTokens, row.jevMs],
			row.arm === 'harness' ? [2, tokens, 25] : [0, 0, 0]
		)
	}
})

void test('structured grading rejects wrong, missing, negated and mistyped facts without using Jev', (t) => {
	const { saved, run } = fixture(t)
	const expect = { minimum: 3, both: true, comparison: '>' }
	const answers = [
		'{"both":true,"comparison":">","minimum":3}',
		JSON.stringify({ ...expect, minimum: 2 }),
		JSON.stringify({ both: true, comparison: '>' }),
		JSON.stringify({ ...expect, both: false }),
		JSON.stringify({ ...expect, minimum: '3' }),
		JSON.stringify({ ...expect, comparison: '>=' }),
		JSON.stringify({ ...expect, extra: 0 }),
		'non-JSON answer'
	]
	const runs = answers.map((finalAnswer, i) => ({ ...sample, run: i + 1, finalAnswer }))
	writeFileSync(saved, JSON.stringify({ prompts: [{ ...prompt, expect }], runs }))
	const result = run('--regrade', saved)
	assert.equal(result.status, 0, result.stderr)
	assert.match(result.stdout, /Grader Jev tokens: 0 /)
	assert.match(result.stdout, /8 \| 12\.5% \| 7 \| 0/)
	assert.match(result.stdout, /#2 harness: fact check failed \[0, 1, 1\]/)
	assert.match(result.stdout, /#4 harness: fact check failed \[1, 0, 1\]/)
})

void test('a grader outage preserves complete answers and permits regrading without rerunning Pi', (t) => {
	const { dir, prompts, live, run } = fixture(t)
	writeFileSync(prompts, JSON.stringify([{ ...prompt, expect: ['malformed'] }]))
	writeFileSync(
		join(dir, 'pi'),
		`#!${process.execPath}
const log=process.env.PI_JEV_BENCH_LOG
if(log) require('node:fs').writeFileSync(log,JSON.stringify({what:'task',ms:30}))
for(const stopReason of ['error','stop']) console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason,content:[{type:'text',text:'tail fact'}]}}))
`,
		{ mode: 0o700 }
	)
	const failed = live()
	assert.equal(failed.status, 1)
	assert.match(failed.stderr, /Grading interrupted/)
	const folder = join(dir, 'results')
	const [name] = readdirSync(folder)
	assert.ok(name)
	const saved = join(folder, name)
	assert.match(run('--report', saved).stderr, /grading incomplete/)
	writeFileSync(prompts, JSON.stringify([prompt]))
	const recovered = run('--regrade', saved, '--prompts', prompts)
	assert.equal(recovered.status, 0, recovered.stderr)
	assert.match(run('--report', saved).stdout, /All \| harness \| 1 \| 100\.0%/)
})

void test('a missing harness log cannot silently produce a passing control comparison', (t) => {
	const { dir, prompts, live, result } = fixture(t)
	writeFileSync(prompts, JSON.stringify([prompt]))
	writeFileSync(
		join(dir, 'pi'),
		`#!${process.execPath}
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop',content:[{type:'text',text:'tail fact'}]}}))
`,
		{ mode: 0o700 }
	)
	const out = live()
	assert.equal(out.status, 1)
	assert.match(out.stdout, /No harness log/)
	const { runs } = result()
	assert.equal(runs.find((row) => row.arm === 'plain')?.pass, true)
	assert.equal(runs.find((row) => row.arm === 'harness')?.pass, false)
})

void test('ABC isolates decision counts, charges abstentions and replays all assignments offline', (t) => {
	const { dir, prompts, run } = fixture(t)
	const output = join(dir, 'private-results')
	const args = [
		'--repo',
		dir,
		'--prompts',
		prompts,
		'--arm',
		'abc',
		'--model',
		'main',
		'--repo-rev',
		'case-snapshot',
		'--runs',
		'1',
		'--out',
		output
	]
	writeFileSync(prompts, JSON.stringify([prompt]))
	assert.match(run(...args).stderr, /exact JSON/)
	writeFileSync(prompts, JSON.stringify([{ ...prompt, expect: { answer: 99 } }]))
	writeFileSync(join(dir, 'pi'), trialCli, { mode: 0o700 })
	const live = run(...args)
	assert.equal(live.status, 0, live.stderr)
	const saved = join(
		output,
		readdirSync(output).find((n) => n.endsWith('.json'))!
	)
	const rows = readFileSync(`${saved}.jsonl`, 'utf8')
		.trim()
		.split('\n')
		.map((s) => JSON.parse(s))
	assert.deepEqual(
		rows.map((r) => [
			r.arm,
			r.tool_decision_rounds,
			r.tool_calls,
			r.model_calls,
			r.answer_correct,
			r.jev_calls
		]),
		[
			['A', 1, 2, 2, true, 0],
			['B', 1, 2, 2, true, 0],
			['C', 1, 2, 2, true, 1]
		]
	)
	assert.equal(new Set(rows.map((r) => r.run_id)).size, 3)
	assert.equal(rows[2].abandoned, 1)
	assert.deepEqual(rows[2].fallback_reason, ['ambiguous'])
	assert.doesNotMatch(JSON.stringify(rows), /Read the example|offline-judge-secret|finalAnswer/)
	assert.match(run('--report', saved).stdout, /no C search use/)
	assert.match(run('--regrade', saved).stdout, /B→C primary/)
	const data = JSON.parse(readFileSync(saved, 'utf8'))
	data.experiment.repeats = 2
	writeFileSync(saved, JSON.stringify(data))
	assert.match(run('--report', saved).stderr, /Incomplete ABC/)
})

void test('missing Pi and nonzero exits are saved as execution failures without grading', (t) => {
	const { dir, prompts, live, result } = fixture(t)
	writeFileSync(prompts, JSON.stringify([prompt]))
	const missing = live()
	assert.equal(missing.status, 1)
	assert.match(missing.stdout, /ENOENT/)
	assert.match(missing.stdout, /Grader Jev tokens: 0 /)
	assert.ok(result().runs.every((run) => run.pass === false))
	writeFileSync(
		join(dir, 'pi'),
		`#!${process.execPath}
console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'tail fact'}]}}))
process.stderr.write('x'.repeat(500000)+' failed to start')
process.exitCode = 9
`,
		{ mode: 0o700 }
	)
	const failed = live()
	assert.equal(failed.status, 1)
	assert.match(failed.stdout, /exited with code 9.*failed to start/)
	assert.match(failed.stdout, /Grader Jev tokens: 0 /)
})
