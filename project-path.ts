import { lstatSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

const SHARED_ROOTS = new Set([homedir(), tmpdir(), '/tmp', '/private/tmp'].map((p) => resolve(p)))

/** Exclude shared machine-wide directories from recursive project searches. */
export function projectScope(cwd: string): boolean {
	const root = resolve(cwd)
	return dirname(root) !== root && !SHARED_ROOTS.has(root)
}

/** Validate every component, including the final file, before a local tool opens it. */
export function resolveProjectPath(cwd: string, path: string, kind: 'file' | 'directory'): string {
	const parts = path.split(sep)
	if (!path.trim() || /[\0\r\n]/.test(path) || isAbsolute(path) || parts.includes('..')) {
		throw new Error('Expected a relative path inside the current project.')
	}
	let current = resolve(cwd)
	let stat
	for (const part of parts) {
		if (!part || part === '.') continue
		if (stat && !stat.isDirectory()) throw new Error('Expected a directory in the project path.')
		current = join(current, part)
		stat = lstatSync(current)
		if (stat.isSymbolicLink()) throw new Error('Project paths cannot traverse symbolic links.')
	}
	stat ??= lstatSync(current)
	if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) {
		throw new Error(`Expected a regular ${kind} in the current project.`)
	}
	return current
}
