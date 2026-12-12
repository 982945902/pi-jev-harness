import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

import { followCode, NEO_RUN } from './follow.ts'

const url = 'https://example.com/workflow'

type Result = {
	status: string
	reason: string
	evidence: unknown[]
	steps: { actions: { kind: string; label: string; failed: boolean; ms: number }[] }[]
	timing: {
		neoCalls: number
		judgeCalls: number
		actions: number
		urlChecks: number
		runnerSnapshots: number
		fastRechecks: number
	}
}

async function follow(
	observe: string,
	options: {
		maxClicks?: number
		replaceTarget?: boolean
		redirect?: boolean
		snapshot?: boolean
		recheck?: string
		changeProgress?: boolean
		partialAt?: number
		failClick?: boolean
		failJudge?: boolean
	} = {}
) {
	let current = url
	let phase = 0
	let refOffset = 0
	let nodeOffset = 0
	let marker = 'current filters'
	let closed = false
	let snapshots = 0
	const actions: unknown[][] = []
	const page = {
		id: 9,
		info: () => ({ url: current }),
		snapshot: () => ({
			url: current,
			partial: ++snapshots === options.partialAt,
			phase,
			marker,
			primary: `e${1 + refOffset}`,
			secondary: `e${2 + refOffset}`
		}),
		resolveRef: (ref: string) => ({ backendNodeId: Number(ref.slice(1)) - refOffset + nodeOffset }),
		click(ref: string) {
			actions.push(['click', ref])
			if (options.failClick) throw new Error('Unknown click outcome')
			phase++
			if (options.redirect) current = 'https://example.com.invalid/elsewhere'
		},
		scroll(direction: string, amount: number, ref: string) {
			actions.push(['scroll', direction, amount, ref])
			phase++
		},
		waitForSelector(selector: string, waitOptions: { timeout: number }) {
			actions.push(['wait', selector, waitOptions.timeout])
			phase++
			return { matched: true }
		},
		close() {
			closed = true
		}
	}
	const browser = {
		open: () => page,
		page: () => page,
		pages: { list: () => (closed ? [] : [{ pageId: page.id, ownership: 'mine', url: current }]) }
	}
	let result: Result | undefined
	const tools = {
		async [NEO_RUN]({ code }: { code: string }) {
			const value: unknown = await runInNewContext(`(async () => { ${code} })()`, { browser })
			return { details: { structuredContent: { ok: true, value, session: 'trial' } } }
		},
		judge() {
			if (options.failJudge) throw new Error('Judge unavailable')
			refOffset += 10
			if (options.replaceTarget) nodeOffset += 100
			if (options.changeProgress) marker = 'new filters'
			return { details: { decision: { status: 'chosen', index: 1 } } }
		}
	}
	const code = followCode(
		{
			goal: 'Read the result',
			url,
			observe,
			maxClicks: options.maxClicks ?? 8,
			snapshot: options.snapshot ? { mode: 'interactive', depth: 12 } : undefined,
			recheck: options.recheck
		},
		'judge'
	)
	await runInNewContext(`(async () => ${code})()`, {
		tool: tools,
		performance,
		print(value: Result) {
			// The VM creates objects with different prototypes.
			result = structuredClone(value)
		}
	})
	assert.ok(result)
	assert.equal(closed, true)
	return { result, actions }
}

void test('batches a click, container scroll and readiness wait before accepting evidence', async () => {
	const { result, actions } = await follow(`
		const {phase, primary} = await page.snapshot();
		if (phase && previous !== phase - 1) throw new Error('lost prior observation');
		const candidates = [
			{ref: primary, label: 'Expand chart'},
			{kind: 'scroll', ref: primary, direction: 'down', amount: 540, label: 'Scroll chart list'},
			{kind: 'wait', for: 'selector', value: '.result', timeout: 900, label: 'Wait for result'},
		];
		return {state: 'chart phase ' + phase, evidence: phase, candidates: [candidates[phase]], done: phase === 3};
	`)
	assert.equal(result.status, 'completed')
	assert.equal(result.timing.neoCalls, 1)
	assert.equal(result.timing.judgeCalls, 0)
	assert.deepEqual(result.evidence, [0, 1, 2, 3])
	assert.deepEqual(actions, [
		['click', 'e1'],
		['scroll', 'down', 540, 'e1'],
		['wait', '.result', 900]
	])
})

const choose = `
	const {phase, primary, secondary} = await page.snapshot();
	return {state: 'choose a tab', evidence: phase, done: phase === 1, candidates: [
		{ref: primary, label: 'Open metrics'}, {ref: secondary, label: 'Open overview'},
	]};
`

void test('matches a newly numbered ref to the same node after judgment', async () => {
	const { result, actions } = await follow(choose)
	assert.equal(result.status, 'completed')
	assert.equal(result.timing.judgeCalls, 1)
	assert.deepEqual(actions, [['click', 'e11']])
})

void test('blocks when judgment keeps losing its original target', async () => {
	const { result, actions } = await follow(choose, { replaceTarget: true })
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /stale/)
	assert.deepEqual(actions, [])
})

void test('does not repeat an ineffective click and preserves evidence', async () => {
	const { result, actions } = await follow(`
		return {state: 'chart absent', evidence: 'chart absent', candidates: [{ref: 'e1', label: 'Expand chart'}]};
	`)
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /no observable progress/)
	assert.equal(actions.length, 1)
	assert.equal(result.evidence.at(-1), 'chart absent')
})

