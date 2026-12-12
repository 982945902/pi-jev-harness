import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

import { executorCode, judgeGoal } from './execute.ts'

const goal =
	'Read the latest deployment.\nUse only the current project.\nStop before changing anything.'

const calls = ['slow', 'missing', 'partial', 'plain'].map((id) => ({
	id,
	name: 'read',
	args: { path: `${id}.txt` }
}))

type Invoke = (input: Record<string, unknown>) => Promise<unknown>

type Output = {
	result: unknown
	metrics: { steps: { name: string; id?: string; ms: number; failed: boolean }[] }
}

async function execute(
	input: Record<string, unknown>,
	options: {
		read?: (args: { path: string }) => unknown
		direct?: boolean
		failRegistration?: boolean
		failWorker?: boolean
		failRemoval?: boolean
		removed?: string[]
	} = {}
) {
	const registered = new Map<string, Invoke>()
	const tool = Object.assign(
		(invoke: Invoke, { name }: { name: string }) => {
			if (options.failRegistration && registered.size === 1) throw new Error('judge unavailable')
			registered.set(name, invoke)
		},
		{
			read: options.read,
			undefine(name: string) {
				assert.ok(registered.delete(name), `Unexpected removal of ${name}`)
				options.removed?.push(name)
				if (options.failRemoval && name.startsWith('jev_choose_')) throw new Error('cleanup failed')
			}
		}
	)
	const code = executorCode(
		goal,
		{ read: 'Read files' },
		options.direct ? [] : calls,
		'jevexec-test'
	)
	let output: Output | undefined
	await runInNewContext(`(async () => ${code})()`, {
		performance,
		tool,
		log() {},
		agent(_prompt: string, { tools }: { tools: [string, string] }) {
			assert.deepEqual([...tools], [...registered.keys()])
			const use = registered.get(tools[0])
			assert.ok(use)
			return {
				id: 'worker',
				wait() {
					if (options.failWorker) throw new Error('worker failed')
					return use(input)
				}
			}
		},
		print(value: Output) {
			output = structuredClone(value)
		}
	})
	assert.ok(output)
	assert.equal(registered.size, 0)
	return output
}

void test('preserves request order and partial evidence across failed and repeated IDs', async () => {
	const paths: string[] = []
	const slow = Promise.withResolvers<unknown>()
	const { result, metrics } = await execute(
		{ ids: ['slow', 'plain', 'missing', 'partial', 'slow', 'missing'] },
		{
			read({ path }) {
				paths.push(path)
				switch (path) {
					case 'slow.txt':
						return slow.promise
					case 'missing.txt':
						throw new Error('file not found')
					case 'partial.txt':
						slow.resolve({ text: 'preview', details: { structuredContent: { rows: 3 } } })
						return {
							hasError: true,
							text: 'quota exceeded',
							details: { structuredContent: { rows: 1 } }
						}
					default:
						return 'raw text'
				}
			}
		}
	)
	assert.deepEqual(paths, ['slow.txt', 'plain.txt', 'missing.txt', 'partial.txt'])
	assert.deepEqual(result, [
		{ id: 'slow', result: { rows: 3 } },
		{ id: 'plain', result: 'raw text' },
		{ id: 'missing', error: 'file not found' },
		{ id: 'partial', error: 'quota exceeded', result: { rows: 1 } }
	])
	assert.equal(metrics.steps.length, 4)
	assert.ok(metrics.steps.every((step) => step.name === 'read' && step.ms >= 0))
	assert.deepEqual(Object.fromEntries(metrics.steps.map(({ id, failed }) => [id, failed])), {
		slow: false,
		plain: false,
		missing: true,
		partial: true
	})
})

void test('keeps nested error messages and explicit null structured content', async () => {
	const { result } = await execute(
		{ ids: ['missing', 'plain', 'partial'] },
		{
			read({ path }) {
				if (path === 'missing.txt') return Promise.reject(new Error('timed out'))
				if (path === 'plain.txt') return { details: { structuredContent: null } }
				return { hasError: true, text: ' ', details: { error: { message: 'access denied' } } }
			}
		}
	)
	assert.deepEqual(result, [
		{ id: 'missing', error: 'timed out' },
		{ id: 'plain', result: null },
		{ id: 'partial', error: 'access denied' }
	])
})

void test('rejects an invalid selection before dispatching any valid ID', async () => {
	const paths: string[] = []
	const read = ({ path }: { path: string }) => paths.push(path)
	await assert.rejects(execute({ ids: ['plain', 'unknown'] }, { read }), /Unknown prepared call/)
	await assert.rejects(execute({ ids: [] }, { read }), /prepared call IDs/)
	await assert.rejects(execute({ ids: 'plain' }, { read }), /prepared call IDs/)
	assert.deepEqual(paths, [])
})

void test('removes only the first tool if the second registration fails', async () => {
	const removed: string[] = []
	await assert.rejects(execute({}, { failRegistration: true, removed }), /judge unavailable/)
	assert.deepEqual(removed, ['jev_use_test'])
})

void test('removes both temporary tools when the worker fails', async () => {
	const removed: string[] = []
	await assert.rejects(execute({}, { failWorker: true, removed }), /worker failed/)
	assert.deepEqual(removed.sort(), ['jev_choose_test', 'jev_use_test'])
})

void test('still removes the execution tool if judge cleanup fails', async () => {
	const removed: string[] = []
	await assert.rejects(
		execute({ ids: ['plain'] }, { read: () => 'ok', failRemoval: true, removed }),
		/cleanup failed/
	)
	assert.deepEqual(removed, ['jev_choose_test', 'jev_use_test'])
})

void test('keeps direct tools scoped and returns the original bridge response', async () => {
	const response = { hasError: true, text: 'denied', details: { structuredContent: { rows: 0 } } }
	const options = { direct: true, read: () => response }
	await assert.rejects(
		execute({ name: 'toString', args: {} }, options),
		/outside the executor scope/
	)
	const { result, metrics } = await execute({ name: 'read', args: { path: 'plain.txt' } }, options)
	assert.deepEqual(result, response)
	assert.equal(metrics.steps[0]?.failed, true)
})

void test('keeps multiline scope and stop conditions within the judge budget', () => {
	assert.equal(judgeGoal(goal), goal)
	const bounded = judgeGoal(`${goal}\n${'x'.repeat(600)}`)
	assert.ok(bounded.startsWith(goal))
	assert.equal(bounded.length, 600)
})
