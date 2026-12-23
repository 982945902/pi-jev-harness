import assert from 'node:assert/strict'
import test from 'node:test'

import { fixture } from './budget.fixture.ts'

void test('auto can switch to Magpie DeepSeek V4.1 Flash and restrict its effort menu', async (t) => {
	const { start, control, state, models, confidence, menus, notices, emit } = fixture(t)
	confidence.choice = 'deepseek_high'
	await control('auto')
	await start()
	assert.equal(state.model.provider, 'foldport')
	assert.equal(state.model.id, 'opencode-go/deepseek-v4.1-flash')
	assert.equal(state.effort, 'high')
	assert.deepEqual(
		menus.at(-1)?.filter((choice) => choice.startsWith('deepseek_')),
		['deepseek_low', 'deepseek_high', 'deepseek_max']
	)
	assert.ok(models.some((model) => model.id === 'opencode-go/deepseek-v4.1-flash'))
	await emit('agent_end')
	await control('off')
	await control('lock deepseek medium')
	assert.match(notices.at(-1) ?? '', /Unavailable model or effort deepseek/)
})

void test('a pending one-shot cannot mask an unsupported persistent lock', async (t) => {
	const { control, notices } = fixture(t)
	await control('auto')
	await control('once astra high')
	await control('lock deepseek medium')
	assert.match(notices.at(-1) ?? '', /Unavailable model or effort deepseek/)
})

void test('suspended locks do not steer one-shots or effort steps after budget is off', async (t) => {
	const { start, control, emit, state } = fixture(t)
	state.effort = 'low'
	await control('auto')
	await control('lock deepseek')
	await control('off')
	await control('once medium')
	await start()
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.effort, 'medium')
	await emit('agent_end')
	state.effort = 'low'
	await control('up')
	await start()
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.effort, 'medium')
})

void test('up replaces a pending model choice using the current DeepSeek ladder', async (t) => {
	const { start, control, state, models } = fixture(t)
	state.model = models.find((model) => model.id === 'opencode-go/deepseek-v4.1-flash')!
	state.effort = 'low'
	await control('auto')
	await control('once astra high')
	await control('up')
	await start()
	assert.equal(state.model.id, 'opencode-go/deepseek-v4.1-flash')
	assert.equal(state.effort, 'high')
})

void test('up replaces a pending DeepSeek choice using the current Astra ladder', async (t) => {
	const { start, control, state } = fixture(t)
	state.effort = 'low'
	await control('auto')
	await control('once deepseek high')
	await control('up')
	await start()
	assert.equal(state.model.id, 'group/6.3-astra')
	assert.equal(state.effort, 'medium')
})

void test('a partial DeepSeek lock falls back to a supported effort after judge failure', async (t) => {
	const { start, control, state, judge } = fixture(t)
	state.effort = 'medium'
	await control('auto')
	await control('lock deepseek')
	judge.mock.mockImplementation(() => Promise.reject(new Error('offline')))
	await start()
	assert.equal(state.model.id, 'opencode-go/deepseek-v4.1-flash')
	assert.equal(state.effort, 'low')
})

void test('model-only DeepSeek override replaces an unsupported inherited effort safely', async (t) => {
	const { start, control, emit, state, notices } = fixture(t)
	state.effort = 'medium'
	await control('auto')
	await control('once deepseek')
	await start()
	assert.equal(state.model.id, 'opencode-go/deepseek-v4.1-flash')
	assert.equal(state.effort, 'low')
	await emit('agent_end')
	await control('once deepseek medium')
	assert.match(notices.at(-1) ?? '', /Unavailable model or effort deepseek/)
})

void test('up and down use the current DeepSeek effort ladder', async (t) => {
	const { start, control, emit, state, models } = fixture(t)
	state.model = models.find((model) => model.id === 'opencode-go/deepseek-v4.1-flash')!
	state.effort = 'low'
	await control('auto')
	await control('up')
	await start()
	assert.equal(state.effort, 'high')
	await emit('agent_end')
	await control('up')
	await start()
	assert.equal(state.effort, 'max')
	await emit('agent_end')
	await control('down')
	await start()
	assert.equal(state.effort, 'low')
})

void test('auto changes effort while the current model is Foldport DeepSeek V4.1 Flash', async (t) => {
	const { start, control, state, models, confidence } = fixture(t)
	state.model = models.find((model) => model.id === 'opencode-go/deepseek-v4.1-flash')!
	state.effort = 'low'
	confidence.choice = 'deepseek_max'
	await control('auto')
	await start()
	assert.equal(state.model.provider, 'foldport')
	assert.equal(state.model.id, 'opencode-go/deepseek-v4.1-flash')
	assert.equal(state.effort, 'max')
})
