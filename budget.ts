import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { command } from './budget-commands.ts'
import { budgetStatus, label } from './budget-controls.ts'
import { decide, record, type Decision, type Input, type ReviewContext } from './budget-decision.ts'
import {
	beginCorrection,
	BUDGET_TOOL,
	confirmedSelection,
	correctionPrompt,
	queueSelection,
	registerFeedback,
	registerRounds,
	type Handoff
} from './budget-feedback.ts'
import {
	adjustmentEfforts,
	apply,
	current,
	same,
	savedState,
	saveState,
	usage,
	validBudgetTarget,
	type BudgetApi,
	type BudgetState,
	type Snapshot
} from './budget-host.ts'
import { interactions, type Interactions } from './budget-interactions.ts'
import { ProgressTracker } from './budget-progress.ts'
import { BudgetQueue } from './budget-queue.ts'
import { automatic, type Preferences, type Progress, type Target } from './budget-types.ts'
import { operationTimeout } from './loop-guard.ts'
import type { Harness } from './types.ts'

const defaults: Preferences = { mode: 'off', policy: 'balanced', lock: {} }

function enabled(h: Harness) {
	return !h.toolsOnly && h.config.mode === 'on'
}

class Controller {
	readonly pi: BudgetApi
	readonly h: Harness
	state: BudgetState = { prefs: defaults }
	pending: Input | undefined
	readonly queue = new BudgetQueue()
	prepared: { text: string; work: Promise<void> } | undefined
	abort = new AbortController()
	last = ''
	busy = false
	tracker: ProgressTracker | undefined
	interval = 0
	previous: Target | undefined
	stepsSinceSwitch: number | undefined
	lastEnd: number | undefined
	feedback: Interactions | undefined
	handoff: Handoff | undefined

	stopReview() {
		this.abort.abort()
		this.abort = new AbortController()
		this.tracker = undefined
		this.handoff = undefined
		this.feedback = undefined
		this.interval = 0
		this.pending = undefined
	}

	constructor(pi: BudgetApi, h: Harness) {
		this.pi = pi
		this.h = h
	}

	reset(ctx: ExtensionContext) {
		this.stopReview()
		this.previous = undefined
		this.stepsSinceSwitch = undefined
		this.lastEnd = undefined
		this.busy = false
		this.pending = undefined
		this.prepared = undefined
		this.last = ''
		this.queue.clear()
		this.state =
			ctx.agent.kind === 'main' ? (savedState(ctx) ?? { prefs: defaults }) : { prefs: defaults }
		this.show(ctx)
		if (this.state.back && enabled(this.h)) return this.finish(ctx)
	}

	show(ctx: ExtensionContext) {
		const { prefs } = this.state
		const mode =
			automatic(prefs.mode) && prefs.lock.model && prefs.lock.effort ? 'manual' : prefs.mode
		const active = enabled(this.h) && (mode !== 'off' || prefs.once)
		const now = active ? current(this.pi, ctx) : undefined
		const u = now ? usage(ctx) : { input: 0, cached: 0 }
		const pct =
			u.cached + u.input ? ` · cache ${((100 * u.cached) / (u.cached + u.input)).toFixed(1)}%` : ''
		const status = `Budget ${mode} · ${prefs.policy} · ${label(now) || 'inactive'}${pct}`
		if (ctx.hasUI && this.h.config.showStatus)
			ctx.ui.setStatus('jev-budget', active ? status : undefined)
		return status
	}

