import { familyIds, levels, type Family, type Level } from './budget-groups.ts'
import { automatic, type Mode, type Policy, type Preferences, type Target } from './budget-types.ts'

function mode(value: unknown): value is Mode {
	return value === 'off' || value === 'shadow' || value === 'auto' || value === 'advisor'
}

function policy(value: unknown): value is Policy {
	return value === 'economy' || value === 'balanced' || value === 'quality'
}

function family(value: unknown): value is Family {
	return typeof value === 'string' && familyIds.some((id) => id === value)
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

function adjacent(effort: Level, op: 'up' | 'down', supported: readonly Level[]) {
	const index = levels.indexOf(effort)
	return op === 'up'
		? supported.find((value) => levels.indexOf(value) > index)
		: [...supported].toReversed().find((value) => levels.indexOf(value) < index)
}

export function command(
	prefs: Preferences,
	args: string,
	current: Target,
	sessionId?: string,
	supportedEfforts: readonly Level[] = levels
): Preferences {
	const [op, first, second, extra] = args.trim().split(/\s+/, 4)
	if (first === undefined) {
		if (policy(op)) return { ...prefs, policy: op }
		if (mode(op)) {
			const next = { ...prefs, mode: op }
			delete next.resume
			if (op === 'advisor') {
				if (!sessionId) throw new Error('Advisor requires explicit opt-in in this session.')
				next.advisorSessionId = sessionId
			} else delete next.advisorSessionId
			if (!automatic(op)) delete next.once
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
		if (op === 'up' || op === 'down')
			return {
				...prefs,
				once: { effort: adjacent(current.effort, op, supportedEfforts) ?? current.effort }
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
			return {
				...prefs,
				resume: prefs.resume ?? prefs.mode,
				mode: prefs.mode === 'advisor' ? 'advisor' : 'auto',
				lock: choice
			}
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

export function restore(value: unknown, sessionId?: string): Preferences | undefined {
	if (!record(value)) return undefined
	const { mode: active, policy: selected, lock, once, resume, advisorSessionId } = value
	if (
		!mode(active) ||
		!policy(selected) ||
		!savedTarget(lock) ||
		(advisorSessionId !== undefined && typeof advisorSessionId !== 'string')
	)
		return undefined
	const advisorAllowed = typeof sessionId === 'string' && advisorSessionId === sessionId
	const prefs: Preferences = {
		mode: active === 'advisor' && !advisorAllowed ? 'off' : active,
		policy: selected,
		lock: { ...lock },
		...(advisorAllowed && { advisorSessionId })
	}
	if (once !== undefined) {
		if (!savedTarget(once) || (!once.model && !once.effort)) return undefined
		prefs.once = { ...once }
	}
	if (resume !== undefined) {
		if (!mode(resume) || !automatic(active) || (!lock.model && !lock.effort)) return undefined
		if (resume !== 'advisor' || advisorAllowed) prefs.resume = resume
	}
	return prefs
}
