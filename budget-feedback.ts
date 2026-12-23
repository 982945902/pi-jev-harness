import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import type { Decision, ReviewContext } from './budget-decision.ts'
import { budgetModels, groupGuidance } from './budget-groups.ts'
import {
	combinations,
	current,
	heldTarget,
	same,
	type BudgetApi,
	type Snapshot
} from './budget-host.ts'
import type { ProgressTracker } from './budget-progress.ts'
import { familyIds, levels, type Preferences, type Target } from './budget-types.ts'

export const BUDGET_TOOL = 'jev_budget'

export type Handoff = {
	session: string
	before: Snapshot
	review: ReviewContext
	selection?: { id: string; target: Target; signal: AbortSignal | undefined; succeeded: boolean }
}

export function beginCorrection(
	pi: BudgetApi,
	ctx: ExtensionContext,
	before: Snapshot,
	prefs: Preferences,
	d: Decision,
	review: ReviewContext
): Handoff | undefined {
	if (
		prefs.mode !== 'auto' ||
		d.feedback !== 'correction' ||
		!pi.getActiveTools().includes(BUDGET_TOOL)
	)
		return
	const choices = combinations(ctx, prefs.lock)
	if (!choices.length) return
	d.target = heldTarget(before, prefs.lock, choices)
	d.reason = 'handoff'
	return { session: ctx.sessionManager.getSessionId(), before, review }
}

export function registerRounds(
	pi: BudgetApi,
	controller: { tracker: ProgressTracker | undefined; handoff: Handoff | undefined }
) {
	pi.on('message_end', ({ message }) => {
		if (!controller.tracker || message.role !== 'assistant' || message.stopReason !== 'toolUse')
			return
		// OMP can start a tool while the assistant message is still streaming.
		const turn = controller.handoff
		const pick = turn?.selection
		if (
			turn &&
			pick &&
			!controller.tracker.seen.has(pick.id) &&
			!message.content.some(
				(p) => p.type === 'toolCall' && p.name === BUDGET_TOOL && p.id === pick.id
			)
		)
			delete turn.selection
		const u = message.usage
		controller.tracker.begin(
			message.content.flatMap((p) => (p.type === 'toolCall' ? [p.id] : [])),
			{ input: u.input + u.cacheWrite, cached: u.cacheRead, output: u.output, cold: false }
		)
	})
}

export function correctionPrompt(ctx: ExtensionContext, prefs: Preferences, handoff: Handoff) {
	const { before, review } = handoff
	const targets = combinations(ctx, prefs.lock)
	const choices = targets.map((target) => `${target.model}/${target.effort}`)
	const guidance = groupGuidance([...new Set(targets.map((target) => target.model))])
	const content = [
		'This notice applies only to the user request immediately above it. Ignore it for all later user requests. Check whether the user is correcting an earlier result. If so, identify the mismatch, correct the work and verify the requested outcome without making the user repeat instructions. Preserve all permission boundaries. If this is not a correction, proceed normally without calling jev_budget.',
		`You decide the model and effort for this correction. Current ${before.model}/${before.effort}, preference ${prefs.policy}, context ${review.contextTokens ?? 'unknown'} tokens. Eligible pairs: ${choices.join(', ')}. ${guidance}`,
		'If the current capability is insufficient, call jev_budget once with your chosen model and effort before further work. Prefer raising effort on the same model when adequate. Changing models may rebuild the prompt cache. The choice applies to the next inference within this task. If the current pair is sufficient, proceed directly. Do not ask the user to select a model.'
	].join('\n')
	return {
		message: {
			customType: 'jev-budget-correction',
			content,
			display: false,
			attribution: 'agent' as const
		}
	}
}

function eligible(
	pi: BudgetApi,
	ctx: ExtensionContext,
	handoff: Handoff,
	prefs: Preferences,
	target: Target
) {
	if (
		prefs.mode !== 'auto' ||
		ctx.hasPendingMessages() ||
		handoff.session !== ctx.sessionManager.getSessionId()
	)
		return false
	if (!same(current(pi, ctx), handoff.before) || !pi.getActiveTools().includes(BUDGET_TOOL))
		return false
	return combinations(ctx, prefs.lock).some(
		(pair) => pair.model === target.model && pair.effort === target.effort
	)
}

export function queueSelection(
	pi: BudgetApi,
	ctx: ExtensionContext,
	turn: Handoff | undefined,
	prefs: Preferences,
	tracker: ProgressTracker | undefined,
	selection: { id: string; target: Target; signal: AbortSignal | undefined }
) {
	const { id, target } = selection
	if (
		!turn ||
		turn.selection ||
		!tracker ||
		!id ||
		((tracker.seen.has(id) || tracker.pending.size > 0) && !tracker.pending.has(id)) ||
		!eligible(pi, ctx, turn, prefs, target)
	)
		throw new Error(
			'Budget choice unavailable for this call. Respect the current settings and continue the task.'
		)
	turn.selection = { ...selection, succeeded: false }
}

export function confirmedSelection(
	pi: BudgetApi,
	ctx: ExtensionContext,
	turn: Handoff,
	prefs: Preferences,
	tracker: ProgressTracker
) {
	const choice = turn.selection
	if (!choice?.succeeded || tracker.pending.size) return
	choice.succeeded = false
	if (choice.signal?.aborted || !eligible(pi, ctx, turn, prefs, choice.target)) return
	return { target: choice.target, reason: 'assistant' }
}

export function correctionSchema(z: BudgetApi['zod']) {
	return z
		.object({ model: z.enum(familyIds), effort: z.enum(levels) })
		.strict()
		.refine((target) =>
			budgetModels[target.model].efforts.some((effort) => effort === target.effort)
		)
}

export function registerFeedback(
	pi: BudgetApi,
	queue: (id: string, target: Target, ctx: ExtensionContext, signal?: AbortSignal) => void
) {
	const z = pi.zod
	pi.registerTool({
		name: BUDGET_TOOL,
		label: 'Jev budget',
		loadMode: 'essential',
		approval: 'write',
		description:
			'Only when the current task has a Jev correction notice, choose a listed model and supported effort for the next inference. One choice per correction. Cannot override manual controls.',
		parameters: correctionSchema(z),
		async execute(id, params, signal, _update, ctx) {
			signal?.throwIfAborted()
			queue(id, params, ctx, signal)
			return {
				content: [
					{
						type: 'text',
						text: `Queued ${params.model}/${params.effort} for the next inference after all current tools finish, subject to availability and manual overrides. Continue the correction.`
					}
				],
				details: { queued: true }
			}
		}
	})
}
