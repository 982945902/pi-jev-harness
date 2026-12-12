import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { JSON_POINTER, select } from './evidence.ts'
import { readProjectJson } from './json-source.ts'
import type { Harness } from './types.ts'

function parameters(z: ExtensionAPI['zod']) {
	return z
		.object({
			before: z.string().min(1).max(1024).describe('Project-relative JSON file before the change'),
			after: z.string().min(1).max(1024).describe('Project-relative JSON file after the change'),
			path: z
				.string()
				.max(256)
				.regex(JSON_POINTER)
				.describe('JSON Pointer to the collection in both files, default root')
				.optional(),
			key: z
				.string()
				.min(1)
				.max(256)
				.regex(JSON_POINTER)
				.describe(
					'Required for arrays only. JSON Pointer to a string, number or boolean ID in each record'
				)
				.optional(),
			ignore: z
				.array(z.string().min(1).max(256).regex(JSON_POINTER))
				.max(32)
				.describe('Pointers relative to each array record or to the selected object')
				.optional(),
			limit: z
				.number()
				.int()
				.min(1)
				.max(40)
				.describe('Maximum evidence rows, default 10')
				.optional()
		})
		.strict()
}

type Id = string | number | boolean

type Entry = { pointer: string; value: unknown; count: number }

type Pair = { before?: Entry; after?: Entry }

type Preview = { value: unknown } | { preview: string; type: string }

type Citation = { pointer: string; count: number; sample: Preview }

type Row = {
	kind: 'added' | 'removed' | 'changed' | 'ambiguous'
	key?: Preview
	reason?: 'duplicate' | 'missing' | 'invalid'
	before?: Citation
	after?: Citation
}

export type DiffDetails = {
	counts: Record<Row['kind'] | 'unchanged', number>
	rows: Row[]
	truncated: boolean
}

function preview(value: unknown): Preview {
	const text = JSON.stringify(value)
	return text.length <= 256
		? { value }
		: { preview: text.slice(0, 256), type: Array.isArray(value) ? 'array' : typeof value }
}

function cite(entry: Entry): Citation {
	return { pointer: entry.pointer, count: entry.count, sample: preview(entry.value) }
}

function pointer(path: string, field: string): string {
	return `${path}/${field.replaceAll('~', '~0').replaceAll('/', '~1')}`
}

// Both snapshots are private. Delete ignored fields after reading the ID. Array holes
// retain source indices and are skipped by the same own-key walk as object fields.
function omit(value: unknown, paths: string[]) {
	for (const path of paths) {
		const split = path.lastIndexOf('/')
		const parent = select(value, path.slice(0, split))
		const field = path
			.slice(split + 1)
			.replaceAll('~1', '/')
			.replaceAll('~0', '~')
		if (
			parent &&
			typeof parent === 'object' &&
			Object.hasOwn(parent, field) &&
			!(Array.isArray(parent) && field === 'length')
		)
			Reflect.deleteProperty(parent, field)
	}
}

function equal(a: unknown, b: unknown, depth = 0): boolean {
	if (a === b) return true
	if (
		!a ||
		!b ||
		typeof a !== 'object' ||
		typeof b !== 'object' ||
		Array.isArray(a) !== Array.isArray(b)
	)
		return false
	if (depth >= 512) throw new Error('JSON comparison exceeds 512 nesting levels')
	const fields = Object.keys(a)
	if (fields.length !== Object.keys(b).length) return false
	for (const field of fields) {
		if (!Object.hasOwn(b, field) || !equal(Reflect.get(a, field), Reflect.get(b, field), depth + 1))
			return false
	}
	return true
}

function evidence(limit: number) {
	const counts = { added: 0, removed: 0, changed: 0, unchanged: 0, ambiguous: 0 }
	const details: DiffDetails = { counts, rows: [], truncated: false }
	let budget = 16000

	function record(kind: Row['kind'], pair: Pair, id?: Id, reason?: Row['reason']) {
		counts[kind]++
		if (details.rows.length >= limit || !budget) {
			details.truncated = true
			return
		}
		const row: Row = { kind }
		if (id !== undefined) row.key = preview(id)
		if (reason) row.reason = reason
		if (pair.before) row.before = cite(pair.before)
		if (pair.after) row.after = cite(pair.after)
		const size = JSON.stringify(row).length
		if (size > budget) {
			details.truncated = true
			return
		}
		budget -= size
		details.rows.push(row)
	}

	return { details, record }
}

function compare(
	before: unknown,
	after: unknown,
	path: string,
	key: string | undefined,
	ignore: string[],
	limit: number,
	signal?: AbortSignal
): DiffDetails {
	const { details, record } = evidence(limit)
	const pairs = new Map<Id, Pair>()

	function index(side: keyof Pair, collection: unknown) {
		signal?.throwIfAborted()
		if (!collection || typeof collection !== 'object')
			throw new Error(`Expected object or array at ${side} path ${JSON.stringify(path)}`)
		if (Array.isArray(collection) !== (key !== undefined))
			throw new Error('Supply key for arrays only. Both collections must have the same shape.')
		if (key === undefined) omit(collection, ignore)
		for (const field of Object.keys(collection)) {
			const value: unknown = Reflect.get(collection, field)
			const id = key === undefined ? field : select(value, key)
			if (key !== undefined) omit(value, ignore)
			const entry = { pointer: pointer(path, field), value, count: 1 }
			if (typeof id !== 'string' && typeof id !== 'number' && typeof id !== 'boolean') {
				record('ambiguous', { [side]: entry }, undefined, id === undefined ? 'missing' : 'invalid')
				continue
			}
			const pair = pairs.get(id)
			if (!pair) pairs.set(id, { [side]: entry })
			else if (pair[side]) pair[side].count++
			else pair[side] = entry
		}
	}

	index('before', before)
	index('after', after)
	for (const [id, pair] of pairs) {
		const { before: left, after: right } = pair
		if ((left && left.count > 1) || (right && right.count > 1))
			record('ambiguous', pair, id, 'duplicate')
		else if (!left) record('added', pair, id)
		else if (!right) record('removed', pair, id)
		else if (!equal(left.value, right.value)) record('changed', pair, id)
		else details.counts.unchanged++
	}
	return details
}

export function registerDiff(pi: ExtensionAPI, h: Harness): void {
	pi.registerTool({
		name: 'jev_diff',
		label: 'Jev diff',
		description:
			'Compare two local JSON objects by property or array records by typed key. Counts every distinct key once, including duplicate groups as ambiguous, plus one ambiguity per missing or invalid ID. Shows bounded changed, added, removed and ambiguous evidence with original pointers and first samples. Nested arrays are positional.',
		approval: 'read',
		loadMode: 'essential',
		parameters: parameters(pi.zod),
		async execute(_id, input, signal, _onUpdate, ctx) {
			if (h.config.mode !== 'on') throw new Error('jev_diff requires Jev harness mode on')
			const { path = '', key, ignore = [], limit = 10 } = input
			const before = select(await readProjectJson(ctx.cwd, input.before, signal), path)
			const after = select(await readProjectJson(ctx.cwd, input.after, signal), path)
			const details = compare(before, after, path, key, ignore, limit, signal)
			const summary = Object.entries(details.counts)
				.map(([kind, count]) => `${kind}=${count}`)
				.join(' ')
			const text = [
				summary + (details.truncated ? ' (evidence truncated)' : ''),
				...details.rows.map((row) => JSON.stringify(row))
			].join('\n')
			return { content: [{ type: 'text' as const, text }], details }
		}
	})
}
