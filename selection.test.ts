import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

import { testHarness, testHost } from './hooks.fixture.ts'
import { ToolSelection } from './selection.ts'

void test('large catalogs rank named tools, services, keywords and successful recent calls within the cap', () => {
	const selection = new ToolSelection()
	const fixtures = Array.from({ length: 411 }, (_, i) => ({
		name: `mcp__misc__task_${i}`,
		description: 'report job progress'
	}))
	const requested = {
		name: 'mcp__joy_ops__group_status',
		description: 'inspect deployment status',
		mcpServerName: 'joy_ops'
	}
	const ambiguous = { name: 'group_status', description: 'inspect deployment status' }
	const history = { name: 'get_incident', description: 'find outage records' }
	const denied = { name: 'mcp__joy_ops__disabled', description: 'inspect deployment status' }
	const inventory = [...fixtures, requested, ambiguous, history, denied]
	const eligible = inventory.filter((tool) => tool !== denied).map((tool) => tool.name)
	const query =
		'Use joy_ops and mcp__joy_ops__group_status to inspect deployment and report progress'
	selection.track(history.name)
	const first = selection.shortlist(inventory, eligible, query, 999)
	assert.equal(first.tools.length, 32)
	assert.equal(first.tools[0]?.name, requested.name)
	assert.ok(first.tools.some((tool) => tool.name === history.name))
	assert.ok(!first.tools.some((tool) => tool.name === denied.name))
	const reversed = selection.shortlist(inventory.toReversed(), eligible.toReversed(), query, 999)
	assert.equal(reversed.key, first.key)
	assert.deepEqual(
		reversed.tools.map((tool) => tool.name),
		first.tools.map((tool) => tool.name)
	)
	const reduced = selection.shortlist(
		inventory,
		eligible.filter((name) => name !== requested.name),
		query,
		999
	)
	assert.notEqual(reduced.key, first.key)
	assert.ok(!reduced.tools.some((tool) => tool.name === requested.name))
})

void test('shadow predictions cache valid reranks but invalidate on query, eligibility and catalog changes', async () => {
	const selection = new ToolSelection()
	const { api, active } = testHost()
	const originalInventory = api.getAllTools
	let revision = 'initial'
	api.getAllTools = () =>
		originalInventory().map((tool) => ({ ...tool, description: `${tool.description} ${revision}` }))
	const logs: unknown[] = []
	const h = testHarness([], {}, logs)
	h.config.toolSelection = 'shadow'
	active.push('specialist')
	let requests = 0
	h.jev = (_what, _state, questions) => {
		requests++
		return Promise.resolve({
			answers: Object.fromEntries(
				Object.keys(questions).map((name) => [name, { type: 'noul', noul: 1 }])
			),
			ms: 42,
			inputTokens: 200
		})
	}
	// SAFETY: selection uses only these context fields.
	const ctx = {
		cwd: '/project',
		sessionManager: { getSessionId: () => 'session' }
	} as ExtensionContext
	const turn = async (query: string) => {
		h.task = query
		selection.start(h, api, ctx)
		selection.finish(h)
		await setImmediate()
	}
	await turn('specialist')
	await turn('specialist')
	assert.equal(requests, 1)
	assert.match(JSON.stringify(logs[1]), /"tokens":0,"cacheHit":true/)
	await turn('new query')
	assert.equal(requests, 2)
	active.push('another_specialist')
	await turn('new query')
	assert.equal(requests, 3)
	active.splice(active.indexOf('specialist'), 1)
	await turn('new query')
	assert.equal(requests, 4)
	revision = 'changed'
	await turn('new query')
	assert.equal(requests, 5)
})
