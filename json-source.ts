import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

import { revision } from './prefetch.ts'
import { resolveProjectPath } from './project-path.ts'

const MAX_BYTES = 4 * 1024 * 1024

/** Decode a stable, bounded snapshot. A prefix must never masquerade as complete input. */
export async function readProjectJson(
	cwd: string,
	source: string,
	signal?: AbortSignal
): Promise<unknown> {
	signal?.throwIfAborted()
	const path = resolveProjectPath(cwd, source, 'file')
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		const initial = await file.stat()
		if (!initial.isFile() || initial.size > MAX_BYTES)
			throw new Error('Expected a regular JSON file up to 4 MiB.')
		const buffer = Buffer.allocUnsafe(initial.size)
		let offset = 0
		while (offset < buffer.length) {
			signal?.throwIfAborted()
			const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
			if (!bytesRead) throw new Error('Incomplete JSON file read.')
			offset += bytesRead
		}
		const current = await file.stat()
		signal?.throwIfAborted()
		if (revision(initial) !== revision(current)) throw new Error('JSON file changed during read.')
		try {
			return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
		} catch {
			throw new Error('Expected a complete UTF-8 JSON document.')
		}
	} finally {
		await file.close()
	}
}
