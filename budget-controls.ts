import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent'

import { prefix } from './budget-commands.ts'
import type { Input } from './budget-decision.ts'
import { inventory, same, type BudgetState, type Snapshot } from './budget-host.ts'
import type { ProgressTracker } from './budget-progress.ts'
import { automatic, type Preferences, type Target } from './budget-types.ts'

export function label(t?: Partial<Target>) {
	return t ? [t.model, t.effort].filter(Boolean).join(' ') : ''
}

export function budgetStatus(
	status: string,
	before: Snapshot | undefined,
	prefs: Preferences,
	last: string,
	tracker: ProgressTracker | undefined,
	interval: number
) {
	const next = interval && tracker ? `${interval - tracker.progress.since} steps` : 'events only'
	return [
		status,
		`Current ${label(before) || 'unsupported'} · Judge ${prefs.mode === 'advisor' ? 'opencode-go/deepseek-v4.1-flash' : 'openrouter/~typesafe/jev-latest'}`,
		`Lock ${label(prefs.lock) || 'none'} · Once ${label(prefs.once) || 'none'}`,
		last,
		tracker ? `Round ${tracker.progress.completed} · next review ${next}` : ''
	]
		.filter(Boolean)
		.join('\n')
}

export function prepareInput(
	text: string,
	ctx: ExtensionContext,
	state: BudgetState,
	before: Snapshot
): { input?: Input; response?: { handled: true } | { text: string } } {
	const { prefs, expected } = state
	const tagged = automatic(prefs.mode) ? prefix(text) : undefined
	if (tagged && expected && !same(expected, before)) {
		ctx.ui.notify(
			`Native setting changed. Use /budget ${prefs.mode} before a temporary prefix.`,
			'warning'
		)
		return { response: { handled: true } }
	}
	if (tagged?.target.model && !inventory(ctx).includes(tagged.target.model)) {
		ctx.ui.notify('Requested GPT group is unavailable.', 'warning')
		return { response: { handled: true } }
	}
	const input = {
		text: tagged?.text ?? text,
		once: tagged?.target,
		startedAt: Date.now()
	}
	return tagged ? { input, response: { text: tagged.text } } : { input }
}
