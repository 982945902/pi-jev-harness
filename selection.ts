import { createHash } from 'node:crypto'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { withinBudget } from './delegate.ts'
import { noul, THRESHOLDS } from './jev.ts'
import { operationTimeout } from './loop-guard.ts'
import {
	active,
	DEFAULT_TOOL_SELECTION_LIMIT,
	DISCOVER_TOOL,
	short,
	THRESHOLD_ALWAYS_KEEP,
	type Harness
} from './types.ts'

const pinned = new Set([
	...THRESHOLD_ALWAYS_KEEP,
	'bash',
	'edit',
	'write',
	'grep',
	'find',
	'glob',
	'todo',
	'ask',
	'task',
	'wait'
])

export function toolSelectionCanary(h: Harness, ctx: ExtensionContext) {
	return (
		h.toolSelectionSession === ctx.sessionManager.getSessionId() &&
		h.config.mode === 'on' &&
		!h.toolsOnly &&
		active(h)
	)
}

const CACHE_LIMIT = 64

const HISTORY_LIMIT = 32

export type CatalogTool = {
	name: string
	description: string
	parameters?: unknown
	mcpServerName?: string
	mcpReadOnlyHint?: boolean
	sourceInfo?: unknown
}

export function toolIdentity(tool: CatalogTool): string {
	return JSON.stringify([
		tool.name,
		tool.description,
		tool.parameters,
		tool.mcpServerName,
		tool.mcpReadOnlyHint,
		tool.sourceInfo
	])
}

export function availableView(current: string[], visible: string[]): boolean {
	const names = new Set(current)
	return names.size === visible.length && visible.every((name) => names.has(name))
}

export function terms(text: string): Set<string> {
	const result = new Set<string>()
	const separated = text.replace(/(\p{Script=Han}+)/gu, ' $1 ')
	for (const word of separated.match(/[\p{L}\p{N}]+/gu) ?? []) {
		if (/^\p{Script=Han}/u.test(word)) {
			let previous = ''
			for (const char of word) {
				if (previous) result.add(previous + char)
				previous = char
			}
			continue
		}
		if (word.length < 2) continue
		result.add(word.toLowerCase())
		if (/[a-z0-9][A-Z]|[A-Z]{2}[a-z]/u.test(word)) {
			for (const part of word.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/u)) {
				if (part.length > 1) result.add(part.toLowerCase())
			}
		}
	}
	return result
}

export function toolService(tool: CatalogTool): string | undefined {
	return (
		tool.mcpServerName ??
		/^mcp__(.+?)__/u.exec(tool.name)?.[1] ??
		/^mcp__([^_]+)/u.exec(tool.name)?.[1]
	)
}

const generic = new Set(
	'mcp tool tools the and for to of with use using from this that can please help need would how what about into all'.split(
		' '
	)
)

type IndexedTool = CatalogTool & {
	nameTerms: Set<string>
	serviceTerms: Set<string>
	descriptionTerms: Set<string>
	schemaBytes: number
}

function indexTool(tool: CatalogTool): IndexedTool {
	const service = toolService(tool)
	return {
		...tool,
		nameTerms: terms(tool.name),
		serviceTerms: terms(service ?? ''),
		descriptionTerms: terms(tool.description),
		schemaBytes: Buffer.byteLength(
			JSON.stringify({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters
			})
		)
	}
}

type Shortlist = { key: string; catalogKey: string; tools: IndexedTool[]; eligible: IndexedTool[] }

type Prediction = { selected: string[]; ms: number; tokens: number }

function remember<T>(cache: Map<string, T>, key: string, value: T) {
	cache.set(key, value)
	if (cache.size > CACHE_LIMIT) {
		const oldest = cache.keys().next().value
		if (oldest !== undefined) cache.delete(oldest)
	}
}

function rank(query: string, eligible: IndexedTool[], history: Set<string>, limit: number) {
	if (eligible.length <= limit) return eligible
	const prompt = short(query, 4000)
	const identifiers = new Set(prompt.toLowerCase().match(/[\p{L}\p{N}_.-]+/gu) ?? [])
	const ranked = eligible.map((tool) => {
		const service = toolService(tool)?.toLowerCase()
		let score = identifiers.has(tool.name.toLowerCase()) ? 100 : 0
		if (service && (identifiers.has(service) || identifiers.has(`mcp__${service}`))) score += 18
		if (history.has(tool.name)) score += 5
		return { tool, score, hit: 0 }
	})
	for (const term of terms(prompt)) {
		if (generic.has(term)) continue
		let frequency = 0
		for (const match of ranked) {
			const { tool } = match
			if (tool.serviceTerms.has(term)) match.hit = 6
			else if (tool.nameTerms.has(term)) match.hit = 4
			else match.hit = Number(tool.descriptionTerms.has(term))
			if (match.hit) frequency++
		}
		if (!frequency) continue
		const weight = Math.log1p(eligible.length / frequency)
		for (const match of ranked) match.score += match.hit * weight
	}
	return ranked
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name, 'en'))
		.slice(0, limit)
		.map(({ tool }) => tool)
}

