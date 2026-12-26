import { hash } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { loadedVersion } from './doctor.ts'
import type { Task } from './evaluation.ts'
import { KINDS } from './jev.ts'
import type { Config } from './types.ts'

// The Collector installs a versioned SDK alongside its OMP adapter, not in node_modules.
const SDK_PATH = join(homedir(), '.local/share/agent-telemetry/current/sdk/typescript/index.mjs')

const TOKEN = /^[a-zA-Z0-9_][a-zA-Z0-9._:-]{0,127}$/

const OPERATIONS = {
	route: true,
	prefetch: true,
	delegate: true,
	grep_rank: true,
	search_rank: true,
	executor_step: true,
	tool_search: true,
	tool_selection: true,
	tool_call: true,
	result: true,
	verify: true
}

const STOPS = { stop: true, length: true, toolUse: true, error: true, aborted: true }

type Identity = { sessionId?: string; runId?: string; parentRunId?: string }

type Client = {
	event(
		name:
			| 'jev.call'
			| 'jev.task'
			| 'jev.rating'
			| 'experimental.jev.loop'
			| 'experimental.jev.budget_decision',
		data: Record<string, string | number | boolean>,
		ids: Identity
	): boolean
	close(): Promise<void>
}

type Scope = { client: Client; ids: Identity }

export type TelemetryFactory = (options: {
	component: 'jev.native'
	version: string
	configHash: string
	timeoutMs: number
}) => Client

function installedSdk(): TelemetryFactory | undefined {
	try {
		const sdk = createRequire(import.meta.url)(SDK_PATH)
		if (typeof sdk.createTelemetry === 'function') return sdk.createTelemetry
	} catch {
		// Jev must still load on hosts without Agent Telemetry.
	}
}

const version = TOKEN.test(loadedVersion) ? loadedVersion : 'unknown'

function fingerprint(config: Config, host: 'omp' | 'pi', toolsOnly: boolean) {
	// Do not hash the raw settings: even an opaque digest must not depend on a credential or URL.
	const settings = {
		host,
		mode: toolsOnly ? 'tools' : config.mode,
		strategy: config.routeStrategy ?? (host === 'omp' ? 'compact' : 'full'),
		route: config.route,
		autoDelegate: config.autoDelegate,
		adaptive: config.adaptive,
		reuseContext: config.reuseContext,
		prefetch: config.prefetch,
		trim: config.trim,
		loop: config.loop,
		guard: config.guard,
		prefetchFiles: config.prefetchFiles,
		prefetchLines: config.prefetchLines,
		routeBudgetMs: config.routeBudgetMs,
		prefetchBudgetMs: config.prefetchBudgetMs,
		delegateBudgetMs: config.delegateBudgetMs,
		trimMinChars: config.trimMinChars,
		keepHeadChars: config.keepHeadChars,
		timeoutMs: config.timeoutMs
	}
	return hash('sha256', JSON.stringify(settings))
}

function identity(sessionId: string): Identity {
	if (!sessionId) return {}
	return { sessionId: TOKEN.test(sessionId) ? sessionId : `sha256.${hash('sha256', sessionId)}` }
}

/** Capture before awaiting a tool or the gateway. An older result cannot acquire a later task's IDs. */
export class JevTelemetry {
	#client: Client | undefined
	#fingerprint: string | undefined
	#current: { task: Task; scope: Scope; accepted: boolean } | undefined
	#parent: { sessionId: string; runId: string } | undefined
	#inLoop = false
	readonly #tasks = new WeakMap<Task, Scope>()
	readonly #closing = new Set<Promise<void>>()
	readonly #create: TelemetryFactory | undefined

	constructor(create = installedSdk()) {
		this.#create = create
	}