	async control(args: string, ctx: ExtensionContext) {
		const before = current(this.pi, ctx)
		const { prefs, baseline, expected } = this.state
		const op = args.trim()
		if (!op || op === 'status')
			return ctx.ui.notify(
				budgetStatus(this.show(ctx), before, prefs, this.last, this.tracker, this.interval),
				'info'
			)
		if (!before || !enabled(this.h))
			return ctx.ui.notify(
				'Budget requires /jev-harness on and a supported model in a main session.',
				'warning'
			)
		if (!ctx.isIdle() || this.busy)
			return ctx.ui.notify('Wait for the current task to finish.', 'warning')
		try {
			const supportedEfforts = adjustmentEfforts(ctx, prefs, before)
			const next = command(prefs, op, before, ctx.sessionManager.getSessionId(), supportedEfforts)
			const changed = expected && !same(before, expected)
			const model = next.once?.model ?? next.lock.model
			if (!validBudgetTarget(ctx, before, next.lock, next.once, automatic(next.mode))) {
				const rejected = next.lock.model ?? next.lock.effort ?? model ?? next.once?.effort
				throw new Error(`Unavailable model or effort ${rejected}`)
			}
			if (model && model !== before.model)
				ctx.ui.notify(
					'Switching models may rebuild the prompt cache. Use /budget cancel for a pending once.',
					'warning'
				)
			if (!automatic(next.mode) && baseline && expected && same(before, expected)) {
				if (!(await apply(this.pi, ctx, before, baseline)))
					throw new Error('Cannot restore the prior model. Select it manually.')
			}
			const now = current(this.pi, ctx)
			this.state = {
				prefs: next,
				expected: now,
				baseline: automatic(next.mode) ? (!changed && baseline) || now : undefined
			}
			this.stopReview()
			this.previous = undefined
			this.prepared = undefined
			this.queue.clear()
			saveState(this.pi, this.state)
			ctx.ui.notify(
				`${this.show(ctx)} · lock ${label(next.lock) || 'none'} · once ${label(next.once) || 'none'}`,
				'info'
			)
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : 'Budget command failed', 'warning')
		}
	}

	prepare(text: string, ctx: ExtensionContext) {
		if (!enabled(this.h) || ctx.agent.kind !== 'main' || this.state.back) return
		if (this.prepared?.text === text) return this.prepared.work
		const input = this.queue.take(text)
		if (!input) return
		// OMP is already non-idle in before_agent_start, even on the first prompt.
		const steering = this.busy || input.queued ? (this.tracker ?? new ProgressTracker()) : undefined
		input.once ??= this.state.prefs.once
		this.stopReview()
		this.pending = input
		const work = this.route(input, ctx, undefined, steering)
		this.prepared = { text, work }
		return work
	}

	async route(
		input: Input,
		ctx: ExtensionContext,
		progress?: Progress,
		steering?: ProgressTracker
	) {
		const before = current(this.pi, ctx)
		if (!before) return
		const state = this.state
		const { prefs, expected } = state
		if (expected && !same(expected, before) && (automatic(prefs.mode) || input.once)) {
			this.stopReview()
			this.state = { prefs: { ...defaults, policy: prefs.policy } }
			saveState(this.pi, this.state)
			this.show(ctx)
			return ctx.ui.notify('Native model or thinking changed. Budget paused.', 'info')
		}
		const signal = this.abort.signal
		const model = ctx.models.current()
		const cacheSafe = [model?.compatConfig, model?.compat].some(
			(compat) =>
				compat &&
				'supportsConfigurationUpdate' in compat &&
				compat.supportsConfigurationUpdate === true
		)
		if (!progress)
			this.feedback =
				input.once ||
				(automatic(prefs.mode) && prefs.lock.model && prefs.lock.effort) ||
				input.text.length > 4000
					? undefined
					: interactions(ctx, input.text, input.startedAt)
		const review: ReviewContext = {
			timeoutMs:
				prefs.mode === 'advisor'
					? operationTimeout(this.h.config, 'budget_advisor', 15000)
					: operationTimeout(this.h.config, 'budget_judge', 1500),
			meter:
				steering?.meter ??
				this.tracker?.meter ??
				usage(ctx, steering ? undefined : this.lastEnd, input.startedAt),
			...(steering && { steering: { ...steering.progress, trigger: 'steering' } }),
			interactions: this.feedback,
			contextTokens: ctx.getContextUsage()?.tokens ?? undefined,
			progress,
			cacheSafe,
			previous: this.previous,
			stepsSinceSwitch: this.stepsSinceSwitch
		}
		const session = ctx.sessionManager.getSessionId()
		const d = await decide(ctx, prefs, before, input, signal, review)
		if (
			signal.aborted ||
			state !== this.state ||
			input !== this.pending ||
			!enabled(this.h) ||
			session !== ctx.sessionManager.getSessionId() ||
			(progress && ctx.hasPendingMessages()) ||
			!same(current(this.pi, ctx), before)
		)
			return
		return this.commit(input, ctx, before, d, review)
	}

	async commit(
		input: Input,
		ctx: ExtensionContext,
		before: Snapshot,
		d: Decision,
		review: ReviewContext
	) {
		const state = this.state
		const { prefs } = state
		const signal = this.abort.signal
		if (!review.progress && !input.once) {
			this.handoff = beginCorrection(this.pi, ctx, before, prefs, d, review)
		}
		const { target } = d
		const active = !!input.once || automatic(prefs.mode)
		let applied = false
		if (active) {
			if (input.once) state.back = before
			try {
				applied =
					same(before, { ...d.target, auto: false }) ||
					(await apply(this.pi, ctx, before, { ...d.target, auto: false }))
			} catch {
				applied = false
			}
			if (signal.aborted || state !== this.state) return
			if (!applied) {
				const actual = current(this.pi, ctx)
				if (actual?.model === target.model && !same(actual, before))
					await apply(this.pi, ctx, actual, before)
				d.reason = 'apply-failed'
				ctx.ui.notify('Budget selection unavailable. Check /budget status.', 'warning')
			}
			state.expected = current(this.pi, ctx)
			if (input.once) delete prefs.once
			if (!review.progress || target.model !== before.model || target.effort !== before.effort)
				saveState(this.pi, state)
		}
		if (this.handoff && !applied) this.handoff = undefined
		this.last = `${label(before)} → ${label(d.target)} · ${d.reason}${d.feedback ? ` · ${d.feedback}` : ''} · ${d.ms ?? 0}ms${d.http ? ` · HTTP ${d.http}` : ''}${d.confidence === undefined ? '' : ` · confidence ${d.confidence}`}${d.tokens ? ` · ${d.tokens} tokens` : ''}${d.signals ? ' · ' + JSON.stringify(d.signals) : ''}${d.top === undefined ? '' : ` · ${d.candidates} choices, top ${d.top}, gap ${d.gap?.toFixed(3)}, sum ${d.sum?.toFixed(3)}`}`
		this.show(ctx)
		if (d.reason !== 'handoff')
			this.previous = d.reason === 'assistant' ? target : d.signals?.recommended
		if (applied && target.model !== before.model) this.stepsSinceSwitch = 0
		if (review.progress) record(this.h, ctx, before, prefs, d, applied, review)
		else this.queue.stage(input.text, () => record(this.h, ctx, before, prefs, d, applied, review))
		if (this.handoff && applied && state.expected) {
			this.handoff.before = state.expected
			this.tracker ??= new ProgressTracker()
			return
		}
		if (!d.signals || d.failure || d.reason === 'apply-failed') {
			this.stopReview()
			return
		}
		this.tracker ??= new ProgressTracker()
		this.interval = d.signals.review ?? 0
	}

	async result(
		event: { toolCallId: string; toolName: string; isError: boolean },
		ctx: ExtensionContext
	) {
		const tracker = this.tracker
		if (!tracker || !this.busy || !this.pending) return
		const turn = this.handoff
		const choice = turn?.selection
		if (
			choice &&
			choice.id === event.toolCallId &&
			event.toolName === BUDGET_TOOL &&
			tracker.pending.has(choice.id)
		)
			choice.succeeded = !event.isError
		const step = tracker.progress.completed
		const progress = tracker.complete(event, this.interval)
		if (step !== tracker.progress.completed && this.stepsSinceSwitch !== undefined)
			this.stepsSinceSwitch++
		if (turn) {
			if (!enabled(this.h)) return
			const decision = confirmedSelection(this.pi, ctx, turn, this.state.prefs, tracker)
			if (!decision) return
			const review = {
				...turn.review,
				progress: tracker.progress,
				meter: tracker.meter ?? turn.review.meter
			}
			await this.commit(this.pending, ctx, turn.before, decision, review)
			return
		}
		if (!progress || !enabled(this.h) || ctx.hasPendingMessages()) return
		await this.route(this.pending, ctx, progress)
	}

	async finish(ctx: ExtensionContext) {
		if (this.busy) this.lastEnd = Date.now()
		this.stopReview()
		if (!ctx.hasPendingMessages()) this.queue.clear()
		this.prepared = undefined
		this.busy = false
		const { back, expected } = this.state
		if (!back) return
		const now = current(this.pi, ctx)
		if (now && expected && same(now, expected)) {
			if (!(await apply(this.pi, ctx, now, back)))
				return ctx.ui.notify('Budget restore failed. Check /budget status.', 'warning')
		}
		if (now && back.model !== now.model) this.stepsSinceSwitch = 0
		this.state.back = undefined
		this.state.expected = current(this.pi, ctx)
		saveState(this.pi, this.state)
		this.show(ctx)
	}
}

