import { appendFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { irToJsonSchema } from '@oh-my-pi/omptype'
import * as zod from '@oh-my-pi/omptype/zod'

import { loadConfig } from '../config.ts'
import { ask, type Result } from '../jev.ts'
import { runSearch, searchParameters } from '../search.ts'
import type { Config, Harness } from '../types.ts'
import { isRecord } from './lib.ts'

function benchClient(
	config: Config,
	record: (entry: Record<string, unknown>) => void
): Harness['jev'] {
	return async (what, state, questions, ctx, options) => {
		const count = Object.keys(questions).length
		const started = performance.now()
		let result: Result
		try {
			result = await ask(state, questions, {
				timeoutMs: config.timeoutMs,
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				signal: options?.signal ?? ctx.signal
			})
		} catch (error) {
			record({
				what,
				questions: count,
				ms: Math.round(performance.now() - started),
				error: error instanceof Error ? error.name : 'Error'
			})
			return null
		}
		record({ what, questions: count, ms: result.ms, tokens: result.inputTokens })
		return result
	}
}

export default function searchExtension(pi: ExtensionAPI): void {
	const arm = process.env.PI_JEV_SEARCH_ARM
	const log = process.env.PI_JEV_BENCH_LOG
	if ((arm !== 'local' && arm !== 'judged') || !log || !isAbsolute(log)) {
		throw new Error('Search bench requires a local or judged arm and an absolute log path.')
	}
	const record = (entry: Record<string, unknown>) =>
		appendFileSync(log, `${JSON.stringify(entry)}\n`)
	const config: Config = { ...loadConfig(), mode: 'on' }
	const jev = benchClient(config, record)
	const schema = searchParameters(zod)
	const parameters = irToJsonSchema(schema.ir, { dialect: null })
	if (!isRecord(parameters.properties)) throw new Error('Invalid search schema')
	delete parameters.properties.judge
	delete parameters.properties.rerank
	pi.registerTool({
		name: 'jev_search',
		label: 'Jev search',
		description:
			'Find project code for a Chinese or English goal. Returns sampled declarations and usage excerpts with line ranges. Use read for full context.',
		parameters,
		async execute(_id, input, signal, _onUpdate, ctx) {
			try {
				const args = schema.parse(input)
				const result = await runSearch(
					pi,
					{ config, jev },
					ctx,
					{ ...args, judge: arm === 'judged', rerank: false },
					signal
				)
				const decision = result.details.decision
				record({ what: 'search', decision: decision?.status ?? 'local', reason: decision?.reason })
				return result
			} catch (error) {
				record({ what: 'search', decision: 'abstained', reason: 'tool error' })
				throw error
			}
		}
	})
	pi.on('session_start', () => {
		record({ what: 'search_ready', active: pi.getActiveTools().includes('jev_search') })
	})
}
