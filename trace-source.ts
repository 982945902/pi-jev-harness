import { withTextSource } from './extract-source.ts'

export type Site = { path: string; line: number; column: number; text: string }

export type Call = Site & { caller: string | null; callee: string }

type Token = { value: string; row: number; column: number; pair?: number }

const IDENTIFIER = /^[$_\p{ID_Start}][$\p{ID_Continue}]{0,119}$/u

const NON_CALL =
	/^(?:if|while|for|switch|catch|with|function|return|throw|typeof|void|delete|await|yield|new|in|instanceof|import|export|default|super|this|do|else|case)$/

// Consume literal bodies in one step so braces and comment markers within them stay inert.
const TOKEN =
	/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)|[$_\p{ID_Start}][$\p{ID_Continue}]*|=>|\?\.|\S/gu

function tokenize(lines: string[]) {
	const tokens: Token[] = []
	const stack: number[] = []
	let row = 0
	let start = 0
	for (const match of lines.join('\n').matchAll(TOKEN)) {
		const value = match[0]
		if (value.startsWith('//') || value.startsWith('/*')) continue
		while (match.index > start + (lines[row]?.length ?? 0)) {
			start += (lines[row]?.length ?? 0) + 1
			row++
		}
		const token: Token = { value, row, column: match.index - start + 1 }
		if (/^[({[]$/.test(value)) stack.push(tokens.length)
		if (/^[)}\]]$/.test(value)) {
			const open = stack.pop()
			if (open !== undefined && tokens[open]) {
				tokens[open].pair = tokens.length
				token.pair = open
			}
		}
		tokens.push(token)
	}
	return tokens
}

// A concise arrow ends at a statement or enclosing expression boundary. Jump balanced groups.
function expressionEnd(tokens: Token[], start: number) {
	for (let i = start; i < tokens.length; i++) {
		const token = tokens[i]
		if (!token || /^[,;)}\]]$/.test(token.value)) return i
		if (i > start && token.row !== tokens[i - 1]?.row && IDENTIFIER.test(token.value)) return i
		if (token.pair !== undefined) i = token.pair
	}
	return tokens.length
}

function binding(tokens: Token[], index: number) {
	if (tokens[index - 1]?.value === 'async') index--
	if (tokens[index - 1]?.value !== '=' || !/^(const|let|var)$/.test(tokens[index - 3]?.value ?? ''))
		return
	return tokens[index - 2]
}

function functionBody(tokens: Token[], index: number) {
	const arrow = tokens[index]?.value === '=>'
	let name: Token | undefined
	let start = index + 1
	if (arrow) {
		const arg = tokens[index - 1]
		name = binding(tokens, arg?.value === ')' ? (arg.pair ?? index) : index - 1)
	} else {
		if (tokens[start]?.value === '*') start++
		name = binding(tokens, index)
		if (tokens[start]?.value !== '(') {
			name ??= tokens[start]
			start++
		}
		if (tokens[start]?.value !== '(') return
		const close = tokens[start]?.pair
		if (close === undefined) return
		start = close + 1
		// Simple TS return annotations, including Promise<T>. Don't cross an overload.
		if (tokens[start]?.value === ':') {
			while (start < close + 24 && !/^[{;}]$/.test(tokens[start]?.value ?? '')) start++
		}
	}
	if (!name || !IDENTIFIER.test(name.value)) return
	const first = tokens[start]
	if (!first || (!arrow && first.value !== '{')) return
	const end = first.value === '{' ? first.pair : expressionEnd(tokens, start)
	if (end !== undefined) return { name, start, end }
}

function parse(path: string, lines: string[]) {
	const tokens = tokenize(lines)
	const definitions: (Site & { symbol: string })[] = []
	const calls: Call[] = []
	const scopes: { name: Token; start: number; end: number }[] = []
	let clipped = false

	function site({ row, column }: Token): Site {
		const line = lines[row] ?? ''
		if (line.length > 200) clipped = true
		const offset = Math.max(0, column - 70)
		return {
			path,
			line: row + 1,
			column,
			text: line.length <= 200 ? line : line.slice(offset, offset + 200)
		}
	}

	for (const [index, token] of tokens.entries()) {
		while (scopes.length && index >= (scopes.at(-1)?.end ?? 0)) scopes.pop()
		if (token.value === 'function' || token.value === '=>') {
			const body = functionBody(tokens, index)
			if (body) {
				definitions.push({ ...site(body.name), symbol: body.name.value })
				scopes.push(body)
			}
			continue
		}
		if (!IDENTIFIER.test(token.value) || NON_CALL.test(token.value)) continue
		const prev = tokens[index - 1]?.value
		if (
			prev === '.' ||
			prev === '?.' ||
			prev === 'function' ||
			prev === 'new' ||
			(prev === '*' && tokens[index - 2]?.value === 'function')
		)
			continue
		const open = tokens[index + 1]
		if (open?.value !== '(' || open.pair === undefined || tokens[open.pair + 1]?.value === '{')
			continue
		const owner = scopes.at(-1)
		calls.push({
			...site(token),
			caller: owner && index >= owner.start ? owner.name.value : null,
			callee: token.value
		})
	}
	return { definitions, calls, clipped }
}

export function traceSource(root: string, file: string, path: string, signal: AbortSignal) {
	return withTextSource(root, file, signal, async (scan) => {
		const lines: string[] = []
		const coverage = await scan((_line, text) => lines.push(text))
		if (coverage.clippedLines || coverage.bytes > 200 * 1024) return
		return parse(path, lines)
	})
}
