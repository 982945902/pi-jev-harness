import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Config } from './types.ts'

export const DEFAULTS: Readonly<Config> = {
	mode: 'on',
	route: false,
	autoDelegate: false,
	adaptive: true,
	reuseContext: false,
	prefetch: false,
	trim: false,
	loop: true,
	guard: true,
	prefetchFiles: 2,
	prefetchLines: 120,
	routeBudgetMs: 750,
	prefetchBudgetMs: 1200,
	delegateBudgetMs: 12_000,
	trimMinChars: 6000,
	keepHeadChars: 2000,
	timeoutMs: 3000,
	showStatus: true
}

const CONFIG_FILE = join(homedir(), '.pi', 'agent', 'jev-harness.json')

export function loadConfig(): Config {
	try {
		// SAFETY: the user's own settings file, with defaults for missing keys.
		const fromFile = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as Partial<Config>
		return { ...DEFAULTS, ...fromFile }
	} catch {
		// No config file, or an unreadable one. Run with defaults.
		return { ...DEFAULTS }
	}
}
