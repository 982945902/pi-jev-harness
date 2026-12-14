import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { combinations, type Snapshot } from './budget-host.ts'
import { BudgetFailure, failures, judgeBudget, type JudgeInfo } from './budget-judge.ts'
import { chooseBudget, isContinuation } from './budget-policy.ts'
import type { Meter } from './budget-progress.ts'
import {
	levels,
	type Preferences,
	type Progress,
	type Signals,
	type Target
} from './budget-types.ts'
import type { Harness } from './types.ts'

export type ReviewContext = {
	meter: Meter
	progress?: Progress | undefined
	previous?: Target['model'] | undefined
	cooldown: number
	cacheSafe: boolean
}

export type Decision = JudgeInfo & {
	savings?: number
	target: Target
	reason: string
	signals?: Signals
	ms?: number
	failure?: keyof typeof failures
}

export type Input = { text: string; once?: Partial<Target> | undefined }

export async function decide(
	ctx: ExtensionContext,
	prefs: Preferences,
	before: Snapshot,
	input: Input,
	signal: AbortSignal,
	review: ReviewContext
): Promise<Decision> {
	const fixed = { ...(prefs.mode === 'auto' ? prefs.lock : {}), ...input.once }
	const target = { model: fixed.model ?? before.model, effort: fixed.effort ?? before.effort }
	if (input.once || (fixed.model && fixed.effort))
		return { target, reason: input.once ? 'once' : 'lock' }
	if (isContinuation(input.text)) return { target, reason: 'continuation' }
	const started = performance.now()
	let targets
	try {
		targets = combinations(ctx, fixed)
	} catch {
		return { target, reason: 'policy', failure: 'policy' }
	}
	if (!targets.length) return { target: before, reason: 'unavailable' }
	if (targets.length === 1) return { target, reason: 'only-option' }
	let verdict
	try {
		verdict = await judgeBudget(
			input.text,
			{
				targets,
				policy: prefs.policy,
				...(review.progress && { progress: review.progress }),
				current: before,
				usage: review.meter,
				cacheSafe: review.cacheSafe
			},
			signal
		)
	} catch (error) {
		if (!(error instanceof BudgetFailure)) throw error
		const ms = Math.round(performance.now() - started)
		const reason = error.reason
		return { target, reason, failure: reason, ms, ...error.info }
	}
	try {
		const policy = { ...prefs, lock: fixed }
		const gate = {
			confirmations: review.previous === verdict.signals.recommended.model ? 2 : 1,
			cooldown: review.cooldown
		}
		return {
			...chooseBudget(before, policy, verdict.signals, targets, review.meter, gate),
			...verdict
		}
	} catch {
		return { target, reason: 'policy', failure: 'policy', ...verdict }
	}
}

const family = { luna: 1, terra: 2, sol: 3, astra: 4 }

function signalMetrics(s: Signals | undefined) {
	if (!s) return {}
	return {
		judge_model: family[s.recommended.model],
		judge_effort: levels.indexOf(s.recommended.effort) + 1,
		risk: s.risk,
		gain: s.gain,
		context: s.context,
		continuation: s.continuation,
		rounds: { one: 1, few: 3, several: 10, many: 16 }[s.rounds]
	}
}

function measurements(d: Decision) {
	return {
		judge_ms: d.ms ?? 0,
		judge_tokens: d.tokens ?? 0,
		...(d.candidates === undefined ? {} : { judge_candidates: d.candidates }),
		...(d.top === undefined ? {} : { judge_top: d.top, judge_gap: d.gap!, judge_sum: d.sum! }),
		...(d.http === undefined ? {} : { judge_http: d.http }),
		...(d.confidence === undefined ? {} : { judge_confidence: d.confidence })
	}
}

function reviewMetrics(d: Decision, review: ReviewContext) {
	const triggers = ['interval', 'errors', 'implementation', 'compact', 'steering', 'mechanical']
	return {
		next_review_steps: d.signals?.review ?? 0,
		completed_rounds: review.progress?.completed ?? 0,
		review_trigger: review.progress ? 1 + triggers.indexOf(review.progress.trigger) : 0,
		cooldown: review.cooldown,
		cold: review.meter.cold,
		...(d.savings === undefined ? {} : { projected_savings: d.savings })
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
	let action = effort ? 'effort' : 'hold'
	if (model) action = 'model'
	const { input, cached } = review.meter
	const extra = reviewMetrics(d, review)
	const data = {
		...extra,
		trigger: review.progress?.trigger ?? 'start',
		mode: prefs.mode,
		policy: prefs.policy,
		action,
		applied,
		reason: d.reason,
		model: before.model,
		effort: before.effort,
		selected_model: d.target.model,
		selected_effort: d.target.effort,
		cache_read: cached,
		input_tokens: input,
		...measurements(d),
		judge_failure: d.failure,
		...d.signals,
		review: !!review.progress
	}
	const sessionId = ctx.sessionManager.getSessionId()
	h.log({ what: 'budget', sessionId, ...data })
	const metrics = {
		...extra,
		shadow: prefs.mode === 'shadow',
		applied,
		model_change: model,
		effort_change: effort,
		cache_protected: d.reason.startsWith('cache'),
		effort_first: d.reason === 'effort-first',
		fallback: !!d.failure || d.reason === 'unavailable' || d.reason === 'apply-failed',
		judge_failure: d.failure ? failures[d.failure] : 0,
		manual: d.reason === 'lock' || d.reason === 'once',
		current_model: family[before.model],
		selected_model: family[d.target.model],
		current_effort: levels.indexOf(before.effort) + 1,
		selected_effort: levels.indexOf(d.target.effort) + 1,
		cache_read: cached,
		input_tokens: input,
		...measurements(d),
		...signalMetrics(d.signals)
	}
	const scope = h.telemetry?.scope(sessionId)
	scope?.client.event('experimental.jev.budget_decision', metrics, scope.ids)
}
