import type {
	BeforeAgentStartEvent,
	ExtensionAPI,
	ExtensionContext
} from '@earendil-works/pi-coding-agent'

import { ContextMemory } from './context.ts'
import { withinBudget, type RoutedDelegate } from './delegate.ts'
import { Evaluation, type Task } from './evaluation.ts'
import {
	choiceOf,
	delegateQuestion,
	KINDS,
	noulOf,
	relevanceQuestions,
	routingQuestions,
	THRESHOLDS,
	type Question
} from './jev.ts'
import { registerLifecycle, type Session } from './lifecycle.ts'
import {
	definitionExcerpt,
	describeExcerpts,
	discoverFiles,
	excerptsFor,
	hostSearch,
	rankFiles,
	termsIn,
	type Prefetch
} from './prefetch.ts'
import { projectScope } from './project-path.ts'
import { availableView, toolIdentity, ToolSelection, toolSelectionCanary } from './selection.ts'
import { active, DELEGATE_TOOL, short, THRESHOLD_ALWAYS_KEEP, type Harness } from './types.ts'

type Strategy = 'compact' | 'full'

type RouteDecision = {
	kind: string
	note: string
	delegate: boolean
	filter?: { names: string[]; keep: string[] }
}

type Preparation = {
	task: Task
	terms: string[]
	route: RouteDecision | null
	prefetch: Prefetch | null
	findings: string | null
	canaryFilter?: RouteDecision['filter']
}

type Pending = {
	key: string
	signal: AbortSignal | undefined
	work: Promise<Preparation>
	published?: Preparation
	publication?: Promise<void>
}

async function prefetch(
	h: Harness,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	prompt: string,
	terms: string[]
): Promise<Prefetch | null> {
	const budget = AbortSignal.timeout(h.config.prefetchBudgetMs)
	const signal = ctx.signal ? AbortSignal.any([budget, ctx.signal]) : budget
	const started = performance.now()
	const search = hostSearch(pi, ctx.cwd, h.config.prefetchBudgetMs, signal)
	let candidates = 0
	try {
		const list = await withinBudget(discoverFiles(ctx.cwd, terms, search, h.sent), signal)
		if (signal.aborted) return null
		if (!list) {
			h.stats.prefetchSkipped++
			return { note: 'named file in prompt, no pre-fetch', parts: [] }
		}
		if (!list.length || h.config.prefetchFiles < 1) return null
		const definition = definitionExcerpt(ctx.cwd, list, h.config.prefetchLines)
		if (definition) return describeExcerpts([definition])
		candidates = list.length
		const state = { task: prompt, files: list }
		const questions = relevanceQuestions(list.map((file) => file.path))
		const result = await withinBudget(
			h.jev('prefetch', state, questions, ctx, {
				signal,
				metrics: {
					candidates,
					searchMs: Math.round(performance.now() - started),
					stateBytes: Buffer.byteLength(JSON.stringify(state))
				}
			}),
			signal
		)
		if (!result || signal.aborted) return null
		const ranked = rankFiles(list, result.answers)
		const parts = excerptsFor(ctx.cwd, ranked, h.config.prefetchFiles, h.config.prefetchLines)
		return parts.length ? describeExcerpts(parts) : null
	} catch (error) {
		if (!signal.aborted) throw error
		return null
	} finally {
		if (budget.aborted) {
			h.stats.prefetchTimeouts++
			h.log({
				what: 'prefetch_skip',
				reason: 'budget',
				candidates,
				sessionId: ctx.sessionManager.getSessionId()
			})
		}
	}
}

async function requestRoute(
	h: Harness,
	ctx: ExtensionContext,
	state: unknown,
	questions: Record<string, Question>,
	strategy: Strategy,
	availableTools: number
) {
	const budget = AbortSignal.timeout(h.config.routeBudgetMs)
	const signal = ctx.signal ? AbortSignal.any([budget, ctx.signal]) : budget
	try {
		return await withinBudget(
			h.jev('route', state, questions, ctx, { signal, metrics: { strategy, availableTools } }),
			signal
		)
	} catch (error) {
		if (!signal.aborted) throw error
		return null
	} finally {
		if (budget.aborted) h.stats.routeTimeouts++
	}
}

