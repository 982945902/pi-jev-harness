import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { restore } from './budget-commands.ts'
import {
	budgetModels,
	familyIds,
	groupFor,
	levels,
	type Family,
	type Level
} from './budget-groups.ts'
import type { Meter } from './budget-progress.ts'
import { automatic, type Preferences, type Target } from './budget-types.ts'

export type BudgetApi = Pick<
	ExtensionAPI,
	| 'registerCommand'
	| 'registerTool'
	| 'zod'
	| 'getActiveTools'
	| 'on'
	| 'setModel'
	| 'getThinkingLevel'
	| 'setThinkingLevel'
	| 'appendEntry'
>

const entryType = 'jev-budget-v1'

function matchesModel(model: { provider: string; id: string }, family: Family) {
	const configured = budgetModels[family]
	return model.provider === configured.provider && model.id === configured.id
}

export type Snapshot = Target & { auto: boolean }

export function current(pi: BudgetApi, ctx: ExtensionContext): Snapshot | undefined {
	const m = ctx.models.current()
	if (ctx.agent.kind !== 'main' || !m) return
	const model = familyIds.find((f) => matchesModel(m, f))
	const activeLevel = String(pi.getThinkingLevel())
	const effort = levels.find((l) => l === activeLevel)
	if (!model || !effort) return
	const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === 'thinking_level_change')
	// OMP deliberately omits the initial selector entry for a fresh auto session.
	return { model, effort, auto: !entry || entry.configured === 'auto' }
}

export function same(a: Snapshot | undefined, b: Snapshot) {
	return a?.model === b.model && a.effort === b.effort && a.auto === b.auto
}

export function adjustmentEfforts(ctx: ExtensionContext, prefs: Preferences, before: Target) {
	const model = (automatic(prefs.mode) ? prefs.lock.model : undefined) ?? before.model
	return combinations(ctx, { model }).map((target) => target.effort)
}

export function inventory(ctx: ExtensionContext) {
	const models = ctx.models.list()
	return familyIds.filter((f) => models.some((m) => matchesModel(m, f)))
}

export function validTarget(
	ctx: ExtensionContext,
	before: Target,
	fixed: Partial<Target>,
	direct = false
) {
	const model = fixed.model ?? before.model
	const target = direct ? { model, ...(fixed.effort && { effort: fixed.effort }) } : fixed
	return (
		(!fixed.model || inventory(ctx).includes(fixed.model)) && combinations(ctx, target).length > 0
	)
}

export function validBudgetTarget(
	ctx: ExtensionContext,
	before: Target,
	lock: Partial<Target>,
	once: Partial<Target> | undefined,
	active: boolean
) {
	if (active && (lock.model || lock.effort) && !validTarget(ctx, before, lock)) return false
	if (!once) return true
	return validTarget(ctx, before, { ...(active ? lock : {}), ...once }, true)
}

export function heldTarget(before: Target, fixed: Partial<Target>, candidates: readonly Target[]) {
	const model = fixed.model ?? before.model
	const effort = fixed.effort ?? before.effort
	const exact = candidates.find((target) => target.model === model && target.effort === effort)
	if (exact) return exact
	if (!fixed.effort) {
		const nearest = nearestCandidate(candidates, model, effort)
		if (nearest) return nearest
	}
	return candidates.find((target) => target.model === model) ?? candidates[0] ?? before
}

export function nearestCandidate(candidates: readonly Target[], model: Family, effort: Level) {
	const available = candidates.filter((target) => target.model === model)
	const index = levels.indexOf(effort)
	return available.filter((target) => levels.indexOf(target.effort) <= index).at(-1) ?? available[0]
}

export function combinations(ctx: ExtensionContext, fixed: Partial<Target>) {
	const registered = ctx.models.list()
	const currentModel = ctx.models.current()
	const currentFamily =
		currentModel && familyIds.find((family) => matchesModel(currentModel, family))
	const activeModel = fixed.model ?? currentFamily
	const group = activeModel ? groupFor(activeModel) : undefined
	if (!group) return []
	const tokens = ctx.getContextUsage()?.tokens ?? 0
	const currentId = currentModel?.id
	const targets: Target[] = []
	for (const model of group.models) {
		if (fixed.model && fixed.model !== model) continue
		const m = registered.find((item) => matchesModel(item, model))
		if (!m || (m.id !== currentId && (!m.contextWindow || tokens + 4096 > m.contextWindow)))
			continue
		for (const effort of budgetModels[model].efforts) {
			if (fixed.effort && fixed.effort !== effort) continue
			if (m.thinking?.efforts?.some((e) => String(e) === effort)) targets.push({ model, effort })
		}
	}
	return targets
}

