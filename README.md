<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cueline-banner-dark.svg">
  <img alt="CueLine — ChatGPT directs. Your machine executes." src="docs/assets/cueline-banner-light.svg" width="100%">
</picture>

<p align="center">
  <a href="https://github.com/Seraphim0916/cueline/actions/workflows/ci.yml"><img alt="ci" src="https://github.com/Seraphim0916/cueline/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/cueline"><img alt="npm" src="https://img.shields.io/npm/v/cueline"></a>
  <a href="package.json"><img alt="node" src="https://img.shields.io/node/v/cueline"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/npm/l/cueline"></a>
</p>

<p align="center">
  <b>English</b> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

CueLine lets one ChatGPT web conversation, using a Pro model, decide the next step while local Codex or Claude Code performs explicitly claimed work.
It is for developers who want web-model judgment without giving the web page local tools.
It keeps each run resumable and auditable, and stops instead of guessing when evidence is unclear.

<img alt="CueLine architecture: a ChatGPT web conversation issues one text command per round, CueLine validates and records it, and the current Codex performs the permitted local work." src="docs/assets/cueline-architecture-en.svg" width="100%">

CueLine is a standalone implementation with **no runtime npm dependencies**. It is not a wrapper around Omnilane.

## When CueLine is uncertain, it stops

CueLine is fail-closed. If a send may or may not have landed, a response names the wrong run, round, or request, or the active ChatGPT tab is ambiguous, CueLine freezes the run and asks for an explicit `reconcile`. It does not guess and does not automatically resend.

That behavior matters because ChatGPT has no local tools. The controller only returns text instructions; the local Codex or Claude Code side supplies repository evidence, explicitly claims work, and decides what may run locally.

## Latest release: 0.7.9

- Maintenance release with 32 fixes from the review rounds since 0.7.8: malformed input (sparse arrays, NUL in router argv, oversized or unterminated control envelopes) is rejected with named errors, and waits never sleep past their deadline.
- Bridge and lane state is safer under concurrency: same-path bridge writes are queued, lane-lock read errors propagate, and the sweep leaves runs with live workers untouched. No new features and no JSON Schema changes.

