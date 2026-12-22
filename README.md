# pi-persistent-mode

**Keep long-running Pi tasks moving — safely, and without typing "continue" every few minutes.**

Pi is excellent at running a single tool-using turn. But real software work spans
dozens of steps, waits on builds and downloads, survives context compaction, and
occasionally hits a decision only a human should make. `pi-persistent-mode` is a
small, deterministic persistent-mode layer for [Pi](https://pi.dev) that closes
the gap between "one responsive turn" and "a task that finishes".

It bundles three independent extensions:

- **auto-continue** — continue when there is unfinished work, stop when the task
  is genuinely done, blocked, waiting on a background job, or needs a human.
- **background-tasks** — run long commands in the background (`bg_run`, `bg_watch`)
  with durable logs and one-shot completion wake-ups.
- **ralph-loop-guard** — a promise-driven loop: don't settle until the completion
  promise is printed or the iteration cap is reached.

No telemetry. No network calls from the extensions themselves. No model switching.

## Background: the "continue tax" on long Pi tasks

Pi's default is intentionally simple: the agent loop continues while the model
keeps calling tools; when the model replies with plain text and no tool call, the
run settles and the editor returns. That is the right default for chat.

It becomes expensive on long tasks. The model naturally pauses at phase
summaries ("finished the first two items, next I'll run the tests…"), and every
such pause hands control back to the user. The result is a steady tax of manual
"continue" messages, stale todo boards, false `DONE` claims, and unmonitored
background jobs.

We built this package from production replays of our own long-running Pi
sessions. The numbers below are from those replays (aggregated, 2026); your
workload will differ, but the failure patterns are common:

| Observation from our sessions | What it means |
| --- | --- |
| **346 of 495** plain-text stop messages were followed by a manual "continue" (69.9%, 7 days) | Most pauses are not real completions. |
| **329 of 546** `done` / blocker stops needed a manual push (60%) | Both "done" and "blocked" are over-declared. |
| **198 of 287** compactions were followed by a manual "continue" (10 days) | Compaction interrupts momentum even when the task is mid-flight. |
| **82%** of stops with pending todos plus an active subagent were manually continued (14/17) | The agent parks work it could still supervise. |
| **81** research requests in 7 days, only **25** actually called a research tool | The model sometimes answers from memory when asked to search. |
| **31** error stops, **29** followed by "continue" | Most turn-ending errors were transient, not real failures. |
| **295 of 602** text endings still had pending todos; 201 had gone 8+ tools without updating them | The todo board stops reflecting reality. |
| One run burned its full **24/24** continuation budget re-checking a pending todo tied to an external scheduled job | "Keep going" without fresh evidence just burns budget. |

## What pi-persistent-mode changes

The package treats these as **distinct failure modes** and handles each with a
targeted rule, not a single global "auto-retry".

| Pain point | Root cause | What the package does | Extension |
| --- | --- | --- | --- |
| The agent stops after every milestone | Plain-text settle ends the run | Continues only when there is real signal: pending todos, an explicit long-run request, successful tool progress at a checkpoint, or a promised next step | `auto-continue` |
| The agent says `DONE` but has not verified | Verification is not tracked per edit | Tracks edits and verification commands per edit version; requires a relevant successful verification command, otherwise nudges once and stops as `done_unverified` | `auto-continue` |
| "Next step: …" appears inside a `DONE` message | Contradictory closing signals | Detects the contradiction, nudges once to finish or re-state as blocked, then stops | `auto-continue` |
| The agent asks the user to choose between things it could decide | Owner-question phrasing is treated as completion | Corrects once (`you can decide this yourself`), then stops if it keeps handing back | `auto-continue` |
| `BLOCKED` stops everything, or gets retried forever | Blockers are coarse | Real authorization/decision blockers are honored; a blocker with an explicit next step and remaining work gets at most a bounded nudge | `auto-continue` |
| A long build/download/render is polled in the foreground | No first-class background job lifecycle | `bg_run` / `bg_watch` run as a process group with logs and wake the session exactly once when terminal | `background-tasks` |
| Context compaction ends the run | Compaction happens between settle boundaries | Re-evaluates after compaction; for long or heavily compacted sessions writes an atomic handoff file before rotating | `auto-continue` |
| "Auto-run everything" burns tokens in a loop | Retry loops have no fuse | Per-request budget (40), wall-clock cap (240 min), checkpoint cap (12), error-retry cap (3), zero-progress and same-reason fuses | `auto-continue` |
| "Don't stop until the promise appears" is needed for a strict loop | Stop conditions are goal-specific | `/ralph-loop <PROMISE> [MAX] [goal]` refuses to settle until the promise is printed or the cap is hit | `ralph-loop-guard` |
| The agent answers a research request from memory | No check that a search tool ran | If the user clearly asked for external research and no research tool was called, nudges once; a stated "not needed because…" reason is respected | `auto-continue` |

## What is in the package

| Extension | In one sentence |
| --- | --- |
| [`auto-continue.ts`](extensions/auto-continue.ts) | Decides whether a settled run should continue based on todos, the goal, verification evidence, blockers, and safety gates. |
| [`background-tasks.ts`](extensions/background-tasks.ts) | Provides `bg_run`, `bg_status`, `bg_kill`, and `bg_watch` tools with durable logs and one-shot completion notifications. |
| [`ralph-loop-guard.ts`](extensions/ralph-loop-guard.ts) | Arms `/ralph-loop` so the agent keeps iterating until an explicit completion promise appears or the iteration cap is reached. |

## Install

From GitHub:

```bash
pi install git:github.com/Jenpo/pi-persistent-mode
```

Try it for one run without changing your settings:

```bash
pi -e git:github.com/Jenpo/pi-persistent-mode
```

Remove it again with:

```bash
pi remove git:github.com/Jenpo/pi-persistent-mode
```

Requires Pi with extension support (tested with Pi 1.10) and Node.js 22+ for the
test suite. Pi discovers the three extensions from the package manifest.

## Who it is for

Use it if you:

- run multi-step coding tasks, migrations, refactors, or audits in Pi and are
  tired of typing "continue" at every phase boundary;
- wait on builds, renders, downloads, deployments, or service readiness inside a
  Pi session;
- want bounded autonomous progress overnight or through a long backlog while
  keeping human approval gates intact;
- need an audit trail of *why* a run continued or stopped.

You probably **do not** want it if you:

- only use Pi for short question/answer turns and want the editor back after every
  reply — leave it uninstalled or run `/autocontinue off`;
- need guaranteed financial or legal authorization — the package stops at
  authorization gates but is not a policy engine; use real approval tooling too;
- want the model to keep running through explicit stop instructions — stop and
  ban latches intentionally halt continuation;
- expect English-language nudges — the injected nudge text is currently Chinese
  (the model is instructed to preserve protocol tokens like `DONE`, `BLOCKED`,
  `NEED_DECISION`). Rules recognize both Chinese and English user phrasing, but
  the reminders themselves are Chinese. See [Limitations](#limitations).

## Use cases

Detailed walkthroughs, sample prompts, and tuning per scenario are in
[docs/USE-CASES.md](docs/USE-CASES.md). A quick map:

### 1. Multi-step refactor or migration

The model maintains a todo board, edits files, runs tests, and reports progress
between phases.

- **Without the package:** every phase summary settles. The todo board drifts
  stale. A final `DONE` may not have run tests after the last edit.
- **With the package:** pending todos continue automatically; edits invalidate
  verification and require a relevant test/typecheck pass; a `DONE` with an
  unfiled next step or running process gets corrected once; the run stops when
  todos are done and verified, or when budgets/fuses end it.

```text
/autocontinue status
# watch it work; /autocontinue off returns to manual control at any time
```

### 2. Waiting on builds, renders, downloads, or training

Long commands should not occupy a model turn or be polled with `sleep`.

```text
bg_run(command="npm run build", label="build", timeout_ms=900000)
# ...do independent work...
bg_watch(check="test -f dist/index.js", label="build artifact", interval_s=15, max_hours=1)
```

- `bg_run` returns immediately with `task_id`, `pid`, and log paths.
- `bg_watch` re-checks a condition until exit 0 or timeout.
- When a task becomes terminal, the session gets exactly one follow-up message
  with `event_id`, status, exit code, and an output tail; the model must call
  `bg_status` and verify the output before declaring completion.
- While a task is running and no todo remains, `auto-continue` enters a wait
  state instead of spinning the model.

### 3. Long-running research or fact-finding

Ask Pi to investigate an upstream issue, compare options, or gather sources. If
the final answer is a `DONE` without any research tool call, `auto-continue`
nudges once to actually search; saying "not needed because this is local-only"
in the final message waives it.

### 4. Unattended bounded progress

Set a larger budget and wall clock, then walk away:

```bash
PI_AUTO_CONTINUE=auto PI_AUTO_CONTINUE_MAX=80 PI_AUTO_CONTINUE_MAX_MINUTES=480 pi
```

Safety is unchanged: authorization gates, stop latches, and blockers still stop
the run. Background tasks have independent timeouts.

### 5. Long sessions that hit context compaction

Compaction is a common interruption point (198/287 followed by a manual
"continue" in our replay). The extension re-checks after compaction and, for
sessions compacted 3+ times or older than 8 hours, atomically writes a handoff
document (`goal`, pending items, last message, verification state) to
`~/.pi/agent/handoff/` before suggesting a fresh session. If the handoff cannot
be written, it keeps going rather than losing work.

### 6. Strict "don't stop until the promise" loops

For tasks with a clear completion string (a marker file, `ALL_TESTS_PASS`,
`MIGRATION_DONE`), use the dedicated guard:

```text
/ralph-loop ALL_DONE 50 Finish the migration and make all tests pass
/ralph-stop
```

The guard is orthogonal to `auto-continue` and does not try to reason about
todos: it simply refuses to settle while the promise is absent.

### 7. Unnecessary hand-offs and question loops

The model sometimes ends with "which option do you prefer?" even though it can
choose from the user's stated goal. `auto-continue` treats non-authorization
owner questions as a correctable hand-off: one nudge to decide and proceed, then
stop if the model insists. Genuine authorization asks (spend money, delete,
publish, credential entry, cross-machine writes, required human verification)
are not corrected or bypassed.

## How auto-continue decides

`auto-continue` hooks official Pi extension events (`agent_before_settle`,
`turn_end`, `agent_settled`, `session_compact`, and lifecycle events). When a run
is about to settle, it evaluates a deterministic decision function in priority
order:

1. **Hard gates:** disabled, non-normal outcome, aborted, stop/ban latch, pacing
   stop, pending authorization, budget, wall clock.
2. **Error recovery:** only `outcome:error`, up to 3 times; transport failures can
   wait briefly for the provider endpoint to recover.
3. **Owner/authorization asks:** one bounded nudge for real authorization asks;
   one correction for unnecessary hand-backs.
4. **Todo hygiene:** detect a todo board that was never created or never moved;
   nudge once per condition, then stop.
5. **Background wait:** running background task + no pending todos → settle
   quietly and wait for the event.
6. **Evidence checks:** verification relevance per edit version; `DONE` with
   missing verification, contradictory next steps, running processes without a
   background task, or skipped requested research gets one corrective pass.
7. **Progress-driven continuation:** pending todos, explicit long-run mode, or a
   real checkpoint with successful tools.
8. **Fuses:** zero todo movement, repeated same reason, or no-progress streaks
   stop the loop.

Every decision emits a structured receipt with a reason code. An optional
off-by-default **LLM judge** can re-read the user goal and final message on
eligible stop reasons; it can only add a bounded continue and cannot bypass hard
gates. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full flow.

## Commands and tools

### Commands

```text
/autocontinue            # status
/autocontinue off        # disable for this session
/autocontinue on         # re-enable
/autocontinue max 40     # per-request continuation budget (1..200)
/autocontinue reset      # reset current-turn counters
/ralph-loop <PROMISE> [MAX_ITERATIONS] [GOAL...]
/ralph-stop
```

### Tools

| Tool | Key parameters | What it does |
| --- | --- | --- |
| `bg_run` | `command`, `label`, `cwd`, `timeout_ms` | Starts a background process group; returns task id, pid, log dir immediately. |
| `bg_status` | `id`, `include_output`, `tail_chars` | Lists this session's tasks or inspects one; reconciles exit codes and liveness. |
| `bg_kill` | `id` | Kills the task process group and marks it `cancelled`. |
| `bg_watch` | `check`, `label`, `interval_s`, `max_hours` | Re-checks a condition command until exit 0 or timeout, then wakes the session. |

Full parameter tables and environment variables: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Limits and defaults

| Setting | Default | Meaning |
| --- | --- | --- |
| Continuations per user request | 40 | Hard budget per turn (`PI_AUTO_CONTINUE_MAX`). |
| Wall clock | 240 min | Stop continuing after this long in a turn (`PI_AUTO_CONTINUE_MAX_MINUTES`). |
| Checkpoint continuations | 12 | Max continuations based on ordinary tool progress (`PI_AUTO_CONTINUE_CHECKPOINT_MAX`). |
| Error retries | 3 | Bounded `outcome:error` recovery. |
| Zero-progress fuse | 3 | Stop after this many continuations without real progress. |
| Todo tail / staleness | 12 / 24 tools | Semantic todo hygiene signals. |

## Safety model

`pi-persistent-mode` extends how long an agent works; it never widens what the
agent is allowed to do.

- Continuation messages explicitly preserve payment, deletion, publishing,
  credential, cross-machine write, and human-decision gates.
- Authorization-sensitive requests stop after one bounded nudge and are never
  auto-approved.
- Explicit stop/ban requests set a persistent latch (24-hour TTL) that is only
  released by a later clear "continue" or `/autocontinue on`.
- Interrupted (`aborted`) runs are not resurrected by normal continuation.
- Background task output is evidence, not truth: the model is instructed to read
  `bg_status` and verify before claiming success.
- Background tasks can run arbitrary shell commands; review the source before
  installing, and use `timeout_ms` / `max_hours` for long jobs.

## Configuration at a glance

Most users need none of these; defaults are conservative.

```bash
# Auto-continue
PI_AUTO_CONTINUE=auto                 # auto (default) | off
PI_AUTO_CONTINUE_MAX=40               # continuations per user request (1..200)
PI_AUTO_CONTINUE_MAX_MINUTES=240      # wall-clock cap (1..1440)
PI_AUTO_CONTINUE_CHECKPOINT_MAX=12    # progress-checkpoint continuations (1..200)
PI_AUTO_CONTINUE_JUDGE=1              # optional LLM stop/continue judge (off by default)
PI_AUTO_CONTINUE_JUDGE_MAX=2          # judge calls per user request (0..10)

# Background tasks
PI_BG_TASKS_DIR=~/.pi/agent/state/bg-tasks
PI_BG_NOTIFY=1                        # 0 disables completion wake-ups
PI_BG_NOTIFY_HEADLESS=0               # 1 also notifies in headless pi -p runs

# Ralph loop
PI_RALPH_LOOP_FILE=/path/to/loop.json
```

Full reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Limitations

- **Nudge language:** injected reminder/nudge text is Chinese. Rule markers
  (`DONE`, `BLOCKED`, `NEED_DECISION`, `REVIEW_REQUIRED`) and detection of both
  Chinese and English user requests are supported, but translations of the nudge
  templates are welcome.
- **Heuristics, not formal proofs:** todo and verification tracking rely on
  Pi's todo tool shape and command/result patterns. Unusual custom tools may not
  be recognized as verification; `PI_AUTO_CONTINUE_MAX` and the fuses still bound
  behavior.
- **Not a sandbox:** background tasks run with your user's permissions. Use
  command timeouts and standard OS controls for risky jobs.
- **One process:** the background notification sweep runs inside the Pi process.
  After a restart, state is reconciled from disk when a session starts; headless
  runs need a re-entry mechanism unless `PI_BG_NOTIFY_HEADLESS=1` fits your
  runner.

## Design principles

- **Deterministic first, model second.** Rules make the continue/stop decision;
  the LLM judge is optional, cached-free, token-capped, and can only add a
  bounded continue on eligible stops.
- **Evidence over claims.** "DONE" without a relevant successful verification
  after edits is treated as unverified.
- **Extend work, never permissions.** Authorization and human-decision gates win
  over every continuation signal.
- **Bound every loop.** Budget, wall clock, no-progress fuse, same-reason loop
  fuse, and answer caps exist for every autonomous mechanism.
- **Visible state.** Decisions are recorded as receipts; background tasks and
  stop latches live in documented files under `~/.pi/agent/state`.

## Development

```bash
git clone https://github.com/Jenpo/pi-persistent-mode
cd pi-persistent-mode
npm test
```

The test command runs 17 tests with Node's built-in test runner and type
stripping (Node 22+), using isolated temporary state directories. Coverage
includes continuation decisions and safety gates, verification evidence,
retries, todo staleness, wave fuses, checkpoint budgets, compaction recovery,
session rotation handoffs, background task lifecycle, and wiring assertions that
prevent decision inputs from being silently dropped.

## Documentation

- [Use cases and playbooks](docs/USE-CASES.md) — detailed scenarios, sample
  prompts, tuning, and failure stories.
- [Configuration reference](docs/CONFIGURATION.md) — commands, tools, environment
  variables, state files, and tuning guidance.
- [Architecture](docs/ARCHITECTURE.md) — events, decision flow, state machines,
  safety gates, and failure handling.
- [Community announcement drafts](docs/COMMUNITY-POST.md) — posts for Pi Discord
  and GitHub releases.
- [Production audit (2026-12)](docs/AUDIT-2026-12.md) — what real Pi long-task
  sessions showed (stop/continue reasons, rotation repeat bug, todo nudge hit
  rate) and the fixes derived from it.

## Compatibility

- Pi `>= 1.4` (tested on Pi 1.10.0). Uses public extension APIs only: `pi.on`,
  `pi.registerTool`, `pi.registerCommand`, `pi.sendMessage`, and session/model
  context.
- Node.js 22+ to run the test suite.
- macOS and Linux. Background timeouts use `perl` when `timeout_ms` is set;
  without a timeout, only `/bin/sh` is required.

## License

MIT © Jenpo. See [LICENSE](LICENSE).
