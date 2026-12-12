import { createHash } from 'node:crypto'
import type { ToolCallEvent, ToolResultEvent } from '@earendil-works/pi-coding-agent'

import { noulOf, THRESHOLDS, type Answers } from './jev.ts'
import type { Block, Harness } from './types.ts'

type Check = {
	repeat_count: number
	progress?: boolean
	judged: boolean
	stuck?: boolean
	blocked: boolean
}

/** Compare the two previous invocations, not the last two results to arrive. */
export function observeCall(h: Harness, event: ToolCallEvent): Check | undefined {
	const key = `${event.toolName}:${JSON.stringify(event.input)}`
	h.recent.push({ id: event.toolCallId, tool: event.toolName, key, input: event.input })
	if (h.recent.length > 12) h.recent.shift()
	if (!h.config.loop || h.loopChecked || h.recent.length < 3) return
	const repeats = h.recent.filter((call) => call.key === key)
	if (repeats.length < 3) return
	const check: Check = { repeat_count: repeats.length, judged: false, blocked: false }
	const earlier = repeats.at(-3)?.digest
	const latest = repeats.at(-2)?.digest
	if (earlier && latest) check.progress = earlier !== latest
	return check
}

/** Local comparison only. Do not export content, fingerprints, tool names or arguments. */
export function observeResult(h: Harness, event: ToolResultEvent) {
	if (!h.config.loop || h.loopChecked || !event.toolCallId) return
	const call = h.recent.find((item) => item.id === event.toolCallId && item.tool === event.toolName)
	if (!call || call.digest || !event.content.length) return
	const digest = createHash('sha256').update(event.isError ? 'error' : 'ok')
	for (const part of event.content) {
		if (part.type !== 'text') return
		digest.update(`${part.text.length}:`).update(part.text)
	}
	call.digest = digest.digest('hex')
}

export function loopVerdict(
	h: Harness,
	answers: Answers,
	event: ToolCallEvent,
	check: Check
): Block | undefined {
	const stuck = noulOf(answers, 'stuck')
	check.judged = true
	check.stuck = stuck >= THRESHOLDS.stuck
	if (!check.stuck) return
	h.stats.loopsCaught++
	if (h.config.mode !== 'on') return
	const advice =
		noulOf(answers, 'wrong_approach') >= 0.5
			? 'Try a different approach or ask the user.'
			: 'Check the earlier result before running it again.'
	check.blocked = true
	return {
		block: true,
		reason: `jev-harness: ${check.repeat_count} identical ${event.toolName} attempts and Jev judges you are stuck (${stuck.toFixed(2)}). ${advice}`
	}
}