Read the [0.7.9 changelog](CHANGELOG.md#079---2026-11-12).

### 0.7.8 changes retained

- Releasing a runtime lease after its run directory was removed now fails with `RUN_NOT_FOUND` instead of retrying forever and keeping the process alive.
- Submitting a caller job result while a lease heartbeat holds the run waits up to 10 seconds instead of failing with `RUN_ALREADY_ACTIVE`.

Read the full [changelog](CHANGELOG.md#078---2026-10-03) or the versioned [v0.7.8 release](https://github.com/Seraphim0916/cueline/releases/tag/v0.7.8).

## How a run actually goes

<img alt="A caller-first CueLine run: ChatGPT emits text commands, the current Codex performs local advice, and CueLine returns bounded evidence until complete." src="docs/assets/cueline-loop-en.svg" width="100%">

Each round: CueLine writes down what it is about to ask, sends one observation into the conversation, and later reads back exactly one `<CueLineControl>` envelope. The controller picks one of five actions — `dispatch`, `wait`, `inspect`, `complete`, `blocked` — and nothing outside that envelope is ever executed. A command that names the wrong run, the wrong round, or a malformed job is sent back for a bounded repair attempt rather than guessed at. The loop pauses at `awaiting_controller` after one durable send, at a caller handoff, or stops at `complete`, `blocked`, or a fail-closed stagnation terminal.

Controller commands also have fail-closed resource bounds: 131,072 characters
per envelope, 64 jobs per dispatch, and 256 explicit job IDs per wait or
inspect. These checks happen before job registration or process execution.

Controller rounds are unlimited by default. Supplying a positive `maxRounds` opts the run into one durable total-run cap across every ownerless pause; later continuations normally omit it and reuse the persisted value, while a different value is rejected. The default brake is a durable 12-round stagnation fuse: CueLine hashes the identity-free structured controller command together with the job evidence observed that round, resets on either change, and fails closed with `stagnation_detected` after 12 consecutive unchanged comparisons.

`caller` is the default executor for both `startCueLineRun` and `runCueLine`. With the built-in browser, CueLine submits once, captures the exact conversation URL, returns `awaiting_controller`, and releases the runtime lease instead of holding one tool call open while Pro thinks. A later `continueCueLineRun` performs one read-only observation: unfinished work returns `awaiting_controller` again without resending. When the narrow count-degraded accessibility recovery accepts a `dispatch`, that continuation returns `ready` before registering its jobs; the accepted command remains durable and only the next independent `continueCueLineRun` registers them. An ordinary fresh dispatch produces durable pending jobs in its current advancement. `advise` returns `awaiting_caller`; it has no side-effect claim, so coordinate one session. `work` returns `awaiting_caller_work` and remains unstarted until the current Codex calls `claimCueLineCallerJob` and `startCueLineCallerWorkLease`. The claim is bound to run, job, task hash, absolute workdir, canonical directory identity, caller identity, and a fencing token; callers execute only in its returned `resolvedWorkdir`. Started work is never automatically retried. Heartbeats prove executor ownership, while separate durable progress checkpoints prove completed tool, persistence, or verification activity. An expired started claim, a one-hour progress stall, or the 24-hour absolute limit becomes `ambiguous` and requires a fresh Pro dispatch before more mutation. ChatGPT proposed and reviewed the work—it did not use local tools or perform the work itself.

Process execution requires both `executor: "process"` and `allowProcessExecution: true`; a non-terminal continuation must pass the second authorization again. The bundled route also uses `--ignore-user-config`, preventing hidden workers from loading user-configured MCP servers or their command arguments. The controller chooses *what should happen* and the local side chooses *whether and how it may happen*: the lane must be enabled, the candidate must be available **before** anything spawns, and `argv[0]` must already be registered by your routing config. Nothing is passed through a shell. A process `workdir` must be absolute; when omitted, CueLine binds the accepted job to the runtime's resolved absolute workspace so recovery cannot silently move it to another checkout. Independent advice defaults to two concurrent jobs globally and per lane; a batch containing `work` is serial. Once a worker starts, there is no silent fallback to a second candidate. Status exposes the resolved runner, PID, phase, last progress time, and safely observed model/provider metadata.

The controller protocol keeps routing levels explicit: `lane` names the lane (`default`), while `codex-default` is a candidate runner inside that lane, not a lane. CueLine validates the entire `dispatch` before registering any job; an invalid lane or runner rejects the whole dispatch for repair, so no valid-looking subset starts early.

That process route is an allow-list, not a sandbox. A registered worker runs with the same permissions as the CueLine process itself; `advise` maps to a read-only Codex sandbox and `work` to `workspace-write`, but what you register is what you have authorized.

## Run states

Every run is stored under `~/.cueline/runs` with a complete append-only event timeline. A disconnect, crash, or new local session does not erase the run; resume it by its durable `runId`.

<img alt="CueLine run states: ready, awaiting_controller, awaiting_caller, awaiting_caller_work, complete, blocked, cancelled — and what each one means." src="docs/assets/cueline-states-en.svg" width="100%">

`cueline run status <run-id> --json` reports the durable state plus a `safeNextAction`; `cueline run doctor <run-id> --json` turns the same snapshot into stable finding codes and one safe next step. When anything is ambiguous — a possibly-sent click, an expired started claim, a manual attachment send — CueLine stops and asks for an explicit reconcile instead of resending. The full recovery contract lives in [state and recovery](docs/state-and-recovery.md).

## The controller must be a Pro model

CueLine refuses to send unless the composer's model selector reads `Pro`. How it gets there depends on the ChatGPT interface. On the older model menu, CueLine switches the composer to `Pro` first — that is the only model switch it is allowed to make; in a verified live run it switched Instant to Pro and the reply came back as `gpt-5-6-pro`. On the newer interface, where Pro is the far-right step of the reasoning-effort slider, CueLine never moves the slider: the operator drags it to `Pro` before the run, and any other value — including names that merely start with Pro — fails with `PRO_MODEL_UNAVAILABLE` before anything is typed or sent.

Selecting is not the same as proving. After each response CueLine reads the completed assistant message's model slug and requires it to be a Pro slug, so a downgrade between send and reply is caught rather than trusted. A failure surfaces as `MODEL_SELECTOR_MISSING`, `PRO_MODEL_UNAVAILABLE`, `PRO_MODEL_SELECTION_FAILED`, or `PRO_MODEL_MISMATCH` — never as an accepted answer.

A ChatGPT Pro subscription and the selected Pro model are two different things. An account or profile label containing `Pro` is subscription evidence only and never counts as model evidence; only the response's model slug does. Every live turn persists `controller_response_received` with `selected_model_label`, `response_model_slug`, and `model_evidence_source`, so which evidence proved the model stays auditable afterwards.

## Quick start

### Codex

The commands below use the default installer, which connects both Codex and Claude Code. To limit installation to Codex, run `cueline install --codex-only` instead.

You need Node.js 22+, Codex with its built-in Browser, and — for the bundled default lane — the `codex` CLI on `PATH`.

Install from the npm registry:

```bash
npm install -g cueline@0.7.9
cueline install
cueline doctor
```

As a fallback after the 0.7.9 GitHub package is available, install its versioned tarball and verify the published `.sha256` checksum:

```bash
npm install -g https://github.com/Seraphim0916/cueline/releases/download/v0.7.9/cueline-0.7.9.tgz
cueline install
cueline doctor
```

`cueline install` creates exactly two managed skill symlinks and connects Codex and Claude Code by default. The three CLI binaries come from npm through `package.json`'s `bin` mappings; this command does not create `~/.local/bin` links. Use `--codex-only` or `--claude-only` to limit scope. `cueline uninstall` removes only links CueLine created and refuses to replace or remove a foreign path.

### Claude Code

```bash
npm install -g cueline@0.7.9
cueline install --claude-only
cueline doctor
export CUELINE_HOST_BRIDGE="/absolute/path/to/host-bridge"
cueline-claude-desktop-lane status
cueline-claude-desktop-lane daemon "<task>"
```

Configure the MCP server shown below, then run the daemon from Claude Code Desktop's shell tool in **Run in background** mode. Do not add `&`, `nohup`, or `disown`. Keep the returned `runId` for status, recovery, and continuation; resume a saved run with `cueline-claude-desktop-lane daemon --resume <runId>`.

The default install is `cueline install`, which connects both platforms. Model-driven browser hosts may need wider windows; use `CUELINE_COMPOSER_READY_TIMEOUT_MS` or `CUELINE_BROWSER_OPERATION_TIMEOUT_MS` as described under Configuration.

### MCP server

Configure an MCP client to launch CueLine over newline-delimited stdio:

```json
{
  "mcpServers": {
    "cueline": {
      "command": "cueline",
      "args": ["mcp", "serve"]
    }
  }
}
```

The zero-runtime-dependency server implements MCP `2025-11-25` and exposes start, continue, sanitized status/doctor/list, and fenced caller claim/start/heartbeat/progress/result tools, plus the executor-owned work-lease tools `cueline_start_caller_work_lease`, `cueline_caller_work_lease_status`, and `cueline_end_caller_work_lease`. It never returns raw transcripts. Process execution remains off unless that exact tool call sets both `executor: "process"` and `allowProcessExecution: true`; the first successful caller tool call binds that stdio session to one stable explicit `callerId`, followed by the exact claim ID and fencing token. Browser-advancing calls require the server host to expose CueLine's built-in Browser binding; a plain subprocess without it returns `IAB_BROWSER_MISSING`, while durable start/status/doctor/list and caller fencing remain available. Only JSON-safe API options cross the protocol; Browser, environment, clock, and abort bindings remain host-injected.

### Install from source

```bash
git clone https://github.com/Seraphim0916/cueline.git
cd cueline
npm ci
npm run build
./install.sh      # symlinks CueLine for Codex and Claude Code
cueline doctor
```

`install.sh` creates five symlinks and nothing else: `~/.codex/skills/cueline`, `~/.claude/skills/cueline-host` (or `$CLAUDE_CONFIG_DIR/skills/cueline-host` when set), and `~/.local/bin/cueline`, `~/.local/bin/cueline-claude-desktop-lane`, and `~/.local/bin/cueline-claude-desktop-mailbox`. It installs both platforms by default; pass `--codex-only` or `--claude-only` to limit the scope. It refuses to overwrite a path it does not own, and `./install.sh --uninstall` removes only its own links within the selected scope.

Then, in Codex:

1. Open `https://chatgpt.com` in Codex's built-in Browser and sign in.
2. Leave the conversation you want to be in charge selected — that page is the controller. If no selected tab is available and several matching ChatGPT tabs exist, CueLine returns `IAB_CHATGPT_TAB_AMBIGUOUS` instead of choosing the first one. Its composer must be on `Pro`: on the older model menu CueLine selects `Pro` for you; on the newer reasoning-effort slider you drag it to `Pro` yourself first. Anything else is refused before sending.
3. Ask Codex to use CueLine for the task: *"Use CueLine and let the open ChatGPT Pro conversation direct this task."*
4. Keep the returned `runId`. It is how an interrupted run is resumed.

The bundled `cueline` skill drives the package from Codex's own Node runtime, which is where the in-app Browser object lives. A plain `node` process started on the side does not inherit it.

Claude Code Desktop can host the same controller through the packaged file-mailbox binaries. See [Driving CueLine from Claude Code Desktop](docs/claude-desktop-host.md).

### Claude Code Desktop host

The npm package bundles the `cueline-host` skill and two commands:

```bash
export CUELINE_HOST_BRIDGE="/absolute/path/to/host-bridge"
cueline-claude-desktop-lane status
cueline-claude-desktop-lane daemon "<task>"
```

Configure the CueLine MCP server as shown above, then run the daemon with Claude
Code Desktop's shell tool in **Run in background** mode. Do not add shell `&`,
`nohup`, or `disown`; the Desktop harness owns the background task. The host skill
claims one mailbox request, performs exactly one browser action, and publishes the
raw result with `cueline-claude-desktop-mailbox`. If status reports an unknown
action outcome, inspect the durable lane evidence instead of retrying the action.

Full setup, request methods, phase protocol, and recovery rules:
[Driving CueLine from Claude Code Desktop](docs/claude-desktop-host.md).

## Driving it from code

```js
import {
  claimCueLineCallerJob,
  continueCueLineRun,
  createCodexIabAdapter,
  runCueLine,
  startCueLineCallerWorkLease,
  submitCueLineCallerJobResult,
} from "cueline";

let result = await runCueLine({
  request: "Inspect the repository, delegate an implementation plan, and report the evidence.",
  browser: createCodexIabAdapter({ browser: globalThis.browser }),
  // Optional opt-in: archiveControllerConversationOnComplete: true,
  // Optional: conversationUrl, routingConfig / routingConfigPath, home, cwd,
  // runTimeoutMs, signal, and per-job/default limits.
}); // defaults to executor: "caller"

while (["awaiting_controller", "awaiting_caller", "awaiting_caller_work"].includes(result.status)) {
  if (result.status === "awaiting_controller") {
    await waitBeforeNextObservation(); // bounded backoff; never resend
  } else if (result.status === "awaiting_caller") {
    for (const job of result.pendingJobs ?? []) {
      const stdout = await executeExactLocalAdvice(job.spec.task);
      await submitCueLineCallerJobResult(result.runId, job.jobId, {
        status: "succeeded",
        stdout,
      });
    }
  } else {
    for (const job of result.pendingJobs ?? []) {
      if (job.spec.mode !== "work") continue;
      const claim = await claimCueLineCallerJob(result.runId, job.jobId, {
        callerId: "stable-codex-task-identity",
      });
      const proof = {
        claimId: claim.claimId,
        callerId: claim.callerId,
        fencingToken: claim.fencingToken,
      };
      const lease = await startCueLineCallerWorkLease(claim);
      let stdout;
      try {
        stdout = await executeExactLocalWork(job.spec.task, claim.resolvedWorkdir, {
          signal: lease.signal,
          // Call only after the executor observes a completed tool/checkpoint/verification.
          onCompletedProgress: (progress) => lease.recordProgress(progress),
        });
        lease.assertHealthy();
        await submitCueLineCallerJobResult(
          result.runId,
          job.jobId,
          { status: "succeeded", stdout },
          { claim: proof },
        );
      } finally {
        await lease.stop();
      }
    }
  }
  result = await continueCueLineRun({ runId: result.runId });
}

if (result.status === "complete") {
  console.log(result.finalDeliveryText);
}
```

When the library API is used directly, `startCueLineCallerWorkLease` keeps renewal in the executor client (the process that called it) rather than the MCP server or repeated LLM decisions; through the MCP tools, that executor is the resident MCP server. It heartbeats every 60 seconds against the default five-minute claim TTL. Heartbeat means only “the executor still owns this work.” A separate one-hour progress deadline resets only after `recordProgress` durably accepts a new lowercase SHA-256 evidence hash with `tool_completed`, `checkpoint_persisted`, or `verification_completed`; replaying any earlier hash for that claim does not reset it. The first durable start, latest durable progress time, and complete accepted-hash history survive executor restarts, so rebuilding a lease cannot reset either deadline. A stall first attempts to persist `caller_work_review_required`, makes the old job `ambiguous`, and then aborts `lease.signal`. If that write itself fails, renewals still stop and normal claim-expiry reconciliation preserves the same fail-closed outcome. The same claim is never revived: continue the same CueLine run so Pro can inspect the evidence and explicitly dispatch a fresh job. Independent of progress, 24 hours is the absolute execution limit and follows the same review path.

For long work, `cueline_claim_caller_job` accepts `ttlMs` (default 300,000 ms, integer range 1,000–86,400,000 ms); after an MCP restart, `MCP_CALLER_WORK_CLAIM_NOT_IN_SESSION` requires re-claiming with the same `callerId` before expiry and restarting `cueline_start_caller_work_lease`, while a changed ID gets `CALLER_WORK_ALREADY_CLAIMED` and expired started work becomes `ambiguous` instead of resuming.

`archiveControllerConversationOnComplete` defaults to `false` and is fixed when the run is created. When enabled, CueLine first persists `complete`, then archives only the exact bound conversation while Pro is idle. A proven failure before the durable click checkpoint can be retried; after that checkpoint, any timeout, restart, navigation race, or missing proof becomes `ambiguous` and CueLine never clicks Archive again. `blocked` and `cancelled` runs are left open.

`startCueLineRun` creates the durable run and returns `ready` without driving the browser. `runCueLine` creates and advances it to a durable controller-observation pause, caller handoff, or terminal state. `continueCueLineRun({ runId })` advances the same conversation and reuses its stored URL. `loadCueLineRunState(runId)` is read-only. A terminal run is returned as-is. Before continuation, run `cueline run status <run-id> --json`: `controller_response_pending` with exactly one normally submitted turn and `safeNextAction: observe` means Pro's response has not yet been observed; wait briefly and continue it without resend. That exact read-only observer can be safely fenced even after its lease becomes stale, but ambiguous/manual submissions, jobs, pending commands, cancellation, or a missing/mismatched URL still require explicit recovery. `phase: prompt_not_sent` with `safeNextAction: retry` is used only with write-ahead or request-correlated `definitely_not_sent` evidence. Caller work phases report `claim_caller_work`, `start_caller_work`, or `continue_caller_work`; a dispatch alone is not local execution. An accepted response plus `jobs_running` means a double-authorized process executor is active. CLI status output is an explicit metadata allowlist: it omits task bodies, caller identities, task hashes, workdirs, and runtime owner IDs. The formal caller claim API returns the exact task and workdir to the authorized caller; the detailed read-only API remains available for trusted local diagnostics.

`listCueLineRuns()` is a read-only, sanitized inventory for discovering persisted run IDs. It omits controller text, conversation URLs, job tasks, and worker output.

`verifyCueLineRun(runId)` is a read-only integrity check for the creation marker, event replay and authority fences, optional snapshot, runtime lease, and job status evidence. It returns stable findings without returning durable run content.

`confirmManualControllerSubmission(runId, …)` and `confirmControllerTurnNotSent(runId, …)` are the programmatic forms of the two reconcile confirmations. Both are append-only and idempotent, and neither drives the browser or resends anything.

ChatGPT's exact `Message delivery timed out. Please try again.` assistant state is a separate recovery class: the user turn already exists, so CueLine keeps the same round and request, permanently records redacted DOM evidence, and never retries automatically. `run status --json` reports `controller_delivery_failed` plus the evidence hash. Only `run authorize-delivery-retry ... --evidence-hash SHA256` can grant one retry; the next continuation revalidates the unchanged identity and empty composer, consumes the grant before the click, then runs one synchronous page task that revalidates the complete DOM guard and pre-inspected scoped target before invoking only the existing assistant `Retry` action. It never fills the composer or duplicates the attachment. If a response appears, starts, or changes the target before that page task, CueLine permanently records that Retry was skipped and continues read-only reconciliation without clicking.

Inside Codex's runtime, import the absolute module that `cueline api path` prints — that is the built API of the package you installed.

An exact current submitted-turn `Thinking failed` leaf is recorded separately as `CHATGPT_THINKING_FAILED` with phase `controller_response_failed`. `run authorize-response-retry ... --evidence-hash SHA256` grants one exact resend only. CueLine consumes authorization before composer mutation, preserves product round, creates a new transport request ID linked by `retry_of_request_id`, and records transport attempt 2. A consumed grant never resends after restart; identity, model, URL, DOM, composer, cancellation, or count drift fails closed.

### Pinned ChatGPT controller conversations

CueLine automatically ensures each exact ChatGPT Pro controller conversation appears in the web sidebar's Pinned section after its `/c/<conversation-id>` URL is durably bound. The operation is idempotent: an existing `Unpin chat` item proves the conversation is already pinned, while a new Pin click must produce that same proof. Pin state is run-scoped, so concurrent runs pin their own conversations independently. CueLine does not automatically unpin completed conversations or disturb a chat that was pinned manually.

### Context-exhausted conversation rollover

CueLine does not guess a 90K/400K soft limit or reuse an API context window as ChatGPT Web evidence. When the exact bound Web conversation is idle and an operator has confirmed a context-specific exhaustion notice, continue the same run with `rotateControllerConversation: { trigger: "operator_confirmed_context_exhausted", evidence: "..." }`. CueLine requires one durably submitted pending turn, records intent, opens a dedicated new chat, fences the predecessor, and submits one fresh observation in the same run and round. The successor receives its own exact URL and Pin claim; predecessor and concurrent-run Pins remain untouched. Generic timeout, usage/rate limit, policy, authentication, service/model, selector, or `Something went wrong` failures are not rollover triggers. See the bundled `skills/cueline/SKILL.md` for the LLM-facing call contract.

## The CLI

Core commands are `cueline run status`, `run doctor`, `run timeline`, `run verify`, `run export`, `run reconcile`, `run takeover`, and `run cancel`. Use `cueline runs sweep` to clean up orphaned runs, `cueline protocol lint` to validate controller envelopes offline, and `cueline mcp serve` to expose bounded tools over stdio.

The CLI does not drive the browser. Run `cueline help` for every positional argument and option before using a state-changing command.

| Group | Commands | Effect |
| --- | --- | --- |
| Inspect | `doctor` · `routing` · `routing explain` · `jobs` · `runs` · `run status` · `run status-at` · `run diff` · `run doctor` · `run watch` · `run timeline` · `run graph` · `run verify` · `run handoff` · `protocol lint` · `api path` · `config path` | Read-only |
| Install | `install` · `uninstall` | Create or remove only the package-owned skill links (Codex and Claude Code by default; one with `--codex-only` or `--claude-only`) |
| Recover | `run reconcile` · `run authorize-delivery-retry` · `run authorize-response-retry` · `run takeover` · `run reconcile-runtime` · `run cancel` / `run stop` · `job cancel` | Append evidence or change durable local run/job state |

```console
$ cueline doctor
CueLine 0.7.9
status	ok
node	22.14.0	ok
config	/usr/local/lib/node_modules/cueline/config/routing.default.json	valid
home	/Users/you/.cueline
caller_ready	yes
caller_lanes	1
process_available_lanes	1

$ cueline routing
default	codex-default	available

$ cueline run status run_... --json
{"status":"running","executor":"caller","phase":"caller_jobs_pending","runtime":{"ownership":"missing"},...}

$ cueline run doctor run_... --json
{"outcome":"action_required","phase":"caller_jobs_pending","nextAction":"execute_caller_jobs",...}

$ cueline run reconcile run_... --request-id msg_... --manual-send-confirmed --conversation-url https://chatgpt.com/c/...
run_...\tmsg_...\tconfirmed

$ cueline run cancel run_...
run_...	requested	affected_jobs=0
```

`cueline doctor` exits non-zero when Node is too old or no enabled caller lane exists. `process_available_lanes` may be zero without degrading caller mode; use `cueline routing` to inspect process availability before explicitly selecting that executor. `cueline api path` is what the skill imports, so a packaged install needs no repository checkout. Every command supports `--json` where shown by `cueline help`.

Four observability commands added in 0.2.0 are strictly read-only: `run status-at` reconstructs the sanitized run state at one exact durable event sequence — what CueLine knew at that moment; `run diff` compares two sanitized run summaries field by field, never raw prompts or output; `run graph` renders a bounded Mermaid control-flow graph from sanitized timeline entries; and `routing explain` reports pre-spawn lane selection, availability, and rejection reasons without exposing runner arguments (see [multi-model routing](docs/multi-model-routing.md)).

The experimental diagnosis commands each have a focused doc:

| Command | What it does | Doc |
| --- | --- | --- |
| `run doctor` | Converts a run snapshot into stable finding codes, bounded evidence, and a safe next action without writing state | [run-doctor](docs/experiments/run-doctor.md) |
| `run watch` | Bounded, lease-free observation using the durable event sequence as its cursor | [run-watch](docs/experiments/run-watch.md) |
| `protocol lint` | Validates a Pro envelope offline and reports all known contract corrections in one pass | [protocol-lint](docs/experiments/protocol-lint.md) |
| `run handoff` | Produces a safe restart packet with exact identities and absolute paths | [run-handoff](docs/experiments/run-handoff.md) |
| `run timeline` | Sanitized, cursor-paginated audit view without raw event payloads | [run-timeline](docs/experiments/run-timeline.md) |

Use `run takeover` only when `run status` reports an exact stale owner. It refuses a fresh active heartbeat and returns `next: continue` or `next: reconcile_runtime`; follow that value instead of guessing.

## Configuration

For the Claude Code host lane, `CUELINE_COMPOSER_READY_TIMEOUT_MS` and `CUELINE_BROWSER_OPERATION_TIMEOUT_MS` override the 120000 ms and 180000 ms defaults. Each must be an integer from 1000 through 3600000; invalid values raise named errors rather than silently using a default.

`CUELINE_CONFIG` selects a routing file; `CUELINE_HOME` moves local state (default `~/.cueline`).

Caller execution needs no spawned route. When `executor: "process"` and `allowProcessExecution: true` are both selected, the bundled `default` lane holds one candidate, `codex-default`: isolated `codex exec --ignore-user-config` with the task on stdin, `read-only` for `advise`, and `workspace-write` for `work`. To register a different process worker, copy [`config/routing.default.json`](config/routing.default.json), add your candidate, and point `CUELINE_CONFIG` at it.

For multiple model-specific candidates and advise-only wrapper examples, see [Multi-model routing](docs/multi-model-routing.md).

State lives under `CUELINE_HOME`:

```text
runs/<run-id>/events.jsonl + events.jsonl.segments/   append-only, authoritative
runs/<run-id>/runtime.json.fence + runtime.json.epochs/   fenced live-owner heartbeat evidence
runs/<run-id>/runtime.json.retired-owners/   immutable stale-owner event cutoffs
runs/<run-id>/runtime.json.takeover-intents/   immutable exact takeover attempts
runs/<run-id>/cancel.json    durable cancellation request, when present
runs/<run-id>/snapshot.json   a replay optimization, disposable
jobs/<job-id>.json            per-job execution evidence
```

The event log is the record: the controller turn is written before it is sent, and a job is registered before its process starts, so an interruption between intent and side effect leaves a trace. A corrupt snapshot is ignored and rebuilt from event 1 rather than trusted.

Recovery reattaches only to the exact recorded conversation URL. CueLine recognizes long prompts that ChatGPT automatically converts into attachment chips and makes at most one send attempt. Contenteditable block newlines are normalized before readiness comparison. An ambiguous click is `possibly_sent` and is never clicked again. A response is considered in progress only while a visible, enabled, actionable Stop control exists; hidden residual buttons do not suppress a completed Pro response. If an operator manually sends an attachment after ChatGPT creates the first `/c/...` URL, `cueline run reconcile ... --manual-send-confirmed --conversation-url URL` atomically binds the exact URL and records an append-only confirmation; CueLine then requires exact conversation, Pro model, and protocol/run/round/request identity before importing the response without resend or duplicate dispatch.

The opposite confirmation exists for a click that provably never landed. After directly inspecting the exact conversation and finding the message absent, `cueline run reconcile ... --not-sent-confirmed --conversation-url URL` abandons the old request identity append-only and authorizes exactly one same-prompt retry under a new deterministic request ID. The two flags are mutually exclusive, and if the abandoned message or its response later appears anyway, CueLine freezes the run for manual review instead of accepting or resending.

Never interrupt Pro or use `Answer now`, `Respond now`, `Stop`, or an equivalent acceleration control while it is answering. Pro has no local tools and no default knowledge of repository layout or local paths. Caller evidence must include exact code/error identifiers, relevant code excerpts, and absolute local paths, then explicitly ask whether Pro needs more local evidence.

Controller observations prefer successful non-empty stdout, retain full stdout/stderr in local job status, and share one 12,000-character evidence budget with an explicit truncation marker. Every preferred output/error field includes a raw-character `evidence_window` and SHA-256 `content_hash`. When `next_offset` is non-null, Pro can inspect exactly one job by copying it as `evidence_offset` and the hash as `evidence_hash`; CueLine returns the next bounded window without rerunning the job. Changed evidence invalidates the cursor instead of mixing versions. An accepted `inspect(job_ids)` reserves that budget for the named jobs before unrelated evidence, so the next Pro turn receives the requested output instead of only its terminal status. `wait` and `inspect` targets must be exact job IDs from the current observation; one unknown target rejects the entire command for repair before any partial wait or inspection. Controller commands are exact per action: unknown top-level fields, fields belonging to another action, empty/duplicate/malformed `job_ids`, `prompt` in place of `task`, and `runner_id` in place of `runner` are rejected with a repair error instead of silently ignored.

## Verify

```bash
npm ci
npm run typecheck
npm test
npm run smoke:fake
bash test/shell/install.test.sh
npm pack --dry-run
```

`npm run smoke:fake` exercises the whole controller loop against a fake browser and fake runner, offline. It proves the loop, not the live page — only a real completed turn through the in-app Browser proves that.

## Known limits in 0.7.9

Text commands only. One conversation per run. Selecting `Pro` is the only model switch CueLine makes, and only on the older model menu; it never moves the reasoning-effort slider. The newer reasoning-effort interface is supported only in Traditional Chinese (zh-TW), the only locale with captured page evidence; that interface in other locales fails with `MODEL_SELECTOR_MISSING` instead of sending. Automatic long-text-to-attachment conversion is supported, but deliberate file upload, images, Deep Research, Projects, and Apps are not. Caller `work` requires an explicit durable claim/start, executor heartbeats, and executor-reported completed-progress checkpoints for long work; CueLine does not infer progress from LLM text. Process execution requires two explicit authorization fields. No automatic retry or fallback starts work twice. macOS is the primary desktop target and Linux is the CI target; Windows is unverified. The adapter depends on the current ChatGPT web UI, so a UI change surfaces explicitly, never as a fabricated answer.

See [compatibility](docs/compatibility.md) for the full matrix.

## Docs

| Doc | What it covers |
| --- | --- |
| [architecture](docs/architecture.md) | How the pieces fit and where the trust boundaries sit |
| [controller protocol](docs/controller-protocol.md) | The `<CueLineControl>` envelope, the five actions, and repair rules |
| [runner contract](docs/runner-contract.md) | What a registered process worker must and must not do |
| [state and recovery](docs/state-and-recovery.md) | Durable state layout, ownership, and every recovery path |
| [context rollover](docs/context-exhaustion-rollover.md) | Conversation generations, operator-confirmed exhaustion, fencing, and no-resend invariants |
| [multi-model routing](docs/multi-model-routing.md) | Registering additional process workers and what the controller can actually see |
| [compatibility](docs/compatibility.md) | Supported platforms, runtimes, and UI assumptions |
| [provenance](docs/provenance.md) | Where the design comes from and what it is not |

## Development

TypeScript, ESM, Node built-ins only. `npm run build` compiles to `dist/`; tests run on the compiled output with `node --test`. CI covers Node 22, 24, and 26 on Ubuntu and macOS.

CueLine is an independent project and is not affiliated with, endorsed by, or sponsored by OpenAI or any other company. See [provenance](docs/provenance.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).
