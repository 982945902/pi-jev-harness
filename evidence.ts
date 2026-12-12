export const JSON_POINTER = /^(?:\/(?:[^~]|~[01])*)?$/

/** RFC 6901. Keep self-contained for the OMP eval runtime. Missing differs from JSON null. */
export function select(value: unknown, path: string): unknown {
	if (!path) return value
	for (const token of path.slice(1).split('/')) {
		const key = token.replaceAll('~1', '/').replaceAll('~0', '~')
		if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined
		if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) return undefined
		value = Reflect.get(value, key)
	}
	return value
}
