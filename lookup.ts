import type { Outcome, Plan } from './batch-runner.ts'
import type { select } from './evidence.ts'

export type Projection = {
	id: string
	path: string
	key: string
	fields?: Record<string, string> | undefined
}

type Key = string | number | boolean

export type LookupOptions = {
	limit: number
	keys?: Key[] | undefined
	compare?: string[] | undefined
}

type Evidence = { source: string; path: string; value: unknown; missing?: string[] }

type Join = {
	groups: Map<Key, Evidence[]>
	unmatched: Evidence[]
	maxChars: number
	options: LookupOptions
	pick: typeof select
}

// These helpers are embedded in the JS eval call. Keep their dependencies explicit.
export function projectRows(
	selected: unknown,
	{ id, path, key, fields }: Projection,
	{ groups, unmatched, maxChars, options, pick }: Join
) {
	const rows = Array.isArray(selected) ? selected : [selected]
	const columns = fields && Object.entries(fields)
	let remaining = maxChars
	let returned = 0
	let incomplete = 0
	let noKey = 0
	let filtered = 0
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]
		const match = pick(row, key)
		const valid =
			typeof match === 'string' || typeof match === 'number' || typeof match === 'boolean'
		if (!valid) noKey++
		// For a targeted query the group map is pre-seeded with exactly the requested keys.
		if (options.keys && (!valid || !groups.has(match))) {
			filtered++
			continue
		}
		if (returned >= options.limit || remaining <= 0) {
			if (options.keys) continue
			break
		}
		const record: Evidence = {
			source: id,
			path: Array.isArray(selected) ? `${path}/${i}` : path,
			value: row
		}
		if (columns) {
			const entries = columns.map(([label, pointer]) => [label, pick(row, pointer)] as const)
			const missing = entries.filter(([, field]) => field === undefined).map(([label]) => label)
			if (missing.length) record.missing = missing
			record.value = Object.fromEntries(entries.filter(([, field]) => field !== undefined))
		}
		remaining -= JSON.stringify([match, record]).length
		if (remaining < 0) continue
		returned++
		if (record.missing) incomplete++
		if (!valid) unmatched.push(record)
		else {
			const group = groups.get(match)
			if (group) group.push(record)
			else groups.set(match, [record])
		}
	}
	const omitted = rows.length - filtered - returned
	return {
		status: omitted || incomplete || noKey ? 'partial' : 'ok',
		total: rows.length,
		returned,
		filtered,
		omitted,
		incomplete,
		noKey
	}
}

export function compareRows(
	records: Evidence[],
	pointers: string[] | undefined,
	sources: { id: string; omitted?: number; noKey?: number; truncated?: boolean }[],
	pick: typeof select,
	canonical: (key: string, value: unknown) => unknown
) {
	const counts = new Map<string, number>()
	for (const { source } of records) counts.set(source, (counts.get(source) ?? 0) + 1)
	const missing: string[] = []
	const unknown: string[] = []
	const duplicates: string[] = []
	for (const source of sources) {
		const count = counts.get(source.id) ?? 0
		if (count > 1) duplicates.push(source.id)
		if (source.omitted !== 0 || source.truncated || source.noKey) unknown.push(source.id)
		else if (!count) missing.push(source.id)
	}
	const coverage = { missing, unknown, duplicates }
	if (!pointers) return coverage
	const complete = !(missing.length || unknown.length || duplicates.length)
	const differences: string[] = []
	const unresolved: string[] = []
	if (complete) {
		for (const path of pointers) {
			const values = records.map(({ value }) => pick(value, path))
			if (values.includes(undefined)) unresolved.push(path)
			else if (new Set(values.map((value) => JSON.stringify(value, canonical))).size > 1)
				differences.push(path)
		}
	}
	if (!complete || unresolved.length)
		return { ...coverage, status: 'unknown', differences, unresolved }
	return { ...coverage, status: differences.length ? 'fail' : 'pass', differences, unresolved }
}

/** The same tool result may supply multiple independent projections. */
export function joinSources(
	plan: Plan,
	outcomes: Outcome[],
	projections: Projection[],
	options: LookupOptions,
	pick: typeof select,
	project: typeof projectRows,
	compare: typeof compareRows,
	canonical: (key: string, value: unknown) => unknown
) {
	const groups = new Map<Key, Evidence[]>()
	for (const key of options.keys ?? []) groups.set(key, [])
	const unmatched: Evidence[] = []
	const join = { groups, unmatched, maxChars: plan.maxChars, options, pick }
	const sources = projections.map((projection, index) => {
		const { id, path, key } = projection
		const slot = plan.indices[index]!
		const origin = plan.calls[slot]!
		const { status, ms, result, error } = outcomes[slot]!
		const info = {
			id,
			name: origin.name,
			ms,
			path,
			key,
			sharedWith: id === origin.id ? undefined : origin.id
		}
		if (status !== 'ok') return { ...info, status, error }
		let value = result
		if (typeof value === 'string') {
			try {
				value = JSON.parse(value)
			} catch {
				return { ...info, status: 'error', error: 'Expected structured content or JSON text.' }
			}
		}
		const selected = pick(value, path)
		if (selected === undefined)
			return { ...info, status: 'error', error: 'Source path is missing.' }
		const data = project(selected, projection, join)
		const truncated =
			!!value &&
			typeof value === 'object' &&
			(Reflect.get(value, 'truncated') === true ||
				Reflect.get(value, 'hasMore') === true ||
				Reflect.get(value, 'partial') === true ||
				Reflect.get(value, 'status') === 'partial')
		return { ...info, ...data, status: truncated ? 'partial' : data.status, truncated }
	})
	const matches = Array.from(groups, ([key, records]) => ({
		key,
		records,
		...compare(records, options.compare, sources, pick, canonical)
	}))
	return { sources, groups: matches, unmatched }
}
