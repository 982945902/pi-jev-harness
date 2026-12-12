import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { chooseOutput, filterRows, outputSchema, type Output } from './batch-output.ts'
import {
	decodeResponse,
	dispatch,
	runBatch,
	summarizeBatch,
	type Call,
	type Plan
} from './batch-runner.ts'
import { bindingsFor, resolveBindings } from './bindings.ts'
import { JSON_POINTER, select } from './evidence.ts'
import {
	compareRows,
	joinSources,
	projectRows,
	type LookupOptions,
	type Projection
} from './lookup.ts'
import { POINT_TOOLS, type Harness } from './types.ts'

const LOCAL_READS = new Set(['read', 'grep', 'glob', 'find', 'ls', ...POINT_TOOLS])

const GUIDANCE = [
	'For read-only calls use eval JS with just jev_batch({"calls":[{"id":"one","name":"read","args":{"path":"a.json:raw"}}]}). A later argument may use {"$ref":"one","path":"/items"}. Optional output selects {"source":"one","path":"/items","filter":{"field":"/cpu","gt":80}}.',
	'To compare JSON results use jev_lookup({"joinBy":"/id","keys":[42],"compare":["/state"],"sources":[{"id":"a","name":"read","args":{"path":"a.json:raw"},"path":"/items"},{"id":"b","name":"read","args":{"path":"b.json:raw"},"key":"/itemId","fields":{"state":"/status"}}]}). Use JSON Pointer paths. Both shortcuts take strict JSON and print automatically.'
].join('\n')

function schemas(z: ExtensionAPI['zod']) {
	const options = {
		concurrency: z.number().int().min(1).max(8).default(4),
		timeoutMs: z.number().int().min(1).max(120000).default(15000),
		maxChars: z.number().int().min(1).max(16000).default(4000)
	}
	const call = {
		id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,59}$/),
		name: z.string().trim().min(1).max(160),
		args: z.record(z.string(), z.unknown())
	}
	const pointer = z.string().max(200).regex(JSON_POINTER)
	const source = z
		.object({
			...call,
			path: pointer.default(''),
			key: pointer.optional(),
			fields: z
				.record(z.string().min(1).max(60), pointer)
				.refine(
					(fields) => Object.keys(fields).length >= 1 && Object.keys(fields).length <= 16,
					'Provide 1–16 fields.'
				)
				.optional()
		})
		.strict()
	return {
		batch: z
			.object({
				...options,
				calls: z.array(z.object(call).strict()).min(1).max(16),
				output: outputSchema(z).optional()
			})
			.strict(),
		lookup: z
			.object({
				...options,
				sources: z.array(source).min(2).max(8),
				joinBy: pointer.optional(),
				keys: z
					.array(z.union([z.string().max(256), z.number(), z.boolean()]))
					.min(1)
					.max(25)
					.optional(),
				compare: z.array(pointer).min(1).max(16).optional(),
				limit: z.number().int().min(1).max(25).default(10)
			})
			.strict()
	}
}

// Object member order is insignificant. Array order and scalar types are significant.
function canonical(_key: string, value: unknown) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return value
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, Reflect.get(value, key)])
	)
}

function planCalls(
	pi: ExtensionAPI,
	calls: Call[],
	options: Pick<Plan, 'concurrency' | 'maxChars' | 'timeoutMs'>,
	allowRefs: boolean
): Plan {
	const enabled = new Set(pi.getActiveTools())
	if (!enabled.has('eval')) throw new Error('The eval tool is disabled.')
	const tools = new Map(pi.getAllTools().map((item) => [item.name, item]))
	const ids = new Map<string, number>()
	const slots = new Map<string, number>()
	const unique: Plan['calls'] = []
	const indices = calls.map(({ id, name, args }) => {
		if (ids.has(id)) throw new Error(`Duplicate ID: ${id}`)
		const tool = tools.get(name)
		const readOnlyMcp =
			name.startsWith('mcp__') && tool?.mcpServerName && tool.mcpReadOnlyHint === true
		if (!enabled.has(name) || !tool || !(LOCAL_READS.has(name) || readOnlyMcp))
			throw new Error(`Not an enabled read-only tool: ${name}`)
		const refs = allowRefs ? bindingsFor(args, ids) : []
		const key = JSON.stringify([name, args], canonical)
		const slot = slots.get(key) ?? unique.length
		if (slot === unique.length) {
			slots.set(key, slot)
			unique.push({ id, name, args, refs })
		}
		ids.set(id, slot)
		return slot
	})
	const { concurrency, timeoutMs, maxChars } = options
	return {
		calls: unique,
		indices,
		concurrency,
		timeoutMs,
		maxChars: Math.min(maxChars, Math.floor(32000 / calls.length))
	}
}

