import { join, relative, resolve } from 'node:path'
import type { ExtensionAPI as PiAPI } from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { relevanceQuestions, THRESHOLDS } from './jev.ts'
import {
	CANDIDATE_LIMIT,
	candidateExcerpt,
	DECLARATION,
	definitionExcerpt,
	discoverFiles,
	hostSearch,
	IMPORT,
	rankFiles,
	termsIn,
	type Candidate,
	type FileExcerpt,
	type Hit
} from './prefetch.ts'
import { projectScope, resolveProjectPath } from './project-path.ts'
import {
	judgeExcerpts,
	SEARCH_CANDIDATES,
	type SearchContext,
	type SearchDecision,
	type SearchHost
} from './search-judgment.ts'
import { active, short, type Harness } from './types.ts'

const MAX_TERMS = 24

const MAX_FILES = 6

const FILLER =
	/^(?:find|search|show|locate|code|files?|full|complete|logic|usages?|implementation|handling|找到|找出|查找|搜索|完整|处理|逻辑|实现|代码|文件|位置|时的)$/i

// A small bilingual vocabulary bridges Chinese goals and common English source spellings.
const KEYWORDS = Object.entries({
	请求: 'request',
	超时: 'timeout',
	响应: 'response',
	重试: 'retry',
	错误: 'error',
	异常: 'exception',
	取消: 'cancel',
	缓存: 'cache',
	失效: 'invalidate',
	过期: 'expire',
	配置: 'config',
	日志: 'log',
	连接: 'connect',
	登录: 'login',
	认证: 'auth',
	鉴权: 'auth'
})

type Keywords = { terms: string[]; capped: boolean }

function keywords(goal: string, supplied: string[]): Keywords {
	const terms = new Set(supplied)
	const words = new Set<string>()
	for (const term of termsIn(goal)) {
		if (FILLER.test(term)) continue
		terms.add(term)
		if (/^[a-z]+$/.test(term)) words.add(term)
	}
	for (const [word] of goal.matchAll(/\b[A-Z][a-z]{2,79}\b/g)) {
		if (!FILLER.test(word)) words.add(word.toLowerCase())
	}
	for (const [chinese, english] of KEYWORDS) {
		if (goal.includes(chinese)) {
			terms.add(chinese)
			words.add(english)
		}
	}
	for (const word of words) terms.add(word)
	for (const word of words) {
		terms.add(word.charAt(0).toUpperCase() + word.slice(1))
		terms.add(word.toUpperCase())
	}
	return { terms: [...terms].slice(0, MAX_TERMS), capped: terms.size > MAX_TERMS }
}

function declaration(file: Candidate): Hit | undefined {
	return file.matched.find(({ term, line }) => DECLARATION.exec(line)?.[1] === term)
}

function localOrder(files: Candidate[], scope: string, goal: string, supplied: string[]) {
	function weight(file: Candidate) {
		const direct = file.matched.some(({ term }) => supplied.includes(term))
		const named = goal.includes(file.path)
		return Number(direct) * 4 + Number(!!declaration(file)) * 2 + Number(named)
	}

	for (const file of files) {
		file.path = join(scope, file.path)
		if (supplied.length && file.matched.some(({ term }) => supplied.includes(term)))
			file.matched = file.matched.filter(({ term }) => supplied.includes(term))
		// An incidental path fragment in an import must not displace a later call.
		if (file.matched.length > 1 && file.matched.some(({ line }) => !IMPORT.test(line)))
			file.matched = file.matched.filter(({ line }) => !IMPORT.test(line))
	}
	// Preserve discoverFiles' identifier, term count and path tie-breaks.
	return files.sort((a, b) => weight(b) - weight(a))
}

type Ranking = 'local' | 'Jev' | 'local (Jev unavailable or inconclusive)'

type Selection = {
	files: Candidate[]
	ranking: Ranking
	decision?: SearchDecision
	priority?: FileExcerpt
}

