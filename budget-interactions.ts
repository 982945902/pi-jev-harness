import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

// This is an observation window, not an escalation threshold. Keep text local.
const windowMs = 15 * 60 * 1000

export function automated(text: string) {
	return /^\s*(?:<system-|\[(?:Intercom peer message|JoyME Watch Notification|async-result)\])/i.test(
		text
	)
}

const pivot = /^(?:换个话题|另一个(?:问题|任务)|新任务|接下来问|new (?:task|topic)|unrelated\b)/i

const push =
	/没(?:做|执行|完成|解决|弄好)|还是?没|又错|你直接|直接(?:做|弄|执行)|我说的是|不是让|别再|怎么还|不就可以|\b(?:still (?:wrong|broken)|just do it|i already|try again|you missed)\b/i

const approval =
	/^(?:好[的吧]?|是[的]?|同意|可以|确认|允许|行|ok(?:ay)?|yes|approved|go ahead)[\s，,。.!]*(?:你?直接(?:做|弄|执行)吧?)?[。.!]*$/i

const permission =
	/确认(?:允许|授权)|请(?:你)?确认|是否允许|需要(?:你)?授权|(?:approve|permission|authorize|confirm)\b/i

export type Interactions = {
	inputs: number
	spanSeconds: number
	returnSeconds: number[]
	repeatedTerms: number
	pushes: number
	approvals: number
	toolErrors: number
	repliesWithoutTools: number
}

function terms(text: string) {
	const words = text.toLowerCase().match(/[a-z][a-z0-9_.-]{2,}|[\p{Script=Han}]+/gu) ?? []
	const set = new Set<string>()
	for (const word of words) {
		if (/^[a-z]/.test(word)) set.add(word)
		else for (let i = 1; i < word.length; i++) set.add(word.slice(i - 1, i + 1))
	}
	return set
}

function body(content: string | readonly { type: string; text?: string }[] | undefined) {
	if (!content) return ''
	if (typeof content === 'string') return content.slice(0, 1000).trim()
	return (
		content
			.find((p) => p.type === 'text')
			?.text?.slice(0, 1000)
			.trim() ?? ''
	)
}

type Exchange = {
	next: string
	time: number
	answerAt: number
	asked: boolean
	tools: number
	errors: number
}

function countExchange(stats: Interactions, recent: Set<string>, prior: string, turn: Exchange) {
	if (turn.asked && approval.test(turn.next)) stats.approvals++
	else if (push.test(turn.next)) stats.pushes++
	if (turn.answerAt && turn.answerAt <= turn.time) {
		stats.returnSeconds.push(Math.floor((turn.time - turn.answerAt) / 1000))
		if (!turn.tools) stats.repliesWithoutTools++
	}
	let overlap = false
	for (const token of terms(prior)) {
		if (recent.has(token)) overlap = true
		recent.add(token)
	}
	if (overlap) stats.repeatedTerms++
	stats.inputs++
	stats.toolErrors += turn.errors
}

function initialCounts(): Interactions {
	return {
		inputs: 1,
		spanSeconds: 0,
		returnSeconds: [],
		repeatedTerms: 0,
		pushes: 0,
		approvals: 0,
		toolErrors: 0,
		repliesWithoutTools: 0
	}
}

/** Reconstruct recent human exchanges on the active branch, including after resume. */
export function interactions(
	ctx: ExtensionContext,
	text: string,
	at: number
): Interactions | undefined {
	if (!Number.isFinite(at) || pivot.test(text.trim())) return
	const branch = ctx.sessionManager.getBranch()
	const stats = initialCounts()
	const turn = { next: text.trim(), time: at, answerAt: 0, asked: false, tools: 0, errors: 0 }
	const recent = terms(turn.next.slice(0, 1000))
	for (let i = branch.length - 1; i >= 0 && stats.inputs < 9 && i >= branch.length - 256; i--) {
		const entry = branch[i]!
		if (
			entry.type === 'reset_boundary' ||
			entry.type === 'branch_summary' ||
			entry.type === 'compaction'
		)
			break
		if (entry.type !== 'message') continue
		const when = Date.parse(entry.timestamp)
		if (!Number.isFinite(when) || when > at) continue
		if (at - when > windowMs) break
		const m = entry.message
		if (m.role === 'toolResult') {
			turn.tools++
			if (m.isError) turn.errors++
			continue
		}
		if (m.role === 'assistant' && !turn.answerAt && m.stopReason === 'stop') {
			turn.answerAt = when
			turn.asked = permission.test(body(m.content))
		}
		if (m.role !== 'user') continue
		const prior = body(m.content)
		if (!(
			m.synthetic ||
			m.parentIrc ||
			m.attribution === 'agent' ||
			!prior ||
			prior.startsWith('/') ||
			automated(prior)
		)) {
			countExchange(stats, recent, prior, turn)
			stats.spanSeconds = Math.floor((at - when) / 1000)
			if (pivot.test(prior)) break
			turn.next = prior
			turn.time = when
		}
		turn.answerAt = 0
		turn.asked = false
		turn.tools = 0
		turn.errors = 0
	}
	return stats.inputs > 1 ? stats : undefined
}
