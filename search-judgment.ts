import { EVIDENCE_THRESHOLD, evidenceTest, noul } from './jev.ts'
import { candidateExcerpt, type Candidate, type FileExcerpt, type Hit } from './prefetch.ts'
import type { Harness } from './types.ts'

export type SearchHost = Pick<Harness, 'config' | 'jev'>

export type SearchContext = { cwd: string; sessionManager: { getSessionId(): string } }

export type SearchDecision = {
	status: 'local' | 'accepted' | 'expanded' | 'abstained'
	reason?: string
	path?: string
	probability?: number
}

export const SEARCH_BUDGET_MS = 1500

export const SEARCH_CANDIDATES = 6

// Same budget for the initial selection and its one optional follow-up together.
const MAX_SNIPPET = 1200

type Sample = { file: Candidate; part: FileExcerpt; hit: Hit | undefined }

type Review = {
	host: SearchHost
	ctx: SearchContext
	task: string
	parent: AbortSignal
	signal: AbortSignal
}

async function assess(review: Review, samples: Sample[]) {
	const { host, ctx, task, parent, signal } = review
	parent.throwIfAborted()
	if (signal.aborted) return 'budget'
	const questions = Object.fromEntries(
		samples.map(({ part }, i) => [
			`f${i}`,
			noul(evidenceTest(task, part.content.slice(0, MAX_SNIPPET)))
		])
	)
	// A shared state containing other snippets can make a near miss look sufficient.
	const result = await host.jev('search_rank', {}, questions, ctx, {
		signal,
		metrics: { candidates: samples.length }
	})
	parent.throwIfAborted()
	if (signal.aborted) return 'budget'
	if (!result?.answers) return 'unavailable'
	const scored = []
	for (const [i, sample] of samples.entries()) {
		const answer = result.answers[`f${i}`]
		if (
			answer?.type !== 'noul' ||
			!(answer.noul >= 0 && answer.noul <= 1) ||
			!Number.isFinite(answer.noul)
		)
			return 'invalid'
		scored.push({ ...sample, probability: answer.noul })
	}
	scored.sort((a, b) => b.probability - a.probability)
	const first = scored[0]!
	if (first.probability < 0.5) return 'insufficient'
	if (scored[1] && first.probability < scored[1].probability + 0.1) return 'ambiguous'
	return first
}

/** Jev can prioritize one existing witness or ask for a wider window, never invent a path. */
export async function judgeExcerpts(
	host: SearchHost,
	ctx: SearchContext,
	task: string,
	samples: Sample[],
	parent: AbortSignal
): Promise<SearchDecision> {
	if (!samples.length) return { status: 'local', reason: 'no evidence' }
	if (host.config.timeoutMs <= 0) return { status: 'abstained', reason: 'budget' }
	const deadline = AbortSignal.timeout(Math.min(SEARCH_BUDGET_MS, host.config.timeoutMs))
	const review = { host, ctx, task, parent, signal: AbortSignal.any([parent, deadline]) }
	const lead = await assess(review, samples)
	if (typeof lead === 'string') return { status: 'abstained', reason: lead }
	const { file, part, probability } = lead
	const path = file.path
	if (probability >= EVIDENCE_THRESHOLD) return { status: 'accepted', path, probability }
	if (!part.hasMoreLines) return { status: 'abstained', reason: 'insufficient' }
	const wider = candidateExcerpt(ctx.cwd, file, 31, lead.hit)
	if (!wider || wider.revision !== part.revision) return { status: 'abstained', reason: 'changed' }
	if (
		wider.ranges.every(
			(range, i) => range.start === part.ranges[i]?.start && range.end === part.ranges[i]?.end
		) ||
		wider.content.slice(0, MAX_SNIPPET) === part.content.slice(0, MAX_SNIPPET)
	)
		return { status: 'abstained', reason: 'no new evidence' }
	const next = await assess(review, [{ file, part: wider, hit: lead.hit }])
	if (typeof next === 'string') return { status: 'abstained', reason: next }
	if (next.probability < EVIDENCE_THRESHOLD) return { status: 'abstained', reason: 'insufficient' }
	return { status: 'expanded', path, probability: next.probability }
}