async function select(
	h: SearchHost,
	ctx: SearchContext,
	signal: AbortSignal,
	task: string,
	files: Candidate[],
	limit: number,
	rerank: boolean
): Promise<Selection> {
	const first = files[0]
	if (
		!rerank ||
		!first ||
		files.length <= limit ||
		declaration(first) ||
		h.config.mode !== 'on' ||
		!active(h)
	)
		return { files, ranking: 'local' }
	const candidates = files.map(({ path, matched }) => ({
		path: short(path, 240),
		matched: matched.slice(0, 2)
	}))
	const questions = relevanceQuestions(candidates.map(({ path }) => path))
	const result = await h.jev('search_rank', { task, files: candidates }, questions, ctx, {
		signal,
		metrics: { candidates: files.length }
	})
	signal.throwIfAborted()
	const ranked = result?.answers ? rankFiles(files, result.answers) : []
	if (ranked.length === files.length && (ranked[0]?.score ?? 0) >= THRESHOLDS.prefetchFile)
		return { files: ranked, ranking: 'Jev' }
	return { files, ranking: 'local (Jev unavailable or inconclusive)' }
}

type Evidence = FileExcerpt & { declaration?: { symbol: string; line: number } }

async function judgeSelection(
	h: SearchHost,
	ctx: SearchContext,
	signal: AbortSignal,
	goal: string,
	files: Candidate[]
): Promise<Selection> {
	if (!active(h) || !files.length)
		return {
			files,
			ranking: 'local',
			decision: { status: 'local', reason: files.length ? 'unconfigured' : 'no matches' }
		}
	const samples = []
	for (const file of files.slice(0, SEARCH_CANDIDATES)) {
		const hit = declaration(file)
		const part = candidateExcerpt(ctx.cwd, file, hit ? 18 : 10, hit)
		if (part) samples.push({ file, part, hit })
	}
	const decision = await judgeExcerpts(h, ctx, goal, samples, signal)
	const winner = samples.find((s) => s.file.path === decision.path)
	if (winner) {
		const { file, hit, part } = winner
		const normal = hit ? 18 : 10
		const lines = decision.status === 'expanded' ? 31 : normal
		const checked = candidateExcerpt(ctx.cwd, file, lines, hit)
		if (
			checked?.revision === part.revision &&
			(decision.status === 'expanded' || checked.content === part.content)
		) {
			return {
				files: [file, ...files.filter((f) => f !== file)],
				ranking: 'Jev',
				decision,
				priority: checked
			}
		}
		return { files, ranking: 'local', decision: { status: 'abstained', reason: 'changed' } }
	}
	return { files, ranking: 'local', decision }
}

function evidence(cwd: string, { files, priority }: Selection, limit: number) {
	const parts: Evidence[] = []
	const first = files[0]
	const definition =
		priority ?? (first && declaration(first) ? definitionExcerpt(cwd, files, 18) : null)
	for (const file of files) {
		if (parts.length >= limit) break
		const hit = declaration(file)
		const part: Evidence | null =
			file.path === definition?.path ? definition : candidateExcerpt(cwd, file, hit ? 18 : 10, hit)
		if (!part) continue
		if (hit) part.declaration = { symbol: hit.term, line: hit.at }
		parts.push(part)
	}
	return parts
}

function report(
	scope: string,
	{ terms, capped }: Keywords,
	{ files, ranking, decision }: Selection,
	parts: Evidence[]
) {
	let reason = ''
	if (!terms.length) reason = 'No searchable keywords. Supply literal terms or an identifier.'
	else if (!files.length)
		reason = 'No eligible literal matches. Try another spelling, terms or scope.'
	else if (!parts.length) reason = 'Hits could not be verified; files may have changed.'
	const limits = []
	if (capped) limits.push('keyword limit reached')
	if (files.length === CANDIDATE_LIMIT) limits.push('candidate cap reached')
	if (parts.length < files.length) limits.push('additional candidates omitted or unverified')
	if (parts.some((part) => part.hasMoreLines)) limits.push('more lines outside excerpts')
	const coverage = `Sample only: rg defaults, excluding node_modules and dist; ≤200 KiB/file, ≤200 columns, first ${Math.max(8, terms.length)} matching lines/file, up to ${CANDIDATE_LIMIT} candidates.`
	const details = {
		scope,
		terms,
		ranking,
		...(decision && { decision }),
		candidates: files.length,
		coverage,
		truncated: !!limits.length,
		limits,
		reason,
		files: parts.map(({ path, ranges, content, hasMoreLines, declaration: declared }) => ({
			path,
			ranges,
			content,
			hasMoreLines,
			declaration: declared
		}))
	}
	const text = [
		`Search ${scope} · ${ranking} · ${parts.length}/${files.length} candidates · terms ${JSON.stringify(terms)}`,
		reason,
		decision?.path &&
			`Jev selected ${decision.path} (${decision.status}); check the cited lines before answering.`,
		decision?.status === 'abstained' &&
			`Jev abstained (${decision.reason}); returning local evidence.`,
		coverage,
		limits.length ? `Truncated: ${limits.join('; ')}.` : '',
		...parts.map((part) => part.content)
	]
		.filter(Boolean)
		.join('\n')
	return { content: [{ type: 'text' as const, text }], details }
}

