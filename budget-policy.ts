import { levels, type Family, type Preferences, type Signals, type Target } from './budget-types.ts'

const families: readonly Family[] = ['luna', 'terra', 'sol', 'astra']

// Short-context USD per million tokens. Input excludes the reusable prefix.
export const prices = {
	astra: { input: 8, cached: 0.4, output: 40 },
	sol: { input: 2, cached: 0.1, output: 10 },
	terra: { input: 1, cached: 0.05, output: 5 },
	luna: { input: 0.1, cached: 0.01, output: 0.5 }
} as const

const rounds = { one: 1, few: 3, several: 10, many: 16 }

const minimumSavings = { economy: 0.15, balanced: 0.3, quality: 0.5 }

type Usage = { input: number; cached: number; output?: number; cold?: boolean }

function projectedSavings(current: Family, next: Family, n: number, usage: Usage) {
	const from = prices[current]
	const to = prices[next]
	const long = usage.input + usage.cached > 272000
	const input = usage.input * (long ? 2 : 1)
	const cached = usage.cached * (long ? 2 : 1)
	const output = (usage.output ?? 0) * (long ? 1.5 : 1)
	// Compare in millionths of a cent so decimal prices preserve exact policy thresholds.
	const stay = Math.round(
		100 * n * (input * from.input + cached * from.cached + output * from.output)
	)
	// Pay once to rebuild the prefix, then read it warm on subsequent requests.
	const move = Math.round(
		100 * (n * (input * to.input + output * to.output) + cached * (to.input + (n - 1) * to.cached))
	)
	return stay ? (stay - move) / stay : 0
}

function migrationGate(
	current: Family,
	selected: Family,
	prefs: Preferences,
	signals: Signals,
	usage: Usage,
	gate?: { confirmations: number; cooldown: number }
) {
	const { input, cached } = usage
	const protect = signals.context >= 0.5 && cached >= 8192 && cached >= 4 * input
	const savings =
		prices[selected].input < prices[current].input
			? projectedSavings(current, selected, rounds[signals.rounds], usage)
			: undefined
	let hold: string | undefined
	if (protect || (savings !== undefined && savings < minimumSavings[prefs.policy])) hold = 'cache'
	else if (gate && gate.cooldown > 0) hold = 'cooldown'
	else if (savings !== undefined && gate && gate.confirmations < 2) hold = 'confirm'
	return { hold, savings }
}

export function chooseBudget(
	current: Target,
	prefs: Preferences,
	signals: Signals,
	available: readonly Target[],
	usage: Usage,
	gate?: { confirmations: number; cooldown: number }
): { target: Target; reason: string; savings?: number } {
	if (prefs.mode === 'off') return { target: current, reason: 'off' }
	const model = prefs.once?.model ?? prefs.lock.model
	const effort = prefs.once?.effort ?? prefs.lock.effort
	const supports = (m: Family, e: Target['effort']) =>
		available.some((t) => t.model === m && t.effort === e)

	const continuation = signals.continuation >= 0.7 || signals.context >= 0.8
	const risk = signals.risk >= 0.7
	let family = continuation ? current.model : signals.recommended.model
	let level = continuation ? current.effort : signals.recommended.effort
	let reason: string = continuation ? 'continuation' : prefs.policy
	if (risk) {
		if (family === 'luna' || family === 'terra') family = 'sol'
		if (current.model === 'astra') family = 'astra'
		if (level === 'low' || level === 'medium') level = 'high'
		if (levels.indexOf(current.effort) > levels.indexOf(level)) level = current.effort
		reason = 'risk'
	}

	let selected = model ?? family
	// A cache miss alone does not establish that this is the first task.
	const warm = usage.cold !== true
	if (warm && !model && !effort && selected !== current.model) {
		const upgrade = families.indexOf(selected) > families.indexOf(current.model)
		const supported = levels.filter((e) => supports(current.model, e))
		const boundary = upgrade ? supported.at(-1) : supported[0]
		if (!boundary) return { target: current, reason: 'unavailable' }
		if (current.effort !== boundary) {
			selected = current.model
			if (upgrade && levels.indexOf(level) <= levels.indexOf(current.effort)) level = boundary
			reason = 'effort-first'
		} else if (!upgrade && level !== current.effort) {
			selected = current.model
			reason = 'effort-first'
		} else level = current.effort
	}
	level = effort ?? level
	if (!supports(selected, level)) return { target: current, reason: 'unavailable' }
	if (prefs.once) reason = 'once'
	else if (model || effort) reason = 'lock'
	if (!warm || model || risk || selected === current.model)
		return { target: { model: selected, effort: level }, reason }
	const decision = migrationGate(current.model, selected, prefs, signals, usage, gate)
	const { savings } = decision
	if (decision.hold) {
		if (!supports(current.model, level)) return { target: current, reason: 'unavailable' }
		selected = current.model
		reason = decision.hold
	}
	const target = { model: selected, effort: level }
	return savings === undefined ? { target, reason } : { target, reason, savings }
}

const followup =
	/^(?:好[的啊]?|可以|同意|没问题|确认|继续(?:吧|做|执行|推进)?|推进吧?|开始吧?|执行吧?|就这么办|下一步|ok(?:ay)?|yes|sure|continue|proceed|go ahead|keep going|do it)$/i

export function isContinuation(text: string): boolean {
	const prompt = text.trim()
	if (!prompt || prompt.length > 64) return false
	const parts = prompt.replace(/[，、。！,.!\s]+$/, '').split(/\s*[，、。！,.!\n]+\s*/)
	return parts.every((part) => followup.test(part))
}
