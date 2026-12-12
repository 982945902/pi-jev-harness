import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import * as zod from '@oh-my-pi/omptype/zod'
import type { ExtensionAPI, ToolInfo } from '@oh-my-pi/pi-coding-agent'

import { registerBatch } from './batch.ts'
import { testHarness } from './hooks.fixture.ts'
import { POINT_TOOLS } from './types.ts'

export const service = 'mcp__demo_get'

const tools = [
	{ name: service, mcpServerName: 'demo', mcpReadOnlyHint: true },
	{ name: 'mcp__demo_change', mcpServerName: 'demo', mcpReadOnlyHint: false },
	{ name: 'mcp__demo_unknown', mcpServerName: 'demo' },
	{ name: 'other', mcpReadOnlyHint: true },
	...['read', 'eval', 'bash', 'jev_execute', ...POINT_TOOLS].map((name) => ({ name }))
]

export const one = { id: 'file', name: 'read', args: { path: 'one.json:raw' } }

export const two = { id: 'status', name: service, args: { page: 2 } }

type Result = {
	metrics: { requested: number; unique: number; dispatched: number }
	results: {
		id: string
		status: string
		sharedWith?: string
		result?: unknown
		preview?: string
		omittedChars?: number
		error?: string
	}[]
	output: { status: string; records: unknown[]; omitted?: number; error?: string; value?: unknown }
	sources: { id: string; status: string; error?: string; omitted?: number; filtered?: number }[]
	groups: {
		key: unknown
		records: unknown[]
		missing: string[]
		unknown: string[]
		duplicates: string[]
		status?: string
		differences?: string[]
		unresolved?: string[]
	}[]
	unmatched: unknown[]
}

export function fixture() {
	const h = testHarness([], {}, [])
	const enabled = tools.map((tool) => tool.name)
	// SAFETY: the dispatcher only inspects tool names, MCP read hints and active names.
	const inventory = tools as ToolInfo[]
	const api: Partial<ExtensionAPI> = {
		zod,
		getActiveTools: () => enabled,
		getAllTools: () => inventory,
		on() {}
	}
	// SAFETY: these are the only host members registerBatch accesses.
	const expand = registerBatch(api as ExtensionAPI, h)

	function rewrite(request: object, name = 'jev_batch') {
		return expand({ language: 'js', code: `${name}(${JSON.stringify(request)});`, timeout: 27 })
	}

	async function run(request: object, tool: object, env: object = {}) {
		const response = rewrite(
			request,
			Object.hasOwn(request, 'sources') ? 'jev_lookup' : 'jev_batch'
		)
		assert.ok(response?.input, response?.reason)
		assert.equal(response.input.timeout, 27)
		let result: Result | undefined
		await runInNewContext(`(async () => ${response.input.code})()`, {
			performance,
			tool,
			setTimeout,
			clearTimeout,
			Error,
			print(data: string) {
				result = JSON.parse(data)
			},
			...env
		})
		assert.ok(result)
		return result
	}

	return { run, expand, rewrite, h, enabled }
}
