import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { JSON_POINTER, select } from './evidence.ts'
import { readProjectJson } from './json-source.ts'
import { short, type Harness } from './types.ts'

const ISO =
	/^(\d{4}-\d\d-(\d\d))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

const PREVIEW = 160

type Source = {
	id: string
	source: string
	path?: string | undefined
	time: string
	value?: string | undefined
}

type Coverage = Source & { rows: number; invalid: number; duplicateTimes: number; omitted: number }

type Point = { id: string; index: number; timeMs: number }

type Event = Point & {
	value: string
	clipped: boolean
	preceding: (Point & { deltaMs: number })[]
}

export type TimelineDetails = {
	windowMs: number
	sources: Coverage[]
	events: Event[]
	omitted: number
}

function timestamp(value: unknown): number | undefined {
	if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
	if (typeof value !== 'string') return undefined
	const match = ISO.exec(value)
	if (!match) return undefined
	const time = Date.parse(value)
	if (!Number.isFinite(time)) return undefined
	// Date.parse normalizes dates such as February 30 into the following month.
	const day = Number(match[2])
	if (day > 28 && new Date(match[1]!).getUTCDate() !== day) return undefined
	return time
}

// Only a source's earliest `limit` rows can appear in the global prefix. Keep ties in row order.
function insert(points: Point[], limit: number, id: string, index: number, timeMs: number) {
	if (points.length === limit && points[limit - 1]!.timeMs <= timeMs) return
	let lo = 0
	let hi = points.length
	while (lo < hi) {
		const mid = (lo + hi) >>> 1
		if (points[mid]!.timeMs <= timeMs) lo = mid + 1
		else hi = mid
	}
	if (points.length === limit) points.pop()
	points.splice(lo, 0, { id, index, timeMs })
}

async function scan(cwd: string, spec: Source, limit: number, signal?: AbortSignal) {
	const { id, source, path = '', time, value = '' } = spec
	const data = select(await readProjectJson(cwd, source, signal), path)
	if (!Array.isArray(data))
		throw new Error(`Expected an array in ${JSON.stringify(source)} at ${JSON.stringify(path)}.`)
	const rows: unknown[] = data
	const seen = new Set<number>()
	const points: Point[] = []
	let invalid = 0
	for (const [index, row] of rows.entries()) {
		const timeMs = timestamp(select(row, time))
		if (timeMs === undefined) {
			invalid++
			continue
		}
		seen.add(timeMs)
		insert(points, limit, id, index, timeMs)
	}
	const valid = rows.length - invalid
	const coverage: Coverage = {
		...spec,
		rows: rows.length,
		invalid,
		duplicateTimes: valid - seen.size,
		omitted: valid
	}
	const candidates = points.map((point) => {
		const selected = select(rows[point.index], value)
		const text = selected === undefined ? '<missing>' : JSON.stringify(selected)
		return { ...point, value: short(text, PREVIEW), clipped: text.length > PREVIEW }
	})
	return { coverage, candidates }
}

function align(points: Omit<Event, 'preceding'>[], windowMs: number): Event[] {
	const latest = new Map<string, Point>()
	let earlier = 0
	return points.map((point) => {
		// Advance only after a timestamp group ends. Ties never imply precedence.
		while (points[earlier]!.timeMs < point.timeMs) {
			const { id, index, timeMs } = points[earlier++]!
			latest.set(id, { id, index, timeMs })
		}
		const preceding: Event['preceding'] = []
		for (const previous of latest.values()) {
			const deltaMs = point.timeMs - previous.timeMs
			if (previous.id !== point.id && deltaMs <= windowMs) preceding.push({ ...previous, deltaMs })
		}
		return { ...point, preceding }
	})
}

function render({ windowMs, sources, events, omitted }: TimelineDetails): string {
	const lines = [
		`${events.length} events shown · ${omitted} valid events omitted · nearest strictly earlier event per other source within ${windowMs} ms · timing alone does not establish cause`
	]
	for (const s of sources) {
		lines.push(
			`${JSON.stringify(s.id)} ${short(JSON.stringify(s.source), 160)} at ${JSON.stringify(s.path ?? '')} · ${s.rows} rows · ${s.invalid} invalid times · ${s.duplicateTimes} repeated times · ${s.omitted} omitted`
		)
	}
	for (const event of events) {
		const before = event.preceding.map(
			(p) => `${JSON.stringify(p.id)}[${p.index}] ${p.deltaMs} ms earlier`
		)
		lines.push(
			`${event.timeMs} ms ${JSON.stringify(event.id)}[${event.index}] ${event.value}${before.length ? ` ← ${before.join(', ')}` : ''}`
		)
	}
	return lines.join('\n')
}

function parameters(z: ExtensionAPI['zod']) {
	const pointer = z.string().max(160).regex(JSON_POINTER, 'Expected a valid JSON Pointer.')
	const source = z
		.object({
			id: z.string().trim().min(1).max(32).describe('Unique source label'),
			source: z.string().min(1).max(1024).describe('Project-relative JSON file up to 4 MiB'),
			path: pointer.optional().describe('JSON Pointer to the rows array (default root)'),
			time: pointer.describe(
				'Row JSON Pointer to epoch milliseconds or ISO YYYY-MM-DDTHH:mm:ss with optional 1–3 fractional digits and required Z or ±HH:mm'
			),
			value: pointer
				.optional()
				.describe('Row JSON Pointer for the 160-character JSON preview (default whole row)')
		})
		.strict()
	return z
		.object({
			sources: z.array(source).min(2).max(6),
			windowMs: z
				.number()
				.int()
				.min(0)
				.describe('Maximum age in milliseconds of each earlier match, inclusive'),
			limit: z
				.number()
				.int()
				.min(1)
				.max(40)
				.optional()
				.describe('Earliest valid events to return across all sources (default 20)')
		})
		.strict()
}

export function registerTimeline(pi: ExtensionAPI, h: Harness): void {
	pi.registerTool({
		name: 'jev_timeline',
		label: 'Jev timeline',
		description:
			'Align local JSON event arrays chronologically with zero-based row citations. Show the nearest strictly earlier event from each other source within windowMs. Repeated timestamps are counted per source and kept in row order. The last tied row represents its time for later events. No causal inference or network calls.',
		approval: 'read',
		loadMode: 'essential',
		parameters: parameters(pi.zod),
		async execute(_id, { sources, windowMs, limit = 20 }, signal, _onUpdate, ctx) {
			if (h.config.mode !== 'on') throw new Error('jev_timeline requires Jev mode on.')
			if (new Set(sources.map((s) => s.id)).size !== sources.length)
				throw new Error('Expected unique source IDs.')
			const coverage: Coverage[] = []
			const points: Omit<Event, 'preceding'>[] = []
			for (const source of sources) {
				const { coverage: stats, candidates } = await scan(ctx.cwd, source, limit, signal)
				coverage.push(stats)
				points.push(...candidates)
			}
			points.sort((a, b) => a.timeMs - b.timeMs)
			if (points.length > limit) points.length = limit
			let omitted = 0
			for (const stats of coverage) {
				for (const point of points) if (point.id === stats.id) stats.omitted--
				omitted += stats.omitted
			}
			const details: TimelineDetails = {
				windowMs,
				sources: coverage,
				events: align(points, windowMs),
				omitted
			}
			return { content: [{ type: 'text', text: render(details) }], details }
		}
	})
}
