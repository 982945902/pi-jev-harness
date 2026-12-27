# pi-jev-harness

Focused tools for OMP with optional [Pi](https://pi.dev) automation. The main model chooses when to search, extract, batch, join or verify evidence. Local operations need no model. [TypeSafe's Jev](https://typesafe.ai) can rank ambiguous candidates or judge a specific claim on request.

`operationTimeoutMs` sets per-operation deadlines in milliseconds (1–120000). For example, `{"operationTimeoutMs":{"tool_selection":2000,"budget_judge":1500,"budget_advisor":15000}}` preserves separate budget deadlines. Missing or invalid values keep the previous deadline.

`loopGuard` defaults to `off`. `warn` checks streamed reasoning for a repeated suffix of at least 4000 characters and four periods. `block` can abort the current generation in on mode. Log mode only records a detection. No reasoning text is logged. Tool loops use the separate result-aware `loop` setting.
## OMP budget router

Opt in per main session with `/budget shadow` (observe), `/budget auto` (TypeSafe selection), or `/budget advisor` (DeepSeek direct selection). `/budget status` shows the current model, last recommendation and overrides. `/budget off` returns control to OMP. This feature starts off. It requires `/jev-harness on` and a registered supported target: one of the private `foldport/group/` GPT models or the Foldport `opencode-go/deepseek-v4.1-flash` model route. Automatic choices stay within the current model's group: GPT selects among its sibling models and efforts; DeepSeek selects only its configured effort. Explicit model overrides may switch groups. Other models, Pi and subagents remain outside the router.

- `/budget economy`, `/budget balanced` and `/budget quality` tell Jev how to weigh cost and quality without enabling automation. Jev chooses the final model and effort. It can change both immediately, even on a warm session. The host enforces your locks, model availability, context capacity and response validity. There is no local cooldown, confirmation count or minimum savings threshold.
- Jev sees the current context size, recent usage, cache-friendly effort support, prior recommendation and completed steps since a switch when available. On a new task it gets idle seconds since the last completed task, estimated from the last assistant entry on resume. Unknown times are omitted. Idle time cannot prove cache expiry. Input-only USD quotes compare a fully cold prefix with reuse of the previous cached token count, capped at the current context size. GPT rates double above 272,000 tokens; DeepSeek uses its registered rate. These scenarios do not predict a cache hit or subscription charges.
- `/budget lock sol`, `/budget lock medium`, `/budget sol high` and `/budget lock astra max` take control for the selected axes. Full locks skip classification. `/budget unlock` removes the lock. Native model or effort changes detected at the next input pause automatic routing. Session entries retain preferences and locks on resume. No global model or role settings are written.
- `/budget once astra xhigh`, `/budget up`, `/budget down` apply to the next eligible task. `/budget cancel` clears a pending override. In auto mode, prefix a message with `@astra `, `@sol `, `@deepseek ` or `@max ` for a one-task override. Explicit switches can make a warm prompt cold. Overrides remain through background continuation and are restored at the final agent end.

For text-only interactive and RPC inputs, this router sends the current message or dequeued batch to local Magpie `http://127.0.0.1:3425/v1/systemone` with `openrouter/~typesafe/jev-latest`. That route forwards text to an external provider. Do not enable this on confidential inputs. Obvious credentials and inputs over 4,000 characters are skipped. The judge receives no prior messages or tool results. It has a 1.5-second deadline and no fallback provider. Jev selects a model and effort together from the active group and each registered model's supported effort levels, subject to locks and context capacity. The declarative groups, model metadata, prices, effort lists and group-specific judge guidance are maintained together in `budget-groups.ts`. Economy, balanced and quality affect the question. A unique highest-probability choice is eligible even below 50%. Confidence is reported separately. Ties, incomplete or non-normalized distributions and failures retain the current selection subject to explicit overrides. Jev weighs risk, continuity and cache value, including for short follow-ups. Auto mode sets a concrete effort before native Auto Thinking. Shadow leaves native classification active. Other OMP Judge purposes are unchanged.

Budget includes a local summary of up to eight previous human inputs within 15 minutes on the active branch (at most 256 entries). Jev sees counts and response gaps, newest first, including hints about repeated terms, nudges, approvals, tool failures and replies without calls. Fast returns on an unresolved task can justify more effort. Timestamps and wording overlap cannot prove the user is dissatisfied. Jev estimates `rework` in the existing request and chooses the target directly. `/budget status` and the local budget log show the estimate when available. No prior text, tool arguments or results are forwarded. Explicit topic changes, compaction and branch summaries bound the lookback.
`experimental.jev.budget_decision` uses `selected_model` and `selected_effort` for the requested target, and `applied` for the outcome. The full local decision log retains the recommendation, probability sum and gap. Model codes 1–5 denote Luna, Terra, Sol, Astra and DeepSeek V4.1 Flash. Effort codes 1–5 denote low through max. Compare applied effort-only changes against unchanged-model controls separately from switches. Use provider usage and task quality to measure outcomes. A recommendation alone does not establish savings.

`/budget status` shows the latest reason, HTTP status, recommended pair, candidate count, probability sum, leading probability, gap to second place, confidence and known Judge input tokens. A hold can be applied even when the Judge abstains. `judge_tokens` retains reported usage on rejected responses. Zero means no known usage. Local logs name the failure and native telemetry encodes `judge_failure` as 0 (none), 1 (skipped), 2 (cancelled), 3 (timeout), 4 (transport), 5 (HTTP), 6 (JSON), 7 (unexpected model), 8 (invalid usage), 9 (invalid answers), 10 (legacy low confidence), 11 (local policy) or 12 (tie). No raw error or request text is recorded.

### Advisor mode

`/budget advisor` uses the local Magpie route `opencode-go/deepseek-v4.1-flash` via `/v1/chat/completions`. At user input and the existing mid-task review boundaries, the independent advisor sees a bounded window of recent human requests and visible assistant replies, along with local usage and progress measurements. It directly chooses the eligible model, effort and next review interval. There is no second TypeSafe decision or correction handoff in this mode. Locks, one-shot overrides, native changes, context capacity and cancellation are enforced by the same host controller. `/budget auto` switches back to TypeSafe.

Advisor mode forwards recent dialogue to the selected external provider through Magpie. Enable it only for conversations appropriate for that provider. The history window includes at most 12 messages, 1,500 characters per message and 6,000 serialized characters in total, in addition to the latest request (up to 4,000 characters) and numeric measurements. It excludes tool payloads, hidden notes, and agent notifications. Decisions and numeric usage are logged, not the dialogue. Advisor opt-in is tied to the current session; a forked session starts with Advisor off and requires a fresh `/budget advisor` command. A failed or invalid advisor response retains the current eligible settings subject to locks.

### Corrections and model choice

Text-only interactive and RPC follow-ups and steering receive a fresh decision when OMP prepares the queued messages for delivery. Jev judges the new text of a batch together, with numeric progress and recent action categories when available. It skips agent notifications, extension inputs, and batches that cannot be matched to submitted text. The local log marks a user intervention with `trigger: steering` and `review: false`. Automatic progress reviews use the latest accepted task text. A model change can affect the next inference, never one already streaming.

In `/budget auto`, the initial TypeSafe request includes a separate `feedback` question about dissatisfaction with prior assistant work. A clear correction can trigger the handoff after one input, even when model choices tie. A tie on `feedback` grants no control. An ordinary approval, a status check or a complaint about an external service does not qualify on its own. The main model checks the conversation for a mismatch before acting on the notice. A new user instruction during the task cancels any pending choice, including instructions from a collaborating user.

When `jev_budget` is enabled and a correction is detected, the router holds the current selection subject to locks. It adds a hidden, task-scoped notice asking the main model to check the mismatch and select from eligible supported models. The model may keep its current settings or call `jev_budget` once with a model and effort. The change applies before the next inference after all tools in that round finish. Normal budget reviews pause for this correction. The next independent request resumes the usual policy. A change of model may rebuild the cache.

The local log records `handoff` and, if requested, `assistant`. Native telemetry uses `user_correction` and `assistant_choice`, with `applied` indicating the outcome. `shadow` observes without injecting a notice or applying a selection. Full locks and one-shot choices bypass this path. Partial locks remain binding.

### Mid-task reviews

The same Judge request selects a review interval independently of estimated remaining work. One step means a completed main assistant tool round, including all parallel calls. Intervals are 1, 2, 3, 5, 8, 13, 21 or 34 steps. `end` disables scheduled reviews. Two consecutive failed rounds, the first edit after exploration, eight successful read-only rounds, compaction or steering can trigger an earlier review. No timer wakes an idle session. `/budget status` shows the remaining interval during execution.

On review the original task is sent again, with only numeric usage, progress counts, a trigger category, and up to five coarse action labels. No tool parameters, payloads or assistant text are included. The last matching tool result is the switch point. Missing call IDs, pending input or interrupted work may defer or skip a review. One-shot overrides and full locks bypass it. The session records `next_review_steps`, `completed_rounds`, `review_trigger` (0 start, 1 interval, 2 errors, 3 implementation, 4 compaction, 5 steering, 6 mechanical) and, when available, `context_tokens`, `idle_ms` and `steps_since_switch`.

## Install

```
pi install git:github.com/982945902/pi-jev-harness
export TYPESAFE_API_KEY=...    # Optional for local tools. See https://console.typesafe.ai/keys
```

No extra runtime dependencies. Use Node 22.18 or newer and put `rg` (ripgrep) on the path for project search. From this checkout, launch `omp --no-extensions -e ./index.ts` to use the OMP tools.

## C++ cells in OMP

On Apple silicon macOS, place the trusted standalone FTLC executable at `~/.ftlc/bin/ftlc`. Start a fresh OMP session with Jev on and native eval enabled. Jev adds `cpp` to `eval` and delegates the original languages to OMP. Example tool input

```json
{"language":"cpp","code":"#include <cstdio>\nint main() { std::printf(\"%d\\n\", 6 * 7); }"}
```

Supply a complete C++23 program with `main`. Each call compiles with `-O2` and runs in a fresh temporary directory under `sandbox-exec`. No persistent state, workspace access, network, or eval helpers. Source and each output stream are limited to 64 KiB. The combined deadline defaults to 30 seconds and is capped there even for `timeout: 0`. Use trusted snippets only. There is no dedicated memory quota.

## Check the running plugin

Run `/jev-harness doctor` in the session that will use the tools. It reports the host, mode, plugin directory, package version and source fingerprints at load time and on disk. It distinguishes inactive tools from unregistered tools and checks the requirements for each eval shortcut. It checks for ripgrep and gateway configuration locally. If the fingerprints differ, start a fresh OMP process to pick up the current source. Use `omp --resume` to continue a saved conversation.

`/jev-harness doctor --probe` also sends a fixed one-value request to the configured gateway with a timeout of at most three seconds. It does not send project content or prompts. Probing is skipped when the gateway is unconfigured or the mode is `off`.

## On-demand tools in OMP

Use `/jev-harness tools` to pause automatic routing, delegation, pre-fetch, excerpt reuse and trimming for this session. Loop and guard settings stay in effect. `/jev-harness on` reloads the configured behavior. The following tools also work in normal `on` mode. None starts a worker agent.

### Search a project

Call the native `jev_search` tool with a Chinese or English goal.

```json
{
	"goal": "Find where request timeouts are handled",
	"scope": "current_project",
	"terms": ["requestTimeout"],
	"limit": 4
}
```

Use a project-relative directory to narrow `scope`. Up to eight extra literal terms supplement the goal. The tool samples matches, favors declarations and actual uses, and returns project-relative line ranges and excerpts. `limit` selects 1–6 files. Inspect the coverage notes before concluding that a symbol has no other callers. With `rerank: true`, ambiguous searches may send the goal, paths and up to two matching lines per candidate to Jev. Local ranking remains available if Jev is unavailable.

`details.files[].content` includes the excerpt in structured responses, including when you call `jev_search` through `jev_batch`.

Set `judge: true` to let Jev prioritize direct evidence instead of using `rerank`. It is off by default. This sends your search goal and up to six local snippets (1,200 characters each) to the configured gateway, one independent question per snippet in a shared request. A lead needs a Noul score of at least 0.8 and a gap of at least 0.1 over the runner-up. For a separated lead scoring 0.5 to below 0.8, the tool may check one wider window (up to 31 lines) within the same 1.5-second judgment budget. The budget excludes local discovery. Ambiguity, a changed file, a timeout or a failed review leaves local results in place. `details.decision` reports `local`, `accepted`, `expanded` or `abstained`. Selection gives a lead, not a guarantee of correctness.

For regex searches, call `jev_grep` with `pattern`, `goal` and optional `path` or `ignoreCase`. With Jev configured in `on` mode, matches in at least three visible files can produce a ranked shortlist. The tool sends up to two matching lines per file for up to twelve files. It keeps the original grep output and warnings, including when ranking is unavailable.

### Trace potential callers and callees

```json
{ "symbol": "loadConfig", "direction": "both", "depth": 2, "scope": "src", "limit": 12 }
```

`jev_trace` looks for direct calls in sampled JavaScript and TypeScript source without running project code. Each edge cites the file, line, column and sample. `direction` accepts `callers`, `callees` or `both`. Depth runs from 1 to 4 and the call-site limit from 1 to 24. The tool stops expanding ambiguous names and reports cycles and truncation. Treat the results as candidates (`verified: false`). Name matching cannot resolve imports, aliases, methods or dynamic dispatch reliably.

### Extract evidence from a log

```json
{ "source": "logs/app.log", "goal": "提取首次异常、错误原因和关联请求", "context": 1, "limit": 16 }
```

`jev_extract` scans a project-relative UTF-8 file locally. For a literal search, pass `terms` with 1–16 case-insensitive alternatives. `context` includes 0–4 neighboring lines on each side. `limit` caps all returned lines at 1–40. The result reports line numbers, clipping, scan coverage and shared request identifiers. A nearby cause without a shared ID is a heuristic. The scanner examines up to 65,536 UTF-16 units per line and shows up to 400 per snippet. Search and extraction reject symlinks and paths outside the project.

Nested `Caused by` lines are followed within a continuous stack. A conflicting request ID ends the chain. With a tight limit the tool keeps the focal error and deepest cause first.

### Compare two JSON files

```json
{
	"before": "before.json",
	"after": "after.json",
	"path": "/instances",
	"key": "/id",
	"ignore": ["/timestamp"],
	"limit": 10
}
```

`jev_diff` compares objects by property and arrays by an explicit record key. Ignore paths apply to the selected object or each record. Duplicate and invalid IDs appear as ambiguous. Check `counts` and `truncated` before relying on the returned samples. The row limit is 1–40.

### Align timestamped events

```json
{
	"sources": [
		{ "id": "deploy", "source": "deploy.json", "time": "/at", "value": "/version" },
		{ "id": "metrics", "source": "metrics.json", "path": "/rows", "time": "/at", "value": "/p99" }
	],
	"windowMs": 30000,
	"limit": 20
}
```

`jev_timeline` takes 2–6 sources. Each one selects an array with `path`, defaulting to the root. Time values use epoch milliseconds or ISO timestamps with seconds and an explicit time zone. Each event links to the closest strictly earlier event in each other source within the window. Tied timestamps retain input order. The last tied row represents that time for later events. Inspect invalid, duplicate and omitted counts. Temporal proximity alone cannot establish a cause.

Both JSON tools read project-relative UTF-8 files locally, up to 4 MiB per file. They reject symlinks, incomplete documents and files changed during a read.

### Batch read-only calls

Use the entire expression as the `code` of one JavaScript `eval` call. Use strict JSON inside the parentheses. Both `jev_batch` and `jev_lookup` print JSON to preserve nested evidence.

```text
jev_batch({"calls":[{"id":"config","name":"read","args":{"path":"config.ts:1-30"}},{"id":"usage","name":"jev_search","args":{"goal":"Find calls to loadConfig"}}],"concurrency":2,"timeoutMs":5000})
```

Supply 1–16 distinct IDs. Equivalent calls execute once, even with reordered object keys. Results stay in input order. `sharedWith` refers to the original result. Inspect each `status` and any `preview` and `omittedChars`. Errors preserve successful siblings. A shared deadline marks pending calls `timeout` and queued calls `skipped`. Calls already accepted by the host may continue. Host cancellation stops the batch.

A later argument can select an earlier result with `{"$ref":"id","path":"/field"}`. Only an earlier ID in the same batch is valid. Arguments are resolved before the result preview is clipped. Failed dependencies and missing fields skip the affected calls, while independent calls can run. Up to 32 references and 128,000 resolved argument characters are allowed per call.

```text
jev_batch({"calls":[{"id":"jobs","name":"read","args":{"path":"jobs.json:raw"}},{"id":"check","name":"jev_verify","args":{"result":{"$ref":"jobs","path":"/items"},"criteria":[{"name":"ready","path":"","quantifier":"all","field":"/state","op":"eq","expected":"ready"}]}}],"output":{"source":"check"}})
```

With `output`, the response contains only the selected output and dispatch counts. To return matching records from an array, use `"output":{"source":"jobs","path":"/items","filter":{"field":"/cpu","gt":80}}`. Choose one of `eq`, `gt`, `gte`, `lt` or `lte`. The result retains row pointers and counts missing or incomparable fields as unknown. Check for `partial` when records are uncertain or omitted.

### Join multiple sources

Use `jev_lookup` as the entire JavaScript `eval` expression. For example, if `jobs.json` has an `items` array with `id` fields and `runs.json` contains an array with `jobId` and `status`, use the following query.

```text
jev_lookup({"joinBy":"/id","sources":[{"id":"jobs","name":"read","args":{"path":"jobs.json:raw"},"path":"/items"},{"id":"runs","name":"read","args":{"path":"runs.json:raw"},"key":"/jobId","fields":{"state":"/status"}}]})
```

Supply 2–8 sources that return structured data or complete JSON text. `path` selects a record or array. `key` overrides `joinBy` for that source. `fields` maps output names to pointers relative to each row. These paths and `jev_verify` criteria use JSON Pointer. An empty pointer selects the root. Escape `/` as `~1` and `~` as `~0` inside a path component.

Groups retain source IDs and original row pointers. String, number and boolean keys stay distinct. `limit` defaults to 10 rows per source and accepts 1–25. Without `keys`, rows without a usable key go to `unmatched`.

```text
jev_lookup({"joinBy":"/id","keys":[42],"compare":["/state"],"sources":[{"id":"jobs","name":"read","args":{"path":"jobs.json:raw"},"path":"/items"},{"id":"runs","name":"read","args":{"path":"runs.json:raw"},"key":"/jobId","fields":{"state":"/status"}}]})
```

`keys` selects up to 25 distinct IDs from the complete response received from each tool before applying output limits. `compare` checks up to 16 distinct pointers against projected rows. Groups distinguish confirmed absence (`missing`), incomplete sources (`unknown`) and duplicate keys (`duplicates`). A comparison needs one unambiguous row per source and all requested fields. Otherwise the verdict is `unknown`. Differences return `fail` and list their paths. This tool cannot retrieve pages that the underlying source did not return. Top-level `truncated`, `hasMore`, `partial` and `status: "partial"` indicators mark incomplete coverage.

Both shortcuts validate tool names before dispatch. Enabled `read`, `grep`, `glob`, `find`, `ls`, `jev_search`, `jev_extract`, `jev_verify`, `jev_diff`, `jev_timeline`, `jev_trace` and MCP tools with an explicit read-only hint are eligible. OMP still checks arguments and approvals. `concurrency` defaults to 4 and accepts 1–8. `timeoutMs` defaults to 15,000 and accepts 1–120,000. `maxChars` defaults to 4,000 per item, capped at 16,000 and a fair share of 32,000 for the request. Metadata adds some overhead.

### Verify a result

```json
{
	"result": { "count": 3, "state": "ready" },
	"criteria": [
		{ "name": "enough", "path": "/count", "op": "gte", "expected": 2 },
		{ "name": "ready", "path": "/state", "op": "eq", "expected": "ready" }
	]
}
```

`jev_verify` checks 1–12 uniquely named criteria and returns `status`, `checks`, `unmet` and `unknown`. Use `exists`, `eq`, `contains`, `gt`, `gte`, `lt` or `lte` offline. For `semantic`, put the claim in `expected`. Only these claims and their selected values go to Jev. A semantic pass or failure requires confidence of at least 0.8. Each check gives a reason and includes the confidence when available. Missing, oversized or uncertain evidence stays `unknown`. A failed check takes precedence over unknown checks.

For local checks on arrays, set `quantifier` to `all`, `any` or `none`. `field` selects a value inside each row, defaulting to the whole row. The check reports counts and up to three examples with original paths. Empty and incomplete evidence cannot pass. For `exists`, a missing field counts as a nonmatch.

## Optional automation in Pi and OMP

**1. Route the turn** (`before_agent_start`, opt-in). In compact mode OMP skips classification when automatic delegation cannot run, except for observation in `log` mode. Compact mode keeps the tool list stable and omits classification messages. With `routeStrategy: "full"`, per-tool scores can hide tools for the turn while keeping the explicit Jev tools and `eval` available. A confidence below 0.5 suppresses filtering and delegation. Repeated startup hooks for the same pending turn reuse the route, excerpts and delegate findings.

Use `jev_find_tools` to search enabled tools by service and operation. Exact names and clear winners resolve locally. Unavailable fully qualified names return no tools. Ambiguous queries can send up to three candidates, with descriptions capped at 96 characters each, to Jev. Low scores can leave the result empty. If Jev is unavailable, local matches remain available.

**2. Pre-fetch context** (`before_agent_start`). A prompt naming an existing file leaves the read to the main model. Otherwise the harness searches for up to eight terms in one content scan. It recognizes quoted literals, code symbols and Chinese words. Whole mixed-case and underscored identifiers take priority over incidental words and acronyms. When a single identifier has one clear declaration among the matches, the harness reads up to 31 lines starting there locally and skips the ranking request. For other searches Jev sees matching lines from up to 12 files and can select `none`. A file qualifies at a score or first-choice confidence of 0.6. By default, the harness supplies up to two files, with 15 lines on either side of each ranked hit and a combined limit of 120 lines per file.

The footer lists the ranges supplied. A range counts as delivered when the host accepts the user message. Later turns can still receive distant matches or changed content. Automatic pre-fetch and project delegation skip the home directory, the system temporary directory and filesystem roots. Projects inside them remain eligible.

With `reuseContext` enabled, a follow-up such as `explain startEngine` after `find startEngine` can reuse a verified excerpt or a successful local `read`. The harness returns the current file and line range, skipping automatic routing, search and delegation. The model can still read more lines. Partial matches, ambiguous identifiers and changed files take the normal path. The in-memory index keeps up to 32 ranges with up to 128 hashed terms each. It clears on writes, compaction, branch changes, session changes and working directory changes. It excludes symlinks, binary files, files larger than 200 KiB and files outside the project.

**3. Trim results** (`tool_result`). For text-only `bash`, `grep`, `find` and `ls` results of at least 6,000 characters, Jev judges the beginning and end against the task. Failed results, file reads and mixed media pass through intact. Repetitive output keeps the first 2,000 characters and final 500 by default, including the usual test summary. Irrelevant successful output may be replaced with a short note. Statistics count only actual reductions in `on` mode.

**4. Loop control** (`tool_call`). A third identical call within the last twelve is a candidate. Jev asks for a stuck verdict only if the previous two invocations both completed with the same text and error status. Changed results, pending calls and non-text output don't trigger a loop block. Results are matched by call ID, not arrival order. At most one loop judgment runs per turn. Guard checks remain independent.

**5. Guard** (`tool_call`, non-read tools). A compact version of [pi-jev-guard](https://github.com/MoonTory/pi-jev-guard) in the same request as loop control: a risk Score (read only, reversible, hard to reverse, destructive) and a secrets Noul. Hard to reverse or destructive calls get a confirm dialog with Jev's reason; with no UI they are blocked so the model asks the user.

### When it helps

Pre-fetch pays off on vague prompts that would take several tool calls to locate. On prompts that name a file, the model's own read is cheaper, so the harness stays out of the way.

The footer shows the last Jev verdict. Every Jev call is logged with its answers to `~/.jev-harness/log.jsonl`.

### Local Agent Telemetry

On machines with the Agent Telemetry TypeScript SDK installed under `~/.local/share/agent-telemetry/current/`, Jev also enqueues metadata under `jev.native`. The original JSONL and its `jev` reader stay active. Compare these sources separately; adding them counts the same work twice. `/jev-harness off` stops new submissions. Benchmark workers stay out unless `AGENT_TELEMETRY_ENDPOINT` is explicitly set. Without the SDK Jev runs normally.

`jev.call` records a gateway or delegate attempt. `jev.task` reports the decision and task totals. `jev.rating` reports an explicit pass or fail. `experimental.jev.loop` distinguishes repeated calls, a changed result (`progress`), a completed judgment and a loop block. Missing progress means the two results could not be compared. A changed result alone cannot establish task completion.

Each accepted Jev task keeps its own `jev.<task ID>` run ID. With the OMP telemetry adapter enabled, join `jev.native.parent_run_id` to the `omp` event `run.started` by run ID and session ID. Multiple user messages in one OMP run can have distinct Jev task IDs. Automatic continuations keep the same parent. A later rating keeps the original task's IDs. Calls started before the task and its OMP parent are both known have no parent ID. Pi and hosts without a matching `agent-telemetry:run:v1` event also omit it. Do not infer links from timing or session ID alone.

The native stream includes the loaded plugin version, a fingerprint of non-sensitive settings, available IDs and selected counters. It excludes messages, tool arguments, result content, error text, local comparison hashes and credentials. The SDK sends to loopback in the background. It may drop events when unavailable or full; tool execution does not wait for delivery.

### Adaptive routing and task feedback

`adaptive` is enabled by default. Routing, pre-fetch and automatic delegation use separate histories for the project, task type, model, routing strategy and budgets. A hit means a confident classification, a delivered excerpt or returned findings. `unclear` counts as a miss. An explicit `fail` turns that task's hits into misses. Manual tools remain available. Only normally completed tasks in `on` mode train the policy.

After at least six attempts, a stage with at most 25% hits in the last 12 attempts and a miss on its latest try skips four eligible requests. It then tries again. A successful probe restores the stage unless the cost comparison still favors skipping. When at least three tasks on each side have ratings, the harness also backs off if attempted tasks have over 20% higher median duration **and** token use with no improvement in rated pass rate. This comparison uses main input and output, Jev input and reported delegate tokens. It is observational and can reflect task difficulty.

`/jev-harness eval` shows up to 100 recent tasks grouped by the main intervention. A normal stop indicates model completion. Only `/jev-harness pass` and `/jev-harness fail` contribute to the rated pass count. Rate the latest completed task once in its original session. The local task records contain counts, timings, a random task ID and a hashed routing scope. They omit prompt text, file contents and answers. On startup the harness reads at most the last 1 MiB of the log and discards entries older than 30 days. Older automatic delegate records can seed a new project when the model and budget are compatible. Set `adaptive` or `reuseContext` to `false` independently to disable that behavior.

### Delegate a project investigation in omp

Set `delegateModel` to an exact `provider/model` from `omp models`. Use a model
that supports native tool calls or a gateway routing group such as
`magpie/group/jev-delegate`. For a single run, set `PI_JEV_DELEGATE_MODEL` instead.
In `on` mode with both `route: true` and `autoDelegate: true`, Jev scores whether a self-contained project
investigation would benefit from a delegate. For an `explore` route with confidence
of at least 0.5 and a delegation score of at least 0.65, the harness runs the delegate
and includes its findings as context. The main model is instructed to answer
from complete, cited findings and reopen files to resolve a specific gap or
contradiction. It can also invoke `jev_delegate` with a focused question.

Setting `delegateModel` alone makes manual delegation available. Automatic delegation is opt-in. A successful automatic investigation adds its findings to the turn.

The delegate runs in memory in the same project and can use the caller's enabled
`read`, `grep` and `glob` tools. Automatic delegation waits up to 12 seconds by
default, then the main model continues. Explicit `jev_delegate` calls have a
30-second execution budget. The log includes elapsed time, tool names and child
model usage for successful runs, plus the reason and elapsed time for failed
automatic runs.

```sh
PI_JEV_DELEGATE_MODEL=magpie/group/jev-delegate omp --no-extensions -e ./index.ts -p \
  'Use jev_delegate to find how route.ts decides which tools to keep.'
```

### Execute a multi-step lookup in omp

With Jev Harness in `on` mode, pass a scoped goal and active tool names as the
entire `code` of a JavaScript `eval` call:

```text
jev_execute({"goal":"Find the active version and last completed rollout for this deployment URL.","tools":["mcp__browseros_neo_run"]})
```

The executor defaults to `@smol` and runs over the existing session tool bridge. It can
ask Jev to choose among two to five concrete next steps using a scope summary
and the evidence it has gathered. When Jev is unavailable or uncertain, the
agent receives an undecided result and can verify the state or return a blocker.
The result includes the worker's elapsed time and timings for its bridged calls.

Set `executorModel` to an exact `provider/model` in Jev Harness config, or use
`PI_JEV_EXECUTOR_MODEL` for a per-run override. The executor accepts
file lookup tools, MCP tools advertised as read-only, and BrowserOS Neo `run`
for read-only browser work. Give the agent the URLs, allowed actions, and
completion condition. Keep BrowserOS session handles across calls when required.

When inputs are already prepared, pass `calls` with an `id`, tool `name`, and
`args` for each. The worker invokes the supplied arguments by ID and can batch
up to eight independent calls. A batch validates every ID before dispatch and
returns one entry per distinct ID in request order. Successful calls return
`{id, result}` and failed calls return `{id, error}` with any structured result.
A failure preserves successful siblings. Each attempt records its duration and
`failed` flag. Put key constraints within the first 600 characters of `goal`,
which Jev uses for step selection across line breaks.

### Follow changing pages in BrowserOS Neo

Pass `jev_follow({"goal":"...","url":"https://...","observe":"...","maxActions":8})`
as the entire JavaScript `eval` code. The read-only Neo script body gets `page`
and `previous`, the evidence observed before the last action. Return
`{state, evidence, done: true}` only after verifying the result. Otherwise return
`{state, evidence, candidates}` with one to five distinct action labels.

- Click a current snapshot ref with `{ref, label}`.
- Scroll with `{kind: 'scroll', direction: 'down', amount: 560, ref, label}`.
  Set `ref` to target an inner scrolling container, or omit it for page scrolling.
- Wait with `{kind: 'wait', for: 'text', value, timeout: 3000, label}`. Use
  `for: 'selector'` for CSS matches. The maximum wait per action is 5 seconds.

One candidate runs directly. Consecutive unambiguous actions share one Neo call.
For multiple candidates Jev chooses once, then Neo reobserves the page and checks
the target before acting. Only the goal, state summary and action labels go to
Jev. Keep them free of credentials. Evidence stays local.

When the accessibility tree provides all the evidence, add
`"snapshot":{"mode":"interactive","depth":12}` to the call. In this mode the
`observe` body is synchronous, reads `snapshot.text` or `snapshot.refs`, and
does not receive a `page` handle. Neo verifies the URL returned with the same
snapshot. This avoids separate URL checks on unambiguous steps. Use the default
observer for chart readers and other page methods.

When a full observation is expensive, `recheck` can supply a synchronous script
body that reads `snapshot` and `previous`, immediately after Jev chooses a
target. Return `{progress, candidates}` only when the snapshot can confirm the
same explicit progress token as `observe` and which actions still apply. The
token must cover every condition that makes the choice valid. Neo checks the
URL and target node before using this result. When the check cannot confirm the
choice, return nothing and Neo runs the full observation. `observe` still
verifies completion. A partial fast recheck falls back to the full observer.
In snapshot-only mode, incomplete frames block completion. Failed clicks count
against the action budget and the runner reports the failure without retrying.
The `timing.fastRechecks` count tracks successful fast rechecks.

Return an optional `progress` string such as an expanded panel name or the
visible row range. Otherwise the page URL, state and action labels determine
progress. A click that makes no progress is skipped for that observation, so a
different candidate can be tried. Two consecutive actions without progress end
the run with its evidence. Jev receives the labels and outcomes of up to three
recent actions when another decision is needed.
The action budget defaults to four. Legacy `maxClicks` works for click workflows.
The result includes Neo and Jev call counts, action timings and elapsed time.

### Read multiple paths in one omp eval call

With Jev Harness in `on` mode, pass this as the entire `code` of a JavaScript
`eval` call:

```text
read_many(["src/a.ts:1-30", "src/b.ts:12-20:raw"])
```

Use a literal array of path strings. Single quotes, unquoted option names and
trailing commas are supported. Variables and computed expressions are rejected.
Jev Harness expands the standalone call before JavaScript runs and prints the
results automatically. Up to four reads run concurrently. Each path, including its
selectors, goes to omp's native `read` through the eval bridge and follows the
session's `read` approval policy. Results appear in input order, with an error
for each read that fails. The outer call also follows the session's `eval`
approval policy.

For broad scans, the optional preview form caps successful text per path while
preserving per-path errors. Use targeted line ranges for the evidence you need.

```text
read_many({"paths":["src/a.ts","src/b.ts"],"maxCharsPerPath":4000})
```

## Commands

```
/jev-harness doctor          # inspect this process without a gateway call
/jev-harness doctor --probe  # also test the configured gateway
/jev-harness tools   # pause routing, pre-fetch, context reuse and trimming in this session
/jev-harness on      # reload settings and enable the harness
/jev-harness log     # ask Jev and log every answer, change nothing
/jev-harness off
/jev-harness eval    # recent elapsed time, model usage, normal stops and rated outcomes
/jev-harness pass    # mark the most recent completed task correct
/jev-harness fail    # mark the most recent completed task incorrect
/jev-harness         # turns, reused startup hooks, weak routes skipped, hidden tools
                     # delivered files, named files skipped, pre-fetch deadlines, trimming, guard and usage
```

Run in `log` mode for a day first. The log shows what it would have hidden, pre-fetched, or cut without changing anything.

## Config

In OMP, opt into `"toolSelection": "shadow"` to score specialist tools in the background once per accepted user request. Keep the default compact routing strategy for an unbiased sample. Existing routing and permissions still apply. The configured Jev endpoint receives up to 2,000 prompt characters and enabled candidate names with short descriptions. Core tools and Foldport recall stay pinned. Off and tools-only modes skip prediction.

Filter `~/.jev-harness/log.jsonl` for `what == "tool_selection_shadow"`. Compare `selected` with `used` (distinct completed candidate tools, including failed executions). `outside` identifies tools absent at startup. Recall is null when no candidate ran. Exclude unavailable predictions from recall and count their failures separately. `ms` and `tokens` measure the auxiliary call. No tools are hidden by shadow selection.

To measure final outbound schema ROI, run `node bench/shadow-replay.ts <Foldport prompt-metrics.sqlite> <harness log.jsonl>` against existing local Replay data. The report joins a Shadow turn’s Foldport response request IDs and session ID to the stored final request bodies. It reports match coverage, the catalog estimate, and compact UTF-8 JSON tool-array bytes per matched request. The hypothetical decrease is reported both for the prediction alone and with tools that actually ran kept in the array. Shadow itself removes zero bytes. Historical rows without request IDs and requests with no retained Replay body contribute only to coverage. The command reads Replay without enabling recording or printing request contents.

In OMP with the harness on, `/jev-harness selection canary` enables filtering for the current session. `/jev-harness selection off` ends the canary and restores its tool view. The canary preserves core tools, `web_search`, and explicitly named tools. Use `jev_find_tools` with the exact tool name and `activate: true` to reopen a hidden tool for the current turn. The canary restores its view at turn end and clears its opt-in on a session reset. Unavailable or empty predictions leave the active tools available.

The `tool_selection` entries include `requestBytes` for serialized state and questions, separate from the provider-reported `tokens`. `tool_selection_canary` entries record selector wait time, whether the filter applied, tools reopened and subsequently used, and estimated initial schema bytes removed. Use shadow turns to measure recall against the full inventory.

Optional `~/.pi/agent/jev-harness.json`:

```json
{
	"mode": "on",
	"route": false,
	"toolSelection": "off",
	"autoDelegate": false,
	"adaptive": true,
	"reuseContext": false,
	"prefetch": false,
	"trim": false,
	"loop": true,
	"guard": true,
	"prefetchFiles": 2,
	"prefetchLines": 120,
	"routeBudgetMs": 750,
	"prefetchBudgetMs": 1200,
	"delegateBudgetMs": 12000,
	"trimMinChars": 6000,
	"keepHeadChars": 2000,
	"timeoutMs": 3000,
	"showStatus": true
}
```

For a System One gateway, set `baseUrl` to its full System One endpoint and
`model` to the gateway's model ID. Set `apiKey` in the same file when the gateway
requires its own bearer key. With no gateway configured, the extension uses
TypeSafe and `TYPESAFE_API_KEY`.

On OMP, omit `routeStrategy` to use compact routing when `route` is enabled. On Pi,
the default is `full`. Set `PI_JEV_ROUTE_STRATEGY=compact`, `full`, or `off` to
override routing for a single process. Automatic routing and prefetch run in parallel.
`routeBudgetMs` limits the wait for a routing decision. When it expires the model keeps
its tools and any independent prefetch results. `prefetchBudgetMs` covers discovery
and file ranking together. `timeoutMs` still caps each Jev request.
Thresholds live in `jev.ts` next to the questions.

To move eligible MCP tools into OMP eval namespaces for a comparison, run OMP
with a `--config` overlay containing `mcp.evalNamespaces: true`. Tool discovery
still searches enabled tools, including those presented in namespaces.

## Files

- `search.ts`, `extract.ts` and `verify.ts` register the native OMP tools.
- `batch.ts` validates the two eval shortcuts. `batch-runner.ts` and `lookup.ts` execute them.
- `jev.ts` contains the client and shared scoring questions.
- `route.ts` handles routing, startup replays and delivery of context.
- `context.ts` tracks reusable local evidence in the active conversation.
- `policy.ts` decides which automatic stages run and when to retry.
- `evaluation.ts` records task usage and quality feedback.
- `prefetch.ts` finds candidates, ranks them and reads matching regions.
- `config.ts` loads shared settings for the plugin and dry run.
- `tools.ts`: loop control, guard, result trimming.
- `types.ts`: config, stats, shared types.
- `index.ts`: wiring, stats, the command.
- `delegate.ts`: omp tool registration and the read-only delegate session.
- `try.ts`: dry run of routing and pre-fetch on a prompt against the current directory.

## Try it without pi

```
cd some-repo
node ~/code/pi-jev-harness/try.ts "where is the tick loop and how does the veto work in bot.ts"
```

The dry run uses the plugin's configured gateway, model and excerpt limits. It scores a sample tool list and reports `named file in prompt → no pre-fetch` for a prompt that names an existing file. For vague prompts, it reports the ranked files and the matching line ranges it would inject.

On the jev-snake repo:

```
kind: explore (1.00)  744ms 884 tok
  keep read   0.95
  keep bash   0.35
  hide edit   0.15
  hide write  0.11
  keep grep   0.82
  hide find   0.33
  keep ls     0.39
```

## Benchmark

Run `node bench/effort.ts <new-output.jsonl>` for a paid, read-only comparison on the 12 repository questions. This uses two concurrent Pi workers, isolated sessions and a temporary source snapshot. It requires Magpie's Codex aliases for GPT-6.3 Astra, GPT-6.2 Sol and GPT-6 Luna. Each task rotates the order of four runs. A fixes Astra high. B lowers effort on Astra using filename hints. C allows that reduction when Jev rates the task routine at 0.8 or above. D also selects Luna for explicit TypeScript filenames and Sol for other routine lookups. C and D reuse the same classification and each includes its estimated overhead. Unavailable judgments retain Astra high. No model changes during a task.

For a separate fixed Sol medium control (E), run `node bench/effort.ts <another-new-output.jsonl> --sol-only`. This skips Jev. Check that the revision matches before comparing results. A separate run can have different cache conditions.

Compare exact passes, failed cases, time and total USD per correct answer. USD estimates use standard short-context token prices, not subscription billing. The benchmark does not configure your agent or simulate a live switch on a warm history.

Compare plain Pi and the harness with the same prompts, model and available tools. The bundled harness tasks cover output handling, adaptive routing and Chinese context questions. Run from this repository with a configured Pi model and Jev client.

```sh
npm run bench -- --repo . --prompts bench/prompts.jev-harness.json --tools read,grep,find,ls --runs 3
node bench.ts --report bench/results/example.json
node bench.ts --regrade bench/results/example.json
```

`--report` reads a saved result offline. `--regrade` uses the configured Jev client and updates the saved grades in place. Add `--prompts path.json` to override the embedded facts. If the grader fails, the live run saves the answers for regrading. Historical results keep their original usage measurements and answer lengths.

Use `--model`, `--arm both|harness|plain`, `--parallel 2`, `--out bench/results` or `--only named-output,vague-routing` to control a run. Each harness process writes to its own temporary `PI_JEV_BENCH_LOG`, with no personal history loaded. Each prompt starts a new session. Use `/jev-harness eval` for cross-turn measurements.

The saved JSON includes raw prompts, answers, individual fact scores, usage, tool calls and elapsed time. For a list of expected facts in `expect`, Jev grades each fact and all scores must reach 0.6. For a flat JSON object in `expect`, ask the agent to output only that JSON structure. The local grader checks the exact keys, types and values without calling Jev. Object key order is irrelevant. Use this format for numerical limits and boolean conditions.

Failed executions count against the pass rate and are listed separately from graded misses. The report shows failed Jev requests separately because the model may still answer correctly after a timeout. It separates input, output, cache reads, cache writes, Jev input and grading cost. Paired differences compare harness minus plain for the same prompt ID and repetition. Unmatched runs contribute only to their own group.

### Measuring the value of a search decision

Run `node bench.ts --calibrate --out <directory>` to compare Noul, Choice and Score on 20 labeled snippets, including near misses. It sends fixed examples, not the working tree. The shared-state stress test deliberately exposes other snippets. Inspect false acceptances as well as coverage. The thresholds are not interchangeable.

For a controlled comparison, prepare a frozen **source-only** snapshot of this project without tests, benchmarks, answer keys or personal files. Put the output directory outside it. Use the same Pi, model and snapshot for every arm:

```sh
node bench.ts --arm abc --repo <snapshot> --repo-rev <snapshot-hash> --model <provider/model> \
  --prompts bench/prompts.search.json --runs 1 --parallel 2 --out <directory>
```

A uses Pi `read,grep,find,ls`. B adds local `jev_search`. C exposes exactly the same search schema but enables the optional evidence decision internally. The common instruction asks for search first when available, so this measures an assisted workflow, not spontaneous tool adoption. No other Jev hooks run. Each case rotates the arm order, uses low thinking and a 60-second deadline per arm (`--timeout-ms` to change it). ABC accepts exact JSON answer keys only. The raw JSON supports offline reporting and regrading. Its adjacent `.jsonl` has one metrics-only record per assignment for local Eval analysis, not the prompts or answers. Missing model costs are null. Jev costs are estimates at $0.042/M input tokens.

One assistant message requesting tools counts as one decision round, even with parallel calls. Compare B→C first, using `1 − sum(C rounds) / sum(B rounds)` over paired valid responses. The descriptive target is at least 30% fewer rounds with no B-pass/C-fail regression. The report also shows A→B and both-correct B→C pairs. Fallbacks retain their assigned arm; missing data, timeouts or invalid JSON cannot earn target credit. Ten or more distinct cases enable a paired case bootstrap. Small samples or uniform outcomes cannot establish non-inferiority.

## Development

```
npm install
npm run check    # typecheck, oxlint --type-aware, prettier --check
node --test *.test.ts    # offline tests, including real ripgrep searches
```

Linting follows the adminty ruleset: oxlint with the correctness and suspicious categories as errors, the typescript type-aware rules, and a copy of adminty's custom `oxlint-rules` plugin (no unexplained type assertions, no empty catch without a comment, readable spacing, no nested ternaries, functions under 60 lines). Formatting is prettier with tabs, no semicolons, single quotes.

## Limits

- Jev sees trimmed inputs: the prompt, tool descriptions cut to 200 chars, result head and tail, recent calls cut to 160 chars. It does not see the conversation.
- Full routing may hide a useful tool until the next turn. `read`, `jev_delegate` and `jev_find_tools` remain available when enabled.
- Trimming replaces content the model never saw. The note always says how many chars were cut and the relevance score, and the full output stays in the pane.
- Confidence drifts by a few hundredths between identical calls, so near a threshold the same output can be kept one time and cut the next.
- Token savings shown by the stats command are chars saved divided by four, an estimate.
