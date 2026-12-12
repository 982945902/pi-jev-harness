import { executionFailure, type Run } from './lib.ts'

type Trial = Pick<Run, 'id' | 'run'> & Partial<Record<Run['arm'], Run>>

type Comparison = {
	cells: (number | string)[]
	valid: number
	before: number
	after: number
	regressions: number
}

function outcome(run: Run) {
	if (run.timedOut) return 'timeout'
	if (executionFailure(run)) return 'error'
	if (run.jsonValid === false) return 'invalid JSON'
	if (!run.jsonValid || !run.factScores.length) return 'unscored'
	return run.pass ? 'pass' : 'miss'
}

function measured(run: Run): run is Run & { decisionRounds: number } {
	const result = outcome(run)
	return (result === 'pass' || result === 'miss') && run.decisionRounds !== undefined
}

function row(...cells: (number | string)[]): string {
	return `| ${cells.join(' | ')} |`
}

function summary(label: string, runs: Run[]) {
	const results = runs.map(outcome)
	const count = (status: string) => results.filter((result) => result === status).length
	const pass = count('pass')
	const total = (key: keyof Run) => {
		let sum = 0
		for (const run of runs) {
			const value = run[key]
			if (typeof value !== 'number') return undefined
			sum += value
		}
		return runs.length ? sum : undefined
	}
	const quality = row(
		label,
		runs.length,
		runs.length ? `${pass} (${((100 * pass) / runs.length).toFixed(1)}%)` : '—',
		pass + count('miss'),
		count('miss'),
		count('invalid JSON'),
		count('unscored'),
		count('error'),
		count('timeout'),
		total('decisionRounds') ?? '—',
		total('toolCalls') ?? '—',
		total('modelCalls') ?? '—',
		total('searchAttempts') ?? '—',
		total('searchUses') ?? '—',
		total('searchFallbacks') ?? '—'
	)
	const tokens = total('jevTokens')
	const costs = row(
		label,
		total('wallMs') ?? '—',
		total('inputTokens') ?? '—',
		total('outputTokens') ?? '—',
		total('cacheRead') ?? '—',
		total('cacheWrite') ?? '—',
		total('modelCost')?.toFixed(6) ?? '—',
		total('jevCalls') ?? '—',
		total('jevErrors') ?? '—',
		total('jevMs') ?? '—',
		tokens ?? '—',
		tokens === undefined ? '—' : ((tokens * 0.042) / 1_000_000).toFixed(6)
	)
	return { quality, costs }
}

function compare(
	trials: Trial[],
	from: 'plain' | 'local',
	to: 'local' | 'judged',
	correctOnly = false
): Comparison {
	let matched = 0
	let valid = 0
	let before = 0
	let after = 0
	let regressions = 0
	let improvements = 0
	for (const trial of trials) {
		const left = trial[from]
		const right = trial[to]
		if (!left || !right) continue
		const passed = outcome(left) === 'pass'
		const passes = outcome(right) === 'pass'
		if (correctOnly && !(passed && passes)) continue
		matched++
		if (passed && !passes) regressions++
		if (!passed && passes) improvements++
		if (!measured(left) || !measured(right)) continue
		valid++
		before += left.decisionRounds
		after += right.decisionRounds
	}
	const delta = (improvements - regressions) * 100
	const cells = [
		matched,
		matched ? `${(delta / matched).toFixed(1)} pp` : '—',
		regressions,
		improvements,
		valid,
		`${before} → ${after}`,
		before ? `${((1 - after / before) * 100).toFixed(1)}%` : 'unavailable'
	]
	return { cells, valid, before, after, regressions }
}

function target(trials: Trial[], runs: Run[], primary: Comparison): string {
	if (
		!trials.length ||
		primary.valid !== trials.length ||
		trials.some((trial) => !trial.plain || !measured(trial.plain))
	)
		return 'insufficient data (incomplete or invalid ABC trials)'
	if (!primary.before) return 'insufficient data (zero B rounds)'
	if (!trials.some((trial) => trial.judged?.searchUses))
		return 'insufficient data (no C search use)'
	if (runs.some((run) => run.jevErrors)) return 'not met (Jev errors)'
	if (primary.regressions) return 'not met (B pass → C failure)'
	return primary.after * 10 <= primary.before * 7 ? 'met on this sample' : 'not met'
}

