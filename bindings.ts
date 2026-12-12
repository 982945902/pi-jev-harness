import type { Outcome, Plan } from './batch-runner.ts'
import { JSON_POINTER, type select } from './evidence.ts'

export type Binding = { id: string; slot: number; path: string; target: string[] }

// Resolve names before dispatch. Earlier IDs only, so a cycle cannot enter the scheduler.
export function bindingsFor(args: Record<string, unknown>, prior: Map<string, number>) {
	const refs: Binding[] = []
	const target: string[] = []

	function visit(value: unknown) {
		if (!value || typeof value !== 'object') return
		if (target.length > 64) throw new Error('Arguments exceed 64 nesting levels.')
		if (Object.hasOwn(value, '$ref')) {
			const id: unknown = Reflect.get(value, '$ref')
			const path: unknown = Object.hasOwn(value, 'path') ? Reflect.get(value, 'path') : ''
			if (
				!target.length ||
				typeof id !== 'string' ||
				typeof path !== 'string' ||
				path.length > 200 ||
				!JSON_POINTER.test(path) ||
				Object.keys(value).some((key) => key !== 'path' && key !== '$ref')
			)
				throw new Error('Use {"$ref":"earlier ID","path":"/field"} as an argument value.')
			const slot = prior.get(id)
			if (slot === undefined) throw new Error(`Reference requires an earlier call ID: ${id}`)
			if (refs.length >= 32) throw new Error('Too many references in one call (32 maximum).')
			refs.push({ id, slot, path, target: [...target] })
			return
		}
		for (const [key, child] of Object.entries(value)) {
			target.push(key)
			visit(child)
			target.pop()
		}
	}

	visit(args)
	return refs
}

// The eval kernel owns this plan. Only replace the exact argument slots validated at startup.
export function resolveBindings(
	step: Plan['calls'][number],
	outcomes: Outcome[],
	pick: typeof select
): string | undefined {
	let remaining = 128000
	for (const { id, slot, path, target } of step.refs) {
		const source = outcomes[slot]!
		if (source.status !== 'ok') return `Dependency ${id} ${source.status}.`
		let data = source.result
		if (typeof data === 'string') {
			try {
				data = JSON.parse(data)
			} catch {
				if (path) return `Dependency ${id} did not return complete JSON.`
			}
		}
		const value = pick(data, path)
		if (value === undefined) return `Missing dependency field ${id}${path}.`
		remaining -= JSON.stringify(value).length
		if (remaining < 0) return 'Referenced values exceed 128000 characters.'
		let parent: object = step.args
		for (let i = 0; i < target.length - 1; i++) parent = Reflect.get(parent, target[i]!)
		Reflect.set(parent, target[target.length - 1]!, value)
	}
	if (step.refs.length && JSON.stringify(step.args).length > 128000)
		return 'Resolved arguments exceed 128000 characters.'
}
