import assert from 'node:assert/strict'
import test from 'node:test'

import { prefixQuotes } from './budget-policy.ts'

void test('a small context has comparable cold and reused input quotes for each available family', () => {
	assert.deepEqual(prefixQuotes(['astra', 'sol', 'luna'], 1000, 800), {
		astra: { uncachedUsd: 0.008, reusingLastPrefixUsd: 0.00192 },
		sol: { uncachedUsd: 0.002, reusingLastPrefixUsd: 0.00048 },
		luna: { uncachedUsd: 0.0001, reusingLastPrefixUsd: 0.000028 }
	})
})

void test('input quotes use the current context after compaction and the correct long-context boundary', () => {
	assert.equal(prefixQuotes(['astra'], 272000, 300000).astra?.reusingLastPrefixUsd, 0.1088)
	assert.equal(prefixQuotes(['astra'], 272001, 300000).astra?.uncachedUsd, 4.352016)
	assert.deepEqual(prefixQuotes(['astra'], 300000, 0).astra, {
		uncachedUsd: 4.8,
		reusingLastPrefixUsd: 4.8
	})
})
