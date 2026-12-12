export const NEO_RUN = 'mcp__browseros_neo_run'

export type FollowInput = {
	goal: string
	url: string
	observe: string
	maxClicks: number
	maxActions?: number
	snapshot?: { mode: 'full' | 'interactive'; depth: number } | undefined
	recheck?: string | undefined
}

const browserLoop = String.raw`
	const refPattern = /^e[0-9]+$/;
	const checkUrl = (url) => {
		if (typeof url !== 'string' || (url !== origin && !url.startsWith(origin + '/'))) throw new Error('The workflow tab left its origin');
		return url;
	};
	const scope = async () => {
		metrics.urlChecks++;
		return checkUrl((await page.info()).url);
	};
	const read = async (observer, options) => {
		if (options) {
			const snapshot = await page.snapshot(options);
			metrics.runnerSnapshots++;
			const url = checkUrl(snapshot.url);
			if (snapshot.partial || snapshot.frameErrors?.length) {
				if (observer === recheck) return {url};
				throw new Error('Incomplete Neo snapshot: some frames could not be read');
			}
			return {url, observation: observer(undefined, checkpoint.previous, snapshot)};
		}
		const before = await scope();
		const observation = await observer(page, checkpoint.previous);
		const url = await scope();
		return before === url ? {url, observation} : null;
	};
	const normalize = (c) => {
		if (!c || typeof c.label !== 'string' || !c.label.trim()) throw new Error('Every action requires a label');
		const label = c.label.trim().slice(0, 220);
		switch (c.kind ?? 'click') {
			case 'click':
				if (typeof c.ref !== 'string' || !refPattern.test(c.ref)) throw new Error('Click requires a current Neo ref');
				return {kind: 'click', label, ref: c.ref};
			case 'scroll':
				if (!['up', 'down', 'left', 'right'].includes(c.direction) || !Number.isSafeInteger(c.amount) || c.amount < 1 || c.amount > 2000 ||
					(c.ref !== undefined && (typeof c.ref !== 'string' || !refPattern.test(c.ref)))) throw new Error('Invalid scroll direction, amount or ref');
				return {kind: 'scroll', label, direction: c.direction, amount: c.amount, ref: c.ref};
			case 'wait':
				if (!['text', 'selector'].includes(c.for) || typeof c.value !== 'string' || !c.value.trim() || c.value.length > 500 ||
					(c.timeout !== undefined && (!Number.isSafeInteger(c.timeout) || c.timeout < 1 || c.timeout > 5000))) throw new Error('Wait requires text or a selector and up to 5000 ms');
				return {kind: 'wait', label, for: c.for, value: c.value, timeout: c.timeout ?? 3000};
			default: throw new Error('Unsupported Neo action');
		}
	};
	const key = ({ref, ...action}) => JSON.stringify({...action, targeted: Boolean(ref)});
	const identity = async ({ref}) => {
		if (!ref) return null;
		const node = await page.resolveRef(ref);
		return Number.isSafeInteger(node?.backendNodeId) ? [node.sessionId ?? '', node.backendNodeId] : null;
	};
	const act = async (c, action) => {
		if (c.kind === 'click') {
			const result = await page.click(c.ref);
			if (result?.dialogOpen || result?.fileChooserOpen) throw new Error('Click opened a dialog or file picker');
		} else if (c.kind === 'scroll') {
			await page.scroll(c.direction, c.amount, c.ref);
		} else {
			const options = {timeout: c.timeout};
			const result = c.for === 'text' ? await page.waitForText(c.value, options) : await page.waitForSelector(c.value, options);
			action.matched = result?.matched === true;
		}
	};
	const seen = [];
	const executed = [];
	const started = Date.now();
	const metrics = {urlChecks: 0, runnerSnapshots: 0, fastRechecks: 0};
	const out = (fields) => ({pageId: page.id, seen, executed, checkpoint, metrics, ...fields});
	const perform = async (action, progress, evidence) => {
		const start = Date.now();
		const attempt = {kind: action.kind, label: action.label, failed: true};
		checkpoint.count++;
		try {
			await act(action, attempt);
			attempt.failed = false;
		} finally {
			executed.push({...attempt, ms: Date.now() - start});
		}
		checkpoint.stale = 0;
		checkpoint.previous = evidence;
		checkpoint.lastAction = {progress, key: key(action), kind: action.kind, label: action.label};
	};
	try {
		if (recheck && pending?.node && pending.hasExplicitProgress && checkpoint.count < maxActions) {
			const {url, observation} = await read(recheck, snapshotOptions ?? {mode: 'interactive', depth: 12});
			if (typeof observation?.progress === 'string' && JSON.stringify([url, observation.progress]) === pending.progress &&
				Array.isArray(observation.candidates)) {
				const matches = observation.candidates.map(normalize).filter(c => key(c) === pending.key);
				const action = matches[0];
				if (matches.length === 1 && action.ref && JSON.stringify(await identity(action)) === JSON.stringify(pending.node) && await scope() === url) {
					await perform(action, pending.progress, pending.evidence);
					metrics.fastRechecks++;
					pending = null;
					if (Date.now() - started >= 6000) return out({});
				}
			}
		}
		while (true) {
			const readback = await read(observe, snapshotOptions);
			if (!readback) {
				if (++checkpoint.stale > 2) throw new Error('The page kept changing during observation');
				pending = null;
				continue;
			}
			const {url, observation} = readback;
			if (typeof observation?.state !== 'string' || !observation.state.trim()) throw new Error('Neo observation requires a nonempty state');
			const state = observation.state.trim().slice(0, 1600);
			const entry = {state, evidence: observation.evidence};
			seen.push(entry);
			if (observation.done === true) return out({status: 'completed'});
			if (!Array.isArray(observation.candidates) || observation.candidates.length < 1 || observation.candidates.length > 5) throw new Error('Neo observation requires one to five actions');
			let candidates = observation.candidates.map(normalize);
			const observedKeys = candidates.map(key);
			const labels = candidates.map(c => c.kind + ': ' + c.label);
			const refs = candidates.filter(c => c.kind === 'click').map(c => c.ref);
			if (new Set(labels).size !== labels.length || new Set(refs).size !== refs.length) throw new Error('Neo actions require distinct labels per kind and distinct click refs');
			if (observation.progress !== undefined && typeof observation.progress !== 'string') throw new Error('Neo progress must be a string');
			const progress = JSON.stringify([url, observation.progress ?? [state, observedKeys.sort()]]);
			const previous = checkpoint.lastAction;
			if (previous) {
				const changed = progress !== previous.progress;
				checkpoint.recent.push({label: previous.label, changed});
				if (checkpoint.recent.length > 3) checkpoint.recent.shift();
				checkpoint.stalls = changed ? 0 : checkpoint.stalls + 1;
				if (changed) checkpoint.triedClicks = [];
				else if (previous.kind === 'click') checkpoint.triedClicks.push(previous.key);
				delete checkpoint.lastAction;
			}
			if (checkpoint.stalls >= 2) throw new Error('Two actions made no observable progress');
			candidates = candidates.filter(c => !checkpoint.triedClicks.includes(key(c)));
			if (!candidates.length) throw new Error('No remaining candidate after clicks made no observable progress');
			const keys = candidates.map(key);
			let selected;
			if (pending) {
				const fresh = candidates[keys.indexOf(pending.key)];
				if (pending.progress === progress && fresh && (!fresh.ref ||
					(pending.node && JSON.stringify(await identity(fresh)) === JSON.stringify(pending.node)))) selected = fresh;
				pending = null;
				if (!selected && ++checkpoint.stale > 2) throw new Error('The selected actions kept becoming stale');
			}
			if (checkpoint.count >= maxActions) throw new Error('Action limit reached');
			if (executed.length && Date.now() - started >= 6000) return out({});
			if (!selected && candidates.length > 1) {
				const choices = await Promise.all(candidates.map(async (c, i) => ({label: c.kind + ': ' + c.label, key: keys[i], node: await identity(c), progress, hasExplicitProgress: typeof observation.progress === 'string'})));
				return out({choices, state});
			}
			if (selected?.ref && await scope() !== url) {
				if (++checkpoint.stale > 2) throw new Error('The page kept changing before action');
				continue;
			}
			await perform(selected ?? candidates[0], progress, observation.evidence);
			if (Date.now() - started >= 6000) return out({});
		}
	} catch (error) {
		return out({status: 'blocked', reason: String(error)});
	}
`

