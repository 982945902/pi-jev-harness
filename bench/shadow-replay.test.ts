import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { reportShadowReplay } from './shadow-replay.ts'

void test('counts only final declarations on uniquely matched requests', async () => {
	const db = new DatabaseSync(':memory:')
	try {
		db.exec(`
			CREATE TABLE prompt_replays (storage_group, session, request_id, digest);
			CREATE TABLE prompt_replay_bodies (storage_group, session, digest, body);
		`)
		const removed = { type: 'function', name: 'lookup', description: '查' }
		const pinned = { type: 'function', name: 'read' }
		const used = { type: 'function', name: 'deploy' }
		const tools = [pinned, removed, used]
		const body = gzipSync(JSON.stringify({ input: 'private prompt', tools }))
		const addReplay = (session: string, id: string) => {
			db.prepare('INSERT INTO prompt_replays VALUES (?, ?, ?, ?)').run('work', session, id, id)
			db.prepare('INSERT INTO prompt_replay_bodies VALUES (?, ?, ?, ?)').run('work', session, id, body)
		}
		addReplay('main', 'matched')
		addReplay('main', 'ambiguous')
		addReplay('other', 'wrong-session')
		const turn = { what: 'tool_selection_shadow', status: 'ok', sessionId: 'main',
			candidateNames: ['lookup', 'deploy', 'absent'], selected: [], actual: ['deploy'],
			estimatedSchemaBytesSaved: 123 }
		const report = await reportShadowReplay(db, [
			JSON.stringify(turn),
			JSON.stringify({ ...turn, requestIds: ['matched', 'matched', 'ambiguous', 'wrong-session'] }),
			JSON.stringify({ ...turn, requestIds: ['ambiguous'] })
		])
		assert.deepEqual(report.coverage, { successfulShadowTurns: 3, uncorrelatableTurns: 1,
			matchedTurns: 1, matchedRequests: 1, missingRequests: 1, ambiguousRequests: 2,
			unreadableRequests: 0, retainedReplayRequests: 3 })
		const removedBytes = Buffer.byteLength(JSON.stringify(removed))
		const usedBytes = Buffer.byteLength(JSON.stringify(used))
		assert.deepEqual(report.matchedRequestByteTotals, {
			catalogEstimatedRemovableBytes: 123,
			finalToolArrayBytes: Buffer.byteLength(JSON.stringify(tools)),
			finalCandidateDeclarationBytes: removedBytes + usedBytes,
			observedRemovedBytes: 0,
			hypotheticalRemovableBytes: removedBytes + usedBytes + 2,
			hypotheticalRemovableBytesKeepingUsed: removedBytes + 1
		})
		assert.doesNotMatch(JSON.stringify(report), /private prompt/)
	} finally {
		db.close()
	}
})
