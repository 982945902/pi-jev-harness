import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { withTextSource } from './extract-source.ts'
import { termsIn } from './prefetch.ts'
import type { Harness } from './types.ts'

const SNIPPET = 400

const DEFAULT_LIMIT = 16

const DEFAULT_CONTEXT = 1

const FAILURE =
	/异常|错误|故障|失败|原因|根因|报错|崩溃|exception|error|failure|failed|cause|crash|panic|fatal|traceback/i

const CAUSE = /caused by\b|root cause\b|\b(?:cause|reason)["']?\s*[:=]|根因|原因|引起|导致/i

const CAUSE_DISTANCE = 100

const MAX_IDS = 8

const STACK_FRAME = /^\s*(?:at\s+|\.{3}\s+\d+\b|$)/

const LOG_LEVEL = /\b(?:DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL|PANIC|CRITICAL)\b/i

const EXCEPTION = /\b[A-Z]\w*Error\b|\bTraceback\b|\bpanic:|异常/

const ERROR = /\b(?:error|err|failed|failure|fatal|panic|crash)\b|失败|错误|故障|报错|崩溃/i

const INSTRUCTION =
	/^(?:find|extract|show|give|list|return|lines?|logs?|related|correlated|提取|查找|首次|第一|关联|相关|日志|获取|找到|显示)$/i

const DIAGNOSTIC_WORD =
	/^(?:requests?|traces?|exceptions?|errors?|root|causes?|caused|failures?|reasons?|异常|错误|原因|根因|失败|请求|追踪|链路)$/i

const REFERENCE =
	/(?<!\w)(?:x[-_])?(request|req|trace|correlation|请求|追踪)(?:[-_]?(?:id|编号|号))?["']?\s*[:=：]\s*["']?([\w.-]{1,128})(?![\w.-])/gi

type Input = {
	source: string
	goal: string
	terms?: string[] | undefined
	context?: number | undefined
	limit?: number | undefined
}

type Kind = 'match' | 'exception' | 'error' | 'cause' | 'related' | 'context'

type Snippet = { line: number; kind: Kind; text: string; clipped: boolean }

type Candidate = { rank: number; snippet: Snippet }

type Result = {
	source: string
	coverage: { bytes: number; lines: number; clippedLines: number; lineLimit: number }
	matches: number
	related: number
	snippets: Snippet[]
	truncated: boolean
}

function keywords({ goal, terms }: Input, diagnostic: boolean): string[] {
	if (terms) return [...new Set(terms.map((term) => term.toLowerCase()))]
	const words = termsIn(goal.replace(/\b[A-Z][a-z]+\b/g, (word) => word.toLowerCase()))
	const literals = new Set<string>()
	for (const word of words) {
		if (INSTRUCTION.test(word) || (diagnostic && DIAGNOSTIC_WORD.test(word))) continue
		literals.add(word.toLowerCase())
	}
	if (!literals.size && !diagnostic) {
		for (const [word] of goal.matchAll(/\b[\w.-]{2,200}\b/g)) {
			if (!INSTRUCTION.test(word)) literals.add(word.toLowerCase())
			if (literals.size === 8) break
		}
	}
	return [...literals]
}

function excerpt(line: number, kind: Kind, text: string, at: number, clipped: boolean): Snippet {
	const start = Math.max(0, Math.min(at - 100, text.length - SNIPPET))
	const end = start + SNIPPET
	const body = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
	const tail = clipped || text.length > end
	return {
		line,
		kind,
		text: (start ? '…' : '') + body + (tail ? '…' : ''),
		clipped: !!start || tail
	}
}

function references(text: string): Map<string, number> {
	const ids = new Map<string, number>()
	for (const match of text.matchAll(REFERENCE)) {
		const [, key, value] = match
		if (!key || !value || /^(?:null|undefined|none|-)$/i.test(value)) continue
		let type = key.toLowerCase()
		if (/^(?:req|请求)$/.test(type)) type = 'request'
		if (type === '追踪') type = 'trace'
		ids.set(`${type}:${value}`, match.index)
		if (ids.size === MAX_IDS) break
	}
	return ids
}

// A shared trace cannot override an explicitly different request (or vice versa).
function sharedPosition(ids: Map<string, number>, refs: Map<string, number>): number {
	let at = -1
	for (const [id, pos] of refs) {
		if (ids.has(id)) {
			if (at < 0) at = pos
		} else {
			const prefix = id.slice(0, id.indexOf(':') + 1)
			for (const key of ids.keys()) if (key.startsWith(prefix)) return -1
		}
	}
	return at
}

function diagnosticKind(text: string): Kind {
	if (CAUSE.test(text)) return 'cause'
	if (EXCEPTION.test(text) || /exception\b/i.test(text)) return 'exception'
	if (ERROR.test(text)) return 'error'
	return 'match'
}

function matcher(input: Input, diagnostic: boolean) {
	const words = keywords(input, diagnostic)
	if (!words.length && !diagnostic) throw new Error('Supply literal terms for this goal.')
	const seen = new Set<string>()
	return (text: string) => {
		let rank = 0
		let at = -1
		const lower = words.length ? text.toLowerCase() : ''
		for (const word of words) {
			const pos = lower.indexOf(word)
			if (pos < 0) continue
			if (at < 0 || !seen.has(word)) at = pos
			rank += seen.has(word) ? 10 : 12
			seen.add(word)
		}
		if (at < 0 && (input.terms || !diagnostic)) return
		const kind = diagnostic ? diagnosticKind(text) : 'match'
		if (at < 0 && kind === 'match') return
		if (kind === 'exception') rank += 3
		if (kind === 'error') rank += 2
		if (kind === 'cause') rank++
		if (at < 0) at = text.search(FAILURE)
		return { rank, at, kind }
	}
}

// Retain only the strongest lines. Equal scores preserve source order.
function insert(best: Candidate[], entry: Candidate, limit: number) {
	const index = best.findIndex((other) => entry.rank > other.rank)
	if (index < 0) best.push(entry)
	else best.splice(index, 0, entry)
	if (best.length > limit) best.pop()
}

function surroundings(best: Candidate[], context: number) {
	const direct = new Map<number, Candidate>()
	const nearby = new Map<number, number>()
	for (const entry of best) {
		const { line } = entry.snippet
		direct.set(line, entry)
		const focus = entry === best[0]
		// Reserve the top three positions for focus, cause and the first shared ID.
		entry.rank = focus ? 6 : 2
		for (let i = 1; i <= context; i++) {
			const rank = focus ? 1 : 0
			if (!nearby.has(line - i)) nearby.set(line - i, rank)
			if (!nearby.has(line + i)) nearby.set(line + i, rank)
		}
	}
	return { direct, nearby }
}

function correlations(ids: Map<string, number>, diagnostic: boolean) {
	const values = Array.from(ids.keys(), (id) => id.slice(id.indexOf(':') + 1))
	let chainIds = ids
	let open = diagnostic
	let found = false

	return (distance: number, text: string) => {
		const local = open && distance > 0 && distance <= CAUSE_DISTANCE
		if (!local && !values.some((value) => text.includes(value))) return
		const refs = references(text)
		const shared = sharedPosition(ids, refs)
		// A shared ID can locate the first cause farther away, even in interleaved logs.
		if (!local && !(diagnostic && !found && distance > 0 && shared >= 0))
			return { shared, cause: -1 }

		const linked = chainIds === ids ? shared : sharedPosition(chainIds, refs)
		if (refs.size && chainIds.size && linked < 0) {
			open = false
			return
		}
		const cause = text.search(CAUSE)
		const isCause = cause >= 0 && (linked >= 0 || !LOG_LEVEL.test(text.slice(0, cause)))
		// Only stack continuations can carry an untagged cause across intervening lines.
		open = isCause || (local && STACK_FRAME.test(text))
		if (!open) return { shared, cause: -1 }

		// Keep IDs learned from the stack local to it, separate from global correlations.
		for (const [id, at] of refs) {
			if (chainIds.size === MAX_IDS) break
			if (chainIds.has(id)) continue
			if (chainIds === ids) chainIds = new Map(ids)
			chainIds.set(id, at)
		}
		if (isCause) found = true
		return { shared, cause: isCause ? cause : -1 }
	}
}

function supplement(
	best: Candidate[],
	context: number,
	limit: number,
	ids: Map<string, number>,
	diagnostic: boolean
) {
	const focus = best[0]?.snippet.line
	const { direct, nearby } = surroundings(best, context)
	const correlate = correlations(ids, diagnostic)
	const stats = { related: 0, candidates: best.length }
	let deepest: Candidate | undefined

	function qualifies(line: number, rank: number) {
		const existing = direct.get(line)
		if (!existing) stats.candidates++
		else {
			if (rank <= existing.rank) return false
			const index = best.indexOf(existing)
			if (index >= 0) best.splice(index, 1)
		}
		return best.length < limit || rank > (best.at(-1)?.rank ?? 0)
	}

	function retainCause() {
		if (deepest && qualifies(deepest.snippet.line, deepest.rank)) insert(best, deepest, limit)
	}

	function visit(line: number, text: string, clipped: boolean) {
		if (!focus || line === focus) return
		const hit = correlate(line - focus, text)
		const shared = hit?.shared ?? -1
		let rank = nearby.get(line) ?? -1
		if (shared >= 0) rank = stats.related++ === 0 ? 4 : 1
		if (hit && hit.cause >= 0) {
			// Delay just the newest cause so it can outrank even the first shared ID.
			retainCause()
			deepest = {
				rank: Math.max(rank, 3),
				snippet: excerpt(line, 'cause', text, hit.cause, clipped)
			}
		} else if (rank >= 0 && qualifies(line, rank)) {
			const kind = shared < 0 ? 'context' : 'related'
			insert(
				best,
				{ rank, snippet: excerpt(line, kind, text, Math.max(shared, 0), clipped) },
				limit
			)
		}
	}

	function finish() {
		if (deepest) deepest.rank = 5
		retainCause()
	}

	return { visit, finish, stats }
}

export async function extractEvidence(
	cwd: string,
	input: Input,
	signal?: AbortSignal
): Promise<Result> {
	const { source, context = DEFAULT_CONTEXT, limit = DEFAULT_LIMIT } = input
	const diagnostic = FAILURE.test(input.goal)
	const match = matcher(input, diagnostic)
	return withTextSource(cwd, source, signal, async (scan) => {
		const best: Candidate[] = []
		const previous: string[] = []
		let ids = new Map<string, number>()
		let matches = 0
		const coverage = await scan((line, text, clipped) => {
			const hit = match(text)
			if (hit) {
				matches++
				if (best.length < limit || hit.rank > (best.at(-1)?.rank ?? 0)) {
					if (!best.length || hit.rank > (best[0]?.rank ?? 0)) {
						ids = references(text)
						for (let i = previous.length - 1; i >= 0 && !ids.size; i--)
							ids = references(previous[i] ?? '')
					}
					insert(
						best,
						{ rank: hit.rank, snippet: excerpt(line, hit.kind, text, hit.at, clipped) },
						limit
					)
				}
			}
			if (context) {
				if (previous.length === context) previous.shift()
				previous.push(text)
			}
		})
		const { visit, finish, stats } = supplement(best, context, limit, ids, diagnostic)
		if (matches && (context || ids.size || diagnostic)) await scan(visit)
		finish()
		const snippets = best.map((entry) => entry.snippet).sort((a, b) => a.line - b.line)
		const truncated =
			matches > limit ||
			stats.candidates > limit ||
			coverage.clippedLines > 0 ||
			snippets.some((s) => s.clipped)
		return { source, coverage, matches, related: stats.related, snippets, truncated }
	})
}

function render({ source, coverage, matches, related, snippets, truncated }: Result): string {
	const { bytes, lines, clippedLines, lineLimit } = coverage
	const header = `${JSON.stringify(source)} · ${lines} lines (${bytes} bytes) · ${matches} matches · ${related} other lines sharing an ID · ${snippets.length} shown${truncated ? ' (truncated)' : ''}`
	const output = [header]
	if (clippedLines)
		output.push(
			`Incomplete coverage. Searched only the first ${lineLimit} characters of ${clippedLines} long lines.`
		)
	for (const s of snippets) output.push(`${s.line} [${s.kind}] ${s.text}`)
	return output.join('\n')
}

function parameters(z: ExtensionAPI['zod']) {
	return z.object({
		source: z.string().min(1).max(1024).describe('Project-relative path to a regular text file'),
		goal: z.string().trim().min(1).max(2000).describe('What evidence should be extracted?'),
		terms: z
			.array(z.string().trim().min(1).max(200))
			.min(1)
			.max(16)
			.optional()
			.describe('Case-insensitive literal alternatives overriding goal keywords'),
		context: z
			.number()
			.int()
			.min(0)
			.max(4)
			.optional()
			.describe('Nearby lines on each side (default 1)'),
		limit: z
			.number()
			.int()
			.min(1)
			.max(40)
			.optional()
			.describe('Total lines returned including context (default 16)')
	})
}

export function registerExtract(pi: ExtensionAPI, h: Harness): void {
	pi.registerTool({
		name: 'jev_extract',
		label: 'Jev extract',
		description:
			'Extract numbered evidence from one local UTF-8 text file or log. Matches English or Chinese goal keywords, favors the first exception, and looks for causes and shared request or trace IDs. Runs locally. Long lines have limited coverage.',
		approval: 'read',
		loadMode: 'essential',
		parameters: parameters(pi.zod),
		async execute(_id, input, signal, _onUpdate, ctx) {
			if (h.config.mode !== 'on') throw new Error('jev_extract requires Jev mode on.')
			const details = await extractEvidence(ctx.cwd, input, signal)
			return { content: [{ type: 'text', text: render(details) }], details }
		}
	})
}
