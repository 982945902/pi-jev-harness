import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { runCpp } from './cpp.ts'

const skip =
	process.platform !== 'darwin' ||
	process.arch !== 'arm64' ||
	!existsSync(join(homedir(), '.ftlc/bin/ftlc'))

void test('C++ rejects oversized cells and cancelled requests before compilation', async () => {
	await assert.rejects(runCpp('字'.repeat(22000)), /64 KiB/)
	await assert.rejects(runCpp('', 1, AbortSignal.abort()), { name: 'AbortError' })
})

void test(
	'FTLC runs standalone cells and restricts host reads in both phases',
	{ skip },
	async () => {
		const result = await runCpp(`#include <cstdio>
int main(){ if(std::fopen("/etc/passwd", "r")) return 1; std::printf("%d", 6*7); }`)
		assert.equal(result, '42')
		await assert.rejects(runCpp('int main(){return missing_variable;}'), /missing_variable/)
		await assert.rejects(
			runCpp('#include "/etc/passwd"\nint main(){}'),
			/compile failed.*(?:not found|cannot open|could not open|no such file|denied|not permitted)/is
		)
		await assert.rejects(runCpp('int main(){return 17;}'), /run failed \(17\)/)
		await assert.rejects(runCpp('int main(){ volatile int i=1; while(i){} }', 1), {
			name: 'TimeoutError'
		})
		await assert.rejects(
			runCpp('#include <cstdio>\nint main(){for(int i=0;i<100000;i++) std::putchar(65);}'),
			/MAXBUFFER/
		)
	}
)
