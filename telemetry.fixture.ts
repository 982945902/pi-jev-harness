import { JevTelemetry, type TelemetryFactory } from './telemetry.ts'

export type Observation = {
	name: string
	data: Record<string, number | boolean | string>
	ids: { runId?: string; sessionId?: string; parentRunId?: string }
}

export function observer(accept = true) {
	const events: Observation[] = []
	const clients: { component: string; version: string; configHash: string; closed: boolean }[] = []
	const create: TelemetryFactory = (options) => {
		const state = { ...options, closed: false }
		clients.push(state)
		return {
			event(name, data, ids) {
				if (state.closed || !accept) return false
				events.push({ name, data, ids })
				return true
			},
			close() {
				state.closed = true
				return Promise.resolve()
			}
		}
	}
	return { telemetry: new JevTelemetry(create), events, clients }
}