export class ToolSelection {
	private catalogKey = ''
	private catalog: IndexedTool[] = []
	private readonly shortlists = new Map<string, IndexedTool[]>()
	private readonly predictions = new Map<string, Prediction>()
	private readonly history = new Set<string>()
	private current?:
		| {
				sessionId: string
				requestIds?: Set<string>
				mode: 'shadow' | 'canary'
				applied?: { visible: Set<string>; opened: Set<string> }
				waitMs?: number
				controller: AbortController
				actual: Set<string>
				inventory: Set<string>
				shortlist: Shortlist
				prediction: Promise<Prediction | null>
		  }
		| undefined

	shortlist(
		inventory: readonly CatalogTool[],
		names: readonly string[],
		query: string,
		requestedLimit?: number
	): Shortlist {
		const sorted = [...inventory].sort((a, b) => a.name.localeCompare(b.name, 'en'))
		const digest = createHash('sha256')
		for (const tool of sorted) digest.update(toolIdentity(tool)).update('\n')
		const catalogKey = digest.digest('hex')
		if (catalogKey !== this.catalogKey) {
			this.catalogKey = catalogKey
			this.catalog = sorted.map(indexTool)
			this.shortlists.clear()
			this.predictions.clear()
		}
		const enabled = new Set(names)
		const eligible = this.catalog.filter((tool) => enabled.has(tool.name))
		const history = eligible.filter((tool) => this.history.has(tool.name)).map((tool) => tool.name)
		const limit =
			requestedLimit !== undefined && Number.isInteger(requestedLimit)
				? Math.max(1, Math.min(32, requestedLimit))
				: DEFAULT_TOOL_SELECTION_LIMIT
		const queryKey = createHash('sha256').update(query).digest('hex')
		const key = JSON.stringify([catalogKey, queryKey, [...enabled].sort(), history, limit])
		let tools = this.shortlists.get(key)
		if (!tools) {
			tools = rank(query, eligible, this.history, limit)
			remember(this.shortlists, key, tools)
		}
		return { key, catalogKey, tools, eligible }
	}

	reset() {
		this.current?.controller.abort()
		this.current = undefined
		this.history.clear()
	}

	start(h: Harness, pi: ExtensionAPI, ctx: ExtensionContext, mode: 'shadow' | 'canary' = 'shadow') {
		this.finish(h)
		if (
			(mode === 'shadow' ? h.config.toolSelection !== 'shadow' : !toolSelectionCanary(h, ctx)) ||
			h.toolsOnly ||
			!active(h) ||
			ctx.signal?.aborted ||
			!h.task.trim()
		)
			return
		try {
			const inventory = new Set(pi.getActiveTools())
			const names = [...inventory].filter(
				(name) =>
					!pinned.has(name) &&
					!name.startsWith('foldport_') &&
					name !== 'search_context' &&
					name !== 'search_context_batch'
			)
			const shortlist = this.shortlist(pi.getAllTools(), names, h.task, h.config.toolSelectionLimit)
			if (!shortlist.eligible.length) return
			const controller = new AbortController()
			const budget = AbortSignal.timeout(operationTimeout(h.config, 'tool_selection'))
			const signals = [controller.signal, budget]
			if (ctx.signal) signals.push(ctx.signal)
			const signal = AbortSignal.any(signals)
			this.current = {
				sessionId: ctx.sessionManager.getSessionId(),
				...(mode === 'shadow' && { requestIds: new Set<string>() }),
				mode,
				controller,
				actual: new Set(),
				inventory,
				shortlist,
				prediction: this.predict(h, ctx, shortlist, h.task, signal).catch(() => null)
			}
		} catch {
			h.log({ what: `tool_selection_${mode}`, status: 'inventory_error' })
		}
	}

	async canary(h: Harness, pi: ExtensionAPI, ctx: ExtensionContext) {
		const started = performance.now()
		this.start(h, pi, ctx, 'canary')
		const turn = this.current
		if (!turn) return
		const result = await turn.prediction
		turn.waitMs = Math.round(performance.now() - started)
		if (this.current !== turn || ctx.signal?.aborted || !result?.selected.length) return
		const candidates = new Set(turn.shortlist.eligible.map(({ name }) => name))
		const selected = new Set(result.selected)
		// Keep tools the user named exactly, even when the reranker misses them.
		const identifiers = new Set(h.task.match(/[\p{L}\p{N}_.-]+/gu) ?? [])
		const names = [...turn.inventory]
		if (!turn.inventory.has(DISCOVER_TOOL)) return
		const keep = names.filter(
			(name) =>
				name === 'web_search' ||
				!candidates.has(name) ||
				selected.has(name) ||
				identifiers.has(name)
		)
		if (keep.length < names.length) return { names, keep }
	}

	markApplied(keep: string[], opened: Set<string>) {
		if (this.current?.mode === 'canary') this.current.applied = { visible: new Set(keep), opened }
	}

