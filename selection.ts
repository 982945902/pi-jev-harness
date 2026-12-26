import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { noul, noulOf, THRESHOLDS } from './jev.ts'
import { active, short, THRESHOLD_ALWAYS_KEEP, type Harness } from './types.ts'

const pinned = new Set([
	...THRESHOLD_ALWAYS_KEEP,
	'bash',
	'edit',
	'write',
	'grep',
	'find',
	'glob',
	'todo',
	'ask',
	'task',
	'wait'
])

async function predict(
	h: Harness,
	ctx: ExtensionContext,
	prompt: string,
	tools: { name: string; description: string }[],
	signal: AbortSignal
) {
	const questions = Object.fromEntries(
		tools.map(({ name, description }) => [
			`use_${name}`,
			noul(
				`Would this tool help with any part of the request? Tool: ${name.replace(/^mcp__/, '').replaceAll('_', ' ')}${description === name ? '' : ` — ${description}`}`
			)
		])
	)
	const result = await h.jev('tool_selection', { prompt: short(prompt, 2000) }, questions, ctx, {
		signal
	})
	if (!result || signal.aborted) return null
	const selected = tools.filter(({ name }) => {
		const score = noulOf(result.answers, `use_${name}`)
		if (!Number.isFinite(score) || score < 0 || score > 1)
			throw new RangeError('Invalid selection probability')
		return score >= THRESHOLDS.toolNeeded
	})
	return { selected: selected.map((t) => t.name), ms: result.ms, tokens: result.inputTokens }
}

export class ToolSelection {
	private current?:
		| {
				sessionId: string
				controller: AbortController
				actual: Set<string>
				inventory: Set<string>
				candidates: string[]
				prediction: ReturnType<typeof predict>
		  }
		| undefined

	reset() {
		this.current?.controller.abort()
		this.current = undefined
	}

	start(h: Harness, pi: ExtensionAPI, ctx: ExtensionContext) {
		this.finish(h)
		if (
			h.config.toolSelection !== 'shadow' ||
			h.toolsOnly ||
			!active(h) ||
			ctx.signal?.aborted ||
			!h.task.trim()
		)
			return
		try {
			const inventory = new Set(pi.getActiveTools())
			const tools = pi
				.getAllTools()
				.filter(
					(t) =>
						inventory.has(t.name) &&
						!pinned.has(t.name) &&
						!t.name.startsWith('foldport_') &&
						t.name !== 'search_context' &&
						t.name !== 'search_context_batch'
				)
				.map(({ name, description }) => ({ name, description: short(description, 96) }))
			if (!tools.length) return
			const sessionId = ctx.sessionManager.getSessionId()
			const controller = new AbortController()
			const signal = ctx.signal
				? AbortSignal.any([controller.signal, ctx.signal])
				: controller.signal
			const prediction = predict(h, ctx, h.task, tools, signal).catch(() => null)
			this.current = {
				sessionId,
				controller,
				actual: new Set(),
				inventory,
				candidates: tools.map((t) => t.name),
				prediction
			}
		} catch {
			h.log({ what: 'tool_selection_shadow', status: 'inventory_error' })
		}
	}

	observe(name: string) {
		this.current?.actual.add(name)
	}

	finish(h: Harness) {
		const turn = this.current
		this.current = undefined
		if (!turn) return
		void turn.prediction.then((result) => {
			const { sessionId, inventory, candidates, actual } = turn
			const available = new Set(candidates)
			const used = [...actual].filter((name) => available.has(name))
			const outside = [...actual].filter((name) => !inventory.has(name))
			const base = {
				what: 'tool_selection_shadow',
				sessionId,
				active: inventory.size,
				candidates: candidates.length,
				actual: [...actual],
				outside,
				used
			}
			if (!result) {
				h.log({ ...base, status: 'unavailable' })
				return
			}
			const selected = new Set(result.selected)
			const missed = used.filter((name) => !selected.has(name))
			h.log({
				...base,
				...result,
				status: 'ok',
				missed,
				recall: used.length ? 1 - missed.length / used.length : null
			})
		})
	}
}
