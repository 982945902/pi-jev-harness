import type { Binding, resolveBindings } from './bindings.ts'
import type { select } from './evidence.ts'

// These functions run in OMP's JS eval kernel. Pass runtime dependencies as arguments.
export type Call = { id: string; name: string; args: Record<string, unknown> }

export type Plan = {
	calls: (Call & { refs: Binding[] })[]
	indices: number[]
	concurrency: number
	timeoutMs: number
	maxChars: number
}

export type Outcome = {
	status: 'ok' | 'error' | 'timeout' | 'skipped'
	ms: number
	result?: unknown
	error?: string
}

type BridgeValue =
	| string
	| {
			text: string
			hasError?: boolean
			details?: { structuredContent?: unknown; error?: { message?: string } }
	  }

type Invoke = (name: string, args: Record<string, unknown>) => Promise<BridgeValue>

export function decodeResponse(name: string, response: BridgeValue, ms: number): Outcome {
	if (typeof response === 'string') return { status: 'ok', ms, result: response }
	const value = name.startsWith('jev_') ? response.details : response.details?.structuredContent
	if (response.hasError) {
		const reason = response.text?.trim() || response.details?.error?.message || 'Tool call failed.'
		return { status: 'error', ms, error: reason.slice(0, 500), result: value }
	}
	return { status: 'ok', ms, result: value === undefined ? response.text : value }
}

export async function dispatch(
	call: Call,
	invoke: Invoke,
	decode: typeof decodeResponse,
	deadline: number,
	budget: Promise<void>
): Promise<Outcome> {
	const start = performance.now()
	try {
		const response = await Promise.race([invoke(call.name, call.args), budget])
		const ms = Math.round(performance.now() - start)
		if (response === undefined || performance.now() >= deadline)
			return { status: 'timeout', ms, error: 'Deadline reached while waiting for the tool.' }
		return decode(call.name, response, ms)
	} catch (error) {
		if (error instanceof Error && (error.name === 'AbortError' || error.name === 'ToolAbortError'))
			throw error
		const reason = error instanceof Error ? error.message : String(error)
		return {
			status: 'error',
			ms: Math.round(performance.now() - start),
			error: reason.slice(0, 500)
		}
	}
}

export async function runBatch(
	plan: Plan,
	invoke: Invoke,
	decode: typeof decodeResponse,
	send: typeof dispatch,
	resolve: typeof resolveBindings,
	pick: typeof select
) {
	const deadline = performance.now() + plan.timeoutMs
	const pending = new Set(plan.calls.keys())
	const running = new Map<number, Promise<number>>()
	const outcomes: Outcome[] = []
	const budget = Promise.withResolvers<void>()
	let expired = false
	const timer = setTimeout(() => {
		expired = true
		budget.resolve()
	}, plan.timeoutMs)
	try {
		while (pending.size || running.size) {
			for (const index of pending) {
				if (expired || running.size >= plan.concurrency || performance.now() >= deadline) break
				const call = plan.calls[index]!
				if (call.refs.some((ref) => !outcomes[ref.slot])) continue
				pending.delete(index)
				const error = resolve(call, outcomes, pick)
				if (error) {
					outcomes[index] = { status: 'skipped', ms: 0, error }
					continue
				}
				if (performance.now() >= deadline) break
				running.set(
					index,
					send(call, invoke, decode, deadline, budget.promise).then((result) => {
						outcomes[index] = result
						return index
					})
				)
			}
			if (!running.size) break
			running.delete(await Promise.race(running.values()))
		}
	} finally {
		clearTimeout(timer)
		budget.resolve()
	}
	return plan.calls.map(
		(_, index): Outcome =>
			outcomes[index] ?? {
				status: 'skipped',
				ms: 0,
				error: 'Deadline reached before dispatch.'
			}
	)
}

export function summarizeBatch(plan: Plan, outcomes: Outcome[], ids: string[]) {
	return plan.indices.map((slot, index) => {
		const source = plan.calls[slot]!
		const { status, ms, result, error } = outcomes[slot]!
		const item = { id: ids[index], name: source.name, status, ms, error }
		if (source.id !== item.id) return { ...item, sharedWith: source.id }
		if (result === undefined) return item
		const text = typeof result === 'string' ? result : JSON.stringify(result)
		if (text.length <= plan.maxChars) return { ...item, result }
		return {
			...item,
			preview: text.slice(0, plan.maxChars),
			omittedChars: text.length - plan.maxChars
		}
	})
}
