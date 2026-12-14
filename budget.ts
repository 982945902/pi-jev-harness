import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { command, prefix } from './budget-commands.ts'
import { decide, record, type Decision, type Input, type ReviewContext } from './budget-decision.ts'
import {
	apply,
	current,
	inventory,
	same,
	savedState,
	saveState,
	usage,
	type BudgetApi,
	type BudgetState,
	type Snapshot
} from './budget-host.ts'
import { ProgressTracker } from './budget-progress.ts'
import type { Preferences, Progress, Target } from './budget-types.ts'
import type { Harness } from './types.ts'

const defaults: Preferences = { mode: 'off', policy: 'balanced', lock: {} }

function label(t?: Partial<Target>) {
	return t ? [t.model, t.effort].filter(Boolean).join(' ') : ''
}

function enabled(h: Harness) {
	return !h.toolsOnly && h.config.mode === 'on'
}

class Controller {
	readonly pi: BudgetApi
	readonly h: Harness
	state: BudgetState = { prefs: defaults }
	pending: Input | undefined
	prepared: Promise<void> | undefined
	abort = new AbortController()
	last = ''
	busy = false
	report: (() => void) | undefined
	tracker: ProgressTracker | undefined
	interval = 0
	previous: Target['model'] | undefined
	cooldown = 0

	stopReview() {
		this.abort.abort()
		this.abort = new AbortController()
		this.tracker = undefined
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
		this.cooldown = 0
		this.busy = false
		this.pending = undefined
		this.prepared = undefined
		this.last = ''
		this.report = undefined
		this.state =
			ctx.agent.kind === 'main' ? (savedState(ctx) ?? { prefs: defaults }) : { prefs: defaults }
		this.show(ctx)
		if (this.state.back && enabled(this.h)) return this.finish(ctx)
	}

	show(ctx: ExtensionContext) {
		const { prefs } = this.state
		const mode =
			prefs.mode === 'auto' && prefs.lock.model && prefs.lock.effort ? 'manual' : prefs.mode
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
		if (!op || op === 'status') {
			const overview = [
				this.show(ctx),
				`Current ${label(before) || 'unsupported'} · Judge openrouter/~typesafe/jev-latest`,
				`Lock ${label(prefs.lock) || 'none'} · Once ${label(prefs.once) || 'none'}`,
				this.last,
				this.tracker
					? `Round ${this.tracker.progress.completed} · next review ${this.interval ? this.interval - this.tracker.progress.since + ' steps' : 'events only'} · cooldown ${this.cooldown}`
					: ''
			]
			return ctx.ui.notify(overview.filter(Boolean).join('\n'), 'info')
		}
		if (!before || !enabled(this.h))
			return ctx.ui.notify(
				'Budget requires /jev-harness on and a private Foldport GPT group in a main session.',
				'warning'
			)
		if (!ctx.isIdle() || this.busy)
			return ctx.ui.notify('Wait for the current task to finish.', 'warning')
		try {
			const next = command(prefs, op, before)
			const changed = expected && !same(before, expected)
			const model = next.once?.model ?? next.lock.model
			if (model && (next.once || next.mode === 'auto') && !inventory(ctx).includes(model))
				throw new Error(`Unavailable group ${model}`)
			if (model && model !== before.model)
				ctx.ui.notify(
					'Switching groups may rebuild the prompt cache. Use /budget cancel for a pending once.',
					'warning'
				)
			if (next.mode !== 'auto' && baseline && expected && same(before, expected)) {
				if (!(await apply(this.pi, ctx, before, baseline)))
					throw new Error('Cannot restore the prior model. Select it manually.')
			}
			const now = current(this.pi, ctx)
			this.state = {
				prefs: next,
				expected: now,
				baseline: next.mode === 'auto' ? (!changed && baseline) || now : undefined
			}
			this.stopReview()
			this.previous = undefined
			this.prepared = undefined
			saveState(this.pi, this.state)
			ctx.ui.notify(
				`${this.show(ctx)} · lock ${label(next.lock) || 'none'} · once ${label(next.once) || 'none'}`,
				'info'
			)
		} catch (error) {
			ctx.ui.notify(error instanceof Error ? error.message : 'Budget command failed', 'warning')
		}
	}

	input(text: string, ctx: ExtensionContext) {
		if (this.busy || !enabled(this.h) || !ctx.isIdle() || ctx.agent.kind !== 'main') return
		const { prefs } = this.state
		this.pending = undefined
		this.prepared = undefined
		this.report = undefined
		if (text.startsWith('/') || (prefs.mode === 'off' && !prefs.once)) return
		const before = current(this.pi, ctx)
		if (!before) return
		const tagged = prefs.mode === 'auto' ? prefix(text) : undefined
		if (tagged && this.state.expected && !same(this.state.expected, before)) {
			ctx.ui.notify(
				'Native setting changed. Use /budget auto before a temporary prefix.',
				'warning'
			)
			return { handled: true }
		}
		if (tagged?.target.model && !inventory(ctx).includes(tagged.target.model)) {
			ctx.ui.notify('Requested GPT group is unavailable.', 'warning')
			return { handled: true }
		}
		this.pending = { text: tagged?.text ?? text, once: tagged?.target ?? prefs.once }
		if (tagged) return { text: tagged.text }
	}

