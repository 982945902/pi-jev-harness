import {
	groups,
	levels,
	type Family,
	type Level,
	type Mode,
	type Policy,
	type Preferences,
	type Target
} from './budget-types.ts'

function mode(value: unknown): value is Mode {
	return value === 'off' || value === 'shadow' || value === 'auto'
}

function policy(value: unknown): value is Policy {
	return value === 'economy' || value === 'balanced' || value === 'quality'
}

function family(value: unknown): value is Family {
	return typeof value === 'string' && Object.hasOwn(groups, value)
}

function level(value: unknown): value is Level {
	return levels.some((item) => item === value)
}

function target(first: string | undefined, second?: string): Partial<Target> | undefined {
	if (second !== undefined) {
		if (family(first) && level(second)) return { model: first, effort: second }
		return undefined
	}
	if (family(first)) return { model: first }
	if (level(first)) return { effort: first }
	return undefined
}

export function command(prefs: Preferences, args: string, current: Target): Preferences {
	const [op, first, second, extra] = args.trim().split(/\s+/, 4)
	if (first === undefined) {
		if (policy(op)) return { ...prefs, policy: op }
		if (mode(op)) {
			const next = { ...prefs, mode: op }
			delete next.resume
			if (op !== 'auto') delete next.once
			return next
		}
		if (op === 'unlock') {
			const next = { ...prefs, mode: prefs.resume ?? prefs.mode, lock: {} }
			delete next.resume
			return next
		}
		if (op === 'cancel') {
			const next = { ...prefs }
			delete next.once
			return next
		}
		if (op === 'up' || op === 'down') {
			const index = levels.indexOf(current.effort) + (op === 'up' ? 1 : -1)
			return { ...prefs, once: { effort: levels[index] ?? current.effort } }
		}
	}

	if (extra === undefined) {
		const explicit = op === 'lock' || op === 'once'
		const shorthand = first !== undefined && second === undefined
		let choice: Partial<Target> | undefined
		if (explicit) choice = target(first, second)
		else if (shorthand) choice = target(op, first)
		if (choice) {
			if (op === 'once') return { ...prefs, once: choice }
			return { ...prefs, resume: prefs.resume ?? prefs.mode, mode: 'auto', lock: choice }
		}
	}
	throw new Error(
		'Invalid /budget arguments. Try /budget lock sol medium or /budget once astra xhigh.'
	)
}

export function prefix(text: string): { target: Partial<Target>; text: string } | undefined {
	const match = /^@(\S+)\s+/.exec(text)
	if (!match || match[0].length === text.length) return undefined
	const choice = target(match[1])
	if (!choice) return undefined
	return { target: choice, text: text.slice(match[0].length) }
}

function record(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false
	const prototype = Object.getPrototypeOf(value)
	return prototype === Object.prototype || prototype === null
}

function savedTarget(value: unknown): value is Partial<Target> {
	return (
		record(value) &&
		Object.keys(value).every((key) => key === 'model' || key === 'effort') &&
		(!Object.hasOwn(value, 'model') || family(value.model)) &&
		(!Object.hasOwn(value, 'effort') || level(value.effort))
	)
}

export function restore(value: unknown): Preferences | undefined {
	if (!record(value)) return undefined
	const { mode: active, policy: selected, lock, once, resume } = value
	if (!mode(active) || !policy(selected) || !savedTarget(lock)) return undefined
	const prefs: Preferences = { mode: active, policy: selected, lock: { ...lock } }
	if (once !== undefined) {
		if (!savedTarget(once) || (!once.model && !once.effort)) return undefined
		prefs.once = { ...once }
	}
	if (resume !== undefined) {
		if (!mode(resume) || active !== 'auto' || (!lock.model && !lock.effort)) return undefined
		prefs.resume = resume
	}
	return prefs
}