function literal(data: unknown) {
	// Preserve all JSON keys (including __proto__) as data, never object-literal syntax.
	return `JSON.parse(${JSON.stringify(JSON.stringify(data))})`
}

// OMP's object printer collapses nested evidence, including pointers to failed rows.
function generate(plan: Plan, summary: string) {
	return `{
	const plan = ${literal(plan)};
	const pick = ${select.toString()};
	const outcomes = await (${runBatch.toString()})(plan, (name, args) => tool[name](args), ${decodeResponse.toString()}, ${dispatch.toString()}, ${resolveBindings.toString()}, pick);
	const metrics = {requested: plan.indices.length, unique: plan.calls.length, dispatched: outcomes.filter(item => item.status !== 'skipped').length};
	${summary}
}`
}

function batchCode(plan: Plan, ids: string[], output?: Output) {
	if (!output)
		return generate(
			plan,
			`print(JSON.stringify({results: (${summarizeBatch.toString()})(plan, outcomes, ${literal(ids)}), metrics}));`
		)
	const slot = plan.indices[ids.indexOf(output.source)]
	if (slot === undefined) throw new Error('Output requires a known call ID.')
	return generate(
		plan,
		`const output = (${chooseOutput.toString()})(${literal(output)},outcomes[${slot}],plan.maxChars,pick,${filterRows.toString()});
	print(JSON.stringify({output, metrics}));`
	)
}

function lookupCode(
	plan: Plan,
	projections: Projection[],
	{ limit, keys, compare }: LookupOptions
) {
	if (keys && new Set(keys).size !== keys.length) throw new Error('Use unique lookup keys.')
	if (compare && new Set(compare).size !== compare.length)
		throw new Error('Use unique comparison paths.')
	return generate(
		plan,
		`const data = (${joinSources.toString()})(plan, outcomes, ${literal(projections)}, ${literal({ limit, keys, compare })}, pick, ${projectRows.toString()}, ${compareRows.toString()}, ${canonical.toString()});
	print(JSON.stringify({...data, metrics}));`
	)
}

export function registerBatch(pi: ExtensionAPI, h: Harness) {
	const { batch, lookup } = schemas(pi.zod)
	pi.on('before_agent_start', ({ systemPrompt }) => {
		if (h.config.mode === 'on' && pi.getActiveTools().includes('eval'))
			return { systemPrompt: [...systemPrompt, GUIDANCE] }
	})
	return (input: Record<string, unknown>) => {
		if (input.language !== 'js' || typeof input.code !== 'string') return
		const match = /^\s*(jev_batch|jev_lookup)\s*\(([\s\S]*)\)\s*;?\s*$/.exec(input.code)
		if (!match) return
		const [, name, raw = ''] = match
		if (h.config.mode !== 'on') return { block: true, reason: `${name} requires /jev-harness on.` }
		if (raw.length > 128000)
			return { block: true, reason: `${name} input exceeds 128000 characters.` }
		try {
			const request: unknown = JSON.parse(raw)
			let plan: Plan
			let code: string
			if (name === 'jev_batch') {
				const args = batch.parse(request)
				plan = planCalls(pi, args.calls, args, true)
				code = batchCode(
					plan,
					args.calls.map(({ id }) => id),
					args.output
				)
			} else {
				const args = lookup.parse(request)
				plan = planCalls(pi, args.sources, args, false)
				const projections = args.sources.map(({ id, path, key, fields }) => {
					const pointer = key ?? args.joinBy
					if (pointer === undefined) throw new Error(`Source ${id} needs a key or shared joinBy.`)
					return { id, path, key: pointer, fields }
				})
				code = lookupCode(plan, projections, args)
			}
			return {
				block: false,
				input: { timeout: Math.ceil(plan.timeoutMs / 1000) + 5, ...input, code }
			}
		} catch (error) {
			const reason =
				error instanceof Error && !(error instanceof SyntaxError)
					? error.message.slice(0, 500)
					: 'Expected one JSON object.'
			return { block: true, reason: `${name}: ${reason}` }
		}
	}
}
