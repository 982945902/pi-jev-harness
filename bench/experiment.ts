import { hash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

import { loadConfig } from '../config.ts'
import { loadedVersion } from '../doctor.ts'
import { EVIDENCE_THRESHOLD } from '../jev.ts'
import { SEARCH_BUDGET_MS, SEARCH_CANDIDATES } from '../search-judgment.ts'
import { isRecord, type Prompt, type Run } from './lib.ts'

const LETTER = { plain: 'A', local: 'B', judged: 'C' }

export function design(
	model: string,
	repoRev: string,
	timeoutMs: number,
	prompts: Prompt[],
	repeats: number
) {
	if (prompts.some((prompt) => Array.isArray(prompt.expect)))
		throw new Error('ABC requires exact JSON object answers, not a Jev grader')
	const config = loadConfig()
	return {
		bench_id: randomUUID(),
		repo_rev: repoRev,
		model,
		thinking: 'low',
		timeout_ms: timeoutMs,
		jev_model: config.model ?? 'jev-latest',
		jev_version: loadedVersion,
		jev_config: {
			budget_ms: Math.min(config.timeoutMs, SEARCH_BUDGET_MS),
			candidates: SEARCH_CANDIDATES,
			threshold: EVIDENCE_THRESHOLD
		},
		case_ids: prompts.map((p) => p.id),
		repeats,
		quality_margin_pp: 0,
		target_reduction: 0.3
	}
}

export function checkAssignments(data: unknown, runs: Run[]) {
	if (
		!isRecord(data) ||
		!Array.isArray(data.case_ids) ||
		!data.case_ids.every((id) => typeof id === 'string') ||
		typeof data.repeats !== 'number' ||
		!Number.isSafeInteger(data.repeats) ||
		data.repeats < 1
	)
		throw new Error('Invalid ABC design')
	const scope = new Set(data.case_ids)
	const ids = new Set<string>()
	for (const run of runs) {
		if (
			!scope.has(run.id) ||
			run.run > data.repeats ||
			run.arm === 'harness' ||
			!run.runId ||
			ids.has(run.runId)
		)
			throw new Error('Unexpected or duplicate ABC assignment')
		ids.add(run.runId)
	}
	// The loader has already rejected duplicate case/repeat/arm keys.
	if (scope.size !== data.case_ids.length || runs.length !== scope.size * data.repeats * 3)
		throw new Error('Incomplete ABC assignment set')
}

/** Local Eval handoff only. No answers, prompts, file contents, exception text or credentials. */
export function exportTrials(path: string, data: unknown, runs: Run[], prompts: Prompt[]) {
	if (!isRecord(data)) throw new Error('Missing ABC metadata')
	checkAssignments(data, runs)
	const grader = hash('sha256', readFileSync(new URL('lib.ts', import.meta.url)))
	const questions = hash('sha256', JSON.stringify(prompts))
	const lines = runs.map((run) => {
		if (run.arm === 'harness') throw new Error('Legacy harness is not an ABC arm')
		return JSON.stringify({
			bench_id: data.bench_id,
			run_id: run.runId,
			case_id: run.id,
			repeat: run.run,
			arm: LETTER[run.arm],
			repo_rev: data.repo_rev,
			model: data.model,
			thinking: data.thinking,
			timeout_ms: data.timeout_ms,
			jev_model: data.jev_model,
			jev_version: data.jev_version,
			jev_config: data.jev_config,
			grader_rev: grader,
			prompts_rev: questions,
			tool_decision_rounds: run.decisionRounds,
			json_valid: run.jsonValid,
			answer_correct: run.pass,
			attempted: run.searchAttempts,
			used: run.searchUses,
			abandoned: run.searchFallbacks,
			fallback_reason: run.fallbackReasons,
			model_calls: run.modelCalls,
			tool_calls: run.toolCalls,
			model_input_tokens: run.inputTokens,
			model_output_tokens: run.outputTokens,
			cache_read_tokens: run.cacheRead,
			cache_write_tokens: run.cacheWrite,
			model_cost_usd: run.modelCost ?? null,
			jev_calls: run.jevCalls,
			jev_errors: run.jevErrors,
			jev_input_tokens: run.jevTokens,
			jev_ms: run.jevMs,
			jev_cost_usd_estimate: (run.jevTokens * 0.042) / 1_000_000,
			wall_ms: run.wallMs,
			timed_out: run.timedOut,
			failed: !!run.error
		})
	})
	writeFileSync(`${path}.jsonl`, `${lines.join('\n')}\n`, { mode: 0o600 })
}
