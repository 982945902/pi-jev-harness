// No external CLI or fetch can be reached from these subprocesses.
export const offline = `globalThis.fetch = async (url, options) => {
	if (url !== 'https://offline.invalid' || options.headers.Authorization !== 'Bearer offline')
		throw new Error('unexpected grader gateway')
	const { state, model } = JSON.parse(options.body)
	if (model !== 'offline-judge' || !state.answer.trim()) throw new Error('unexpected grader request')
	const fact = state.facts[0]
	const score = fact === 'malformed' ? 2 : Number(state.answer.endsWith(fact))
	return Response.json({answers: {fact_0: {type: 'noul', noul: score}}, usage: {input_tokens: 7}})
}`

export const trialCli = `#!${process.execPath}
const fs=require('node:fs'), arm=process.env.PI_JEV_SEARCH_ARM, log=process.env.PI_JEV_BENCH_LOG
if (log) {
 const entries=[{what:'search_ready',active:true},{what:'search',decision:'local'}]
 if (arm==='judged') entries.splice(1,1,{what:'search_rank',questions:3,tokens:80,ms:5},{what:'search',decision:'abstained',reason:'ambiguous'})
 fs.writeFileSync(log,entries.map(e=>JSON.stringify(e)).join('\\n'))
}
const emit=message=>console.log(JSON.stringify({type:'message_end',message:{role:'assistant',...message}}))
for(let i=0;i<2;i++)emit({responseId:'first',content:[{type:'toolCall',id:'t1'},{type:'toolCall',id:'t2'}]})
for(const toolName of ['read','grep']) console.log(JSON.stringify({type:'tool_execution_start',toolName}))
emit({responseId:'last',content:[{type:'text',text:'{"answer":99}'}],stopReason:'stop'})
`
