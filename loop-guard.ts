import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import type { Config, Harness } from './types.ts'

export function operationTimeout(config: Config, op: string, fallback = config.timeoutMs) {
	const value = config.operationTimeoutMs?.[op]
	return value !== undefined && Number.isSafeInteger(value) && value > 0 && value <= 120000
		? value
		: fallback
}

export function repeatingTail(text: string) {
	const end = text.length
	if (end < 4000) return false
	const marker = text.slice(-200)
	let at = text.lastIndexOf(marker, end - 400)
	while (at >= 0) {
		const period = end - 200 - at
		if (period * 4 > end) break
		const length = Math.max(4000, period * 4)
		if (text.slice(end - length, end - period) === text.slice(end - length + period)) return true
		if (!at) break
		at = text.lastIndexOf(marker, at - 1)
	}
	return false
}

export function registerLoopGuard(pi: ExtensionAPI, h: Harness) {
	let tail = '',
		pending = 0,
		reported = false
	function reset() {
		tail = ''
		pending = 0
		reported = false
	}
	pi.on('message_start', reset)
	pi.on('message_end', reset)
	pi.on('session_shutdown', reset)
	pi.on('message_update', ({ assistantMessageEvent: e }, ctx) => {
		if (
			reported ||
			h.config.mode === 'off' ||
			h.toolsOnly ||
			!['warn', 'block'].includes(h.config.loopGuard ?? '') ||
			e.type !== 'thinking_delta'
		)
			return
		for (let i = 0; i < e.delta.length; i += 512) {
			const chunk = e.delta.slice(i, i + 512)
			tail = (tail + chunk).slice(-32768)
			pending += chunk.length
			if (pending < 200 && tail.length !== 4000) continue
			pending = 0
			if (!repeatingTail(tail)) continue
			reported = true
			tail = ''
			const block = h.config.mode === 'on' && h.config.loopGuard === 'block'
			h.log({
				what: 'loop_guard',
				kind: 'reasoning',
				block,
				sessionId: ctx.sessionManager.getSessionId()
			})
			if (h.config.mode === 'on' && ctx.hasUI)
				ctx.ui.notify(`Jev: repeated reasoning detected${block ? ' (blocked)' : ''}`, 'warning')
			if (block) ctx.abort()
			break
		}
	})
}
