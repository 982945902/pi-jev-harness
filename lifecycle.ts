import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import type { ContextMemory } from './context.ts'
import type { Evaluation } from './evaluation.ts'
import { active, type Harness } from './types.ts'

export type Session = {
	h: Harness
	pi: ExtensionAPI
	memory: ContextMemory
	evaluation: Evaluation
}

export function registerLifecycle(
	{ h, pi, memory, evaluation }: Session,
	host: 'omp' | 'pi',
	reset: () => void | Promise<void>,
	commitStartup: (ctx: ExtensionContext) => void
) {
	const clearEvidence = () => {
		memory.clear()
		h.sent.clear()
	}
	const resetSession = () => {
		evaluation.reset()
		h.recent.length = 0
		h.loopChecked = false
		clearEvidence()
		return reset()
	}
	pi.on('session_start', resetSession)
	pi.on('session_shutdown', resetSession)
	pi.on('session_tree', resetSession)
	pi.on('session_compact', clearEvidence)
	pi.on('agent_start', (_event, ctx) => commitStartup(ctx))
	pi.on('message_start', ({ message }, ctx) => {
		if (message.role === 'user') commitStartup(ctx)
	})
	// Pi can retry after agent_end. OMP ends a loop while background work is still pending.
	if (host === 'pi') pi.on('agent_settled', () => evaluation.finish())
	pi.on('agent_end', (event) => {
		if ('willContinue' in event && event.willContinue) return
		if (host === 'omp') evaluation.finish()
		return reset()
	})
	pi.on('message_end', (event) => evaluation.message(event))
	pi.on('tool_execution_end', (event) => evaluation.tool(event.isError))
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
