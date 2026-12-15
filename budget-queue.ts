import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { prepareInput } from './budget-controls.ts'
import type { Input } from './budget-decision.ts'
import { current, type BudgetApi, type BudgetState } from './budget-host.ts'
import { automated } from './budget-interactions.ts'

// OMP owns list validation and splitting. Match either the full draft or whole
// top-level items, and only classify the text OMP actually dequeues.
function queueDraft(text: string) {
	const body = text.replace(/^(?:->|=>|\/queue\s)/, '').trim()
	if (!body) return []
	const lines = body.split(/\r?\n/)
	const marker = /^(?:\d+|[A-Za-z]+)[.)](?:[\t ]+|$)/
	if (!marker.test(lines[0]!)) return [body]
	const items: string[] = []
	let start = 0
	for (let i = 1; i <= lines.length; i++) {
		if (i !== lines.length && !marker.test(lines[i]!)) continue
		const item = lines.slice(start, i).join('\n').replace(marker, '').trim()
		if (item) items.push(item)
		start = i
	}
	return items.length > 1 ? [body, ...items] : [body]
}

// OMP prepares only the dequeued text, without queue IDs. Match whole submissions,
// including multiline ones. A withdrawn prompt must never become part of a later batch.
export class BudgetQueue {
	private readonly inputs: (Input & { queued: boolean })[] = []
	private readonly deliveries: { text: string; offset: number; report: () => void }[] = []

	submit(
		text: string,
		interactive: boolean,
		pi: BudgetApi,
		ctx: ExtensionContext,
		state: BudgetState
	) {
		if (
			!text.trim() ||
			automated(text) ||
			state.back ||
			(state.prefs.mode === 'off' && !state.prefs.once)
		)
			return
		const before = current(pi, ctx)
		if (!before) return
		const queued = !ctx.isIdle()
		if (interactive && /^(?:->|=>|\/queue\s)/.test(text)) {
			const startedAt = Date.now()
			for (const item of queueDraft(text))
				if (!automated(item)) this.inputs.push({ text: item, startedAt, queued })
			return
		}
		if (text.startsWith('/')) return
		const next = prepareInput(text, ctx, state, before)
		if (next.input) this.inputs.push({ ...next.input, queued })
		return next.response
	}

	take(text: string) {
		if (!text || !this.inputs.length) return
		const exact = this.inputs.findLastIndex((item) => item.text === text)
		if (exact >= 0) return this.inputs.splice(exact, 1)[0]
		const parts: typeof this.inputs = []
		let offset = 0
		while (offset < text.length) {
			let part: (typeof this.inputs)[number] | undefined
			for (const item of this.inputs) {
				const end = offset + item.text.length
				if (
					text.startsWith(item.text, offset) &&
					(end === text.length || text.startsWith('\n\n', end)) &&
					!parts.includes(item) &&
					(!part || item.text.length >= part.text.length)
				)
					part = item
			}
			if (!part) return
			parts.push(part)
			offset += part.text.length
			if (offset === text.length) break
			offset += 2
			if (offset >= text.length) return
		}
		for (const part of parts) this.inputs.splice(this.inputs.indexOf(part), 1)
		const last = parts.at(-1)!
		return {
			text,
			startedAt: last.startedAt,
			once: parts.findLast((p) => p.once)?.once,
			queued: last.queued
		}
	}

	stage(text: string, report: () => void) {
		this.deliveries.push({ text, offset: 0, report })
	}

	accept(text: string) {
		const delivery = this.deliveries[0]
		if (!delivery) return false
		const { offset } = delivery
		const end = offset + text.length
		if (
			!text ||
			!delivery.text.startsWith(text, offset) ||
			(end !== delivery.text.length && !delivery.text.startsWith('\n\n', end))
		)
			return false
		delivery.offset = end + 2
		if (end === delivery.text.length) {
			this.deliveries.shift()
			delivery.report()
		}
		return true
	}

	onDelivery(pi: BudgetApi, accept: (text: string | undefined) => void) {
		pi.on('message_start', ({ message }) => {
			if (
				message.role === 'custom' &&
				message.customType === 'collab-prompt' &&
				message.attribution === 'user'
			)
				return accept(undefined)
			if (
				message.role !== 'user' ||
				message.attribution === 'agent' ||
				message.synthetic ||
				message.parentIrc
			)
				return
			const text =
				typeof message.content === 'string'
					? message.content
					: message.content
							.filter((p) => p.type === 'text')
							.map((p) => p.text)
							.join('')
			if (!automated(text)) accept(text)
		})
	}

	clear() {
		this.inputs.length = 0
		this.deliveries.length = 0
	}
}
