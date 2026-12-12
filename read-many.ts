import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

const GUIDANCE = [
	'When the next step is to read two or more already-known independent file paths or ranges, use one `eval` call with the Jev Harness `read_many` shortcut.',
	'Send these arguments, replacing only the example paths:',
	`\`${JSON.stringify({ language: 'js', code: 'read_many(["src/a.ts:1-30","src/b.ts:12-20:raw"])' })}\``,
	'Put the bare `read_many([...])` expression in the entire `code` field. Jev Harness expands it before JavaScript runs and prints the results automatically.',
	'Use native `read` for a single path or when a prior result determines the next path.',
	'Choose targeted line ranges. For broad scans, use `read_many({"paths":["a.ts","b.ts"],"maxCharsPerPath":4000})` for previews and follow up on useful ranges.'
].join('\n')

// Consume quoted strings whole so punctuation and option names inside paths stay literal.
const LITERALS =
	/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b(?:paths|maxCharsPerPath)(?=\s*:)|,(?=\s*(?:[\]}]|$))/gs

function jsonToken(token: string): string {
	if (token === ',') return ''
	if (token.startsWith('"')) return token
	if (!token.startsWith("'")) return JSON.stringify(token)
	// Keep JSON escapes intact, including escaped backslashes before a quote.
	const body = token.slice(1, -1).replace(/\\.|"/gs, (escape) => {
		if (escape === "\\'") return "'"
		if (escape === '"') return '\\"'
		return escape
	})
	return `"${body}"`
}

function batchCode(paths: readonly string[], maxChars?: number): string {
	const preview =
		maxChars === undefined
			? ''
			: `
			if (!value.hasError && text.length > ${maxChars}) {
				const end = text.lastIndexOf('\\n', ${maxChars} - 1) + 1 || ${maxChars};
				text = text.slice(0, end) + '\\n[read_many preview: ' + (text.length - end) + ' characters omitted. Read a narrower range for more.]';
			}`
	return `{
	const paths = ${JSON.stringify(paths)};
	const pending = paths.entries();
	const results = [];
	async function worker() {
		for (const [index, path] of pending) {
			let value;
			try {
				value = await tool.read({ path });
			} catch (error) {
				results[index] = String(error);
				continue;
			}
			let text = typeof value === 'string' ? value : value.text;${preview}
			results[index] = text;
		}
	}
	await Promise.all(Array.from({ length: Math.min(4, paths.length) }, worker));
	for (const [index, path] of paths.entries()) {
		print(JSON.stringify(path) + '\\n' + results[index]);
	}
}`
}

export function expandReadMany(code: string): string | { block: true; reason: string } | undefined {
	const args = /^\s*read_many\s*\(([\s\S]*)\)\s*;?\s*$/.exec(code)?.[1]
	if (args === undefined) return undefined
	let inputArgs: unknown
	try {
		inputArgs = JSON.parse(args.replace(LITERALS, jsonToken))
	} catch {
		return {
			block: true,
			reason:
				'Use literal paths in read_many(["a", "b"]) or read_many({paths:["a", "b"], maxCharsPerPath:4000}). For computed paths, call tool.read({ path }) directly.'
		}
	}
	const options =
		inputArgs && typeof inputArgs === 'object' && !Array.isArray(inputArgs) ? inputArgs : undefined
	const paths = options && 'paths' in options ? options.paths : inputArgs
	const maxChars = options && 'maxCharsPerPath' in options ? options.maxCharsPerPath : undefined
	if (
		options &&
		(typeof maxChars !== 'number' || !Number.isSafeInteger(maxChars) || maxChars < 1)
	) {
		return {
			block: true,
			reason: 'read_many preview requires a positive integer maxCharsPerPath.'
		}
	}
	if (
		!Array.isArray(paths) ||
		!paths.length ||
		!paths.every((path: unknown) => typeof path === 'string' && path.trim())
	) {
		return { block: true, reason: 'read_many expects at least one non-empty path string.' }
	}
	return batchCode(paths, typeof maxChars === 'number' ? maxChars : undefined)
}

export function registerReadMany(pi: ExtensionAPI, enabled: () => boolean): void {
	pi.on('before_agent_start', ({ systemPrompt }) => {
		if (!enabled()) return undefined
		const tools = pi.getActiveTools()
		if (!tools.includes('eval') || !tools.includes('read')) return undefined
		return { systemPrompt: [...systemPrompt, GUIDANCE] }
	})

	pi.on('tool_call', ({ toolName, input }) => {
		if (toolName !== 'eval' || input.language !== 'js' || !enabled()) return undefined
		if (typeof input.code !== 'string') return undefined
		const code = expandReadMany(input.code)
		if (typeof code !== 'string') return code
		return { input: { ...input, code } }
	})
}
