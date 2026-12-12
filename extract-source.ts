import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'

import { revision } from './prefetch.ts'
import { resolveProjectPath } from './project-path.ts'

const BLOCK_BYTES = 64 * 1024

const LINE_CHARS = 64 * 1024

type Coverage = { bytes: number; lines: number; clippedLines: number; lineLimit: number }

type Visit = (line: number, text: string, clipped: boolean) => void

type Scan = (visit: Visit) => Promise<Coverage>

function decode(decoder: TextDecoder, bytes?: Uint8Array): string {
	let text: string
	try {
		text = decoder.decode(bytes, { stream: bytes !== undefined })
	} catch (error) {
		throw new Error('Expected UTF-8 text, found binary or malformed input.', { cause: error })
	}
	if (text.includes('\0')) throw new Error('Expected text, found binary input (NUL byte).')
	return text
}

// Keep only the prefix while consuming and validating the entire physical line.
function lineReader(visit: Visit, coverage: Coverage) {
	let pending = ''
	let clipped = false

	function emit() {
		if (clipped) coverage.clippedLines++
		const text = clipped ? pending.replace(/[\uD800-\uDBFF]$/, '') : pending.replace(/\r$/, '')
		visit(++coverage.lines, text, clipped)
		pending = ''
		clipped = false
	}

	return (chunk: string, final = false) => {
		let start = 0
		while (start < chunk.length) {
			const newline = chunk.indexOf('\n', start)
			const end = newline < 0 ? chunk.length : newline
			const remaining = LINE_CHARS - pending.length
			if (end - start > remaining) clipped = true
			pending += chunk.slice(start, Math.min(end, start + remaining))
			if (newline < 0) break
			emit()
			start = newline + 1
		}
		if (final && pending) emit()
	}
}

async function scanText(
	file: FileHandle,
	bytes: number,
	buffer: Buffer,
	visit: Visit,
	signal?: AbortSignal
): Promise<Coverage> {
	const coverage = { bytes, lines: 0, clippedLines: 0, lineLimit: LINE_CHARS }
	const consume = lineReader(visit, coverage)
	const decoder = new TextDecoder('utf-8', { fatal: true })
	let offset = 0
	while (offset < bytes) {
		signal?.throwIfAborted()
		const length = Math.min(buffer.length, bytes - offset)
		const { bytesRead } = await file.read(buffer, 0, length, offset)
		signal?.throwIfAborted()
		if (!bytesRead) throw new Error('Source shrank during extraction.')
		consume(decode(decoder, buffer.subarray(0, bytesRead)))
		offset += bytesRead
	}
	consume(decode(decoder), true)
	return coverage
}

// Reuse one descriptor for backward correlations. Never follow an expanding log indefinitely.
export async function withTextSource<T>(
	cwd: string,
	source: string,
	signal: AbortSignal | undefined,
	run: (scan: Scan) => Promise<T>
): Promise<T> {
	signal?.throwIfAborted()
	const path = resolveProjectPath(cwd, source, 'file')
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		const initial = await file.stat()
		if (!initial.isFile()) throw new Error('Expected a regular text file.')
		const buffer = Buffer.allocUnsafe(Math.min(initial.size, BLOCK_BYTES))
		const result = await run((visit) => scanText(file, initial.size, buffer, visit, signal))
		const current = await file.stat()
		signal?.throwIfAborted()
		if (revision(initial) !== revision(current)) {
			throw new Error('Source changed during extraction. Retry with a stable copy.')
		}
		return result
	} finally {
		await file.close()
	}
}
