import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync } from 'node:zlib'

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value))
}

function measureTools(
	body: unknown,
	candidates: Set<string>,
	selected: Set<string>,
	used: Set<string>
) {
	if (!object(body)) return null
	const tools = body.tools ?? []
	if (!Array.isArray(tools) || tools.some((tool) => !object(tool))) return null
	const candidateTools = []
	const retained = []
	const retainedWithUsed = []
	for (const tool of tools) {
		// Foldport Responses declarations use a top-level name. Built-ins may lack one.
		const name = tool.name
		const candidate = tool.type === 'function' && typeof name === 'string' && candidates.has(name)
		if (candidate) candidateTools.push(tool)
		if (!candidate || selected.has(name)) retained.push(tool)
		if (!candidate || selected.has(name) || used.has(name)) retainedWithUsed.push(tool)
	}
	const finalToolArrayBytes = body.tools == null ? 0 : bytes(tools)
	return {
		finalToolArrayBytes,
		finalCandidateDeclarationBytes: candidateTools.reduce((sum, tool) => sum + bytes(tool), 0),
		observedRemovedBytes: 0,
		hypotheticalRemovableBytes: finalToolArrayBytes ? finalToolArrayBytes - bytes(retained) : 0,
		hypotheticalRemovableBytesKeepingUsed: finalToolArrayBytes ? finalToolArrayBytes - bytes(retainedWithUsed) : 0
	}
}

type ShadowTurn = {
	session: string
	requests: Set<string>
	candidates: Set<string>
	selected: Set<string>
	used: Set<string>
	catalogEstimatedRemovableBytes: number
}

export async function reportShadowReplay(
	db: DatabaseSync,
	lines: AsyncIterable<string> | Iterable<string>
) {
	const turns: ShadowTurn[] = []
	const owners = new Map<string, number>()
	let successfulShadowTurns = 0
	let uncorrelatableTurns = 0
	for await (const line of lines) {
		let row: unknown
		try {
			row = JSON.parse(line)
		} catch {
			continue
		}
		if (!object(row) || row.what !== 'tool_selection_shadow' || row.status !== 'ok') continue
		successfulShadowTurns++
		if (
			typeof row.sessionId !== 'string' ||
			!strings(row.requestIds) ||
			!row.requestIds.length ||
			!strings(row.candidateNames) ||
			!strings(row.selected) ||
			!strings(row.actual) ||
			typeof row.estimatedSchemaBytesSaved !== 'number'
		) {
			uncorrelatableTurns++
			continue
		}
		const requests = new Set(row.requestIds)
		for (const id of requests) {
			const key = JSON.stringify([row.sessionId, id])
			owners.set(key, (owners.get(key) ?? 0) + 1)
		}
		turns.push({
			session: row.sessionId,
			requests,
			candidates: new Set(row.candidateNames),
			selected: new Set(row.selected),
			used: new Set(row.actual),
			catalogEstimatedRemovableBytes: row.estimatedSchemaBytesSaved
		})
	}
	const totals = {
		catalogEstimatedRemovableBytes: 0,
		finalToolArrayBytes: 0,
		finalCandidateDeclarationBytes: 0,
		observedRemovedBytes: 0,
		hypotheticalRemovableBytes: 0,
		hypotheticalRemovableBytesKeepingUsed: 0
	}
	const coverage = {
		successfulShadowTurns,
		uncorrelatableTurns,
		matchedTurns: 0,
		matchedRequests: 0,
		missingRequests: 0,
		ambiguousRequests: 0,
		unreadableRequests: 0,
		retainedReplayRequests: db.prepare('SELECT count(*) AS count FROM prompt_replays').get()?.count
	}
	const lookup = db.prepare(`
		SELECT body FROM prompt_replays JOIN prompt_replay_bodies USING(storage_group,session,digest)
		WHERE session = ? AND request_id = ? LIMIT 2
	`)
	for (const turn of turns) {
		let matched = false
		for (const id of turn.requests) {
			if (owners.get(JSON.stringify([turn.session, id])) !== 1) {
				coverage.ambiguousRequests++
				continue
			}
			const rows = lookup.all(turn.session, id)
			if (rows.length !== 1) {
				if (rows.length) coverage.ambiguousRequests++
				else coverage.missingRequests++
				continue
			}
			let measured = null
			try {
				const encoded = rows[0]?.body
				if (encoded instanceof Uint8Array) {
					const body: unknown = JSON.parse(
						gunzipSync(encoded, { maxOutputLength: 8 << 20 }).toString('utf8')
					)
					measured = measureTools(body, turn.candidates, turn.selected, turn.used)
				}
			} catch {
				// Replay bodies may contain private content. Never print parsing errors.
			}
			if (!measured) {
				coverage.unreadableRequests++
				continue
			}
			matched = true
			coverage.matchedRequests++
			totals.catalogEstimatedRemovableBytes += turn.catalogEstimatedRemovableBytes
			for (const key of Object.keys(measured) as (keyof typeof measured)[]) totals[key] += measured[key]
		}
		if (matched) coverage.matchedTurns++
	}
	return { coverage, matchedRequestByteTotals: coverage.matchedRequests ? totals : null }
}

if (import.meta.main) {
	const [metricsPath, logPath] = process.argv.slice(2)
	if (!metricsPath || !logPath) {
		console.error(
			'Usage: node bench/shadow-replay.ts <Foldport prompt-metrics.sqlite> <harness log.jsonl>'
		)
		process.exitCode = 1
	} else {
		let db: DatabaseSync | undefined
		try {
			db = new DatabaseSync(metricsPath, { readOnly: true })
			const lines = createInterface({ input: createReadStream(logPath), crlfDelay: Infinity })
			console.log(JSON.stringify(await reportShadowReplay(db, lines), null, 2))
		} catch {
			console.error('Could not read the Foldport Replay database or harness log.')
			process.exitCode = 1
		} finally {
			db?.close()
		}
	}
}