export function registerBudget(pi: BudgetApi, h: Harness) {
	const controller = new Controller(pi, h)
	registerFeedback(pi, (id, target, ctx, signal) =>
		queueSelection(
			pi,
			ctx,
			controller.busy && enabled(h) ? controller.handoff : undefined,
			controller.state.prefs,
			controller.tracker,
			{ id, target, signal }
		)
	)
	pi.registerCommand('budget', {
		description: 'Budget mode (auto, advisor, shadow, off), policy, lock, once, up/down or status',
		handler: (args, ctx) => controller.control(args, ctx)
	})
	const reset = (_event: unknown, ctx: ExtensionContext) => controller.reset(ctx)
	pi.on('session_start', reset)
	pi.on('session_switch', reset)
	pi.on('session_branch', reset)
	pi.on('session_tree', reset)
	pi.on('session_clear', reset)
	pi.on('session_shutdown', () => controller.stopReview())
	pi.on('session_compact', () => controller.tracker?.interrupt('compact'))
	pi.on('input', (e, ctx) => {
		if (enabled(h) && (e.source === 'interactive' || e.source === 'rpc') && !e.images?.length)
			return controller.queue.submit(e.text, e.source === 'interactive', pi, ctx, controller.state)
	})
	pi.on('before_agent_start', async (e, ctx) => {
		if (e.reason === 'revive' || e.images?.length) return
		const preparation = controller.prepare(e.prompt, ctx)
		if (!preparation) return
		await preparation
		if (controller.prepared?.work === preparation && controller.handoff && enabled(h))
			return correctionPrompt(ctx, controller.state.prefs, controller.handoff)
	})
	pi.on('agent_start', () => {
		controller.busy = true
	})
	registerRounds(pi, controller)
	pi.on('tool_result', (event, ctx) => controller.result(event, ctx))
	controller.queue.onDelivery(pi, (text) => {
		controller.prepared = undefined
		if (text !== undefined && controller.queue.accept(text)) return
		if (controller.handoff) controller.stopReview()
		else if (text !== undefined) controller.tracker?.interrupt('steering')
	})
	pi.on('agent_end', (e, ctx) => {
		if (!('willContinue' in e && e.willContinue)) return controller.finish(ctx)
	})
}
