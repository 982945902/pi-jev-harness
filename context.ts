import { isUtf8 } from 'node:buffer'
import { hash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { revision, termsIn, type FileExcerpt } from './prefetch.ts'
import { projectScope } from './project-path.ts'

const MAX_RANGES = 32

const MAX_TERMS = 128

const MAX_BYTES = 200 * 1024

type Stamp = { path: string; revision: string; parents: string }

type Evidence = Stamp & { terms: Set<string> }

type Selection = { path: string; start: number; end: number; expand: boolean }

function localPath(cwd: string, path: string) {
	if (
		!path ||
		path.includes('://') ||
		/[\r\n\\]/.test(path) ||
		path.includes('\0') ||
		path.split('/').includes('..')
	)
		return null
	const name = relative(cwd, resolve(cwd, path))
	if (!name || isAbsolute(name) || name === '..' || name.startsWith(`..${sep}`)) return null
	return `./${name.split(sep).join('/')}`
}

// Directory revisions catch replacements and new siblings without a project scan.
function snapshot(cwd: string, path: string): Stamp | null {
	try {
		let dir = cwd
		let parents = ''
		for (const segment of path.split('/').slice(0, -1)) {
			dir = join(dir, segment)
			const parent = lstatSync(dir)
			if (!parent.isDirectory()) return null
			parents += `${revision(parent)};`
		}
		const file = lstatSync(join(cwd, path))
		if (!file.isFile() || !file.size || file.size > MAX_BYTES) return null
		return { path, revision: revision(file), parents }
	} catch {
		// A missing or inaccessible path has no reusable evidence.
		return null
	}
}

function readSource(cwd: string, name: string, expected?: string) {
	const path = localPath(cwd, name)
	if (!path) return null
	const stamp = snapshot(cwd, path)
	if (!stamp || (expected !== undefined && stamp.revision !== expected)) return null
	try {
		const fd = openSync(
			join(cwd, path),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
		)
		try {
			const file = fstatSync(fd)
			if (revision(file) !== stamp.revision || !file.isFile()) return null
			const bytes = Buffer.allocUnsafe(file.size)
			if (readSync(fd, bytes) !== bytes.length || bytes.includes(0) || !isUtf8(bytes)) return null
			if (revision(fstatSync(fd)) !== stamp.revision) return null
			const lines = bytes
				.toString()
				.replace(/\r?\n$/, '')
				.split(/\r?\n/)
			return { stamp, lines }
		} finally {
			closeSync(fd)
		}
	} catch {
		// Files may change between a successful tool read and its result hook.
		return null
	}
}

function positive(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function selection(cwd: string, input: unknown): Selection | null {
	if (
		!input ||
		typeof input !== 'object' ||
		!('path' in input) ||
		typeof input.path !== 'string' ||
		'rev' in input
	)
		return null
	const { path } = input
	// Parse only the final selector, not colons inside a filename.
	const match = /(?::raw)?:(?:(\d+)(?:([-+])(\d*))?|-(\d+))(:raw)?$/.exec(path)
	if (!match && !path.endsWith(':raw')) {
		const start = 'offset' in input ? input.offset : 1
		if (!positive(start)) return null
		if (!('limit' in input)) return { path, start, end: Infinity, expand: false }
		if (!positive(input.limit)) return null
		return { path, start, end: start + input.limit - 1, expand: false }
	}
	if ('offset' in input || 'limit' in input) return null
	// A real Pi filename can itself end in an OMP selector. Don't guess
	// between two local files even when their visible lines happen to agree.
	const literal = localPath(cwd, path)
	if (!literal || snapshot(cwd, literal)) return null
	if (!match) return { path: path.slice(0, -4), start: 1, end: Infinity, expand: false }
	const start = match[4] ? -Number(match[4]) : Number(match[1])
	if (!positive(Math.abs(start))) return null
	let end = start
	if (match[2] === '-' || start < 0) end = Number(match[3] || Infinity)
	if (match[2] === '+') end = start + Number(match[3]) - 1
	if (end < start) return null
	return { path: path.slice(0, match.index), start, end, expand: !match[0].includes(':raw') }
}

function visibleRange(lines: string[], request: Selection, content: string) {
	const start = request.start < 0 ? Math.max(1, lines.length + request.start + 1) : request.start
	let end = Math.min(lines.length, request.end)
	// Pi appends continuation notices after a limited or truncated read.
	const footer =
		/\n\n\[(?:\d+ more lines in file|Showing lines \d+-\d+ of \d+(?: \([^\n]+ limit\))?)\. Use offset=(\d+) to continue\.\]$/.exec(
			content
		)
	if (footer) {
		end = Math.min(end, Number(footer[1]) - 1)
		content = content.slice(0, footer.index).replace(/\r$/, '')
	}
	if (end < start) return null
	const rows = content.replace(/\r?\n$/, '').split(/\r?\n/)
	// Plain Pi and OMP :raw reads must agree with the requested lines. Non-raw
	// OMP reads can also include one leading and three trailing context lines.
	const matches = (first: number, last: number) =>
		rows.length === last - first + 1 && rows.every((row, index) => row === lines[first + index - 1])
	if (matches(start, end)) return { start, end }
	if (request.expand && matches(Math.max(1, start - 1), Math.min(lines.length, end + 3)))
		return { start, end }
	// OMP can prefix rows with a number and ':' or '|', plus a file hash header.
	// Only credit a contiguous run of exact, numbered source lines.
	let next = start
	for (const row of rows) {
		const numbered = /^(\d+)[:|]/.exec(row)
		if (!numbered) {
			if (next > start && next <= end) return null
			continue
		}
		const at = Number(numbered[1])
		if (at < start || at > end) continue
		if (at !== next || row.slice(numbered[0].length) !== lines[at - 1]) return null
		next++
	}
	return next > end ? { start, end } : null
}

// Hashes avoid keeping prompts, quoted phrases, or slices backed by source bodies.
function key(term: string) {
	return hash('sha256', term)
}

function symbols(lines: string[], start: number, end: number) {
	const found = new Set<string>()
	for (let i = start - 1; i < end && found.size < MAX_TERMS; i++) {
		for (const [symbol] of (lines[i] ?? '').matchAll(/\b[a-zA-Z_]\w{1,199}\b/g)) {
			if (!/[A-Z_]/.test(symbol)) continue
			found.add(key(symbol))
			if (found.size >= MAX_TERMS) break
		}
	}
	return found
}

function sameRevision(old: Evidence, current: Stamp | null) {
	return old.revision === current?.revision && old.parents === current.parents
}

/** A bounded, session-local index of lines the model has actually received. */
export class ContextMemory {
	readonly #entries = new Map<string, Evidence>()
	#cwd = ''

	clear(): void {
		this.#entries.clear()
		this.#cwd = ''
	}

	#store(cwd: string, stamp: Stamp, start: number, end: number, terms: Set<string>) {
		if (this.#cwd !== cwd) this.clear()
		this.#cwd = cwd
		const anchor = `${stamp.path}:${start}-${end}`
		const prior = this.#entries.get(anchor)
		if (prior && sameRevision(prior, stamp)) {
			for (const term of prior.terms) {
				if (terms.size >= MAX_TERMS) break
				terms.add(term)
			}
		}
		this.#entries.delete(anchor)
		this.#entries.set(anchor, { ...stamp, terms })
		if (this.#entries.size > MAX_RANGES) {
			const oldest = this.#entries.keys().next().value
			if (oldest) this.#entries.delete(oldest)
		}
	}

	remember(cwd: string, terms: string[], parts: FileExcerpt[]): void {
		if (!projectScope(cwd)) return
		for (const part of parts) {
			const source = readSource(cwd, part.path, part.revision)
			if (!source) continue
			const blocks = part.content.split('\n\n')
			for (const [index, { start, end }] of part.ranges.entries()) {
				if (start < 1 || start > end || end > source.lines.length) continue
				const rows = blocks[index]?.split('\n')
				if (!rows || rows[0] !== `--- ${part.path}:${start}-${end}`) continue
				const found = new Set<string>()
				let at = start
				for (; at <= end; at++) {
					const line = source.lines[at - 1] ?? ''
					const prefix = `${String(at).padStart(4)}  `
					const row = rows[at - start + 1]
					if (!row?.startsWith(prefix)) break
					let visible = row.slice(prefix.length).replace(/\r$/, '')
					if (visible !== line) {
						if (!visible.endsWith('…')) break
						visible = visible.slice(0, -1)
						if (!line.startsWith(visible)) break
					}
					for (const term of terms) {
						if (found.size < MAX_TERMS && visible.includes(term)) found.add(key(term))
					}
				}
				if (at > end) this.#store(cwd, source.stamp, start, end, found)
			}
		}
	}

	observeRead(cwd: string, input: unknown, content: string): void {
		if (!content || content.length > MAX_BYTES || !projectScope(cwd)) return
		const request = selection(cwd, input)
		if (!request) return
		const source = readSource(cwd, request.path)
		if (!source) return
		const range = visibleRange(source.lines, request, content)
		if (!range) return
		const { start, end } = range
		this.#store(cwd, source.stamp, start, end, symbols(source.lines, start, end))
	}

	lookup(cwd: string, terms: string[]): string[] {
		if (cwd !== this.#cwd || !terms.length || !this.#entries.size) return []
		const paths = new Set<string>()
		const implicit = new Set<string>()
		for (const term of terms) {
			if (!term.trim()) return []
			if (!term.includes('/') && !/\.[\w-]+$/.test(term)) continue
			const path = localPath(cwd, term)
			if (!path) return []
			for (const entry of this.#entries.values()) {
				if (entry.path !== path) continue
				paths.add(path)
				implicit.add(term)
				for (const token of termsIn(term)) implicit.add(token)
				break
			}
		}
		const wanted = terms.filter((term) => !implicit.has(term)).map(key)
		const matches = new Map<string, string>()
		for (const [anchor, entry] of this.#entries) {
			if (paths.size && !paths.has(entry.path)) continue
			const hits = wanted.filter((term) => entry.terms.has(term))
			if (!paths.size && !hits.length) continue
			if (!sameRevision(entry, snapshot(cwd, entry.path))) {
				this.#entries.delete(anchor)
				continue
			}
			if (paths.size) matches.set(entry.path, anchor)
			for (const term of hits) {
				const previous = matches.get(term)
				if (previous && this.#entries.get(previous)?.path !== entry.path) return []
				matches.set(term, anchor)
			}
		}
		if (matches.size !== paths.size + new Set(wanted).size) return []
		const anchors = [...new Set(matches.values())]
		for (const anchor of anchors) {
			const entry = this.#entries.get(anchor)
			if (entry) {
				this.#entries.delete(anchor)
				this.#entries.set(anchor, entry)
			}
		}
		return anchors
	}
}
