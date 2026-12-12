import { join, relative, resolve } from 'node:path'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { hostSearch } from './prefetch.ts'
import { projectScope, resolveProjectPath } from './project-path.ts'
import { traceSource, type Call, type Site } from './trace-source.ts'
import type { Harness } from './types.ts'

const MAX_FILES = 48

const MAX_DEFINITIONS = 3

const DIRECTIONS = ['callers', 'callees', 'both'] as const

type Direction = (typeof DIRECTIONS)[number]

type Node = {
	symbol: string
	status: 'candidate' | 'unresolved' | 'ambiguous'
	definitions: Site[]
}

type Edge = Call & { depth: number; cycle: boolean }

type Trace = {
	symbol: string
	scope: string
	direction: Direction
	depth: number
	files: number
	verified: false
	nodes: Node[]
	edges: Edge[]
	truncated: boolean
	limits: string[]
}

function parameters(z: ExtensionAPI['zod']) {
	return z
		.object({
			symbol: z
				.string()
				.trim()
				.max(120)
				.regex(/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u)
				.describe('Bare JS or TS function identifier'),
			scope: z
				.string()
				.trim()
				.min(1)
				.max(500)
				.optional()
				.describe('current_project (default) or a relative directory'),
			direction: z
				.enum(DIRECTIONS)
				.optional()
				.describe('Follow callers, callees, or both independently (default both)'),
			depth: z
				.number()
				.int()
				.min(1)
				.max(4)
				.optional()
				.describe('Maximum hops from the symbol (default 2)'),
			limit: z
				.number()
				.int()
				.min(1)
				.max(24)
				.optional()
				.describe('Total call sites to return (default 12)')
		})
		.strict()
}

// A join between two paths is not a cycle. Mark only edges with a path back to their caller.
function markCycles(edges: Edge[]) {
	for (const edge of edges) {
		if (!edge.caller) continue
		const reachable = new Set([edge.callee])
		for (const name of reachable) {
			if (name === edge.caller) {
				edge.cycle = true
				break
			}
			for (const next of edges) if (next.caller === name) reachable.add(next.callee)
		}
	}
}

function render(result: Trace) {
	const { symbol, scope, direction, files, nodes, edges, limits } = result
	const location = (s: Site) => `${s.path}:${s.line}:${s.column} | ${s.text}`
	const lines = [
		`Unverified JS/TS trace for ${symbol} · ${direction} · ${scope} · ${files} files sampled`,
		`Text heuristic for bare calls in named functions and variable-bound arrows. No binding resolution. Aliases, methods, nested callbacks, literals and TS syntax can mislead.`,
		`rg defaults excluding node_modules and dist, up to ${MAX_FILES} matching files (200 KiB each). Ambiguous names stop expansion.`
	]
	if (limits.length) lines.push(`Truncated due to ${limits.join(', ')}.`)
	for (const node of nodes) {
		lines.push(`${node.symbol} [${node.status}]`)
		for (const site of node.definitions) lines.push(`  ${location(site)}`)
	}
	if (!edges.length) lines.push('No matching direct call sites in this sample.')
	for (const edge of edges)
		lines.push(
			`[${edge.depth}${edge.cycle ? ' cycle' : ''}] ${edge.caller ?? '<unattributed>'} -> ${edge.callee}  ${location(edge)}`
		)
	return { content: [{ type: 'text' as const, text: lines.join('\n') }], details: result }
}

type Graph = {
	limits: Set<string>
	files: Set<string>
	definitions: Map<string, Site[]>
	calls: Call[]
	edges: Map<Call, Edge>
	nodes: Set<string>
}

type Walk = { direction: 'callers' | 'callees'; frontier: Set<string>; visited: Set<string> }

function fileQuery(names: string[]) {
	const pattern = names.map((name) => name.replaceAll('$', '\\$')).join('|')
	return [
		'--no-config',
		'-l',
		'-0',
		'--sort',
		'path',
		'--max-filesize',
		'200K',
		'-t',
		'js',
		'-t',
		'ts',
		'-g',
		'!*.vue',
		'-g',
		'!node_modules',
		'-g',
		'!dist',
		'-g',
		'!.git',
		'-e',
		`(^|[^\\w$])(${pattern})([^\\w$]|$)`,
		'--',
		'.'
	]
}

