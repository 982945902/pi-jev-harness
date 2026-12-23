import type { Family, Level } from './budget-groups.ts'

export { familyIds, levels } from './budget-groups.ts'
export type { Family, Level } from './budget-groups.ts'

export type Policy = 'economy' | 'balanced' | 'quality'

export type Mode = 'off' | 'shadow' | 'auto' | 'advisor'

export function automatic(mode: Mode) {
	return mode === 'auto' || mode === 'advisor'
}

export type Target = { model: Family; effort: Level }

export type Preferences = {
	mode: Mode
	policy: Policy
	lock: Partial<Target>
	once?: Partial<Target> | undefined
	resume?: Mode | undefined
	advisorSessionId?: string | undefined
}

export type Progress = {
	completed: number
	since: number
	calls: number
	errors: number
	reads: number
	edits: number
	actions: string[]
	trigger: string
}

export type Signals = {
	rework?: number
	review?: number
	recommended: Target
	gain?: number
	risk?: number
	continuation?: number
	context?: number
	rounds?: 'one' | 'few' | 'several' | 'many'
}