	configure(config: Config, host: 'omp' | 'pi', toolsOnly = false) {
		if (!this.#create) return
		if (config.mode === 'off') {
			this.#retire()
			return
		}
		const configHash = fingerprint(config, host, toolsOnly)
		if (this.#client && this.#fingerprint === configHash) return
		this.#retire()
		this.#fingerprint = configHash
		this.#client = this.#create({ component: 'jev.native', version, configHash, timeoutMs: 100 })
	}

	#retire() {
		this.reset()
		if (!this.#client) return
		const done = this.#client.close()
		this.#client = undefined
		this.#closing.add(done)
		void done.finally(() => this.#closing.delete(done))
	}

	async close() {
		this.#retire()
		await Promise.all(this.#closing)
	}

	reset() {
		this.#inLoop = false
		this.#parent = undefined
		this.#current = undefined
	}

	// A new agent_start without a pause interrupts the previous loop. If Jev runs
	// before the publisher, the old end and the new start have not arrived yet.
	enterLoop() {
		if (this.#inLoop) this.#endRun()
		this.#inLoop = true
	}

	leaveLoop(continuing: boolean) {
		this.#inLoop = false
		if (!continuing) this.#endRun()
	}

	#endRun() {
		this.#parent = undefined
		// Preserve a queued preparation and the task snapshots used by finish() and rate().
		if (this.#current?.accepted) this.#current = undefined
	}

	discardPreparation() {
		if (!this.#current?.accepted) this.#current = undefined
	}

	start(task: Task, sessionId: string) {
		if (!this.#client) return
		const ids = { ...identity(sessionId), runId: `jev.${task.id}` }
		const scope = { client: this.#client, ids }
		this.#current = { task, scope, accepted: false }
		this.#tasks.set(task, scope)
	}

	accept(task: Task) {
		if (this.#current?.task !== task) return
		this.#current.accepted = true
		this.#bindParent()
	}

	observeRun(event: unknown) {
		if (!this.#client || !event || typeof event !== 'object') return
		if (!('phase' in event && 'sessionId' in event && 'runId' in event)) return
		const { phase, sessionId, runId } = event
		if (typeof sessionId !== 'string' || !TOKEN.test(sessionId)) return
		if (typeof runId !== 'string' || !TOKEN.test(runId)) return
		if (phase === 'end') {
			if (this.#parent?.sessionId !== sessionId || this.#parent.runId !== runId) return
			this.leaveLoop(false)
		} else if (phase === 'start') {
			if (this.#current && this.#current.scope.ids.sessionId !== sessionId) return
			this.#parent = { sessionId, runId }
			this.#bindParent()
		}
	}

	// Either extension can run first during agent_start. Never mutate a scope held by an in-flight call.
	#bindParent() {
		const current = this.#current
		const parent = this.#parent
		if (!current?.accepted || !parent) return
		const { client, ids } = current.scope
		if (ids.sessionId !== parent.sessionId || ids.parentRunId) return
		current.scope = { client, ids: { ...ids, parentRunId: parent.runId } }
		this.#tasks.set(current.task, current.scope)
	}

	scope(sessionId: string): Scope | undefined {
		if (!this.#client) return
		const ids = identity(sessionId)
		if (ids.sessionId && ids.sessionId === this.#current?.scope.ids.sessionId)
			return this.#current.scope
		return { client: this.#client, ids }
	}

	finish(task: Task) {
		const scope = this.#tasks.get(task)
		if (!scope) return
		if (this.#current?.scope === scope) this.#current = undefined
		const { route, prefetch, delegate } = task.trial.outcomes
		scope.client.event(
			'jev.task',
			{
				duration_ms: task.ms,
				path: task.path,
				...((task.mode === 'on' || task.mode === 'log') && { mode: task.mode }),
				kind: Object.hasOwn(KINDS, task.kind) ? task.kind : 'unknown',
				stop: Object.hasOwn(STOPS, task.stop) ? task.stop : 'unknown',
				adaptive: task.adaptive,
				model_calls: task.modelCalls,
				tools: task.tools,
				tool_errors: task.toolErrors,
				input_tokens: task.input,
				output_tokens: task.output,
				cache_read: task.cacheRead,
				cache_write: task.cacheWrite,
				jev_tokens: task.jev,
				delegate_tokens: task.delegate,
				...(route && { route_outcome: route }),
				...(prefetch && { prefetch_outcome: prefetch }),
				...(delegate && { delegate_outcome: delegate })
			},
			scope.ids
		)
	}

	rate(task: Task, rating: 'pass' | 'fail') {
		const scope = this.#tasks.get(task)
		scope?.client.event('jev.rating', { rating }, scope.ids)
	}
}

/** Allowlist only the legacy counters, never answers, error text or unstructured log data. */
export function recordCall(
	scope: Scope | undefined,
	operation: string,
	duration: number,
	ok: boolean,
	metrics: Record<string, unknown>,
	tokens?: number
) {
	if (!scope || !Object.hasOwn(OPERATIONS, operation)) return
	const data: Record<string, string | number | boolean> = { operation, duration_ms: duration, ok }
	if (tokens !== undefined) data.tokens = tokens
	if (metrics.strategy === 'compact' || metrics.strategy === 'full')
		data.strategy = metrics.strategy
	if (typeof metrics.tracked === 'boolean') data.tracked = metrics.tracked
	for (const [from, to] of COUNTERS) {
		const value = metrics[from]
		if (typeof value === 'number') data[to] = value
	}
	scope.client.event('jev.call', data, scope.ids)
}

const COUNTERS = [
	['questions', 'questions'],
	['files', 'files'],
	['candidates', 'candidates'],
	['searchMs', 'search_ms'],
	['stateBytes', 'state_bytes'],
	['availableTools', 'available_tools'],
	['assistantMessages', 'assistant_messages']
] as const
