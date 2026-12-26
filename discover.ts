import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

import { noul, THRESHOLDS, type Question, type Result } from './jev.ts'
import { availableView, terms, toolIdentity, toolService, type CatalogTool } from './selection.ts'
import { active, DISCOVER_TOOL, short, type Harness, type Mode } from './types.ts'

const REMOTE_LIMIT = 3

const OUTPUT_LIMIT = 5

type Tool = { name: string; description: string; mcpServerName?: string }

type Rerank = (
	state: { query: string; tools: Tool[] },
	questions: Record<string, Question>
) => Promise<Result | null>

function summarize(tool: Tool) {
	return { name: tool.name, description: short(tool.description, 200) }
}

// OMP also flattens server and operation names with a single underscore.
// A server prefix such as mcp__joy_ops is still a useful search by itself.
function qualifiedName(query: string, inventory: readonly Tool[]): boolean {
	if (/^jev_[\w.-]+$/iu.test(query)) return true
	const id = /^mcp__([\w.-]+)$/iu.exec(query)?.[1]
	if (!id || !id.includes('_') || id.endsWith('_')) return false
	if (id.includes('__')) return true
	return !inventory.some((tool) => tool.mcpServerName === id || tool.name.startsWith(`${query}__`))
}

function candidates(query: string, inventory: readonly Tool[], names: readonly string[]): Tool[] {
	const enabled = new Set(names)
	enabled.delete(DISCOVER_TOOL)
	if (enabled.has(query)) {
		const exact = inventory.find((tool) => tool.name === query)
		return exact ? [summarize(exact)] : []
	}
	if (qualifiedName(query, inventory)) return []
	const requested = terms(query)
	for (const generic of ['mcp', 'tool', 'tools', 'the', 'and', 'for', 'to', 'of', 'with'])
		requested.delete(generic)
	if (!requested.size) return []
	const matches = []
	for (const tool of inventory) {
		if (!enabled.has(tool.name)) continue
		// OMP supplies the server separately. Also recognize qualified names in plain inventories.
		const server = toolService(tool)
		const service = server ? terms(server) : undefined
		const name = terms(tool.name)
		let description: Set<string> | undefined
		let serviceHits = 0
		let score = 0
		for (const term of requested) {
			if (service?.has(term)) serviceHits++
			else if (name.has(term)) score += 3
			else if ((description ??= terms(tool.description)).has(term)) score++
		}
		if (serviceHits || score) matches.push({ tool, serviceHits, score })
	}
	matches.sort(
		(a, b) =>
			b.serviceHits - a.serviceHits ||
			b.score - a.score ||
			a.tool.name.localeCompare(b.tool.name, 'en')
	)
	const [best, next] = matches
	// Require at least a name hit or three description hits before trusting a lead.
	if (best && next && best.score >= 3) {
		if (best.serviceHits > next.serviceHits || best.score >= 2 * next.score)
			return [summarize(best.tool)]
		// Ambiguous actions on a specific service shouldn't send other services to Jev.
		if (best.serviceHits)
			return matches
				.filter((match) => match.serviceHits === best.serviceHits && match.score > 0)
				.slice(0, OUTPUT_LIMIT)
				.map(({ tool }) => summarize(tool))
	}
	return matches.slice(0, OUTPUT_LIMIT).map(({ tool }) => summarize(tool))
}

export async function discoverTools(
	query: string,
	inventory: readonly Tool[],
	enabled: readonly string[],
	mode: Mode,
	rerank?: Rerank
): Promise<Tool[]> {
	const tools = candidates(query.trim(), inventory, enabled)
	if (tools.length < 2 || !rerank || mode === 'off') return tools
	const shortlist = tools.slice(0, REMOTE_LIMIT)
	const questions = Object.fromEntries(
		shortlist.map(({ name }) => [name, noul(`Does ${name} match the requested operation?`)])
	)
	const compact = shortlist.map(({ name, description }) => ({
		name,
		description: short(description.replace(/\s+/gu, ' ').trim(), 95)
	}))
	const result = await rerank({ query, tools: compact }, questions)
	if (mode !== 'on' || !result?.answers) return tools
	const ranked = []
	for (const tool of shortlist) {
		const answer = result.answers[tool.name]
		if (
			answer?.type !== 'noul' ||
			!Number.isFinite(answer.noul) ||
			answer.noul < 0 ||
			answer.noul > 1
		)
			return tools
		if (answer.noul >= THRESHOLDS.toolNeeded) ranked.push({ tool, score: answer.noul })
	}
	ranked.sort((a, b) => b.score - a.score)
	return ranked.map(({ tool }) => tool)
}

