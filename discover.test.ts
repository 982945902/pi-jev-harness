import assert from 'node:assert/strict'
import test from 'node:test'

import { discoverTools } from './discover.ts'
import type { Answers } from './jev.ts'
import { DISCOVER_TOOL } from './types.ts'

const group = { name: 'mcp__jagile_group_status', description: '读取行云部署实例页，汇总容器状态' }

const other = { name: 'list_status', description: '查看容器状态' }

const inventory = [other, group]

const enabled = inventory.map((tool) => tool.name)

void test('matches Han substrings inside sentences and ignores repeated weak evidence', async () => {
	const noisy = { name: 'alerts', description: '状态状态状态状态状态' }
	const tools = await discoverTools(
		'人工查行云分组容器状态',
		[noisy, ...inventory],
		[...enabled, noisy.name],
		'off'
	)
	assert.deepEqual(tools, [group, other, noisy])
})

void test('matches mixed Han, camel case, acronyms and snake case in either direction', async () => {
	const metrics = {
		name: 'getHTTPMetrics',
		mcpServerName: 'JoyOps',
		description: '获取应用监控信息'
	}
	const tools = [group, metrics, { name: 'get_status', description: '查行云容器状态' }]
	const names = tools.map((tool) => tool.name)
	assert.equal(
		(await discoverTools('查行云jagileGroupStatus', tools, names, 'off'))[0]?.name,
		group.name
	)
	assert.equal(
		(await discoverTools('joy_ops查http_metrics', tools, names, 'off'))[0]?.name,
		metrics.name
	)
	assert.equal((await discoverTools('查metrics', tools, names, 'off'))[0]?.name, metrics.name)
})

void test('an exact enabled tool name bypasses reranking even with competing matches', async () => {
	const qualified = { name: 'mcp__joy_ops__list_status', description: '读取容器状态' }
	const search = { name: 'jev_search', description: 'Search for container status' }
	for (const tool of [qualified, other, search]) {
		const tools = await discoverTools(
			` ${tool.name} `,
			[...inventory, qualified, search],
			[...enabled, qualified.name, search.name],
			'on',
			() => assert.fail('unexpected remote lookup')
		)
		assert.deepEqual(tools, [tool])
	}
})

void test('missing and disabled qualified names never fall through to fuzzy matches', async () => {
	const hidden = { name: 'mcp__jagile__list_group_status', description: '行云容器状态' }
	const self = { name: DISCOVER_TOOL, description: hidden.description }
	const all = [hidden, self, ...inventory, { name: 'jev_search', description: 'Search tools' }]
	for (const query of [
		hidden.name,
		self.name,
		'mcp__jagile__status',
		'mcp__jagile_list_status',
		'jev_search_status'
	]) {
		for (const mode of ['on', 'log', 'off'] as const) {
			const tools = await discoverTools(
				` ${query} `,
				all,
				[...enabled, self.name, 'jev_search'],
				mode,
				() => assert.fail('unexpected remote lookup')
			)
			assert.deepEqual(tools, [])
		}
	}
})

void test('service prefixes and mixed queries still resolve strong winners locally', async () => {
	const metrics = { name: 'mcp__joy_ops__get_http_metrics', description: '读取应用监控' }
	const stats = { name: 'mcp__joy_ops__get_stats', description: '读取应用统计' }
	const all = [...inventory, metrics, stats]
	const names = all.map(({ name }) => name)
	for (const [query, winner] of [
		['mcp__jagile', group],
		['查行云jagileGroupStatus', group],
		['joy_ops get HTTP metrics', metrics],
		['getHTTPMetrics', metrics]
	] as const) {
		const tools = await discoverTools(query, all, names, 'on', () =>
			assert.fail('unexpected rerank')
		)
		assert.deepEqual(tools, [winner])
	}
	assert.deepEqual(await discoverTools('mcp__joy_ops', all, names, 'off'), [metrics, stats])
	assert.deepEqual(await discoverTools('mcp__joy_ops__', all, names, 'off'), [metrics, stats])
})

