import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { judgeAdvisor } from './budget-advisor.ts'
import { budgetModels } from './budget-groups.ts'
import { combinations, heldTarget, nearestCandidate, type Snapshot } from './budget-host.ts'
import type { Interactions } from './budget-interactions.ts'
import { BudgetFailure, failures, judgeBudget, type JudgeInfo } from './budget-judge.ts'
import type { Meter } from './budget-progress.ts'
import {
	automatic,
	levels,
	type Preferences,
	type Progress,
	type Signals,
	type Target
} from './budget-types.ts'
import type { Harness } from './types.ts'

export type ReviewContext = {
	timeoutMs?: number
	meter: Meter
	interactions: Interactions | undefined
	progress?: Progress | undefined
	steering?: Progress
	previous: Target | undefined
	stepsSinceSwitch: number | undefined
	contextTokens: number | undefined
	cacheSafe: boolean
}

export type Decision = JudgeInfo & {
	target: Target
	reason: string
	signals?: Signals
	ms?: number
	failure?: keyof typeof failures
}

export type Input = { text: string; startedAt: number; once?: Partial<Target> | undefined }

function onceTarget(
	before: Snapshot,
	fixed: Partial<Target>,
	candidates: readonly Target[]
): Decision {
	const target = { model: fixed.model ?? before.model, effort: fixed.effort ?? before.effort }
	if (fixed.model && !fixed.effort) {
		const nearest = nearestCandidate(candidates, target.model, target.effort)
		if (nearest) return { target: nearest, reason: 'once' }
	}
	return candidates.some((item) => item.model === target.model && item.effort === target.effort)
		? { target, reason: 'once' }
		: { target: before, reason: 'unavailable' }
}

export async function decide(
	ctx: ExtensionContext,
	prefs: Preferences,
	before: Snapshot,
	input: Input,
	signal: AbortSignal,
	review: ReviewContext
): Promise<Decision> {
	const locked = automatic(prefs.mode) ? prefs.lock : {}
	const fixed = { ...locked, ...input.once }
	const target = { model: fixed.model ?? before.model, effort: fixed.effort ?? before.effort }
	let targets
	try {
		targets = combinations(ctx, fixed)
	} catch {
		return { target: before, reason: 'policy', failure: 'policy' }
	}
	const held = heldTarget(before, locked, targets)
	if (input.once) return onceTarget(before, fixed, targets)
	if (fixed.model && fixed.effort)
		return targets.some((item) => item.model === target.model && item.effort === target.effort)
			? { target, reason: 'lock' }
			: { target: held, reason: 'unavailable' }
	const started = performance.now()
	if (!targets.length) return { target: held, reason: 'unavailable' }
	if (targets.length === 1) return { target: targets[0]!, reason: 'only-option' }
	let verdict
	try {
		const menu = {
			targets,
			policy: prefs.policy,
			...(review.progress && { progress: review.progress }),
			...(review.steering && { steering: review.steering }),
			current: before,
			interactions: review.interactions,
			contextTokens: review.contextTokens,
			previous: review.previous,
			stepsSinceSwitch: review.stepsSinceSwitch,
			usage: review.meter,
			cacheSafe: review.cacheSafe
		}
		verdict =
			prefs.mode === 'advisor'
				? await judgeAdvisor(input.text, ctx, menu, signal, review.timeoutMs)
				: await judgeBudget(input.text, menu, signal, review.timeoutMs)
	} catch (error) {
		if (!(error instanceof BudgetFailure)) throw error
		const ms = Math.round(performance.now() - started)
		const reason = error.reason
		return { target: held, reason, failure: reason, ms, ...error.info }
	}
	return {
		target: verdict.signals.recommended,
		reason: prefs.mode === 'advisor' ? 'advisor' : 'judge',
		...verdict
	}
}

