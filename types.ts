import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

import { resolveJevApiKey, type Question, type Result } from './jev.ts'
import type { JevTelemetry } from './telemetry.ts'

export type Mode = 'on' | 'log' | 'off' // log = ask Jev and record, change nothing

export type Config = {
	mode: Mode
	route: boolean
	autoDelegate: boolean
	routeStrategy?: 'compact' | 'full'
	toolSelection?: 'off' | 'shadow'
	toolSelectionLimit?: number
	operationTimeoutMs?: Record<string, number>
	loopGuard?: 'off' | 'warn' | 'block'
	adaptive: boolean
	reuseContext: boolean
	prefetch: boolean
	trim: boolean
	loop: boolean
	guard: boolean
	prefetchFiles: number
	prefetchLines: number
	routeBudgetMs: number
	prefetchBudgetMs: number
	delegateBudgetMs: number
	trimMinChars: number
	keepHeadChars: number
	timeoutMs: number
	showStatus: boolean
	apiKey?: string
	baseUrl?: string
	model?: string
	delegateModel?: string
	executorModel?: string
}

export class Stats {
	jevCalls = 0
	jevMs = 0
	jevTokens = 0
	errors = 0
	turns = 0
	replays = 0
	routeAbstained = 0
	routeTimeouts = 0
	adaptiveSkips = 0
	contextHits = 0
	delegateTokens = 0
	prefetchTimeouts = 0
	prefetchSkipped = 0
	toolsHidden = 0
	prefetched = 0
	trimmed = 0
	charsSaved = 0
	loopsCaught = 0
	guardAsked = 0
	guardBlocked = 0
}

export type RecentCall = { id: string; tool: string; key: string; input: unknown; digest?: string }

export type Block = { block: true; reason: string }

export type Excerpt = { revision: string; ranges: { start: number; end: number }[] }

export type Harness = {
	config: Config
	toolsOnly?: boolean
	toolSelectionSession?: string
	telemetry?: JevTelemetry
	stats: Stats
	task: string
	allTools: string[] | null
	toolFilter?: {
		visible: string[]
		hidden: Map<string, string>
		change: Promise<void>
		opened?: Set<string>
	}
	recent: RecentCall[]
	sent: Map<string, Excerpt>
	loopChecked: boolean
	status: (ctx: ExtensionContext, text?: string) => void
	log: (entry: Record<string, unknown>) => void
	jev: (
		what: string,
		state: unknown,
		questions: Record<string, Question>,
		ctx: { sessionManager: { getSessionId(): string }; signal?: AbortSignal | undefined },
		options?: { signal?: AbortSignal; metrics?: Record<string, number | string> }
	) => Promise<Result | null>
}

export const DELEGATE_TOOL = 'jev_delegate'

export const DISCOVER_TOOL = 'jev_find_tools'

export const DEFAULT_TOOL_SELECTION_LIMIT = 24

export const POINT_TOOLS = [
	'jev_search',
	'jev_extract',
	'jev_verify',
	'jev_diff',
	'jev_timeline',
	'jev_trace'
]

export const THRESHOLD_ALWAYS_KEEP = [
	'read',
	'eval',
	'jev_budget',
	DELEGATE_TOOL,
	DISCOVER_TOOL,
	...POINT_TOOLS
]

export const READ_TOOLS = ['read', 'grep', 'jev_grep', 'find', 'ls', DELEGATE_TOOL, DISCOVER_TOOL]

export const active = (h: Pick<Harness, 'config'>): boolean =>
	h.config.mode !== 'off' && !!resolveJevApiKey(h.config)

export const short = (value: unknown, max = 300): string => {
	const text = typeof value === 'string' ? value : JSON.stringify(value)
	return text.length > max ? `${text.slice(0, max)}…` : text
}