async function collect(
	graph: Graph,
	output: string,
	root: string,
	prefix: string,
	signal: AbortSignal
) {
	const { files, calls, definitions, limits } = graph
	signal.throwIfAborted()
	for (const file of output.split('\0', MAX_FILES + 1)) {
		if (!file || files.has(file)) continue
		if (files.size === MAX_FILES) {
			limits.add('file cap')
			break
		}
		files.add(file)
		const source = await traceSource(root, file, join(prefix, file), signal)
		if (!source) {
			limits.add('oversized source')
			continue
		}
		if (source.clipped) limits.add('long lines')
		for (const { symbol: name, ...site } of source.definitions) {
			const sites = definitions.get(name) ?? []
			if (sites.length <= MAX_DEFINITIONS) sites.push(site)
			definitions.set(name, sites)
		}
		for (const call of source.calls) {
			if (calls.length === 20_000) {
				limits.add('call index cap')
				break
			}
			calls.push(call)
		}
	}
}

function advance(graph: Graph, walk: Walk, depth: number, limit: number) {
	const { definitions, calls, edges, limits, nodes } = graph
	const incoming = walk.direction === 'callers'
	const next = new Set<string>()
	for (const name of walk.frontier) {
		walk.visited.add(name)
		if ((definitions.get(name)?.length ?? 0) > 1) continue
		for (const call of calls) {
			if ((incoming ? call.callee : call.caller) !== name) continue
			if (!edges.has(call)) {
				if (edges.size === limit) {
					limits.add('call site limit')
					break
				}
				edges.set(call, { ...call, depth, cycle: false })
			}
			const target = incoming ? call.caller : call.callee
			if (!target) continue
			nodes.add(target)
			if (!walk.visited.has(target) && !walk.frontier.has(target)) next.add(target)
		}
	}
	walk.frontier = next
}

function summarize(graph: Graph, request: Pick<Trace, 'symbol' | 'scope' | 'direction' | 'depth'>) {
	const { limits, files, definitions } = graph
	const nodes: Node[] = [...graph.nodes].map((symbol) => {
		const sites = definitions.get(symbol) ?? []
		if (sites.length > MAX_DEFINITIONS) limits.add('definition cap')
		let status: Node['status'] = sites.length ? 'candidate' : 'unresolved'
		if (sites.length > 1) status = 'ambiguous'
		return { symbol, status, definitions: sites.slice(0, MAX_DEFINITIONS) }
	})
	const edges = [...graph.edges.values()]
	markCycles(edges)
	return render({
		...request,
		files: files.size,
		verified: false,
		nodes,
		edges,
		truncated: limits.size > 0,
		limits: [...limits]
	})
}

export function registerTrace(pi: ExtensionAPI, h: Harness): void {
	pi.registerTool({
		name: 'jev_trace',
		label: 'Jev trace',
		description:
			'Trace unverified local JS/TS callers and callees by bare identifier. Samples direct call sites and candidate definitions with project-relative lines. Text only, no execution or import resolution. Narrow scope to disambiguate names.',
		approval: 'read',
		loadMode: 'essential',
		parameters: parameters(pi.zod),
		async execute(
			_id,
			{ symbol, scope = 'current_project', direction = 'both', depth = 2, limit = 12 },
			signal,
			_onUpdate,
			ctx
		) {
			if (h.config.mode !== 'on') throw new Error('jev_trace requires Jev mode on.')
			const abort = signal ?? new AbortController().signal
			abort.throwIfAborted()
			const path = scope === 'current_project' ? '.' : scope
			if (!projectScope(resolve(ctx.cwd, path)))
				throw new Error('Refusing a shared root. Specify a relative project directory in scope.')
			const root = resolveProjectPath(ctx.cwd, path, 'directory')
			const prefix = relative(ctx.cwd, root) || '.'
			const search = hostSearch(pi, root, h.config.timeoutMs, abort)
			const graph: Graph = {
				limits: new Set(),
				files: new Set(),
				definitions: new Map(),
				calls: [],
				edges: new Map(),
				nodes: new Set([symbol])
			}
			const scanned = new Set<string>()
			const walks = (['callers', 'callees'] as const)
				.filter((d) => direction === 'both' || direction === d)
				.map((d) => ({ direction: d, frontier: new Set([symbol]), visited: new Set<string>() }))

			// Search one union of both frontiers per level, including the leaves for resolution.
			for (let hop = 0; hop <= depth; hop++) {
				const names = [...graph.nodes].filter((name) => !scanned.has(name))
				if (names.length) {
					const output = await search(fileQuery(names))
					await collect(graph, output, root, prefix, abort)
					for (const name of names) scanned.add(name)
				}
				if (hop === depth) break
				for (const walk of walks) advance(graph, walk, hop + 1, limit)
				if (!walks.some((w) => w.frontier.size)) break
			}
			return summarize(graph, { symbol, scope: prefix, direction, depth })
		}
	})
}
