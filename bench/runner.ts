import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

import { executionFailure, isRecord, type Arm, type Prompt, type Run } from './lib.ts'

function jsonLine(line: string): unknown {
	try {
		return JSON.parse(line)
	} catch {
		// Pi may emit startup diagnostics, and a killed child may leave a partial log line.
		return undefined
	}
}

function numberAt(record: Record<string, unknown>, key: string): number {
	const value = record[key]
	return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function recordDecision(message: Record<string, unknown>, result: Run, seen: Set<string>) {
	const calls = Array.isArray(message.content)
		? message.content.filter((block) => isRecord(block) && block.type === 'toolCall')
		: []
	// Count an assistant message, not the number of tools it launched. Ignore stream replays.
	const id = message.id ?? message.responseId
	const toolIds = calls.map((call) => call.id).filter((value) => typeof value === 'string' && value)
	if (id || toolIds.length) {
		const key = JSON.stringify([id, toolIds])
		if (seen.has(key)) return false
		seen.add(key)
	}
	if (calls.length) result.decisionRounds = (result.decisionRounds ?? 0) + 1
	const cost =
		isRecord(message.usage) && isRecord(message.usage.cost) ? message.usage.cost.total : null
	if (
		typeof cost === 'number' &&
		Number.isFinite(cost) &&
		cost >= 0 &&
		result.modelCost !== undefined
	)
		result.modelCost += cost
	else delete result.modelCost
	return true
}

function parseEvent(line: string, result: Run, seen: Set<string>): void {
	const event = jsonLine(line)
	if (!isRecord(event)) return
	if (event.type === 'tool_execution_start' && typeof event.toolName === 'string') {
		result.toolNames.push(event.toolName)
		result.toolCalls++
	}
	if (event.type === 'error') {
		result.error =
			typeof event.message === 'string' && event.message.trim() ? event.message : 'Pi error'
	}
	const message = event.message
	if (event.type !== 'message_end' || !isRecord(message) || message.role !== 'assistant') return
	if (result.decisionRounds !== undefined && !recordDecision(message, result, seen)) return
	result.modelCalls++
	if (isRecord(message.usage)) {
		result.inputTokens += numberAt(message.usage, 'input')
		result.outputTokens += numberAt(message.usage, 'output')
		result.cacheRead += numberAt(message.usage, 'cacheRead')
		result.cacheWrite += numberAt(message.usage, 'cacheWrite')
	}
	result.finalAnswer = ''
	if (Array.isArray(message.content)) {
		for (const block of message.content) {
			if (isRecord(block) && block.type === 'text' && typeof block.text === 'string')
				result.finalAnswer += block.text
		}
	}
	if (typeof message.stopReason === 'string') result.stopReason = message.stopReason
	else delete result.stopReason
	// A retry with a complete final answer supersedes a transient assistant error.
	if (result.stopReason === 'stop') delete result.error
	if (result.stopReason === 'error' || result.stopReason === 'aborted') {
		const detail = typeof message.errorMessage === 'string' ? `: ${message.errorMessage}` : ''
		result.error = `${result.stopReason}${detail}`
	}
}

function runPi(
	args: string[],
	cwd: string,
	log: string | undefined,
	result: Run,
	timeoutMs?: number
): Promise<void> {
	const { promise, resolve: resolveRun } = Promise.withResolvers<void>()
	const child = spawn('pi', args, {
		cwd,
		env: {
			...process.env,
			PI_JEV_BENCH_LOG: log,
			PI_JEV_SEARCH_ARM: timeoutMs ? result.arm : undefined
		},
		stdio: ['ignore', 'pipe', 'pipe']
	})
	const events = createInterface({ input: child.stdout, crlfDelay: Infinity })
	const seen = new Set<string>()
	events.on('line', (line) => parseEvent(line, result, seen))
	const timer =
		timeoutMs &&
		setTimeout(() => {
			if (child.kill('SIGKILL')) result.timedOut = true
		}, timeoutMs)
	let stderr = ''
	child.stderr.setEncoding('utf8')
	child.stderr.on('data', (chunk: string) => {
		stderr = (stderr + chunk).slice(-2000)
	})
	child.on('error', (error) => {
		result.error = error.message
	})
	child.on('close', (code, signal) => {
		clearTimeout(timer)
		result.exitCode = code ?? -1
		if (signal && !result.timedOut) result.error = `Pi terminated by ${signal}`
		if (result.decisionRounds !== undefined && result.toolCalls && !result.decisionRounds)
			result.error ??= 'Missing tool-call assistant messages'
		const failure = executionFailure(result)
		if (failure) result.error = stderr.trim() ? `${failure}: ${stderr.trim()}` : failure
		resolveRun()
	})
	return promise
}

function addJevCost(log: string, result: Run): void {
	if (!existsSync(log)) {
		result.error ??= 'No harness log. Check that the extension is enabled and configured.'
		return
	}
	let ready = false
	for (const line of readFileSync(log, 'utf8').split('\n')) {
		const entry = jsonLine(line)
		if (!isRecord(entry) || typeof entry.what !== 'string') continue
		if (entry.what === 'search_ready') ready = entry.active === true
		if (entry.what === 'search') {
			result.searchAttempts = (result.searchAttempts ?? 0) + 1
			if (
				entry.decision === 'accepted' ||
				entry.decision === 'expanded' ||
				(result.arm === 'local' && entry.decision === 'local')
			)
				result.searchUses = (result.searchUses ?? 0) + 1
			else {
				result.searchFallbacks = (result.searchFallbacks ?? 0) + 1
				result.fallbackReasons?.push(
					typeof entry.reason === 'string' ? entry.reason : 'unavailable'
				)
			}
		}
		if (typeof entry.questions !== 'number') continue
		// Failed attempts may have duration but no reported token usage.
		if (typeof entry.tokens !== 'number' && typeof entry.error !== 'string') continue
		result.jevCalls++
		if (typeof entry.error === 'string') result.jevErrors = (result.jevErrors ?? 0) + 1
		result.jevTokens += numberAt(entry, 'tokens')
		result.jevMs += numberAt(entry, 'ms')
	}
	if (result.arm !== 'harness' && !ready) result.error ??= 'jev_search is not active'
	if (result.arm === 'local' && result.jevCalls) result.error ??= 'Unexpected Jev call in local arm'
}

type RunnerOptions = {
	repo: string
	model?: string
	tools?: string
	comparison?: { timeoutMs: number; effort?: 'low' | 'medium' | 'high' }
}

function cliArgs(options: RunnerOptions, prompt: Prompt, arm: Arm) {
	const args = [
		'--mode',
		'json',
		'--no-session',
		'--no-skills',
		'--no-mcp',
		'--no-extensions',
		'-p',
		options.comparison
			? `Inspect the repository. If jev_search is available, use it for the first lookup. Read more if needed.\n${prompt.prompt}`
			: prompt.prompt
	]
	if (options.model) args.push('--model', options.model)
	if (options.comparison) {
		const native = 'read,grep,find,ls'
		args.push(
			'--no-context-files',
			'--thinking',
			options.comparison.effort ?? 'low',
			'--tools',
			arm === 'plain' ? native : `${native},jev_search`
		)
		if (arm !== 'plain') args.push('-e', resolve(import.meta.dirname, 'search-extension.ts'))
	} else if (options.tools) args.push('--tools', options.tools)
	if (arm === 'harness') args.push('-e', resolve(import.meta.dirname, '../index.ts'))
	return args
}

export async function runArm(
	options: RunnerOptions,
	prompt: Prompt,
	arm: Arm,
	run: number
): Promise<Run> {
	const args = cliArgs(options, prompt, arm)
	const result: Run = {
		id: prompt.id,
		kind: prompt.kind,
		arm,
		run,
		wallMs: 0,
		modelCalls: 0,
		inputTokens: 0,
		cacheRead: 0,
		cacheWrite: 0,
		outputTokens: 0,
		toolCalls: 0,
		toolNames: [],
		jevCalls: 0,
		jevErrors: 0,
		jevTokens: 0,
		jevMs: 0,
		pass: false,
		finalAnswer: '',
		factScores: []
	}
	if (options.comparison)
		Object.assign(result, {
			runId: randomUUID(),
			decisionRounds: 0,
			modelCost: 0,
			searchAttempts: 0,
			searchUses: 0,
			searchFallbacks: 0,
			fallbackReasons: [],
			timedOut: false
		})
	const dir = arm !== 'plain' ? mkdtempSync(join(tmpdir(), 'pi-jev-bench-')) : undefined
	try {
		const log = dir && join(dir, 'log.jsonl')
		const started = performance.now()
		await runPi(args, options.repo, log, result, options.comparison?.timeoutMs)
		result.wallMs = Math.round(performance.now() - started)
		if (log) addJevCost(log, result)
		return result
	} finally {
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
}
