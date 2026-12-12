import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import type { ExtensionAPI, ToolInfo } from '@earendil-works/pi-coding-agent'

import { DEFAULTS } from './config.ts'
import { diagnose } from './doctor.ts'

const tools = { omp: true, delegate: false, toolsOnly: true, probe: false }

const host: Pick<ExtensionAPI, 'getActiveTools' | 'getAllTools' | 'exec'> = {
	getActiveTools: () => ['eval', 'jev_search', 'read'],
	// SAFETY: diagnose only reads the names of the host's tool descriptors.
	getAllTools: () =>
		['eval', 'read', 'jev_search', 'jev_trace'].map((name) => ({ name })) as ToolInfo[],
	exec: () => Promise.resolve({ stdout: '', stderr: '', code: 0, killed: false })
}

void test('reports active, inactive and absent tools and distinguishes keyless shortcuts', async () => {
	const text = await diagnose(host, { ...DEFAULTS, apiKey: '' }, tools)
	assert.match(text, /OMP · mode tools/)
	assert.match(text, /At load (\S+ [a-f0-9]{12}) · on disk \1/)
	assert.match(text, /Enabled: jev_search\n/)
	assert.match(text, /Inactive: jev_trace/)
	assert.match(text, /Unregistered: .*jev_verify/)
	assert.match(text, /jev_batch, jev_lookup: enabled/)
	assert.match(text, /read_many: enabled/)
	assert.match(text, /jev_execute: needs gateway configuration/)
	assert.match(text, /Gateway: unconfigured/)
})

void test('Pi without ripgrep and disabled OMP shortcuts give actionable results', async () => {
	const pi = {
		...host,
		exec: async () => {
			throw new Error('executable not available')
		}
	}
	const config = { ...DEFAULTS, apiKey: '', mode: 'off' as const }
	const text = await diagnose(pi, config, { ...tools, omp: false, toolsOnly: false })
	assert.match(text, /require OMP/)
	assert.doesNotMatch(text, /jev_batch, jev_lookup: enabled/)
	assert.match(text, /ripgrep: unavailable/)
	const disabled = await diagnose({ ...host, getActiveTools: () => [] }, config, {
		...tools,
		toolsOnly: false
	})
	assert.match(disabled, /jev_batch, jev_lookup: needs mode on, eval/)
	assert.match(disabled, /read_many: needs mode on, eval, read/)
})

void test('only an explicit probe contacts the gateway, with no user data or diagnostic leaks', async (t) => {
	let requests = 0
	const bodies: unknown[] = []
	const server = createServer((req, res) => {
		let body = ''
		req.setEncoding('utf8')
		req.on('data', (chunk: string) => {
			body += chunk
		})
		req.on('end', () => {
			bodies.push(JSON.parse(body))
			requests++
			if (requests === 1)
				res.end(
					JSON.stringify({
						usage: { input_tokens: 18 },
						answers: { ok: { type: 'noul', noul: 1 } }
					})
				)
			else if (requests === 2) res.writeHead(429).end('sensitive gateway response')
			else res.end(JSON.stringify({ usage: { input_tokens: 10 }, answers: {} }))
		})
	})
	t.after(() => {
		server.close()
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	assert.ok(address && typeof address !== 'string')
	const config = {
		...DEFAULTS,
		apiKey: 'offline-doctor-fixture',
		baseUrl: `http://127.0.0.1:${address.port}/private-route`
	}
	const options = { ...tools, probe: true }
	const local = await diagnose(host, config, tools)
	assert.match(local, /configured, not probed/)
	const off = await diagnose(host, { ...config, mode: 'off' }, { ...options, toolsOnly: false })
	assert.match(off, /probe skipped in off mode/)
	assert.equal(requests, 0)
	const good = await diagnose(host, config, options)
	assert.match(good, /responded in \d+ ms \(18 input tokens\)/)
	assert.partialDeepStrictEqual(bodies[0], { state: { value: 1 } })
	const failed = await diagnose(host, config, options)
	assert.match(failed, /probe failed \(HTTP 429\)/)
	const invalid = await diagnose(host, config, options)
	assert.match(invalid, /invalid response/)
	assert.doesNotMatch(
		[local, off, good, failed, invalid].join('\n'),
		/offline-doctor-fixture|sensitive gateway response|private-route/
	)
})