	prepare(text: string, ctx: ExtensionContext) {
		if (this.busy || !enabled(this.h) || !this.pending || this.pending.text !== text) return
		return (this.prepared ??= this.route(this.pending, ctx))
	}

	async route(input: Input, ctx: ExtensionContext, progress?: Progress) {
		const before = current(this.pi, ctx)
		if (!before) return
		const state = this.state
		const { prefs, expected } = state
		if (expected && !same(expected, before) && (prefs.mode === 'auto' || input.once)) {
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
		const review: ReviewContext = {
			meter: this.tracker?.meter ?? usage(ctx),
			progress,
			cacheSafe,
			previous: this.previous,
			cooldown: this.cooldown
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
		const manual = !!input.once || (prefs.mode === 'auto' && !!prefs.lock.effort)
		const warm = review.meter.cached >= 8192
		const unsafe =
			warm &&
			!manual &&
			d.target.model === before.model &&
			d.target.effort !== before.effort &&
			!cacheSafe
		if (unsafe) {
			d.target = before
			d.reason = 'cache-effort'
		}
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
		const { target } = d
		const active = !!input.once || prefs.mode === 'auto'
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
		this.last = `${label(before)} → ${label(d.target)} · ${d.reason} · ${d.ms ?? 0}ms${d.http ? ` · HTTP ${d.http}` : ''}${d.confidence === undefined ? '' : ` · confidence ${d.confidence}`}${d.tokens ? ` · ${d.tokens} tokens` : ''}${d.signals ? ' · ' + JSON.stringify(d.signals) : ''}${d.top === undefined ? '' : ` · ${d.candidates} choices, top ${d.top}, gap ${d.gap?.toFixed(3)}, sum ${d.sum?.toFixed(3)}`}`
		this.show(ctx)
		this.previous = d.signals?.recommended.model
		if (applied && target.model !== before.model) this.cooldown = 5
		if (review.progress) record(this.h, ctx, before, prefs, d, applied, review)
		else this.report = () => record(this.h, ctx, before, prefs, d, applied, review)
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
		const step = tracker.progress.completed
		const progress = tracker.complete(event, this.interval)
		if (step !== tracker.progress.completed && this.cooldown > 0) this.cooldown--
		if (!progress || !enabled(this.h) || ctx.hasPendingMessages()) return
		await this.route(this.pending, ctx, progress)
	}

	async finish(ctx: ExtensionContext) {
		this.stopReview()
		this.report = undefined
		this.prepared = undefined
		this.busy = false
		const { back, expected } = this.state
		if (!back) return
		const now = current(this.pi, ctx)
		if (now && expected && same(now, expected)) {
			if (!(await apply(this.pi, ctx, now, back)))
				return ctx.ui.notify('Budget restore failed. Check /budget status.', 'warning')
		}
		this.state.back = undefined
		this.state.expected = current(this.pi, ctx)
		saveState(this.pi, this.state)
		this.show(ctx)
	}
}

export function registerBudget(pi: BudgetApi, h: Harness) {
	const controller = new Controller(pi, h)
	pi.registerCommand('budget', {
		description: 'Budget mode, policy, lock, once, up/down or status',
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
		if (e.source !== 'extension' && !e.images?.length) return controller.input(e.text, ctx)
	})
	pi.on('before_agent_start', (e, ctx) => {
		if (e.reason !== 'revive' && !e.images?.length) return controller.prepare(e.prompt, ctx)
	})
	pi.on('agent_start', () => {
		controller.busy = true
	})
	pi.on('message_end', ({ message }) => {
		if (!controller.tracker || message.role !== 'assistant' || message.stopReason !== 'toolUse')
			return
		const u = message.usage
		controller.tracker.begin(
			message.content.flatMap((p) => (p.type === 'toolCall' ? [p.id] : [])),
			{ input: u.input + u.cacheWrite, cached: u.cacheRead, output: u.output, cold: false }
		)
	})
	pi.on('tool_result', (event, ctx) => controller.result(event, ctx))
	pi.on('message_start', ({ message }) => {
		if (message.role === 'user') {
			if (!controller.report) controller.tracker?.interrupt('steering')
			controller.report?.()
			controller.report = undefined
		}
	})
	pi.on('agent_end', (e, ctx) => {
		if (!('willContinue' in e && e.willContinue)) return controller.finish(ctx)
	})
}
