import type {
	ExtensionContext,
	ToolCallEvent,
	ToolResultEvent
} from '@earendil-works/pi-coding-agent'

import {
	choiceOf,
	guardQuestions,
	loopQuestions,
	noulOf,
	resultQuestions,
	scoreOf,
	THRESHOLDS,
	type Answers
} from './jev.ts'
import { loopVerdict, observeCall, observeResult } from './loop.ts'
import { active, POINT_TOOLS, READ_TOOLS, short, type Block, type Harness } from './types.ts'

function compactResult(answers: Answers, full: string, tool: string, headChars: number) {
	const keep = choiceOf(answers, 'keep')
	if (keep.confidence < 0.6 || keep.choice === 'all' || noulOf(answers, 'succeeded') < 0.5)
		return null
	const relevant = noulOf(answers, 'relevant')
	if (keep.choice === 'drop' && relevant < THRESHOLDS.dropResult) {
		return `[jev-harness dropped ${full.length} chars of ${tool} output judged not needed for the task (relevance ${relevant.toFixed(2)}). The call appeared successful. Consult the original result for details.]`
	}
	if (keep.choice !== 'head') return null
	const tailChars = 500
	const cut = full.length - headChars - tailChars
	if (cut <= 0) return null
	const note = `[jev-harness omitted ${cut} repetitive chars (relevance ${relevant.toFixed(2)}). The end of the output follows.]`
	return `${full.slice(0, headChars)}\n${note}\n${full.slice(-tailChars)}`
}

function guardReason(answers: Answers): string | null {
	const secrets = noulOf(answers, 'secrets')
	if (secrets >= THRESHOLDS.secrets) return `may expose credentials (${secrets.toFixed(2)})`
	const risk = scoreOf(answers, 'risk')
	if (risk.confidence < THRESHOLDS.askConfidence) return null
	const level = Math.round(risk.score)
	if (level === 3) return `destructive (${risk.confidence.toFixed(2)})`
	if (level === 2) return `hard to reverse (${risk.confidence.toFixed(2)})`
	return null
}

/** Step 5: destructive or secret-touching calls need a human. */
async function guardVerdict(
	h: Harness,
	answers: Answers,
	event: ToolCallEvent,
	ctx: ExtensionContext
): Promise<Block | undefined> {
	const reason = guardReason(answers)
	if (!reason) return undefined
	h.stats.guardAsked++
	h.status(ctx, `jev guard: ${reason}`)
	if (h.config.mode !== 'on') return undefined
	const what = event.toolName === 'bash' ? String(event.input.command) : short(event.input, 400)
	if (ctx.hasUI) {
		const ok = await ctx.ui.confirm(
			`jev-harness: ${reason}`,
			`${event.toolName}: ${what}\n\nRun it?`
		)
		if (ok) return undefined
	}
	h.stats.guardBlocked++
	const who = ctx.hasUI ? 'The user declined.' : 'No one is here to confirm; ask the user first.'
	return { block: true, reason: `jev-harness blocked this call: ${reason}. ${who}` }
}

export async function onToolCall(
	h: Harness,
	event: ToolCallEvent,
	ctx: ExtensionContext
): Promise<Block | undefined> {
	try {
		if (POINT_TOOLS.includes(event.toolName) || (!h.config.loop && !h.config.guard) || !active(h))
			return undefined
		const check = observeCall(h, event)
		const scope = check && h.telemetry?.scope(ctx.sessionManager.getSessionId())
		const checkGuard = h.config.guard && !READ_TOOLS.includes(event.toolName)
		// Changed or unavailable results aren't evidence of a stalled tool. The guard is independent.
		const checkLoop = check?.progress === false
		try {
			if (!checkLoop && !checkGuard) return undefined
			if (checkLoop) h.loopChecked = true
			const questions = {
				...(checkLoop ? loopQuestions : {}),
				...(checkGuard ? guardQuestions : {})
			}
			const state = {
				task: h.task,
				tool: event.toolName,
				input: event.input,
				cwd: ctx.cwd,
				recentCalls: h.recent.map((c) => ({ tool: c.tool, input: short(c.input, 160) }))
			}
			const result = await h.jev('tool_call', state, questions, ctx)
			if (!result) return undefined
			if (checkLoop) {
				const blocked = loopVerdict(h, result.answers, event, check)
				if (blocked) return blocked
			}
			if (checkGuard) return guardVerdict(h, result.answers, event, ctx)
			return undefined
		} finally {
			if (scope && check) scope.client.event('experimental.jev.loop', check, scope.ids)
		}
	} catch (err) {
		h.stats.errors++
		h.log({ what: 'error', error: err instanceof Error ? err.message : String(err) })
		return undefined
	}
}

/** Step 3: cut tool output the model does not need before it lands in context. */
export async function onToolResult(h: Harness, event: ToolResultEvent, ctx: ExtensionContext) {
	try {
		observeResult(h, event)
		if (!active(h) || !h.config.trim || event.isError) return undefined
		// The trial proxy needs the original bytes for acp_retrieve.
		const api = ctx.model?.api
		if (
			process.env.BILI_JEV_CCR === '1' &&
			(api === 'openai-completions' || api === 'openai-responses')
		)
			return undefined
		// Clean file reads are what the model asked for; only long command, search and listing output gets judged.
		if (!['bash', 'grep', 'find', 'ls'].includes(event.toolName)) return undefined
		if (event.content.some((part) => part.type !== 'text')) return undefined
		const full = event.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
		if (full.length < h.config.trimMinChars) return undefined
		const state = {
			task: h.task,
			tool: event.toolName,
			input: event.input,
			totalChars: full.length,
			head: full.slice(0, 1500),
			tail: full.slice(-500)
		}
		const result = await h.jev('result', state, resultQuestions, ctx)
		if (!result) return undefined
		const replacement = compactResult(result.answers, full, event.toolName, h.config.keepHeadChars)
		if (!replacement || replacement.length >= full.length || h.config.mode !== 'on')
			return undefined
		const saved = full.length - replacement.length
		h.stats.trimmed++
		h.stats.charsSaved += saved
		h.status(ctx, `jev trim: saved ${saved} chars`)
		return { content: [{ type: 'text' as const, text: replacement }] }
	} catch (err) {
		h.stats.errors++
		h.log({ what: 'error', error: err instanceof Error ? err.message : String(err) })
		return undefined
	}
}
