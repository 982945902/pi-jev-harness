import assert from 'node:assert/strict'
import test from 'node:test'

import { fixture } from './budget.fixture.ts'

function msg(seconds: number, role: string, content: string, extra: object = {}) {
	return {
		type: 'message',
		timestamp: new Date(Date.now() - seconds * 1000).toISOString(),
		message: { role, content, ...extra }
	}
}

function exchange(age: number, question: string, answer: string) {
	return [
		msg(age, 'user', question),
		msg(age - 10, 'assistant', answer, {
			stopReason: 'stop',
			usage: { input: 125, cacheRead: 42000, cacheWrite: 0, output: 42 }
		})
	]
}

void test('a resumed branch counts rapid returns and error evidence without leaking the conversation', async (t) => {
	t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 15) })
	const { history, emit, control, start, judge, confidence, state, logs, recorder, notices } =
		fixture(t)
	await control('auto')
	history.push(
		...exchange(140, '导出 PRIVATE_FILE', 'PRIVATE_RESPONSE'),
		msg(104, 'user', '/budget status'),
		msg(102, 'user', 'PRIVATE_AGENT', { attribution: 'agent' }),
		msg(100, 'user', 'PRIVATE_SYSTEM', { synthetic: true }),
		msg(90, 'user', '你直接导出'),
		msg(85, 'toolResult', 'PRIVATE_ERROR', { isError: true }),
		msg(80, 'assistant', '未完成', {
			stopReason: 'stop',
			usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 1 }
		}),
		...exchange(40, '还是没导出', '请确认允许操作？')
	)
	await emit('session_start')
	confidence.choice = 'sol_high'
	await start('可以，你直接弄吧')
	await control('status')
	assert.equal(judge.mock.callCount(), 1)
	const body = String(judge.mock.calls[0]?.arguments[1]?.body)
	assert.partialDeepStrictEqual(JSON.parse(body).state.interactions, {
		inputs: 4,
		spanSeconds: 140,
		approvals: 1,
		pushes: 2,
		toolErrors: 1,
		returnSeconds: [30, 40],
		repeatedTerms: 2
	})
	assert.equal(state.model.id, 'group/6.2-sol')
	assert.equal(state.effort, 'high')
	assert.partialDeepStrictEqual(logs.at(-1), { rework: 0.75 })
	assert.equal(recorder.events.at(-1)?.data.rework, 0.75)
	assert.match(notices.at(-1) ?? '', /rework/)
	assert.doesNotMatch(JSON.stringify([body, logs, recorder.events, notices]), /PRIVATE_/)
})

void test('short neutral clarification is not a forced upgrade and manual overrides still win', async (t) => {
	const { history, control, start, judge, emit, state } = fixture(t)
	history.push(...exchange(35, '做个图表', '用哪种颜色？'))
	await control('auto')
	await start('蓝色')
	const s = JSON.parse(String(judge.mock.calls[0]?.arguments[1]?.body)).state.interactions
	assert.equal(s.inputs, 2)
	assert.equal(s.pushes, 0)
	assert.equal(s.approvals, 0)
	assert.equal(state.effort, 'low')
	await emit('agent_end')
	await control('sol medium')
	await start('又错了，重做')
	assert.equal(judge.mock.callCount(), 1)
	assert.equal(state.effort, 'medium')
})

void test('unrelated topics, stale inputs and reset boundaries exclude old activity', async (t) => {
	const { history, control, start, judge, emit } = fixture(t)
	await control('shadow')
	for (const boundary of ['stale', 'pivot', 'branch_summary', 'compaction', 'reset_boundary']) {
		history.length = 0
		history.push(...exchange(boundary === 'stale' ? 1000 : 80, '再修一下', '改好了'))
		if (!['stale', 'pivot'].includes(boundary)) history.push({ type: boundary })
		await start(boundary === 'pivot' ? '换个话题，告诉我今天日期' : '再来')
		assert.equal(
			JSON.parse(String(judge.mock.calls.at(-1)?.arguments[1]?.body)).state.interactions,
			undefined
		)
		await emit('agent_end')
	}
})
