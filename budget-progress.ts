import type { Progress } from './budget-types.ts'

const categories: Record<string, string> = {
	read: 'read',
	grep: 'search',
	find: 'search',
	jev_search: 'search',
	jev_grep: 'search',
	jev_trace: 'search',
	edit: 'edit',
	write: 'edit',
	apply_patch: 'edit',
	patch: 'edit',
	bash: 'run',
	exec: 'run'
}

type Result = { toolCallId: string; toolName: string; isError: boolean }

export type Meter = {
	input: number
	cached: number
	output: number
	cold: boolean
	idleMs?: number
	idleSource?: 'task-end' | 'assistant-entry'
}

/** Only the original assistant calls count. Nested tools, advisor calls and retries are excluded. */
export class ProgressTracker {
	readonly progress: Progress = {
		completed: 0,
		since: 0,
		calls: 0,
		errors: 0,
		reads: 0,
		edits: 0,
		actions: [],
		trigger: 'interval'
	}
	readonly pending = new Set<string>()
	readonly seen = new Set<string>()
	meter: Meter | undefined
	private failed = 0
	private mechanical = 0
	private phaseChanged = false
	private early = ''
	private failedRound = false
	private onlyReads = true

	begin(ids: string[], meter: Meter) {
		if (!ids.length || ids.some((id) => !id || this.seen.has(id))) return
		this.pending.clear()
		this.meter = meter
		this.failedRound = false
		this.onlyReads = true
		for (const id of ids) {
			this.pending.add(id)
			this.seen.add(id)
		}
	}

	interrupt(trigger: 'compact' | 'steering') {
		this.early = trigger
	}

	complete(event: Result, interval: number): Progress | undefined {
		if (!this.pending.delete(event.toolCallId)) return
		const p = this.progress
		const action = Object.hasOwn(categories, event.toolName) ? categories[event.toolName]! : 'other'
		p.actions.push(action)
		if (p.actions.length > 5) p.actions.shift()
		p.calls++
		if (event.isError) {
			p.errors++
			this.failedRound = true
		}
		if (action === 'read' || action === 'search') p.reads++
		else this.onlyReads = false
		if (action === 'edit') {
			if (!p.edits && p.reads) this.phaseChanged = true
			p.edits++
		}
		if (this.pending.size) return
		p.completed++
		p.since++
		this.failed = this.failedRound ? this.failed + 1 : 0
		this.mechanical = this.onlyReads && !this.failedRound ? this.mechanical + 1 : 0
		let trigger = this.early
		if (!trigger && this.failed >= 2) trigger = 'errors'
		if (!trigger && this.phaseChanged) trigger = 'implementation'
		if (!trigger && this.mechanical >= 8) trigger = 'mechanical'
		if (!trigger && interval > 0 && p.since >= interval) trigger = 'interval'
		if (!trigger) return
		const snapshot = { ...p, actions: [...p.actions], trigger }
		this.early = ''
		this.failed = 0
		this.mechanical = 0
		this.phaseChanged = false
		p.since = 0
		return snapshot
	}
}
