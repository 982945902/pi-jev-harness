import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import type { ContextMemory } from './context.ts'
import type { Evaluation } from './evaluation.ts'
import type { ToolSelection } from './selection.ts'
import { active, type Harness } from './types.ts'

export type Session = {
	host: 'omp' | 'pi'
	h: Harness
	pi: ExtensionAPI
	memory: ContextMemory
	evaluation: Evaluation
	selection: ToolSelection
}

export function registerLifecycle(
	session: Session,
	reset: () => void | Promise<void>,
	commitStartup: (ctx: ExtensionContext) => boolean
) {
	const { host, h, pi, memory, evaluation, selection } = session
	const clearEvidence = () => {
		memory.clear()
		h.sent.clear()
	}
	const resetSession = () => {
		delete h.toolSelectionSession
		selection.reset()
		evaluation.reset()
		h.recent.length = 0
		h.loopChecked = false
		clearEvidence()
		return reset()
	}
	const unsubscribe =
		host === 'omp'
			? pi.events?.on('agent-telemetry:run:v1', (event) => h.telemetry?.observeRun(event))
			: undefined
	pi.on('session_start', resetSession)
	pi.on('session_shutdown', () => {
		unsubscribe?.()
		return resetSession()
	})
	pi.on('session_tree', resetSession)
	pi.on('session_compact', clearEvidence)
	registerTurn(
		session,
		(ctx) => {
			if (
				commitStartup(ctx) &&
				host === 'omp' &&
				h.toolSelectionSession !== ctx.sessionManager.getSessionId()
			)
				selection.start(h, pi, ctx)
		},
		reset,
		selection
	)
	pi.on('tool_result', (event, ctx) => {
		if (['edit', 'write', 'apply_patch', 'patch', 'delete', 'move'].includes(event.toolName)) {
			clearEvidence()
			return
		}
		if (
			event.toolName !== 'read' ||
			event.isError ||
			!h.config.reuseContext ||
			h.config.mode !== 'on' ||
			!active(h)
		)
			return
		const part = event.content[0]
		if (event.content.length === 1 && part?.type === 'text')
			memory.observeRead(ctx.cwd, event.input, part.text)
	})
	return resetSession
}

function registerTurn(
	{ host, h, pi, evaluation }: Session,
	commitStartup: (ctx: ExtensionContext) => void,
	reset: () => void | Promise<void>,
	selection: ToolSelection
) {
	pi.on('agent_start', (_event, ctx) => {
		if (host === 'omp') h.telemetry?.enterLoop()
		commitStartup(ctx)
	})
	pi.on('message_start', ({ message }, ctx) => {
		if (message.role === 'user') commitStartup(ctx)
	})
	// Pi can retry after agent_end. OMP ends a loop while background work is still pending.
	if (host === 'pi') pi.on('agent_settled', () => evaluation.finish())
	pi.on('agent_end', (event) => {
		const continuing = 'willContinue' in event && !!event.willContinue
		if (host === 'omp') h.telemetry?.leaveLoop(continuing)
		if (continuing) return
		if (host === 'omp') evaluation.finish()
		selection.finish(h)
		return reset()
	})
	if (host === 'omp') {
		pi.on('after_provider_response', (event, ctx) => {
			selection.observeResponse(ctx.sessionManager.getSessionId(), event.headers)
		})
	}
	pi.on('message_end', (event) => evaluation.message(event))
	pi.on('tool_execution_end', (event) => {
		selection.observe(event.toolName)
		if (!event.isError) selection.track(event.toolName)
		evaluation.tool(event.isError)
	})
}
