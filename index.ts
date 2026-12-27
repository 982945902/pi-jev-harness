/** Explicit OMP tools and optional turn hooks shared with Pi. */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
	createGrepTool,
	type ExtensionAPI,
	type ExtensionContext
} from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI as OmpExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { registerBatch } from './batch.ts'
import { registerBudget } from './budget.ts'
import { loadConfig } from './config.ts'
import { registerCpp } from './cpp.ts'
import { registerDelegate, type RoutedDelegate } from './delegate.ts'
import { registerDiff } from './diff.ts'
import { registerToolDiscovery } from './discover.ts'
import { diagnose } from './doctor.ts'
import { Evaluation } from './evaluation.ts'
import { registerExecutor } from './execute.ts'
import { registerExtract } from './extract.ts'
import { registerJevGrep } from './grep.ts'
import { ask } from './jev.ts'
import { enterLayerFS } from './layerfs.ts'
import { operationTimeout, registerLoopGuard } from './loop-guard.ts'
import { registerReadMany } from './read-many.ts'
import { registerRouting } from './route.ts'
import { registerSearch } from './search.ts'
import { JevTelemetry, recordCall } from './telemetry.ts'
import { registerTimeline } from './timeline.ts'
import { onToolCall, onToolResult } from './tools.ts'
import { registerTrace } from './trace.ts'
import { active, Stats, type Config, type Harness } from './types.ts'
import { registerVerify } from './verify.ts'

const BENCH_LOG = process.env.PI_JEV_BENCH_LOG

const LOG_FILE = BENCH_LOG || join(homedir(), '.jev-harness', 'log.jsonl')

const PRICE_PER_MTOK = 0.042

const ROUTE_OVERRIDE = process.env.PI_JEV_ROUTE_STRATEGY

