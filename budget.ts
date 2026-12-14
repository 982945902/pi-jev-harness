import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { command, prefix } from './budget-commands.ts'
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
import { judgeBudget } from './budget-judge.ts'
import { chooseBudget, isContinuation } from './budget-policy.ts'
import { levels, type Preferences, type Signals, type Target } from './budget-types.ts'
import type { Harness } from './types.ts'

const defaults: Preferences = { mode: 'off', policy: 'balanced', lock: {} }

type Decision = { target: Target; reason: string; signals?: Signals; ms?: number; tokens?: number }

type Input = { text: string; once?: Partial<Target> | undefined }

function label(t?: Partial<Target>) {
	return t ? [t.model, t.effort].filter(Boolean).join(' ') : ''
}

function enabled(h: Harness) {
	return !h.toolsOnly && h.config.mode === 'on'
}

async function decide(
	ctx: ExtensionContext,
	prefs: Preferences,
	before: Snapshot,
	input: Input,
	signal: AbortSignal
): Promise<Decision> {
	const fixed = { ...(prefs.mode === 'auto' ? prefs.lock : {}), ...input.once }
	const target = { model: fixed.model ?? before.model, effort: fixed.effort ?? before.effort }
	if (input.once || (fixed.model && fixed.effort))
		return { target, reason: input.once ? 'once' : 'lock' }
	if (isContinuation(input.text)) return { target, reason: 'continuation' }
	const started = performance.now()
	try {
		const verdict = await judgeBudget(input.text, signal)
		return {
			...chooseBudget(
				before,
				{ ...prefs, lock: fixed },
				verdict.signals,
				inventory(ctx),
				usage(ctx)
			),
			...verdict
		}
	} catch {
		return { target, reason: 'unavailable', ms: Math.round(performance.now() - started) }
	}
}

const family = { luna: 1, terra: 2, sol: 3, astra: 4 }

function signalMetrics(s: Signals | undefined) {
	if (!s) return {}
	return {
		difficulty: levels.indexOf(s.level) + 1,
		risk: s.risk,
		gain: s.gain,
		context: s.context,
		continuation: s.continuation,
		rounds: { one: 1, few: 3, several: 10, many: 16 }[s.rounds]
	}
}

function record(
	h: Harness,
	ctx: ExtensionContext,
	before: Snapshot,
	prefs: Preferences,
	d: Decision,
	applied: boolean
) {
	const model = d.target.model !== before.model
	const effort = d.target.effort !== before.effort
	let action = effort ? 'effort' : 'hold'
	if (model) action = 'model'
	const { input, cached } = usage(ctx)
	const data = {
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
		judge_ms: d.ms ?? 0,
		judge_tokens: d.tokens ?? 0,
		...d.signals
	}
	const sessionId = ctx.sessionManager.getSessionId()
	h.log({ what: 'budget', sessionId, ...data })
	const metrics = {
		shadow: prefs.mode === 'shadow',
		applied,
		model_change: model,
		effort_change: effort,
		cache_protected: d.reason.startsWith('cache'),
		effort_first: d.reason === 'effort-first',
		fallback: d.reason === 'unavailable' || d.reason === 'apply-failed',
		manual: d.reason === 'lock' || d.reason === 'once',
		current_model: family[before.model],
		selected_model: family[d.target.model],
		current_effort: levels.indexOf(before.effort) + 1,
		selected_effort: levels.indexOf(d.target.effort) + 1,
		cache_read: cached,
		input_tokens: input,
		judge_ms: data.judge_ms,
		judge_tokens: data.judge_tokens,
		...signalMetrics(d.signals)
	}
	const scope = h.telemetry?.scope(sessionId)
	scope?.client.event('experimental.jev.budget_decision', metrics, scope.ids)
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

	constructor(pi: BudgetApi, h: Harness) {
		this.pi = pi
		this.h = h
	}

	reset(ctx: ExtensionContext) {
		this.abort.abort()
		this.abort = new AbortController()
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
				this.last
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
			this.pending = undefined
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

	async route(input: Input, ctx: ExtensionContext) {
		const before = current(this.pi, ctx)
		if (!before) return
		const state = this.state
		const { prefs, expected } = state
		if (expected && !same(expected, before) && (prefs.mode === 'auto' || input.once)) {
			this.state = { prefs: { ...defaults, policy: prefs.policy } }
			saveState(this.pi, this.state)
			this.show(ctx)
			return ctx.ui.notify('Native model or thinking changed. Budget paused.', 'info')
		}
		const signal = this.abort.signal
		const d = await decide(ctx, prefs, before, input, signal)
		if (
			signal.aborted ||
			state !== this.state ||
			input !== this.pending ||
			!same(current(this.pi, ctx), before)
		)
			return
		const { target } = d
		const manual = !!input.once || (prefs.mode === 'auto' && !!prefs.lock.effort)
		const warm = usage(ctx).cached >= 8192
		const compat = ctx.models.current()?.compat
		const unsafe =
			warm &&
			!manual &&
			target.model === before.model &&
			target.effort !== before.effort &&
			!(compat && 'supportsConfigurationUpdate' in compat && compat.supportsConfigurationUpdate)
		if (unsafe) {
			d.target = before
			d.reason = 'cache-effort'
		}
		const active = !!input.once || prefs.mode === 'auto'
		let applied = false
		if (active) {
			if (input.once) state.back = before
			try {
				applied = await apply(this.pi, ctx, before, { ...d.target, auto: false })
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
			saveState(this.pi, state)
		}
		this.last = `${label(before)} → ${label(d.target)} · ${d.reason} · ${d.ms ?? 0}ms${d.signals ? ' · ' + JSON.stringify(d.signals) : ''}`
		this.show(ctx)
		this.report = () => record(this.h, ctx, before, prefs, d, applied)
	}

	async finish(ctx: ExtensionContext) {
		this.pending = undefined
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
	pi.on('session_shutdown', () => controller.abort.abort())
	pi.on('input', (e, ctx) => {
		if (e.source !== 'extension' && !e.images?.length) return controller.input(e.text, ctx)
	})
	pi.on('before_agent_start', (e, ctx) => {
		if (e.reason !== 'revive' && !e.images?.length) return controller.prepare(e.prompt, ctx)
	})
	pi.on('agent_start', () => {
		controller.busy = true
		controller.pending = undefined
	})
	pi.on('message_start', ({ message }) => {
		if (message.role === 'user') {
			controller.report?.()
			controller.report = undefined
		}
	})
	pi.on('agent_end', (e, ctx) => {
		if (!('willContinue' in e && e.willContinue)) return controller.finish(ctx)
	})
}
