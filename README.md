# pi-persistent-mode

**Keep long-running Pi tasks moving — safely and automatically.**

Pi normally returns control to you the moment the model ends a turn with plain
text. On real, multi-step tasks that means typing "continue" over and over, or
polling a build by hand. `pi-persistent-mode` adds a small, deterministic
persistent-mode layer to [Pi](https://pi.dev):

- **auto-continue** — continue when there is unfinished work, stop when the task
  is genuinely done or blocked.
- **background-tasks** — run long commands in the background and wake the session
  when they finish or a condition becomes true.
- **ralph-loop-guard** — a promise-driven loop: don't settle until the completion
  promise is printed.

All three are ordinary Pi extensions, bundled as one package. No telemetry, no
network calls from the extensions themselves, and no model switching.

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
test suite. The package ships three extensions under `extensions/`; Pi discovers
them from the package manifest.

## What is in the package

| Extension | In one sentence |
| --- | --- |
| [`auto-continue.ts`](extensions/auto-continue.ts) | Decides whether a settled run should continue based on todos, the goal, verification evidence, blockers, and safety gates. |
| [`background-tasks.ts`](extensions/background-tasks.ts) | Provides `bg_run`, `bg_status`, `bg_kill`, and `bg_watch` tools with durable logs and one-shot completion notifications. |
| [`ralph-loop-guard.ts`](extensions/ralph-loop-guard.ts) | Arms `/ralph-loop` so the agent keeps iterating until an explicit completion promise appears or the iteration cap is reached. |

## Why persistent mode

In Pi, the agent loop keeps going while the model calls tools. When the model
replies with text and no tool call, the run settles and the editor comes back.
That is the right default for chat, but it makes long work stop at every phase
summary. Manual "continue" is noisy, and unbounded auto-retry is dangerous:
it can burn tokens, loop on a blocker, or walk past a decision that requires a
human.

`pi-persistent-mode` sits between those extremes:

- **Evidence over claims.** A turn that edited files but never ran a relevant
  verification command is not accepted as `DONE` on the first pass.
- **Explicit gates are never bypassed.** Payment, deletion, publishing,
  credentials, cross-machine writes, and other authorization-sensitive actions
  stop the loop even when todos remain.
- **Bounded by construction.** A per-turn continuation budget, wall-clock cap,
  no-progress fuse, and repetition fuses make runaway loops end.
- **Transparent.** Every decision has a reason code; nudges are visible messages
  (or inject-only reminders for todo hints, depending on configuration).

## How auto-continue works

`auto-continue` hooks the official Pi extension events
(`agent_before_settle`, `turn_end`, `agent_settled`, and related lifecycle
events). When a run is about to settle, it evaluates a deterministic decision
function. In rough priority order, it:

1. **Honors hard stops**: disabled mode, non-normal outcomes, aborted runs,
   user stop latches, pending authorization, and budget/wall-clock exhaustion.
2. **Respects real blockers**: `BLOCKED` / `NEED_DECISION` / `REVIEW_REQUIRED`
   protocol lines stop or get at most a bounded nudge — blocked work is not
   blindly retried.
3. **Avoids busy-waiting**: if a `bg_run`/`bg_watch` task is still running and no
   todo remains, the session stops and waits for the completion event instead of
   polling.
4. **Checks completion claims**: a `DONE` after edits without a successful,
   relevant verification command gets one repair/verify pass, then a labelled
   `done_unverified` stop rather than a false `done`.
5. **Keeps unfinished work moving**: pending todos, an explicit long-run goal,
   a skipped research request, or a real phase checkpoint with tool progress
   leads to one bounded continuation.
6. **Ends loops**: repeated identical outcomes, no todo movement, and
   wave-after-wave zero progress trigger fuses and stop.

When a stop is proposed, an optional **LLM judge** can re-read the user goal and
the final message once and request a bounded continuation if something the agent
can still do was left over. The judge is off by default and uses the current
Pi model through the model registry; it can only add a continue decision on
eligible stop reasons — it cannot override hard gates.

### Commands

```text
/autocontinue off        # disable auto-continuation in this session
/autocontinue on         # re-enable it
/autocontinue status     # show state, budget usage, wall clock, todo status, last decision
/autocontinue max 40     # change the per-turn continuation budget (1..200)
/autocontinue reset      # reset counters for the current user request
```

### Limits and defaults

| Setting | Default | Meaning |
| --- | --- | --- |
| Continuations per user request | 40 | Hard budget per turn (`PI_AUTO_CONTINUE_MAX`). |
| Wall clock | 240 min | Stop continuing after this long (`PI_AUTO_CONTINUE_MAX_MINUTES`). |
| Checkpoint continuations | 12 | Max continuations based on ordinary tool progress (`PI_AUTO_CONTINUE_CHECKPOINT_MAX`). |
| Error retries | 3 | Bounded `outcome:error` recovery (`ERROR_RETRY_MAX`). |
| Zero-progress fuse | 3 | Stop after this many continuations without real progress. |
| Todo tail / staleness | 12 / 24 tools | Deterministic todo hygiene signals that avoid infinite "refresh todo" loops. |

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for every environment
variable and state file, and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the
decision pipeline in detail.

## Background tasks

The background-tasks extension gives the model first-class long-running command
tools, so it does not need foreground sleeps or repeated polling.

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `bg_run` | `command` (required), `label`, `cwd`, `timeout_ms` | Spawns the command in its own process group, returns `task_id`, `pid`, `log_dir`, and immediately returns. |
| `bg_status` | `id`, `include_output`, `tail_chars` | Lists this session's tasks or inspects one task; optionally includes bounded stdout/stderr tails. |
| `bg_kill` | `id` | Kills the task's process group (SIGTERM then SIGKILL after 800 ms) and marks it `cancelled`. |
| `bg_watch` | `check` (required), `label`, `interval_s` (default 120, min 10), `max_hours` (default 6, max 24) | Re-runs the condition command until exit 0 (satisfied) or timeout (rc=124). Wakes the session either way. |

Lifecycle and guarantees:

- **Durable state.** Each task lives in `<stateDir>/<id>/` with `task.json`,
  `stdout.log`, `stderr.log`, and `exit_code`. Default state directory:
  `~/.pi/agent/state/bg-tasks` (override with `PI_BG_TASKS_DIR`).
- **Strict terminal states.** `running` transitions once to `completed`,
  `failed`, `timed_out`, `cancelled`, or `orphaned`. A dead process without an
  exit code becomes `orphaned`; it is never reported as completed.
- **One-shot completion wake-ups.** A terminal task produces exactly one
  `bg-task-notify` follow-up message (`event_id` = `<task>:<status>`), which
  starts a model turn if needed. Failed delivery rolls the notification back so
  it can be retried. After a restart, reconciliation resumes pending tasks.
- **Non-blocking.** `auto-continue` treats a running background task plus no
  pending todos as a wait state, so the agent does not spin while work runs.

Example model workflow:

```text
bg_run(command="npm run build", label="build", timeout_ms=600000)
# ...do independent work...
bg_watch(check="test -f dist/index.js", label="build artifact", interval_s=15, max_hours=1)
```

## Ralph loop guard

`ralph-loop-guard` implements a stop-hook-style completion promise directly on
top of Pi's `agent_settled` event. Unlike `auto-continue`, it does not reason
about todos; it simply refuses to let the session settle until the promise text
appears in the final assistant message.

```text
/ralph-loop ALL_DONE 50 Finish the migration and make all tests pass
/ralph-stop
```

Syntax: `/ralph-loop <PROMISE> [MAX_ITERATIONS] [GOAL...]`. `MAX_ITERATIONS`
defaults to 100. On every settle where the promise is missing, the guard prints
an iteration notice, increments its counter, and sends a continuation message.
When the promise appears (or the cap is reached), the loop file is deleted.
The state file is `.pi-ralph-loop.json` in the session working directory, or
`$PI_RALPH_LOOP_FILE` if set.

## Configuration at a glance

Most users need none of these; the defaults are conservative.

```bash
# Turn auto-continue behavior
PI_AUTO_CONTINUE=auto                 # auto (default) | off
PI_AUTO_CONTINUE_MAX=40               # continuations per user request (1..200)
PI_AUTO_CONTINUE_MAX_MINUTES=240      # wall-clock cap (1..1440)
PI_AUTO_CONTINUE_CHECKPOINT_MAX=12    # progress-checkpoint continuations (1..200)
PI_AUTO_CONTINUE_JUDGE=1              # enable optional LLM stop/continue judge
PI_AUTO_CONTINUE_JUDGE_MAX=2          # max judge calls per user request (0..10)

# Background task state and notifications
PI_BG_TASKS_DIR=~/.pi/agent/state/bg-tasks
PI_BG_NOTIFY=1                        # 0 disables completion wake-ups
PI_BG_NOTIFY_HEADLESS=0               # 1 also notifies in headless pi -p runs

# Ralph loop state file
PI_RALPH_LOOP_FILE=/path/to/loop.json
```

Full reference: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Safety model

`pi-persistent-mode` extends how long an agent works; it never widens what the
agent is allowed to do.

- Continuation messages explicitly preserve payment, deletion, publishing,
  credential, cross-machine write, and human-decision gates.
- Authorization-sensitive requests (`authorization_ask`) stop after one bounded
  nudge, never auto-approve.
- User stop requests ("stop", "don't", persistent refusal) set a latch so the
  agent does not resurrect a cancelled task.
- Background task output is evidence, not truth: notifications instruct the
  model to read `bg_status` and verify before declaring success.
- The extensions read and write only their documented state directories and the
  command's own log files. Nothing is sent over the network by the extensions.

Review the source before installing any Pi package; extensions execute in your
Pi process.

## Development

```bash
git clone https://github.com/Jenpo/pi-persistent-mode
cd pi-persistent-mode
npm test
```

The test command runs 17 tests with Node's built-in test runner and type
stripping (Node 22+), using isolated temporary state directories. Coverage
includes:

- continuation decisions and safety gates (D4 authorization gate, blockers,
  decision requests, owner questions, stop latches);
- verification evidence and relevance checks;
- error retries, todo staleness, wave fuses, checkpoint budgets, compaction
  recovery, and session rotation handoffs;
- background task lifecycle, timeouts, cancellation, orphaning, and idempotent
  notifications;
- source-level wiring assertions that prevent decision inputs from being
  silently dropped.

## Documentation

- [Configuration reference](docs/CONFIGURATION.md) — commands, tools,
  environment variables, state files, and tuning guidance.
- [Architecture](docs/ARCHITECTURE.md) — events, decision flow, state machines,
  safety gates, and failure handling.
- [Community announcement drafts](docs/COMMUNITY-POST.md) — short posts for Pi
  Discord (`#share-your-extensions`) and GitHub releases.

## Compatibility

- Pi `>= 1.4` (tested on Pi 1.10.0). The extensions only use public extension
  APIs: `pi.on`, `pi.registerTool`, `pi.registerCommand`, `pi.sendMessage`, and
  session/model context.
- Node.js 22+ to run the test suite.
- Works on macOS and Linux (background task timeouts use `perl` when `timeout_ms`
  is specified; without a timeout, only `/bin/sh` is required).

## License

MIT © Jenpo. See [LICENSE](LICENSE).
