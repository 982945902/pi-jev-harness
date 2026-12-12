import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { NEO_RUN } from './follow.ts'
import { ask, noul, noulOf, resolveJevApiKey } from './jev.ts'
import { DELEGATE_TOOL, DISCOVER_TOOL, POINT_TOOLS, type Config } from './types.ts'

type Snapshot = { version: string; digest: string }

// The checkout can change between plugin initialization and the command, even at one package version.
function snapshot(root: string): Snapshot | undefined {
	try {
		const manifest = readFileSync(join(root, 'package.json'), 'utf8')
		const { version } = JSON.parse(manifest)
		if (typeof version !== 'string') return
		const hash = createHash('sha256').update(manifest)
		for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name)
		)) {
			if (
				!entry.isFile() ||
				!entry.name.endsWith('.ts') ||
				/\.(?:test|fixture)\.ts$|^(?:bench|try)\.ts$/.test(entry.name)
			)
				continue
			hash
				.update(entry.name)
				.update('\0')
				.update(readFileSync(join(root, entry.name)))
		}
		return { version, digest: hash.digest('hex').slice(0, 12) }
	} catch {
		// A packaged or moved extension can still report its registered tools.
		return undefined
	}
}

const root = import.meta.dirname

const loaded = snapshot(root)

export const loadedVersion = loaded ? `${loaded.version}:${loaded.digest}` : 'unknown'

type Host = Pick<ExtensionAPI, 'getActiveTools' | 'getAllTools' | 'exec'>

function inventory(pi: Host, config: Config, delegate: boolean, gateway: boolean) {
	const enabled = new Set(pi.getActiveTools())
	const registered = new Set(pi.getAllTools().map((tool) => tool.name))
	const expected = [...POINT_TOOLS, DISCOVER_TOOL, 'jev_grep', 'jev_judge_step']
	if (delegate) expected.push(DELEGATE_TOOL)
	const lines = []
	for (const [label, names] of [
		['Enabled', expected.filter((name) => registered.has(name) && enabled.has(name))],
		['Inactive', expected.filter((name) => registered.has(name) && !enabled.has(name))],
		['Unregistered', expected.filter((name) => !registered.has(name))]
	] as const) {
		if (names.length) lines.push(`${label}: ${names.join(', ')}`)
	}
	if (!delegate) lines.push('jev_delegate requires a configured delegate model at startup.')
	const issues: string[] = []
	if (config.mode !== 'on') issues.push('mode on')
	if (!enabled.has('eval')) issues.push('eval')
	const shortcut = (names: string, extra: string[]) => {
		const needs = issues.concat(extra)
		lines.push(`${names}: ${needs.length ? `needs ${needs.join(', ')}` : 'enabled'}`)
	}
	shortcut('jev_batch, jev_lookup', [])
	shortcut('read_many', enabled.has('read') ? [] : ['read'])
	if (!gateway) issues.push('gateway configuration')
	if (!enabled.has('jev_judge_step')) issues.push('jev_judge_step')
	shortcut('jev_execute', [])
	shortcut('jev_follow', enabled.has(NEO_RUN) ? [] : [NEO_RUN])
	return lines
}

async function gatewayStatus(config: Config, probe: boolean, signal?: AbortSignal) {
	if (!resolveJevApiKey(config)) return 'unconfigured (local tools need no key)'
	if (!probe) return 'configured, not probed'
	if (config.mode === 'off') return 'probe skipped in off mode'
	try {
		const result = await ask(
			{ value: 1 },
			{ ok: noul('Does value equal one?') },
			{
				apiKey: config.apiKey,
				baseUrl: config.baseUrl,
				model: config.model,
				signal,
				timeoutMs: Math.min(config.timeoutMs, 3000)
			}
		)
		noulOf(result.answers, 'ok')
		if (!Number.isSafeInteger(result.inputTokens) || result.inputTokens < 0)
			return 'probe failed (invalid response)'
		return `responded in ${result.ms} ms (${result.inputTokens} input tokens)`
	} catch (err) {
		if (!(err instanceof Error)) return 'probe failed'
		const status = /^TypeSafe API (\d{3}):/.exec(err.message)?.[1]
		if (status) return `probe failed (HTTP ${status})`
		if (err.name === 'TimeoutError') return 'probe timed out'
		if (signal?.aborted) return 'probe cancelled'
		return 'probe failed (network or invalid response)'
	}
}

export async function diagnose(
	pi: Host,
	config: Config,
	options: {
		omp: boolean
		delegate: boolean
		toolsOnly: boolean
		probe: boolean
		signal?: AbortSignal | undefined
	}
) {
	const { omp, delegate, probe, signal, toolsOnly } = options
	const disk = snapshot(root)
	const format = (value?: Snapshot) => (value ? `${value.version} ${value.digest}` : 'unavailable')
	const flags = (
		['route', 'autoDelegate', 'prefetch', 'reuseContext', 'trim', 'loop', 'guard'] as const
	).filter((k) => config[k])
	const lines = [
		`Jev Harness · ${omp ? 'OMP' : 'Pi'} · mode ${toolsOnly ? 'tools' : config.mode}`,
		`Source ${root}`,
		`At load ${format(loaded)} · on disk ${format(disk)}`,
		`Configured flags: ${flags.join(', ') || 'none'}`
	]
	if (loaded && disk?.digest !== loaded.digest)
		lines.push('Source changed or unavailable. Start a fresh process to load the current code.')
	if (config.mode !== 'on') lines.push('Point tools require /jev-harness tools or /jev-harness on.')
	if (omp) lines.push(...inventory(pi, config, delegate, !!resolveJevApiKey(config)))
	else lines.push('Native Jev tools and eval shortcuts require OMP.')
	let rg = 'unavailable (project search requires rg)'
	try {
		const result = await pi.exec('rg', ['--version'], {
			timeout: 1500,
			...(signal ? { signal } : {})
		})
		if (!result.killed && result.code === 0) rg = 'available'
	} catch {
		// A missing rg does not affect local JSON and log tools.
	}
	lines.push(`ripgrep: ${rg}`, `Gateway: ${await gatewayStatus(config, probe, signal)}`)
	return lines.join('\n')
}