function detail(trial: Trial): string {
	const describe = (run?: Run) =>
		run ? `${outcome(run)} / ${run.decisionRounds ?? '—'}` : 'missing'
	const { plain, local, judged } = trial
	const delta =
		local && judged && measured(local) && measured(judged)
			? judged.decisionRounds - local.decisionRounds
			: '—'
	let change = '—'
	if (local && judged) {
		const before = outcome(local) === 'pass'
		const after = outcome(judged) === 'pass'
		if (before !== after) change = before ? 'regression' : 'improvement'
	}
	return row(
		trial.id.replaceAll('|', '\\|'),
		trial.run,
		describe(plain),
		describe(local),
		describe(judged),
		delta,
		change
	)
}

// Resample whole cases, not individual repeats. Keep offline reports deterministic.
function uncertainty(trials: Trial[]) {
	const cases = new Map<string, { before: number; after: number; change: number; n: number }>()
	for (const { id, local, judged } of trials) {
		if (!local || !judged || !measured(local) || !measured(judged))
			return 'No paired interval: incomplete B/C trials.'
		const group = cases.get(id) ?? { before: 0, after: 0, change: 0, n: 0 }
		group.before += local.decisionRounds
		group.after += judged.decisionRounds
		group.change += Number(judged.pass) - Number(local.pass)
		group.n++
		cases.set(id, group)
	}
	const groups = [...cases.values()]
	if (groups.length < 10) return 'Fewer than 10 distinct cases: point estimates only.'
	const changes: number[] = []
	const savings: number[] = []
	let seed = 1789
	for (let sample = 0; sample < 4000; sample++) {
		let before = 0,
			after = 0,
			change = 0,
			n = 0
		for (let i = 0; i < groups.length; i++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
			const group = groups[Math.floor((seed / 4294967296) * groups.length)]!
			before += group.before
			after += group.after
			change += group.change
			n += group.n
		}
		if (before) savings.push(1 - after / before)
		changes.push(change / n)
	}

	function interval(values: number[], unit: string) {
		if (values.length !== 4000) return 'unavailable (zero baseline in resamples)'
		values.sort((a, b) => a - b)
		if (values[0] === values.at(-1)) return 'uninformative (no variation)'
		return `[${(values[100]! * 100).toFixed(1)}, ${(values[3899]! * 100).toFixed(1)}] ${unit}`
	}

	return `B→C paired case bootstrap (95%, ${groups.length} cases): reduction ${interval(savings, '%')}; pass Δ ${interval(changes, 'pp')}. Descriptive, not a non-inferiority claim.`
}

export function comparisonReport(runs: Run[]): string {
	const byKey = new Map<string, Trial>()
	for (const run of runs) {
		const key = JSON.stringify([run.id, run.run])
		const trial: Trial = byKey.get(key) ?? { id: run.id, run: run.run }
		trial[run.arm] = run
		byKey.set(key, trial)
	}
	const trials = [...byKey.values()]
	const primary = compare(trials, 'local', 'judged')
	const arms = [
		summary(
			'A plain',
			runs.filter((run) => run.arm === 'plain')
		),
		summary(
			'B local',
			runs.filter((run) => run.arm === 'local')
		),
		summary(
			'C judged',
			runs.filter((run) => run.arm === 'judged')
		)
	]
	return [
		`${runs.length} assignments across ${trials.length} case/repetition keys. Totals include failures and fallbacks in the assigned arm.`,
		'Rounds count assistant messages with tool calls. Jev cost uses $0.042/M tokens.',
		'',
		'| Arm | n | Pass | JSON scored | Misses | Invalid JSON | Unscored | Errors | Timeouts | Rounds | Tools | Model calls | Search attempted | Used | Abandoned |',
		`| --- |${' ---: |'.repeat(14)}`,
		...arms.map((arm) => arm.quality),
		'',
		'| Arm | Wall ms | Input | Output | Cache read | Cache write | Model $ | Jev calls | Jev errors | Jev ms | Jev tokens | Jev $ |',
		`| --- |${' ---: |'.repeat(11)}`,
		...arms.map((arm) => arm.costs),
		'',
		'Pass Δ covers matched assignments. Observed reduction = 1 − Σafter/Σbefore over scored pairs with measured rounds.',
		'',
		'| Comparison | Matched | Pass Δ | Regressions | Improvements | Valid pairs | Rounds | Observed reduction |',
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
		row('A→B', ...compare(trials, 'plain', 'local').cells),
		row('B→C primary', ...primary.cells),
		row('B→C both correct', ...compare(trials, 'local', 'judged', true).cells),
		'',
		`B→C descriptive point target (≥30%, 0 pp margin, no regressions) — ${target(trials, runs, primary)}.`,
		uncertainty(trials),
		'',
		'| Case | Repeat | A result / rounds | B result / rounds | C result / rounds | C − B rounds | B→C quality |',
		'| --- | ---: | --- | --- | --- | ---: | --- |',
		...trials.map(detail)
	].join('\n')
}