type ToolView = Pick<ExtensionAPI, 'getActiveTools'> & {
	getAllTools(): readonly CatalogTool[]
	setActiveTools(names: string[]): void | Promise<void>
}

export async function activateFilteredTool(
	pi: ToolView,
	h: Harness,
	name: string,
	signal?: AbortSignal
) {
	const filter = h.toolFilter
	if (!filter?.hidden.has(name)) return undefined
	const previous = filter.change
	await previous
	signal?.throwIfAborted()
	if (
		h.toolFilter !== filter ||
		filter.change !== previous ||
		h.config.mode !== 'on' ||
		(h.config.toolSelection === 'shadow' && !filter.opened)
	)
		return undefined
	const current = pi.getActiveTools()
	if (!availableView(current, filter.visible) || current.includes(name)) return undefined
	const tool = pi.getAllTools().find((entry) => entry.name === name)
	if (!tool || toolIdentity(tool) !== filter.hidden.get(name)) return undefined
	const next = [...current, name]
	filter.change = Promise.resolve()
		.then(() => pi.setActiveTools(next))
		.finally(() => {
			if (availableView(pi.getActiveTools(), next)) filter.visible = next
		})
		.catch(() => undefined)
	await filter.change
	if (h.toolFilter !== filter || filter.visible !== next) return undefined
	filter.opened?.add(name)
	return summarize(tool)
}

export function registerToolDiscovery(
	pi: ToolView & Pick<ExtensionAPI, 'registerTool' | 'zod'>,
	h: Harness
): void {
	pi.registerTool({
		name: DISCOVER_TOOL,
		label: 'Find tools',
		description:
			'Find enabled specialist tools and tools this harness temporarily hid. To reopen one hidden tool, give its exact name and set activate to true.',
		loadMode: 'essential',
		approval: 'read',
		parameters: pi.zod.object({
			query: pi.zod.string().trim().min(1).max(300),
			activate: pi.zod.boolean().optional()
		}),
		async execute(_id, { query, activate }, signal, _onUpdate, ctx) {
			signal?.throwIfAborted()
			const activated = activate ? await activateFilteredTool(pi, h, query, signal) : undefined
			const inventory = pi.getAllTools()
			const enabled = pi.getActiveTools()
			const hidden = new Set<string>()
			const filter = h.toolFilter
			if (
				!activated &&
				filter &&
				h.config.mode === 'on' &&
				(h.config.toolSelection !== 'shadow' || filter.opened) &&
				availableView(enabled, filter.visible)
			) {
				const shown = new Set(enabled)
				for (const tool of inventory) {
					const identity = filter.hidden.get(tool.name)
					if (identity !== undefined && !shown.has(tool.name) && identity === toolIdentity(tool))
						hidden.add(tool.name)
				}
			}
			const tools = activated
				? [activated]
				: await discoverTools(
						query,
						inventory,
						[...enabled, ...hidden],
						h.config.mode,
						active(h)
							? (state, questions) =>
									h.jev('tool_search', state, questions, ctx, signal ? { signal } : {})
							: undefined
					)
			signal?.throwIfAborted()
			const hiddenMatches = tools.filter((tool) => hidden.has(tool.name)).map((tool) => tool.name)
			const text = tools
				.map(
					(tool) =>
						`${tool.name}${hidden.has(tool.name) ? ' (temporarily hidden)' : ''}: ${tool.description}`
				)
				.join('\n')
			return {
				details: {
					tools,
					...(hiddenMatches.length && { hidden: hiddenMatches }),
					...(activated && { activated: activated.name })
				},
				content: [
					{
						type: 'text',
						text: activated
							? `Activated ${text}`
							: text || 'No matching enabled tools. Try the service name or a more specific action.'
					}
				]
			}
		}
	})
}