void test('keeps the requested service ahead of generic matches within both limits', async () => {
	const specialist = { name: 'mcp__joy_ops__inspect', description: '读取状态' }
	const generic = Array.from({ length: 16 }, (_, index) => ({
		name: `get_list_group_status_${index}`,
		description: '查看分组容器状态'
	}))
	const all = [...generic, specialist]
	const names = all.map((tool) => tool.name)
	const query = 'JoyOps get list group status 查看分组容器状态'
	const local = await discoverTools(query, all, names, 'on')
	assert.equal(local.length, 5)
	assert.deepEqual(local[0], specialist)
	const fallback = await discoverTools(
		query,
		all.toReversed(),
		names,
		'on',
		({ tools }, questions) => {
			assert.deepEqual(tools, local.slice(0, 3))
			assert.deepEqual(
				Object.keys(questions),
				tools.map(({ name }) => name)
			)
			return Promise.resolve(null)
		}
	)
	assert.deepEqual(fallback, local)
})

void test('only the three best eligible matches are sent with compact descriptions', async () => {
	const description = 'Retrieve incident reports.\n\t' + 'More details. '.repeat(9)
	const reports = ['alpha', 'beta', 'gamma', 'lambda', 'omega'].map((id) => ({
		name: `mcp__ops__report_${id}`,
		description
	}))
	const hidden = { name: 'mcp__ops__report', description }
	const all = [
		hidden,
		{ name: DISCOVER_TOOL, description },
		{ name: 'report', description },
		{ name: 'mcp__ops__delete', description: 'Delete account' },
		...reports.toReversed()
	]
	const names = all.slice(1).map(({ name }) => name)
	let calls = 0
	const tools = await discoverTools('ops report', all, names, 'on', (state, questions) => {
		calls++
		const best = reports.slice(0, 3).map(({ name }) => name)
		assert.deepEqual(
			state.tools.map(({ name }) => name),
			best
		)
		assert.deepEqual(Object.keys(questions), best)
		for (const tool of state.tools) {
			assert.match(tool.description, /^Retrieve incident reports\. More details/u)
			assert.ok(tool.description.length <= 96)
		}
		return Promise.resolve(null)
	})
	assert.equal(calls, 1)
	assert.deepEqual(tools, reports)
})

void test('complete negative scores can reject all matches without reviving unscored tools', async () => {
	const all = ['list', 'update', 'get', 'create'].map((action) => ({
		name: `${action}_event`,
		description: 'Event'
	}))
	const names = all.map(({ name }) => name)
	const tools = await discoverTools('event', all, names, 'on', ({ tools: sent }) => {
		const answers: Answers = {}
		for (const { name } of sent) answers[name] = { type: 'noul', noul: 0.02 }
		return Promise.resolve({ answers, inputTokens: 1, ms: 1 })
	})
	assert.deepEqual(tools, [])
})

void test('invalid gateway answers discard the entire rerank', async () => {
	const invalid: Answers = {
		wrongType: { type: 'choice', choice: 'yes', confidence: 1, probabilities: { yes: 1 } },
		negative: { type: 'noul', noul: -0.1 },
		oversize: { type: 'noul', noul: 1.1 },
		nan: { type: 'noul', noul: Number.NaN },
		infinite: { type: 'noul', noul: Number.POSITIVE_INFINITY }
	}
	for (const answer of Object.values(invalid)) {
		const answers: Answers = {
			[group.name]: { type: 'noul', noul: 0.01 },
			[other.name]: answer
		}
		const tools = await discoverTools('行云容器状态', inventory, enabled, 'on', () =>
			Promise.resolve({ answers, inputTokens: 1, ms: 1 })
		)
		assert.deepEqual(tools, [group, other])
	}
})

void test('only complete Jev scores in on mode change the local ranking', async () => {
	const query = '行云容器状态'
	const answers: Answers = { [other.name]: { type: 'noul', noul: 0.9 } }
	let calls = 0

	function rerank() {
		calls++
		return Promise.resolve({ answers, inputTokens: 1, ms: 1 })
	}

	assert.deepEqual(await discoverTools(query, inventory, enabled, 'on', rerank), [group, other])
	answers[group.name] = { type: 'noul', noul: 0.6 }
	assert.deepEqual(await discoverTools(query, inventory, enabled, 'on', rerank), [other, group])
	answers[group.name] = { type: 'noul', noul: 0.1 }
	assert.deepEqual(await discoverTools(query, inventory, enabled, 'on', rerank), [other])
	assert.deepEqual(await discoverTools(query, inventory, enabled, 'log', rerank), [group, other])
	assert.equal(calls, 4)
	assert.deepEqual(await discoverTools(query, inventory, enabled, 'off', rerank), [group, other])
	assert.equal(calls, 4)
})