function signalMetrics(s: Signals | undefined) {
	if (!s) return {}
	return {
		...(s.rework === undefined ? {} : { rework: s.rework }),
		...(s.risk === undefined ? {} : { risk: s.risk }),
		...(s.gain === undefined ? {} : { gain: s.gain }),
		...(s.context === undefined ? {} : { context: s.context }),
		...(s.continuation === undefined ? {} : { continuation: s.continuation }),
		...(s.rounds === undefined
			? {}
			: { rounds: { one: 1, few: 3, several: 10, many: 16 }[s.rounds] })
	}
}

function measurements(d: Decision) {
	return {
		judge_ms: d.ms ?? 0,
		judge_tokens: d.tokens ?? 0,
		...(d.candidates === undefined ? {} : { judge_candidates: d.candidates }),
		...(d.top === undefined ? {} : { judge_top: d.top }),
		...(d.http === undefined ? {} : { judge_http: d.http }),
		...(d.confidence === undefined ? {} : { judge_confidence: d.confidence })
	}
}

function reviewMetrics(d: Decision, review: ReviewContext) {
	const triggers = ['interval', 'errors', 'implementation', 'compact', 'steering', 'mechanical']
	const progress = review.progress ?? review.steering
	return {
		...measurements(d),
		cache_read: review.meter.cached,
		input_tokens: review.meter.input,
		next_review_steps: d.signals?.review ?? 0,
		completed_rounds: progress?.completed ?? 0,
		review_trigger: progress ? 1 + triggers.indexOf(progress.trigger) : 0,
		cold: review.meter.cold,
		...(review.stepsSinceSwitch === undefined
			? {}
			: { steps_since_switch: review.stepsSinceSwitch }),
		...(review.contextTokens === undefined ? {} : { context_tokens: review.contextTokens }),
		...(review.meter.idleMs === undefined ? {} : { idle_ms: review.meter.idleMs })
	}
}

export function record(
	h: Harness,
	ctx: ExtensionContext,
	before: Snapshot,
	prefs: Preferences,
	d: Decision,
	applied: boolean,
	review: ReviewContext
) {
	const model = d.target.model !== before.model
	const effort = d.target.effort !== before.effort
	const sessionId = ctx.sessionManager.getSessionId()
	const extra = reviewMetrics(d, review)
	h.log({
		what: 'budget',
		sessionId,
		...extra,
		applied,
		trigger: review.progress?.trigger ?? review.steering?.trigger ?? 'start',
		mode: prefs.mode,
		policy: prefs.policy,
		action: (model && 'model') || (effort && 'effort') || 'hold',
		reason: d.reason,
		model: before.model,
		effort: before.effort,
		selected_model: d.target.model,
		selected_effort: d.target.effort,
		idle_source: review.meter.idleSource,
		interactions: review.interactions,
		judge_sum: d.sum,
		judge_gap: d.gap,
		judge_failure: d.failure,
		feedback: d.feedback,
		...d.signals,
		review: !!review.progress
	})
	const metrics = {
		...extra,
		applied,
		shadow: prefs.mode === 'shadow',
		...(prefs.mode === 'advisor' && { advisor: true }),
		model_change: model,
		effort_change: effort,
		fallback: !!d.failure || d.reason === 'unavailable' || d.reason === 'apply-failed',
		...(d.failure && { judge_failure: failures[d.failure] }),
		manual: d.reason === 'lock' || d.reason === 'once',
		current_model: budgetModels[before.model].code,
		selected_model: budgetModels[d.target.model].code,
		current_effort: levels.indexOf(before.effort) + 1,
		selected_effort: levels.indexOf(d.target.effort) + 1,
		...(d.reason === 'assistant' && { assistant_choice: true }),
		...(d.feedback && { user_correction: d.feedback === 'correction' }),
		...signalMetrics(d.signals)
	}
	const scope = h.telemetry?.scope(sessionId)
	scope?.client.event('experimental.jev.budget_decision', metrics, scope.ids)
}
