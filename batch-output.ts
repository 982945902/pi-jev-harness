import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import type { Outcome } from './batch-runner.ts'
import { JSON_POINTER, type select } from './evidence.ts'

type Filter = {
	field: string
	gt?: number | undefined
	gte?: number | undefined
	lt?: number | undefined
	lte?: number | undefined
	eq?: string | number | boolean | undefined
}

export type Output = { source: string; path: string; filter?: Filter | undefined }

export function outputSchema(z: ExtensionAPI['zod']) {
	const filter = z
		.object({
			field: z.string().max(200).regex(JSON_POINTER),
			gt: z.number().optional(),
			gte: z.number().optional(),
			lt: z.number().optional(),
			lte: z.number().optional(),
			eq: z.union([z.string(), z.number(), z.boolean()]).optional()
		})
		.strict()
		.refine(
			(value) => Object.values(value).filter((v) => v !== undefined).length === 2,
			'Choose exactly one filter operator.'
		)
	return z
		.object({
			source: z.string().min(1).max(60),
			path: z.string().max(200).regex(JSON_POINTER).default(''),
			filter: filter.optional()
		})
		.strict()
}

export function filterRows(
	rows: unknown[],
	path: string,
	filter: Filter,
	maxChars: number,
	pick: typeof select
) {
	const records = []
	let matched = 0
	let unknown = 0
	for (const [index, row] of rows.entries()) {
		const value = pick(row, filter.field)
		if (value === undefined || (filter.eq === undefined && typeof value !== 'number')) {
			unknown++
			continue
		}
		if (filter.eq !== undefined && filter.eq !== value) continue
		if (typeof value === 'number') {
			if (filter.gt !== undefined && value <= filter.gt) continue
			if (filter.gte !== undefined && value < filter.gte) continue
			if (filter.lt !== undefined && value >= filter.lt) continue
			if (filter.lte !== undefined && value > filter.lte) continue
		}
		matched++
		if (maxChars <= 0) continue
		const record = { path: `${path}/${index}`, value: row }
		maxChars -= JSON.stringify(record).length
		if (maxChars >= 0) records.push(record)
	}
	const omitted = matched - records.length
	return {
		status: unknown || omitted ? 'partial' : 'ok',
		total: rows.length,
		matched,
		unknown,
		omitted,
		records
	}
}

export function chooseOutput(
	{ source, path, filter }: Output,
	outcome: Outcome,
	maxChars: number,
	pick: typeof select,
	filterValues: typeof filterRows
) {
	const info = { source, path }
	if (outcome.status !== 'ok') return { ...info, status: outcome.status, error: outcome.error }
	let data = outcome.result
	if (typeof data === 'string') {
		try {
			data = JSON.parse(data)
		} catch {
			if (path || filter) return { ...info, status: 'error', error: 'Expected complete JSON.' }
		}
	}
	const value = pick(data, path)
	if (value === undefined) return { ...info, status: 'error', error: 'Missing output path.' }
	if (filter) {
		if (!Array.isArray(value))
			return { ...info, status: 'error', error: 'Filtering requires an array.' }
		return { ...info, ...filterValues(value, path, filter, maxChars, pick) }
	}
	const text = typeof value === 'string' ? value : JSON.stringify(value)
	if (text.length > maxChars)
		return {
			...info,
			status: 'partial',
			preview: text.slice(0, maxChars),
			omittedChars: text.length - maxChars
		}
	return { ...info, status: 'ok', value }
}
