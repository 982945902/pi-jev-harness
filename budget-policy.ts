import {
	levels,
	type Family,
	type Level,
	type Policy,
	type Preferences,
	type Signals,
	type Target
} from './budget-types.ts'

const families: readonly Family[] = ['luna', 'terra', 'sol', 'astra']

const routes: Record<Policy, Record<Level, Family>> = {
	economy: { low: 'luna', medium: 'terra', high: 'sol', xhigh: 'sol', max: 'sol' },
	balanced: { low: 'terra', medium: 'sol', high: 'sol', xhigh: 'sol', max: 'astra' },
	quality: { low: 'sol', medium: 'sol', high: 'astra', xhigh: 'astra', max: 'astra' }
}

// Short-context USD per million tokens. Input excludes the reusable prefix.
const prices = {
	astra: { input: 8, cached: 0.4 },
	sol: { input: 2, cached: 0.1 },
	terra: { input: 1, cached: 0.05 },
	luna: { input: 0.1, cached: 0.01 }
}

const rounds = { one: 1, few: 3, several: 10, many: 16 }

type Usage = { input: number; cached: number }

function keepCache(current: Family, next: Family, signals: Signals, { input, cached }: Usage) {
	if (!cached || current === next) return false
	const from = prices[current]
	const to = prices[next]
	// Avoid moving a prefix-heavy, context-dependent turn even to a very cheap family.
	if (signals.context >= 0.5 && cached >= 8192 && cached >= 4 * input) return true
	if (to.input > from.input) return false
	const n = rounds[signals.rounds]
	const stay = n * (input * from.input + cached * from.cached)
	// Pay once to rebuild the prefix, then read it warm on subsequent requests.
	const move = n * input * to.input + cached * (to.input + (n - 1) * to.cached)
	return stay <= move
}

function preferred(policy: Policy, signals: Signals): Family {
	const { level, gain } = signals
	if (policy === 'quality' && gain >= 0.5) return 'astra'
	if (policy === 'balanced' && gain >= 0.75 && levels.indexOf(level) >= levels.indexOf('high'))
		return 'astra'
	if (gain >= 0.7 && (level === 'low' || level === 'medium')) return 'sol'
	return routes[policy][level]
}

// Prefer the nearest capable family, independent of registry order.
function resolve(model: Family, available: readonly Family[]) {
	const rank = families.indexOf(model)
	return (
		families.find((family, i) => i >= rank && available.includes(family)) ??
		families.findLast((family) => available.includes(family))
	)
}

export function chooseBudget(
	current: Target,
	prefs: Preferences,
	signals: Signals,
	available: readonly Family[],
	usage: Usage
): { target: Target; reason: string } {
	if (prefs.mode === 'off') return { target: current, reason: 'off' }
	const model = prefs.once?.model ?? prefs.lock.model
	const effort = prefs.once?.effort ?? prefs.lock.effort
	if (model && !available.includes(model)) return { target: current, reason: 'unavailable' }

	const continuation = signals.continuation >= 0.7 || signals.context >= 0.8
	const risk = signals.risk >= 0.7
	let family = continuation ? current.model : preferred(prefs.policy, signals)
	let level = continuation ? current.effort : signals.level
	let reason: string = continuation ? 'continuation' : prefs.policy
	if (!continuation && level === 'max' && prefs.policy !== 'quality') level = 'xhigh'
	if (risk) {
		if (family === 'luna' || family === 'terra') family = 'sol'
		if (current.model === 'astra') family = 'astra'
		if (level === 'low' || level === 'medium') level = 'high'
		if (levels.indexOf(current.effort) > levels.indexOf(level)) level = current.effort
		reason = 'risk'
	}

	let selected = model ?? resolve(family, available)
	if (!selected) return { target: current, reason: 'unavailable' }
	// A free effort adjustment takes priority, even on a cold prefix. Only cross
	// families at the floor or ceiling (or when the user has fixed effort).
	if (!model && !effort && selected !== current.model && available.includes(current.model)) {
		const upgrade = families.indexOf(selected) > families.indexOf(current.model)
		const ceiling = prefs.policy === 'quality' ? 'max' : 'xhigh'
		if (upgrade && levels.indexOf(level) >= levels.indexOf('high')) {
			level = levels.indexOf(current.effort) > levels.indexOf(ceiling) ? current.effort : ceiling
		}
		const boundary = upgrade ? ceiling : 'low'
		const atCeiling =
			upgrade &&
			levels.indexOf(current.effort) >= levels.indexOf(ceiling) &&
			level === current.effort
		if (!atCeiling && (current.effort !== boundary || level !== boundary)) {
			selected = current.model
			reason = 'effort-first'
		}
	}
	if (
		!model &&
		!risk &&
		available.includes(current.model) &&
		keepCache(current.model, selected, signals, usage)
	) {
		selected = current.model
		reason = 'cache'
	}
	if (prefs.once) reason = 'once'
	else if (model || effort) reason = 'lock'
	return { target: { model: selected, effort: effort ?? level }, reason }
}

const followup =
	/^(?:好[的啊]?|可以|同意|没问题|确认|继续(?:吧|做|执行|推进)?|推进吧?|开始吧?|执行吧?|就这么办|下一步|ok(?:ay)?|yes|sure|continue|proceed|go ahead|keep going|do it)$/i

export function isContinuation(text: string): boolean {
	const prompt = text.trim()
	if (!prompt || prompt.length > 64) return false
	const parts = prompt.replace(/[，、。！,.!\s]+$/, '').split(/\s*[，、。！,.!\n]+\s*/)
	return parts.every((part) => followup.test(part))
}