async function route(
	{ h, pi, selection }: Router,
	ctx: ExtensionContext,
	prompt: string,
	names: string[],
	preserveTools: boolean,
	canDelegate: boolean,
	strategy: Strategy
): Promise<RouteDecision | null> {
	const shortlist =
		strategy === 'full' && h.config.toolSelection !== 'shadow' && !toolSelectionCanary(h, ctx)
			? selection.shortlist(
					pi.getAllTools(),
					names.filter((name) => !THRESHOLD_ALWAYS_KEEP.includes(name)),
					prompt,
					h.config.toolSelectionLimit
				)
			: undefined
	const tools = shortlist?.tools.map(({ name, description }) => ({
		name,
		description: short(description, 200)
	}))
	const questions = routingQuestions(tools?.map((tool) => tool.name) ?? [])
	if (canDelegate) questions.delegate_worthwhile = delegateQuestion
	const state = { prompt, cwd: ctx.cwd, ...(tools && { tools }) }
	const result = await requestRoute(h, ctx, state, questions, strategy, names.length)
	if (!result || ctx.signal?.aborted) return null
	const kind = choiceOf(result.answers, 'kind')
	if (
		kind.choice === 'unclear' ||
		!Object.hasOwn(KINDS, kind.choice) ||
		kind.confidence < THRESHOLDS.routeConfidence
	) {
		h.stats.routeAbstained++
		return null
	}
	const judgment = result.answers.delegate_worthwhile
	const delegate =
		canDelegate &&
		kind.choice === 'explore' &&
		judgment?.type === 'noul' &&
		noulOf(result.answers, 'delegate_worthwhile') >= THRESHOLDS.delegateWorthwhile
	let note = `kind ${kind.choice} (${kind.confidence.toFixed(2)})`
	if (kind.choice === 'answer' || !tools?.length) return { kind: kind.choice, note, delegate }
	const selected = new Set(THRESHOLD_ALWAYS_KEEP)
	for (const { name } of tools) {
		const answer = result.answers[`use_${name}`]
		if (
			answer?.type !== 'noul' ||
			!Number.isFinite(answer.noul) ||
			answer.noul < 0 ||
			answer.noul > 1
		)
			return { kind: kind.choice, note, delegate }
		if (answer.noul >= THRESHOLDS.toolNeeded) selected.add(name)
	}
	const keep = names.filter((name) => selected.has(name))
	const hidden = names.filter((name) => !keep.includes(name))
	if (!preserveTools && keep.length && hidden.length) {
		const examples = hidden.slice(0, 8).join(',')
		note += `, tools ${keep.join(',')} (hidden: ${examples}${hidden.length > 8 ? ` and ${hidden.length - 8} more` : ''})`
		return { kind: kind.choice, note, delegate, filter: { names, keep } }
	}
	return { kind: kind.choice, note: `${note}, suggested tools ${keep.join(',')}`, delegate }
}

const QUERY_WORDS = new Set(
	'find explain show locate describe tell read check search 查找 解释 说明 查看 分析'.split(' ')
)

type Router = Session & { delegate: RoutedDelegate | undefined }

function priorContext(memory: ContextMemory, cwd: string, terms: string[]): Prefetch | null {
	const anchors = memory.lookup(cwd, terms)
	if (!anchors.length) return null
	const note = `previously read ${anchors.join(', ')}`
	const message = `Earlier project context is still current at ${JSON.stringify(anchors)}. Reuse the relevant lines already in this conversation. Read further if evidence is missing or the scope has changed.`
	return { message, note, parts: [] }
}

