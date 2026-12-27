import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const config = join(homedir(), '.config/omp/jev-layerfs.json')

export function enterLayerFS() {
	if (
		process.env.OMP_LAYERFS === '0' ||
		process.argv.length !== 2 ||
		!process.argv[1]?.startsWith('/$bunfs/root/omp-') ||
		!process.stdin.isTTY ||
		!process.stdout.isTTY ||
		!existsSync(config)
	)
		return
	const mappings = JSON.parse(readFileSync(config, 'utf8'))
	let base = process.cwd()
	while (!Object.hasOwn(mappings, base)) {
		if (existsSync(join(base, '.git')) || dirname(base) === base) return
		base = dirname(base)
	}
	// OMP has already scoped its tools by extension load time. Re-enter through its native --cwd.
	const tty = spawnSync('/usr/bin/tty', [], {
		stdio: ['inherit', 'pipe', 'ignore'],
		encoding: 'utf8'
	}).stdout.trim()
	if (!tty.startsWith('/dev/')) return
	const args = [
		'sh',
		'-c',
		'exec node "$@" <"$0" >"$0" 2>&1',
		tty,
		fileURLToPath(import.meta.url),
		process.execPath,
		base
	]
	process.stdin.setRawMode(false)
	const env: Record<string, string> = {}
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
	process.execve!('/bin/sh', args, env)
}

function call(args: string[], optional = false) {
	const result = spawnSync('layerfs', [...args, '--json'], { encoding: 'utf8' })
	if (result.error) throw result.error
	if (result.status === 0) return JSON.parse(result.stdout)
	if (optional && result.stderr && JSON.parse(result.stderr).error === 'NotFound') return undefined
	throw new Error(result.stderr || 'LayerFS command failed')
}

async function launch(binary: string, base: string) {
	const { root, project, name } = JSON.parse(readFileSync(config, 'utf8'))[base]
	if (!isAbsolute(root) || !/^[a-z0-9-]+$/.test(name) || !/^[\w.-]+\/[\w.-]+$/.test(project))
		throw new Error('Invalid Jev LayerFS configuration')
	const env = { ...process.env, OMP_LAYERFS: '0' }
	process.env.LAYERFS_ROOT = root
	process.env.LAYERFS_CALLER = 'user_jev'
	for (let slot = 1; slot <= 64; slot++) {
		const branch = `jev-${name}-${slot}`
		const lock = join(root, `${branch}.lock`)
		try {
			mkdirSync(lock)
		} catch (error) {
			if (error instanceof Error && Reflect.get(error, 'code') === 'EEXIST') continue
			throw error
		}
		try {
			if (!call(['branch', 'get', project, branch], true))
				call(['branch', 'fork', project, branch, 'main'])
			const { workspace, path } = call(['workspace', 'mount', project, branch, '--host'])
			try {
				const cwd = realpathSync(join(path, relative(base, process.cwd())))
				if (
					relative(realpathSync(path), cwd).startsWith('..') ||
					realpathSync(join(path, '.git')) !== join(realpathSync(path), '.git') ||
					!existsSync(join(path, '.git/HEAD'))
				)
					throw new Error('Expected an independent Git checkout')
				process.stderr.write(`Jev LayerFS · ${project} · ${branch} · ${cwd}\n`)
				const child = spawn(binary, ['--cwd', cwd], {
					cwd,
					env: { ...env, PWD: cwd },
					stdio: 'inherit'
				})
				for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const)
					process.on(signal, () => child.kill(signal))
				const [code] = await once(child, 'exit')
				return typeof code === 'number' ? code : 1
			} finally {
				const saved = call(['workspace', 'commit', workspace])
				process.stderr.write(`Jev LayerFS · ${branch} · saved ${saved.commit}\n`)
				call(['workspace', 'unmount', workspace, '--force'])
			}
		} finally {
			rmdirSync(lock)
		}
	}
	throw new Error('All Jev LayerFS workspaces are busy')
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] && process.argv[3]) {
	void launch(process.argv[2], process.argv[3]).then((code) => {
		process.exitCode = code
	})
}