export function usage(ctx: ExtensionContext, lastEnd?: number, startedAt = Date.now()): Meter {
	const branch = ctx.sessionManager.getBranch()
	const entry = branch.findLast((e) => e.type === 'message' && e.message.role === 'assistant')
	const idleMs = startedAt - (lastEnd ?? Date.parse(entry?.timestamp ?? ''))
	const timing: Pick<Meter, 'idleSource' | 'idleMs'> =
		Number.isFinite(idleMs) && idleMs >= 0
			? { idleMs, idleSource: lastEnd === undefined ? 'assistant-entry' : 'task-end' }
			: {}
	if (entry?.type === 'message' && entry.message.role === 'assistant') {
		const u = entry.message.usage
		return {
			...timing,
			input: u.input + u.cacheWrite,
			cached: u.cacheRead,
			output: u.output ?? 0,
			cold: false
		}
	}
	return {
		...timing,
		input: 0,
		cached: 0,
		output: 0,
		// A fresh host can already count thousands of system and tool tokens.
		cold: !branch.some(
			(e) => e.type === 'message' || e.type === 'compaction' || e.type === 'branch_summary'
		)
	}
}

function snapshot(value: unknown): Snapshot | undefined {
	if (
		!value ||
		typeof value !== 'object' ||
		!('auto' in value) ||
		typeof value.auto !== 'boolean' ||
		!('model' in value) ||
		!('effort' in value)
	)
		return
	const model = familyIds.find((f) => f === value.model)
	const effort = levels.find((l) => l === value.effort)
	if (model && effort) return { model, effort, auto: value.auto }
}

export function savedState(ctx: ExtensionContext) {
	const item = ctx.sessionManager
		.getBranch()
		.findLast((e) => e.type === 'custom' && e.customType === entryType)
	if (item?.type !== 'custom') return
	const data = item.data
	if (!data || typeof data !== 'object' || !('prefs' in data)) return
	const prefs = restore(data.prefs, ctx.sessionManager.getSessionId())
	if (!prefs) return
	return {
		prefs,
		baseline: snapshot('baseline' in data ? data.baseline : null),
		expected: snapshot('expected' in data ? data.expected : null),
		back: snapshot('back' in data ? data.back : null)
	}
}

export type BudgetState = {
	prefs: Preferences
	baseline?: Snapshot | undefined
	expected?: Snapshot | undefined
	back?: Snapshot | undefined
}

export function saveState(pi: BudgetApi, state: BudgetState) {
	const { prefs, baseline, expected, back } = state
	pi.appendEntry(entryType, { prefs, baseline, expected, back })
}

/** Re-resolve the exact group after async work. Never accept a fuzzy selector or another provider. */
export async function apply(
	pi: BudgetApi,
	ctx: ExtensionContext,
	before: Snapshot,
	target: Snapshot
) {
	if (!same(current(pi, ctx), before)) return false
	const session = ctx.sessionManager.getSessionId()
	if (target.model !== before.model) {
		const selected = ctx.models.list().find((m) => matchesModel(m, target.model))
		if (
			!selected?.contextWindow ||
			(ctx.getContextUsage()?.tokens ?? 0) + 4096 > selected.contextWindow
		)
			return false
		if (!(await pi.setModel(selected))) return false
		const currentModel = ctx.models.current()
		if (
			ctx.sessionManager.getSessionId() !== session ||
			!currentModel ||
			!matchesModel(currentModel, target.model)
		)
			return false
	}
	const level = target.auto ? 'auto' : target.effort
	// SAFETY: OMP accepts auto and the validated effort enum strings on its session setter.
	pi.setThinkingLevel(level as Parameters<ExtensionAPI['setThinkingLevel']>[0])
	return target.auto || String(pi.getThinkingLevel()) === target.effort
}