function planRoute(
	router: Router,
	task: Task,
	{ prompt, images }: BeforeAgentStartEvent,
	ctx: ExtensionContext,
	strategy: Strategy,
	project: boolean
) {
	const { h, pi, delegate, evaluation } = router
	if (!h.config.route) return null
	const auto = h.config.autoDelegate && !!delegate
	const eligible = auto && project && !images?.length && prompt.length <= 4000
	const names = eligible || strategy === 'full' ? pi.getActiveTools() : []
	const canDelegate = eligible && names.includes(DELEGATE_TOOL)
	// Compact routing only classifies a turn to decide whether to delegate.
	if (strategy === 'compact' && !canDelegate && h.config.mode !== 'log') return null
	if (!evaluation.allows(task, 'route')) return null
	return route(router, ctx, prompt, names, auto, canDelegate, strategy)
}

async function prepare(
	router: Router,
	event: BeforeAgentStartEvent,
	ctx: ExtensionContext,
	strategy: Strategy
): Promise<Preparation> {
	const { h, pi, delegate, memory, evaluation } = router
	h.stats.turns++
	const project = projectScope(ctx.cwd)
	const prompt = event.prompt
	const searchTerms = termsIn(prompt)
	const terms = searchTerms.filter((term) => !QUERY_WORDS.has(term))
	const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined
	const task = evaluation.begin(ctx.cwd, strategy, terms, prompt, model)
	h.telemetry?.start(task, ctx.sessionManager.getSessionId())
	const local = project && !event.images?.length && h.config.mode === 'on'
	const reuse = h.config.reuseContext && (h.config.prefetch || h.config.route)
	const earlier = local && reuse && searchTerms.length < 8 && priorContext(memory, ctx.cwd, terms)
	if (earlier) {
		task.path = 'reuse'
		return { task, terms, route: null, prefetch: earlier, findings: null }
	}
	const decision = planRoute(router, task, event, ctx, strategy, project)
	const fetchFiles =
		project && h.config.prefetch && searchTerms.length > 0 && evaluation.allows(task, 'prefetch')
	if (decision || fetchFiles) h.status(ctx, 'jev: looking for context…')
	const failed = (error: unknown) => {
		h.stats.errors++
		h.log({ what: 'error', error: error instanceof Error ? error.message : String(error) })
		return null
	}
	const fetched = fetchFiles ? prefetch(h, pi, ctx, prompt, searchTerms).catch(failed) : null
	const routed = decision ? await decision.catch(failed) : null
	if (decision) task.trial.outcomes.route = routed ? 'hit' : 'miss'
	if (routed) {
		task.kind = routed.kind
		task.path = 'route'
	}
	let findings: string | null = null
	if (
		!ctx.signal?.aborted &&
		h.config.mode === 'on' &&
		routed?.delegate &&
		delegate &&
		evaluation.allows(task, 'delegate')
	) {
		h.status(ctx, 'jev: delegating project investigation…')
		findings = await delegate(prompt, ctx).catch(failed)
		task.trial.outcomes.delegate = findings ? 'hit' : 'miss'
	}
	const result = await fetched
	// A named file is intentionally left to the model. It is not a failed prefetch.
	if (fetchFiles && (!result || result.parts.length))
		task.trial.outcomes.prefetch = result ? 'hit' : 'miss'
	if (result?.parts.length) task.path = 'prefetch'
	if (findings) task.path = 'delegate'
	return { task, terms, route: routed, prefetch: result, findings }
}