export function followCode(
	{ goal, url, observe, maxClicks, maxActions = maxClicks, snapshot, recheck }: FollowInput,
	judgeTool: string
): string {
	return `{
	const goal = ${JSON.stringify(goal)};
	const url = ${JSON.stringify(url)};
	const observe = ${JSON.stringify(observe)};
	const maxActions = ${maxActions};
	const origin = ${JSON.stringify(new URL(url).origin)};
	const browserLoop = ${JSON.stringify(browserLoop)};
	const snapshotOptions = ${JSON.stringify(snapshot ?? null)};
	const recheck = ${JSON.stringify(recheck ?? null)};
	const steps = [];
	const evidence = [];
	const started = performance.now();
	const timing = {neoCalls: 0, neoMs: 0, judgeCalls: 0, judgeMs: 0, actions: 0, urlChecks: 0, runnerSnapshots: 0, fastRechecks: 0};
	let pageId, session, pending, status, reason;
	let checkpoint = {count: 0, stale: 0, stalls: 0, recent: [], triedClicks: []};
	const run = async (name, args, kind) => {
		const start = performance.now();
		timing[kind + 'Calls']++;
		let result, ms;
		try {
			result = await tool[name](args);
		} finally {
			ms = Math.round(performance.now() - start);
			timing[kind + 'Ms'] += ms;
		}
		return {result, ms};
	};
	const neo = async (code) => {
		const {result, ms} = await run(${JSON.stringify(NEO_RUN)}, {code, ...(session ? {session} : {}), timeout: 18000}, 'neo');
		const out = result?.details?.structuredContent;
		session = out?.session ?? session;
		if (!out?.ok) throw new Error(out?.error ?? result?.content?.[0]?.text ?? 'Neo returned no result');
		return {value: out.value, ms};
	};
	const ownPage = () => 'const tab = (await browser.pages.list()).find(t => t.pageId === ' + pageId + ' && t.ownership === "mine");';
	try {
		while (!status) {
			const code = pageId === undefined ? 'const page = await browser.open(' + JSON.stringify(url) + ');' :
				ownPage() + 'if (!tab) throw new Error("The workflow tab is no longer available"); const page = browser.page(tab.pageId);';
			const {value, ms} = await neo(code +
				'const origin = ' + JSON.stringify(origin) + ';const maxActions = ' + maxActions + ';' +
				'const snapshotOptions = ' + JSON.stringify(snapshotOptions) + ';' +
				'const checkpoint = ' + JSON.stringify(checkpoint) + ';let pending = ' + JSON.stringify(pending ?? null) + ';' +
				'const observe = ' + (snapshotOptions ? '' : 'async ') + '(page, previous, snapshot) => {\\n' + observe + '\\n};' +
				'const recheck = ' + (recheck ? '(page, previous, snapshot) => {\\n' + recheck + '\\n}' : 'null') + ';' +
				'const output = await (async () => {' + browserLoop + '})();' +
				'if (output.status) { try { await page.close(); output.closed = true; } catch (error) { output.cleanupError = String(error); } } return output;');
			if (!Number.isSafeInteger(value?.pageId)) throw new Error('Neo did not return the workflow tab');
			pageId = value.closed ? undefined : value.pageId;
			checkpoint = value.checkpoint;
			pending = undefined;
			const step = {neoMs: ms, actions: value.executed, states: value.seen.map(entry => entry.state)};
			steps.push(step);
			timing.actions = checkpoint.count;
			timing.urlChecks += value.metrics.urlChecks;
			timing.runnerSnapshots += value.metrics.runnerSnapshots;
			timing.fastRechecks += value.metrics.fastRechecks;
			for (const entry of value.seen) evidence.push(entry.evidence);
			status = value.status;
			reason = value.reason;
			if (!value.choices) continue;
			const recent = checkpoint.recent.map(a => '\\nRecent: ' + a.label + (a.changed ? ' (progress)' : ' (no progress)')).join('');
			const {result, ms: judgeMs} = await run(${JSON.stringify(judgeTool)}, {
				goal, state: value.state.slice(0, 1600 - recent.length) + recent, candidates: value.choices.map(c => c.label)
			}, 'judge');
			const decision = result?.details?.decision;
			step.judgeMs = judgeMs;
			step.decision = decision;
			pending = decision?.status === 'chosen' ? value.choices[decision.index - 1] : undefined;
			if (!pending) throw new Error('Jev could not select an action');
			if (recheck && pending.node && pending.hasExplicitProgress) pending = {...pending, evidence: evidence.at(-1)};
		}
	} catch (error) {
		status = 'blocked';
		reason = String(error);
	} finally {
		if (pageId !== undefined) {
			try {
				await neo(ownPage() + 'if (tab) await browser.page(tab.pageId).close();');
			} catch (error) {
				reason = [reason, 'Neo cleanup: ' + String(error)].filter(Boolean).join(' | ');
			}
		}
	}
	print({status, reason, evidence, steps, timing, elapsedMs: Math.round(performance.now() - started)});
}`
}
