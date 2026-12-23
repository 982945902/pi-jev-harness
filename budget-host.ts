import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { restore } from './budget-commands.ts'
import type { Meter } from './budget-progress.ts'
import { groups, levels, type Family, type Preferences, type Target } from './budget-types.ts'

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

const families = Object.keys(groups).filter((key): key is Family => Object.hasOwn(groups, key))

export type Snapshot = Target & { auto: boolean }

export function current(pi: BudgetApi, ctx: ExtensionContext): Snapshot | undefined {
	const m = ctx.models.current()
	if (ctx.agent.kind !== 'main' || m?.provider !== 'foldport') return
	const model = families.find((f) => groups[f] === m.id)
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

export function inventory(ctx: ExtensionContext) {
	const models = ctx.models.list()
	return families.filter((f) => models.some((m) => m.provider === 'foldport' && m.id === groups[f]))
}

export function combinations(ctx: ExtensionContext, fixed: Partial<Target>) {
	const models = ctx.models.list()
	const tokens = ctx.getContextUsage()?.tokens ?? 0
	const currentId = ctx.models.current()?.id
	const targets: Target[] = []
	for (const model of families) {
		if (fixed.model && fixed.model !== model) continue
		const m = models.find((item) => item.provider === 'foldport' && item.id === groups[model])
		if (!m || (m.id !== currentId && (!m.contextWindow || tokens + 4096 > m.contextWindow)))
			continue
		for (const effort of levels) {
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
	const model = families.find((f) => f === value.model)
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
		const selected = ctx.models
			.list()
			.find((m) => m.provider === 'foldport' && m.id === groups[target.model])
		if (
			!selected?.contextWindow ||
			(ctx.getContextUsage()?.tokens ?? 0) + 4096 > selected.contextWindow
		)
			return false
		if (!(await pi.setModel(selected))) return false
		if (
			ctx.sessionManager.getSessionId() !== session ||
			ctx.models.current()?.id !== selected.id ||
			ctx.models.current()?.provider !== 'foldport'
		)
			return false
	}
	const level = target.auto ? 'auto' : target.effort
	// SAFETY: OMP accepts auto and the validated effort enum strings on its session setter.
	pi.setThinkingLevel(level as Parameters<ExtensionAPI['setThinkingLevel']>[0])
	return target.auto || String(pi.getThinkingLevel()) === target.effort
}