function searchRoot(cwd: string, scope: string) {
	const path = scope === 'current_project' ? '.' : scope
	if (!projectScope(resolve(cwd, path)))
		throw new Error('Refusing a shared root. Specify a relative project directory in scope.')
	return resolveProjectPath(cwd, path, 'directory')
}

export type SearchInput = {
	goal: string
	scope?: string | undefined
	terms?: string[] | undefined
	limit?: number | undefined
	rerank?: boolean | undefined
	judge?: boolean | undefined
}

export function searchParameters(z: ExtensionAPI['zod']) {
	return z.object({
		goal: z.string().trim().min(1).max(2000),
		scope: z
			.string()
			.trim()
			.min(1)
			.max(500)
			.optional()
			.describe('current_project (default) or a relative directory'),
		terms: z
			.array(
				z
					.string()
					.trim()
					.min(2)
					.max(120)
					.regex(/^[^\0\r\n]+$/)
			)
			.max(8)
			.optional()
			.describe('Additional literal keywords or identifiers, not regular expressions'),
		limit: z
			.number()
			.int()
			.min(1)
			.max(MAX_FILES)
			.optional()
			.describe('Maximum files to show (default 4)'),
		rerank: z
			.boolean()
			.optional()
			.describe('Allow one Jev rerank when candidates exceed the limit (default false)'),
		judge: z
			.boolean()
			.optional()
			.describe(
				'Allow Jev to review up to six excerpts for direct evidence and widen one window. Sends the goal and sampled code. Default false; replaces rerank.'
			)
	})
}

export async function runSearch(
	pi: Pick<PiAPI, 'exec'>,
	h: SearchHost,
	ctx: SearchContext,
	{
		goal,
		scope = 'current_project',
		terms = [],
		limit = 4,
		rerank = false,
		judge = false
	}: SearchInput,
	signal?: AbortSignal
) {
	if (h.config.mode !== 'on') throw new Error('jev_search requires Jev mode on.')
	const abort = signal ?? new AbortController().signal
	abort.throwIfAborted()
	const root = searchRoot(ctx.cwd, scope)
	const prefix = relative(ctx.cwd, root) || '.'
	const query = keywords(goal, terms)
	const search = hostSearch(pi, root, h.config.timeoutMs, abort)
	const matches = await discoverFiles(root, query.terms, search, new Map(), { explicit: true })
	abort.throwIfAborted()
	const files = localOrder(matches ?? [], prefix, goal, terms)
	const selected = judge
		? await judgeSelection(h, ctx, abort, goal, files)
		: await select(h, ctx, abort, goal, files, limit, rerank)
	abort.throwIfAborted()
	return report(prefix, query, selected, evidence(ctx.cwd, selected, limit))
}

export function registerSearch(pi: ExtensionAPI, h: Harness): void {
	pi.registerTool({
		name: 'jev_search',
		label: 'Jev search',
		description:
			'Find project code for a Chinese or English goal. Returns sampled local declarations and usage excerpts with project-relative line ranges. Optional rerank sends the goal, paths and up to two matching lines per candidate to Jev only for ambiguous results. Use read for full context.',
		approval: 'read',
		loadMode: 'essential',
		parameters: searchParameters(pi.zod),
		async execute(_id, input, signal, _onUpdate, ctx) {
			return runSearch(pi, h, ctx, input, signal)
		}
	})
}
