import assert from 'node:assert/strict'
import test from 'node:test'

import { budgetGroups, budgetModels, groupGuidance } from './budget-groups.ts'

void test('GPT and DeepSeek targets keep separate group membership and guidance', () => {
	assert.deepEqual(budgetGroups.gpt.models, ['astra', 'sol', 'luna', 'terra'])
	assert.deepEqual(budgetGroups.deepseek.models, ['deepseek'])
	assert.deepEqual(budgetModels.deepseek.efforts, ['low', 'high', 'max'])

	const gpt = groupGuidance(['astra', 'sol'])
	assert.match(gpt, /Foldport GPT family/)
	assert.match(gpt, /Astra medium≈90%-high/)
	assert.doesNotMatch(gpt, /DeepSeek V4\.1 Flash/)

	const deepseek = groupGuidance(['deepseek'])
	assert.match(deepseek, /single-model group/)
	assert.match(deepseek, /low, high and max/)
	assert.doesNotMatch(deepseek, /Astra medium/)
})