	private async predict(
		h: Harness,
		ctx: ExtensionContext,
		shortlist: Shortlist,
		prompt: string,
		signal: AbortSignal
	) {
		const key = JSON.stringify([shortlist.key, ctx.cwd, h.config.model, h.config.baseUrl])
		const cached = this.predictions.get(key)
		if (cached) return { ...cached, ms: 0, tokens: 0, cacheHit: true }
		if (!shortlist.tools.length) return { selected: [], ms: 0, tokens: 0, cacheHit: false }
		const tools = shortlist.tools.map(({ name, description }) => ({
			name,
			description: short(description, 96)
		}))
		const questions = Object.fromEntries(
			tools.map(({ name }) => [
				`use_${name}`,
				noul(
					`Is ${name} likely to be needed for the user's request? Consider its description in tools.`
				)
			])
		)
		const state = { prompt: short(prompt, 2000), tools }
		const requestBytes = Buffer.byteLength(JSON.stringify({ state, questions }))
		const result = await withinBudget(
			h.jev('tool_selection', state, questions, ctx, {
				signal,
				metrics: { requestBytes, candidates: shortlist.eligible.length, shortlisted: tools.length }
			}),
			signal
		)
		if (!result || signal.aborted) return null
		const selected = []
		for (const { name } of tools) {
			const answer = result.answers[`use_${name}`]
			if (
				answer?.type !== 'noul' ||
				!Number.isFinite(answer.noul) ||
				answer.noul < 0 ||
				answer.noul > 1
			)
				return null
			if (answer.noul >= THRESHOLDS.toolNeeded) selected.push(name)
		}
		const prediction = { selected, ms: result.ms, tokens: result.inputTokens }
		if (shortlist.catalogKey === this.catalogKey) remember(this.predictions, key, prediction)
		return { ...prediction, cacheHit: false }
	}

	observeResponse(sessionId: string, headers: Record<string, string>) {
		const turn = this.current
		if (turn?.sessionId !== sessionId || !turn.requestIds) return
		for (const [name, value] of Object.entries(headers)) {
			if (name.toLowerCase() === 'x-foldport-request-id' && /^[a-f0-9]{24}$/.test(value))
				turn.requestIds.add(value)
		}
	}

	observe(name: string) {
		this.current?.actual.add(name)
	}

	track(name: string) {
		this.history.delete(name)
		this.history.add(name)
		if (this.history.size > HISTORY_LIMIT) {
			const oldest = this.history.values().next().value
			if (oldest !== undefined) this.history.delete(oldest)
		}
	}

	finish(h: Harness) {
		const turn = this.current
		this.current = undefined
		if (!turn) return
		void turn.prediction.then((result) => {
			const { sessionId, inventory, shortlist, actual } = turn
			const available = new Set(shortlist.eligible.map((t) => t.name))
			const shortlisted = new Set(shortlist.tools.map((t) => t.name))
			const used = [...actual].filter((name) => available.has(name))
			const outside = [...actual].filter((name) => !inventory.has(name))
			const shortlistMissed = used.filter((name) => !shortlisted.has(name))
			const schemaBytes = shortlist.eligible.reduce((sum, tool) => sum + tool.schemaBytes, 0)
			const applied = turn.applied
			const base = {
				what: `tool_selection_${turn.mode}`,
				...(turn.mode === 'canary' && {
					waitMs: turn.waitMs,
					applied: !!applied,
					opened: applied && [...applied.opened],
					usedAfterOpening: applied && used.filter((name) => applied.opened.has(name)),
					initialSchemaBytesRemoved: applied
						? shortlist.eligible.reduce(
								(sum, tool) => sum + (applied.visible.has(tool.name) ? 0 : tool.schemaBytes),
								0
							)
						: 0
				}),
				sessionId,
				...(turn.requestIds && { requestIds: [...turn.requestIds], candidateNames: [...available] }),
				active: inventory.size,
				candidates: available.size,
				shortlisted: shortlisted.size,
				actual: [...actual],
				outside,
				used,
				shortlistMissed,
				shortlistRecall: used.length ? 1 - shortlistMissed.length / used.length : null,
				schemaBytes,
				shortlistSchemaBytes: shortlist.tools.reduce((sum, tool) => sum + tool.schemaBytes, 0)
			}
			if (!result) {
				h.log({ ...base, status: 'unavailable' })
				return
			}
			const selected = new Set(result.selected)
			const missed = used.filter((name) => !selected.has(name))
			const selectedSchemaBytes = shortlist.tools.reduce(
				(sum, tool) => sum + (selected.has(tool.name) ? tool.schemaBytes : 0),
				0
			)
			h.log({
				...base,
				...result,
				status: 'ok',
				missed,
				selectedSchemaBytes,
				estimatedSchemaBytesSaved: schemaBytes - selectedSchemaBytes,
				precision: selected.size ? (used.length - missed.length) / selected.size : null,
				recall: used.length ? 1 - missed.length / used.length : null
			})
		})
	}
}