function publish(
	h: Harness,
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	prepared: Preparation,
	selection: ToolSelection
) {
	const { route: routed, prefetch: fetched, findings, canaryFilter } = prepared
	const notes = [routed?.note, fetched?.note].filter(Boolean)
	if (findings) notes.push('delegate returned project findings')
	const mode = h.toolsOnly ? 'tools' : h.config.mode
	h.status(ctx, notes.length ? `jev ${notes.join('; ')}` : `jev-harness ${mode}`)
	if (h.config.mode !== 'on') return
	if (fetched?.parts.length && ctx.hasUI) ctx.ui.notify(`jev ${fetched.note}`, 'info')
	const requested = canaryFilter ?? routed?.filter
	if (requested) {
		const discardFilter = () => {
			delete prepared.canaryFilter
			if (routed) delete routed.filter
		}
		const { names, keep } = requested
		if (!availableView(pi.getActiveTools(), names)) {
			discardFilter()
			return
		}
		const retained = new Set(keep)
		const baseline = new Set(names)
		const hidden = new Map(
			pi
				.getAllTools()
				.filter(({ name }) => baseline.has(name) && !retained.has(name))
				.map((tool) => [tool.name, toolIdentity(tool)])
		)
		if (hidden.size + keep.length !== names.length) {
			discardFilter()
			return
		}
		const opened = canaryFilter ? new Set<string>() : undefined
		const filter = { visible: keep, hidden, change: Promise.resolve(), ...(opened && { opened }) }
		h.allTools = names
		h.toolFilter = filter
		filter.change = Promise.resolve().then(async () => {
			if (
				h.toolFilter !== filter ||
				ctx.signal?.aborted ||
				!availableView(pi.getActiveTools(), names)
			) {
				discardFilter()
				return
			}
			const identities = opened
				? new Map(
						pi
							.getAllTools()
							.filter(({ name }) => baseline.has(name))
							.map((tool) => [tool.name, toolIdentity(tool)])
					)
				: undefined
			try {
				await Promise.resolve(pi.setActiveTools(keep))
				if (availableView(pi.getActiveTools(), keep)) {
					h.stats.toolsHidden += hidden.size
					if (opened) selection.markApplied(keep, opened)
					return
				}
			} catch {
				// A host may reject after partially changing its tool view.
			}
			discardFilter()
			if (!identities) return
			const current = pi.getActiveTools()
			if (current.every((name) => baseline.has(name))) {
				filter.visible = current
				for (const [name, identity] of identities) hidden.set(name, identity)
				await restoreTools(pi, names, filter)
			}
		})
		return filter.change
	}
}

function contextualize(
	event: BeforeAgentStartEvent,
	{ route: routed, prefetch: fetched, findings, canaryFilter }: Preparation
) {
	const context = [fetched?.message]
	if (findings) {
		context.push(
			`Read-only project findings from Jev delegation. Use complete, cited findings to answer directly. Reopen files only for a specific missing fact or a contradiction.\n\n${findings}`
		)
	}
	const message = context.filter(Boolean).join('\n\n')
	const filterNote = canaryFilter ? 'session tool selection canary' : routed?.filter && routed.note
	const systemPrompt = filterNote ? appendRouteNote(event.systemPrompt, filterNote) : undefined
	if (!message && !systemPrompt) return undefined
	return {
		...(systemPrompt ? { systemPrompt } : {}),
		...(message ? { message: { customType: 'jev-harness', content: message, display: false } } : {})
	}
}

function accept({ h, memory, evaluation, host }: Router, pending: Pending, cwd: string) {
	const prepared = pending.published
	if (!prepared || pending?.signal?.aborted || h.config.mode !== prepared.task.mode) return
	evaluation.accept(prepared.task, host)
	if (h.config.mode !== 'on') return
	const parts = prepared.prefetch?.parts ?? []
	if (h.config.reuseContext && parts.length) memory.remember(cwd, prepared.terms, parts)
	for (const { path, revision, ranges } of parts) {
		const old = h.sent.get(path)
		const delivered = old?.revision === revision ? [...old.ranges, ...ranges] : ranges
		h.sent.set(path, { revision, ranges: delivered })
		h.stats.prefetched++
	}
}

async function restoreTools(
	pi: ExtensionAPI,
	original: string[],
	filter: NonNullable<Harness['toolFilter']>
) {
	const current = pi.getActiveTools()
	if (!availableView(current, filter.visible)) return
	const restored = new Set(current)
	for (const tool of pi.getAllTools()) {
		const identity = filter.hidden.get(tool.name)
		if (identity !== undefined && identity === toolIdentity(tool)) restored.add(tool.name)
	}
	if (restored.size > current.length)
		await Promise.resolve(pi.setActiveTools(original.filter((name) => restored.has(name))))
}

