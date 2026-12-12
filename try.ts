// Dry run of the routing and pre-fetch decisions on a prompt, against the current directory:
//   node try.ts "fix the failing test in src/parser.ts"
import { loadConfig } from './config.ts'
import { ask, choiceOf, noulOf, relevanceQuestions, routingQuestions, THRESHOLDS } from './jev.ts'
import {
	definitionExcerpt,
	discoverFiles,
	excerptsFor,
	localSearch,
	rankFiles,
	termsIn
} from './prefetch.ts'
import { THRESHOLD_ALWAYS_KEEP } from './types.ts'

const config = loadConfig()

const prompt =
	process.argv.slice(2).join(' ') || 'where is the tick loop and how does the veto work?'

const tools = [
	['read', 'Read file contents'],
	['bash', 'Run a shell command'],
	['edit', 'Make a targeted edit to a file'],
	['write', 'Create or overwrite a file'],
	['grep', 'Search file contents with regex'],
	['find', 'Find files by glob'],
	['ls', 'List a directory']
].map(([name = '', description = '']) => ({ name, description }))

const routed = await ask(
	{ prompt, cwd: process.cwd(), tools },
	routingQuestions(tools.map((tool) => tool.name)),
	config
)

const kind = choiceOf(routed.answers, 'kind')

console.log(
	`kind: ${kind.choice} (${kind.confidence.toFixed(2)})  ${routed.ms}ms ${routed.inputTokens} tok`
)

if (
	kind.confidence < THRESHOLDS.routeConfidence ||
	kind.choice === 'unclear' ||
	kind.choice === 'answer'
) {
	console.log('no tool filtering')
} else {
	for (const tool of tools) {
		const probability = noulOf(routed.answers, `use_${tool.name}`)
		const keep = THRESHOLD_ALWAYS_KEEP.includes(tool.name) || probability >= THRESHOLDS.toolNeeded
		console.log(`  ${keep ? 'keep' : 'hide'} ${tool.name.padEnd(6)} ${probability.toFixed(2)}`)
	}
}

const terms = termsIn(prompt)

const list = await discoverFiles(process.cwd(), terms, localSearch(process.cwd()), new Map())

if (!list) {
	console.log('named file in prompt → no pre-fetch')
} else {
	console.log(`terms: ${terms.join(', ') || '(none)'} → ${list.length} candidate files`)
	const definition =
		config.prefetchFiles > 0 && definitionExcerpt(process.cwd(), list, config.prefetchLines)
	if (definition) {
		console.log(`local declaration, no ranking request: ${definition.content.split('\n', 1)[0]}`)
	} else if (list.length && config.prefetchFiles > 0) {
		const relevance = await ask(
			{ task: prompt, files: list },
			relevanceQuestions(list.map((file) => file.path)),
			config
		)
		const first = choiceOf(relevance.answers, 'first')
		console.log(
			`relevance: ${relevance.ms}ms ${relevance.inputTokens} tok, first: ${first.choice} (${first.confidence.toFixed(2)})`
		)
		const ranked = rankFiles(list, relevance.answers)
		const injected = excerptsFor(process.cwd(), ranked, config.prefetchFiles, config.prefetchLines)
		console.log(`ranked files; ${injected.length} to inject:`)
		for (const file of ranked) {
			const read = injected.find((item) => item.path === file.path)
			const ranges = read?.ranges.map((range) => `${range.start}-${range.end}`).join(', ')
			const decision = read ? 'inject' : 'skip'
			console.log(
				`  ${decision} ${file.score.toFixed(2)} ${file.path}${ranges ? `:${ranges}` : ''}`
			)
		}
	}
}
