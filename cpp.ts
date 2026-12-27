import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent'

const compiler = join(homedir(), '.ftlc/bin/ftlc')

const sandbox = '/usr/bin/sandbox-exec'

const limit = 64 * 1024

function stage(dir: string, program: string, args: string[], signal: AbortSignal) {
	const compiling = args.length > 0
	const profile = `(version 1)
(deny default)
(allow process-exec (literal (param "PROGRAM")))
(allow file-read* (literal (param "PROGRAM")) (subpath (param "DIR")))
(allow file-read* (literal "/") (subpath "/usr/lib") (subpath "/System/Library"))
(allow sysctl-read)
${compiling ? '(allow file-write* (subpath (param "DIR")))' : ''}`
	const command = ['-D', `PROGRAM=${program}`, '-D', `DIR=${dir}`, '-p', profile, program, ...args]
	const options = {
		cwd: dir,
		env: { TMPDIR: dir, FTLC_NOCACHE: '1' },
		signal,
		killSignal: 'SIGKILL' as const,
		maxBuffer: limit
	}

	const { promise, resolve, reject } = Promise.withResolvers<string>()
	const child = execFile(sandbox, command, options, (error, stdout, stderr) => {
		const output = stdout + stderr
		if (!error) return resolve(output)
		const reason = error.signal ?? error.code ?? error.message
		const phase = compiling ? 'compile' : 'run'

		reject(signal.reason ?? new Error(`C++ ${phase} failed (${reason})\n${output}`))
	})
	child.stdin?.end()

	return promise
}

export async function runCpp(code: string, timeout = 30, signal?: AbortSignal) {
	signal?.throwIfAborted()
	if (Buffer.byteLength(code) > limit) throw new Error('C++ source exceeds 64 KiB')
	const seconds = timeout === 0 ? 30 : Math.min(30, Math.max(1, timeout))
	const deadline = AbortSignal.timeout(Math.ceil(seconds * 1000))
	const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline
	const binary = await realpath(compiler)
	const dir = await mkdtemp(join(await realpath(tmpdir()), 'jev-cpp-'))

	try {
		const app = join(dir, 'cell')
		await writeFile(join(dir, 'cell.cpp'), code)
		const log = await stage(dir, binary, ['-std=c++23', '-O2', 'cell.cpp', '-o', 'cell'], cancel)
		const output = await stage(dir, app, [], cancel)

		return log + output
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}

function parameters(z: ExtensionAPI['zod'], languages: string[]) {
	return z.object({
		language: z.enum(['cpp', ...languages]),
		code: z.string(),
		title: z.string().optional(),
		timeout: z.number().optional(),
		reset: z.boolean().optional()
	})
}

export function registerCpp(pi: ExtensionAPI, enabled: () => boolean) {
	if (process.platform !== 'darwin' || process.arch !== 'arm64') return
	pi.on('session_start', () => {
		if (!enabled() || !existsSync(compiler) || !existsSync(sandbox)) return
		if (!pi.getActiveTools().includes('eval')) return
		const native = pi.getAllTools().find((tool) => tool.name === 'eval')
		if (native?.sourceInfo.path !== '<builtin:eval>') return
		const schema = native.parameters
		if (!('allows' in schema) || typeof schema.allows !== 'function') return
		const languages = ['py', 'js'].filter(
			(language) => typeof schema.allows === 'function' && schema.allows({ language, code: '' })
		)
		if (!languages.length) return
		pi.registerTool({
			name: 'eval',
			label: 'Eval',
			approval: 'exec',
			strict: true,
			loadMode: 'essential',
			description: `${native.description}\nJev cpp: standalone FTLC C++23 source with main(), fresh sandbox per call, no workspace, network or prelude. 64 KiB source, 30s maximum including compilation.`,
			parameters: parameters(pi.zod, languages),
			async execute(_id, input, signal, _update, ctx) {
				if (input.language !== 'cpp') {
					if (!ctx.invokeTool) throw new Error('Native eval delegation unavailable')
					return ctx.invokeTool(input)
				}
				if (!enabled()) throw new Error('C++ eval requires Jev harness mode on')
				const text = await runCpp(input.code, input.timeout, signal)

				return {
					content: [{ type: 'text', text: text || 'Exited with code 0' }],
					details: undefined
				}
			}
		})
	})
}