/** OMP may replay the startup hooks before accepting the user message. */
export function registerRouting(
	h: Harness,
	pi: ExtensionAPI,
	delegate: RoutedDelegate | undefined,
	host: 'omp' | 'pi',
	evaluation = new Evaluation(h)
) {
	const memory = new ContextMemory()
	const router = { host, h, pi, delegate, memory, evaluation, selection: new ToolSelection() }
	let pending: Pending | undefined
	let scope: string | undefined
	let restoration: Promise<void> | undefined
	const reset = () => {
		if (pending) h.telemetry?.discardPreparation()
		pending = undefined
		const filter = h.toolFilter
		const original = h.allTools
		delete h.toolFilter
		h.allTools = null
		if (!filter || !original) return restoration
		restoration = filter.change
			.catch(() => undefined)
			.then(() => restoreTools(pi, original, filter))
		const restoring = restoration
		return restoring.finally(() => {
			if (restoration === restoring) restoration = undefined
		})
	}
	const resetSession = registerLifecycle(router, reset, (ctx) => {
		if (!pending) return false
		const accepted = !!pending.published && !pending.signal?.aborted
		accept(router, pending, ctx.cwd)
		pending = undefined
		return accepted
	})
	pi.on('before_agent_start', async (event, ctx) => {
		const nextScope = JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd])
		if (scope !== undefined && scope !== nextScope) await Promise.resolve(resetSession())
		scope = nextScope
		h.task = event.prompt
		h.recent.length = 0
		h.loopChecked = false
		if (!active(h) || !event.prompt.trim() || ctx.signal?.aborted) return undefined
		const strategy = h.config.routeStrategy ?? (host === 'omp' ? 'compact' : 'full')
		const key = JSON.stringify([
			ctx.sessionManager.getSessionId(),
			ctx.cwd,
			event.prompt,
			!!event.images?.length,
			h.config.mode,
			strategy
		])
		if (pending?.key !== key || pending.signal?.aborted) {
			if (pending || h.toolFilter || restoration) await reset()
			const preparation = prepare(router, event, ctx, strategy)
			const canary =
				host === 'omp' && !event.images?.length && toolSelectionCanary(h, ctx)
					? router.selection.canary(h, pi, ctx)
					: undefined
			const work = canary
				? Promise.all([preparation, canary]).then(([prepared, filter]) => {
						if (filter) prepared.canaryFilter = filter
						return prepared
					})
				: preparation
			pending = { key, signal: ctx.signal, work }
		} else h.stats.replays++
		const turn = pending
		const prepared = await turn.work
		if (ctx.signal?.aborted || turn !== pending || turn.signal?.aborted) return undefined
		turn.publication ??= Promise.resolve(publish(h, pi, ctx, prepared, router.selection))
		try {
			await turn.publication
		} catch (error) {
			if (turn === pending && h.toolFilter?.opened) {
				await reset()
				h.log({ what: 'tool_selection_canary', status: 'restored_after_error' })
				return undefined
			}
			throw error
		}
		if (ctx.signal?.aborted || turn !== pending || turn.signal?.aborted) {
			if (turn === pending && prepared.canaryFilter) await reset()
			return undefined
		}
		turn.published = prepared
		return h.config.mode === 'on' ? contextualize(event, prepared) : undefined
	})
	return () => {
		scope = undefined
		return resetSession()
	}
}

function appendRouteNote(prompt: string, note: string): string
function appendRouteNote(prompt: string | string[], note: string): string | string[] {
	const guidance = `jev-harness routed this turn: ${note}. On OMP, use jev_find_tools with an exact hidden tool name and activate: true to reopen it for this turn.`
	return Array.isArray(prompt) ? [...prompt, guidance] : `${prompt}\n\n${guidance}`
}
