import type {
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ToolInfo
} from '@earendil-works/pi-coding-agent'

import { DEFAULTS } from './config.ts'
import type { Answers } from './jev.ts'
import { DELEGATE_TOOL, DISCOVER_TOOL, Stats, type Harness } from './types.ts'

type Handler = (
	event: unknown,
	ctx: unknown
) => Promise<BeforeAgentStartEventResult | undefined> | undefined

export function testHost() {
	const active = ['read', DISCOVER_TOOL, DELEGATE_TOOL, 'edit']
	const catalog = new Set(active)
	const handlers = new Map<string, Handler>()
	const api: Partial<ExtensionAPI> = {
		on(name, fn) {
			// SAFETY: emit supplies the matching event for each registered hook.
			handlers.set(name, fn as Handler)
		},
		getActiveTools: () => {
			for (const name of active) catalog.add(name)
			return [...active]
		},
		// SAFETY: these fixtures supply only the metadata consumed by the harness.
		getAllTools: () => [...catalog].map((name) => ({ name, description: name }) as ToolInfo),
		setActiveTools: (tools: string[]) => {
			active.splice(0, active.length, ...tools)
		},
		exec: () =>
			Promise.resolve({
				code: 0,
				killed: false,
				stderr: '',
				stdout: './engine.ts\u00001:function startEngine() {}\n'
			})
	}
	// SAFETY: this fixture supplies the host operations used by the registered startup hooks.
	return { api: api as ExtensionAPI, active, handlers }
}

export function testHarness(calls: string[], scores: Answers, logs: unknown[]): Harness {
	return {
		config: {
			...DEFAULTS,
			apiKey: 'offline',
			route: true,
			autoDelegate: true,
			prefetch: true,
			reuseContext: true,
			trim: true,
			loop: false,
			guard: false,
			prefetchFiles: 1,
			prefetchLines: 10
		},
		stats: new Stats(),
		task: '',
		allTools: null,
		recent: [],
		sent: new Map(),
		loopChecked: false,
		status: (_ctx, status) => {
			logs.push(status)
		},
		log: (entry) => {
			logs.push(entry)
		},
		jev: (what) => {
			calls.push(what)
			return Promise.resolve({ answers: scores, inputTokens: 1, ms: 1 })
		}
	}
}