void test('preserves the legacy click budget', async () => {
	const { result, actions } = await follow(
		`
		const {phase, primary} = await page.snapshot();
		return {state: 'chart phase ' + phase, evidence: phase, candidates: [{ref: primary, label: 'Expand chart'}]};
	`,
		{ maxClicks: 1 }
	)
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /Action limit reached/)
	assert.equal(actions.length, 1)
	assert.equal(result.evidence.at(-1), 1)
})

void test('blocks a cross-origin navigation before reporting completion', async () => {
	const { result, actions } = await follow(
		`
		const {phase, primary} = await page.snapshot();
		return {state: 'read a chart', done: phase > 0, candidates: [{ref: primary, label: 'Expand chart'}]};
	`,
		{ redirect: true }
	)
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /left its origin/)
	assert.equal(actions.length, 1)
})

void test('runs the remaining candidate directly after a click makes no progress', async () => {
	const { result, actions } = await follow(`
		const {phase, primary, secondary} = await page.snapshot();
		return {state: 'choose a tab', done: phase === 2, candidates: [
			{ref: primary, label: 'Open metrics'}, {ref: secondary, label: 'Open overview'},
		]};
	`)
	assert.equal(result.status, 'completed')
	assert.equal(result.timing.judgeCalls, 1)
	assert.deepEqual(actions, [
		['click', 'e11'],
		['click', 'e12']
	])
})

const snapshotObservation = `
	const {phase, primary} = snapshot;
	return {state: 'stage ' + phase, evidence: phase, done: phase === 1, candidates: [{ref: primary, label: 'Advance'}]};
`

void test('uses the snapshot URL to complete a click without auxiliary URL lookups', async () => {
	const { result, actions } = await follow(snapshotObservation, { snapshot: true })
	assert.equal(result.status, 'completed')
	assert.deepEqual(result.evidence, [0, 1])
	assert.deepEqual(actions, [['click', 'e1']])
	assert.equal(result.timing.runnerSnapshots, 2)
	assert.equal(result.timing.urlChecks, 0)
})

void test('discards a cross-origin snapshot before interpreting its evidence', async () => {
	const { result, actions } = await follow(snapshotObservation, { snapshot: true, redirect: true })
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /left its origin/)
	assert.deepEqual(result.evidence, [0])
	assert.deepEqual(actions, [['click', 'e1']])
})

const readChoices = `
	const {phase, marker, primary, secondary} = await page.snapshot();
	if (phase) return {state: 'table verified', evidence: {previous, marker}, done: true};
	return {state: 'choose a tab', progress: marker, evidence: marker, candidates: [
		{ref: primary, label: 'Open metrics'}, {ref: secondary, label: 'Open overview'},
	]};
`

const recheckChoices = `
	return {progress: snapshot.marker, candidates: [{ref: snapshot.primary, label: 'Open metrics'}]};
`

void test('a partial final snapshot cannot establish completion', async () => {
	const { result, actions } = await follow(snapshotObservation, { snapshot: true, partialAt: 2 })
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /Incomplete Neo snapshot/)
	assert.deepEqual(result.evidence, [0])
	assert.deepEqual(actions, [['click', 'e1']])
})

void test('falls back to a full observation after an incomplete fast recheck', async () => {
	const { result, actions } = await follow(readChoices, { recheck: recheckChoices, partialAt: 2 })
	assert.equal(result.status, 'completed')
	assert.equal(result.timing.fastRechecks, 0)
	assert.deepEqual(result.evidence.slice(0, 2), ['current filters', 'current filters'])
	assert.deepEqual(actions, [['click', 'e11']])
})

void test('charges a failed click once and retains its evidence without retrying', async () => {
	const { result, actions } = await follow(snapshotObservation, { snapshot: true, failClick: true })
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /Unknown click outcome/)
	assert.deepEqual(result.evidence, [0])
	assert.deepEqual(actions, [['click', 'e1']])
	const attempted = result.steps.flatMap((step) => step.actions)
	assert.equal(result.timing.actions, 1)
	assert.equal(attempted.length, 1)
	const [click] = attempted
	assert.ok(click && click.ms >= 0 && click.failed)
	assert.equal(click.label, 'Advance')
})

void test('charges a rejected judgment and closes the tab without clicking', async () => {
	const { result, actions } = await follow(choose, { failJudge: true })
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /Judge unavailable/)
	assert.equal(result.timing.judgeCalls, 1)
	assert.deepEqual(result.evidence, [0])
	assert.deepEqual(actions, [])
})

void test('resumes on the same progress and node without rereading evidence', async () => {
	const { result, actions } = await follow(readChoices, { recheck: recheckChoices })
	assert.equal(result.status, 'completed')
	assert.equal(result.timing.fastRechecks, 1)
	assert.deepEqual(result.evidence, [
		'current filters',
		{ previous: 'current filters', marker: 'current filters' }
	])
	assert.deepEqual(actions, [['click', 'e11']])
})

void test('reobserves and asks again when filters change on the same page', async () => {
	const { result, actions } = await follow(readChoices, {
		recheck: recheckChoices,
		changeProgress: true
	})
	assert.equal(result.status, 'completed')
	assert.equal(result.timing.judgeCalls, 2)
	assert.deepEqual(actions, [['click', 'e21']])
	assert.deepEqual(result.evidence.at(-1), { previous: 'new filters', marker: 'new filters' })
})

void test('rejects a replaced node even when the progress token still matches', async () => {
	const { result, actions } = await follow(readChoices, {
		recheck: recheckChoices,
		replaceTarget: true
	})
	assert.equal(result.status, 'blocked')
	assert.match(result.reason, /stale/)
	assert.deepEqual(actions, [])
})