function log(entry: Record<string, unknown>): void {
	try {
		mkdirSync(dirname(LOG_FILE), { recursive: true })
		appendFileSync(LOG_FILE, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
	} catch {
		// Logging must never break a turn.
	}
}

function report(h: Harness, ctx: ExtensionContext): void {
	const s = h.stats
	const avg = s.jevCalls ? Math.round(s.jevMs / s.jevCalls) : 0
	const saved = Math.round(s.charsSaved / 4)
	const cost = ((s.jevTokens / 1e6) * PRICE_PER_MTOK).toFixed(4)
	ctx.ui.notify(
		[
			`jev-harness ${h.toolsOnly ? 'tools' : h.config.mode} · ${s.turns} turns, ${s.replays} startup replays reused, ${s.routeAbstained} weak routes skipped, ${s.routeTimeouts} route timeouts, ${s.toolsHidden} tool schemas hidden`,
			`prefetch: ${s.prefetched} files delivered, ${s.prefetchSkipped} named files skipped, ${s.prefetchTimeouts} budget expirations`,
			`${s.contextHits} turns reused prior context, ${s.adaptiveSkips} automatic stages skipped · /jev-harness eval for actual task usage`,
			`${s.trimmed} results trimmed (~${saved.toLocaleString()} model tokens saved), ${s.loopsCaught} loops caught, guard asked ${s.guardAsked} blocked ${s.guardBlocked}`,
			`jev: ${s.jevCalls} successful calls, ${avg}ms avg, ${s.jevTokens.toLocaleString()} tokens ($${cost}), ${s.errors} errors · log ~/.jev-harness/log.jsonl`
		].join('\n'),
		'info'
	)
}

function createJevClient(config: Config, stats: Stats, telemetry: JevTelemetry): Harness['jev'] {
	return async (what, state, questions, ctx, options) => {
		const started = performance.now()
		const signal = options?.signal ?? ctx.signal
		const timeoutMs = operationTimeout(config, what)
		const metrics = {
			...options?.metrics,
			sessionId: ctx.sessionManager.getSessionId(),
			questions: Object.keys(questions).length,
			timeoutMs
		}
		const scope = telemetry.scope(metrics.sessionId)
		try {
			const result = await ask(state, questions, {
				timeoutMs,
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				signal
			})
			stats.jevCalls++
			stats.jevMs += result.ms
			stats.jevTokens += result.inputTokens
			log({ what, ...metrics, ms: result.ms, tokens: result.inputTokens, answers: result.answers })
			recordCall(scope, what, result.ms, true, metrics, result.inputTokens)
			return result
		} catch (err) {
			stats.errors++
			const ms = Math.round(performance.now() - started)
			recordCall(scope, what, ms, false, metrics)
			log({
				what,
				...metrics,
				ms,
				errorName: err instanceof Error ? err.name : 'UnknownError',
				error: err instanceof Error ? err.message : String(err)
			})
			return null
		}
	}
}

function createHarness(): Harness {
	const config = loadConfig()
	const stats = new Stats()
	const telemetry = new JevTelemetry()
	const h: Harness = {
		config,
		telemetry,
		stats,
		task: '',
		allTools: null,
		recent: [],
		sent: new Map(),
		loopChecked: false,
		status: (ctx, text) => {
			if (ctx.hasUI && config.showStatus) ctx.ui.setStatus('jev-harness', text)
		},
		log,
		jev: createJevClient(config, stats, telemetry)
	}
	return h
}

function registerPointTools(omp: OmpExtensionAPI, h: Harness) {
	registerToolDiscovery(omp, h)
	registerSearch(omp, h)
	registerExtract(omp, h)
	registerVerify(omp, h)
	registerDiff(omp, h)
	registerTimeline(omp, h)
	registerTrace(omp, h)
	registerJevGrep(omp, h, createGrepTool)
}

export default function (pi: ExtensionAPI) {
	const h = createHarness()

	const delegateModel = process.env.PI_JEV_DELEGATE_MODEL?.trim() || h.config.delegateModel
	// SAFETY: omp supplies the host SDK and schema builder; Pi does not expose these members.
	const omp = 'pi' in pi && 'zod' in pi ? (pi as typeof pi & OmpExtensionAPI) : undefined
	const delegate: RoutedDelegate | undefined =
		delegateModel && omp ? registerDelegate(omp, h, delegateModel) : undefined
	if (omp) {
		enterLayerFS()
		registerPointTools(omp, h)
		const executorModel =
			process.env.PI_JEV_EXECUTOR_MODEL?.trim() || h.config.executorModel || '@smol'
		registerExecutor(omp, h, executorModel)
	}

	function configure() {
		h.toolsOnly = false
		const next = loadConfig()
		for (const key of Object.keys(h.config)) {
			if (!Object.hasOwn(next, key)) Reflect.deleteProperty(h.config, key)
		}
		Object.assign(h.config, next)
		if (ROUTE_OVERRIDE === 'off') h.config.route = false
		if (ROUTE_OVERRIDE === 'compact' || ROUTE_OVERRIDE === 'full') {
			h.config.route = true
			h.config.routeStrategy = ROUTE_OVERRIDE
		}
		if (delegateModel) h.config.delegateModel = delegateModel
	}

	pi.on('session_start', (_event, ctx) => {
		configure()
		configureTelemetry(h, !!omp)
		h.status(ctx, h.config.mode === 'off' ? undefined : `jev-harness ${h.config.mode}`)
	})

	pi.on('session_shutdown', () => h.telemetry?.close())
	const evaluation = new Evaluation(h, BENCH_LOG ? undefined : LOG_FILE, delegateModel)
	const resetSession = registerRouting(h, pi, delegate, omp ? 'omp' : 'pi', evaluation)
	if (omp) {
		omp.on('session_clear', resetSession)
		omp.on('session_switch', resetSession)
		omp.on('session_branch', resetSession)
	}

	registerLoopGuard(pi, h)
	const expand = omp && registerBatch(omp, h)
	pi.on('tool_call', (event, ctx) => {
		if (event.toolName === 'eval') {
			const batch = expand?.(event.input)
			if (batch) return batch
		}
		return onToolCall(h, event, ctx)
	})
	if (omp) registerCpp(omp, () => h.config.mode === 'on')
	if (omp) registerReadMany(omp, () => h.config.mode === 'on')
	if (omp) registerBudget(omp, h)

	pi.on('tool_result', (event, ctx) => onToolResult(h, event, ctx))

	registerControls(pi, h, evaluation, configure, resetSession, { omp: !!omp, delegate: !!delegate })
}

function configureTelemetry(h: Harness, omp: boolean) {
	// Bench workers must not write test turns to the desktop collector.
	if (!BENCH_LOG || process.env.AGENT_TELEMETRY_ENDPOINT) {
		h.telemetry?.configure(h.config, omp ? 'omp' : 'pi', h.toolsOnly)
	}
}

function registerControls(
	pi: ExtensionAPI,
	h: Harness,
	evaluation: Evaluation,
	configure: () => void,
	resetSession: () => void | Promise<void>,
	host: { omp: boolean; delegate: boolean }
) {
	pi.registerCommand('jev-harness', {
		description:
			'jev-harness: doctor [--probe] | tools | on | log | off | stats | eval | pass | fail | selection canary | selection off',
		handler: async (args, ctx) => {
			const mode = (args ?? '').trim()
			if (mode === 'selection canary' || mode === 'selection off') {
				if (
					!host.omp ||
					(mode === 'selection canary' && (h.config.mode !== 'on' || h.toolsOnly || !active(h)))
				) {
					ctx.ui.notify(
						'The tool selection canary requires OMP with active Jev harness mode on.',
						'warning'
					)
					return
				}
				await resetSession()
				if (mode === 'selection canary') h.toolSelectionSession = ctx.sessionManager.getSessionId()
				ctx.ui.notify(
					`Tool selection canary ${mode === 'selection canary' ? 'enabled for this session' : 'disabled'}.`,
					'info'
				)
				return
			}
			if (mode === 'doctor' || mode === 'doctor --probe') {
				const info = await diagnose(pi, h.config, {
					...host,
					toolsOnly: !!h.toolsOnly,
					probe: mode === 'doctor --probe',
					signal: ctx.signal
				})
				ctx.ui.notify(info, 'info')
				return
			}
			if (mode === 'eval' || mode === 'pass' || mode === 'fail') {
				ctx.ui.notify(mode === 'eval' ? evaluation.report() : evaluation.rate(mode), 'info')
				return
			}
			if (mode !== 'tools' && mode !== 'on' && mode !== 'log' && mode !== 'off') {
				report(h, ctx)
				return
			}
			await Promise.resolve(resetSession())
			configure()
			if (mode === 'tools') {
				h.toolsOnly = true
				Object.assign(h.config, {
					mode: 'on',
					route: false,
					autoDelegate: false,
					prefetch: false,
					reuseContext: false,
					trim: false
				})
			} else h.config.mode = mode
			configureTelemetry(h, host.omp)
			h.status(ctx, mode === 'off' ? undefined : `jev-harness ${mode}`)
			ctx.ui.notify(`jev-harness ${mode}`, 'info')
		}
	})
}
