# Architecture

`pi-persistent-mode` is three independent Pi extensions that cooperate through
Pi's public extension events and shared filesystem state. Nothing monkey-patches
Pi, no global process state is required, and no extension makes outbound network
requests on its own (the optional LLM judge uses Pi's configured model registry).

```text
        user turn
           │
           ▼
┌──────────────────────┐       ┌──────────────────────┐
│   auto-continue      │◀──────│  background-tasks    │
│  decisions + nudges  │ reads │ bg_run / bg_status / │
│                      │running│ bg_kill / bg_watch   │
└──────────┬───────────┘ count └──────────┬───────────┘
           │ agent_before_settle /       │ fs state + timer
           │ turn_end / agent_settled    │ followUp wake-up
           ▼                             ▼
        Pi runtime  ───────────────►  session continues
           ▲
           │ agent_settled
┌──────────┴───────────┐
│  ralph-loop-guard    │
│ promise stop-hook    │
└──────────────────────┘
```

## 1. auto-continue

### Purpose

When a model finishes a phase with an ordinary text summary (no tool call), Pi
settles the run. `auto-continue` observes the run lifecycle, reconstructs what
happened from the session branch, and decides whether to inject a continuation.

### Hooks used

| Event | Role |
| --- | --- |
| `session_start` | Restore stop latch, replay session history into tracking structures (todo state, edit/verification evidence, pending subagents), report status. |
| `before_agent_start` | Capture the user's goal text for the turn, detect long-run intent, stop/ban requests, authorization asks, and update the stop latch. |
| `message_end` | Track assistant text, tool calls, todo updates, and pending subagent state. |
| `tool_execution_start` / `tool_execution_end` | Track active tool calls, bash edits, verification results, and expose status line updates. |
| `turn_end` | In-turn todo hygiene: if pending todos remain and the todo page has not been touched for `TODO_TAIL_TOOLS` tool calls in the same semantic state, inject a short reminder once per turn. |
| `agent_before_settle` | Primary decision point. Reads the final assistant message and session branch, builds a decision input, calls `decideContinuation`, and either returns `{ continue: true }` with an appended custom message or lets the run settle. |
| `agent_settled` | Recovery for runs that settle through paths that bypassed `agent_before_settle` (for example an aborted run caught by the safety net). Replays branch state first to avoid double-continuing. |
| `session_compact` | Post-compaction recovery: after compaction, checks whether the run should resume and schedules a bounded re-evaluation. |

### Decision inputs

`decideContinuation(input)` is a pure function exported for tests. Inputs
include:

- `enabled`, `outcome`, continuation budget, elapsed time, wall-clock limit;
- pending todo count, todo staleness/fingerprint signals, in-turn tool counts;
- `lastText` (the final assistant message) and derived signals such as:
  - `DONE` claims, `BLOCKED` / `NEED_DECISION` protocol lines;
  - owner questions (a hand-off back to the user for something the agent could
    decide), authorization-sensitive asks;
  - "next step" promises in a message that also claims completion;
  - running-process hints in a `DONE` message with no registered background task;
  - skipped research (the user asked for research and no research tool ran);
  - completion claims when edited files lack a successful verification command;
- background task count (`bgRunning`) supplied by `background-tasks.ts`;
- stop latch state, pacing stop, browser-scoped latches, and error retry counts.

### Decision flow

The flow is fail-closed and prioritized:

1. **Hard gates first.** Disabled, non-normal outcome, aborted, stop latch,
   pacing stop, authorization ask, budget, wall clock. These cannot be overridden
   by lower-priority "continue" signals.
2. **Error recovery.** Only `outcome === "error"` is retried, up to
   `ERROR_RETRY_MAX` (3) times. Transport failures can wait for the provider
   endpoint to recover first (bounded by `PI_LANE_WAIT_MAX_MS`).
3. **Owner/authorization asks.** A real authorization request gets at most one
   nudge, then stops. A non-authorization owner question gets one correction
   attempt and then stops, so technical decisions are not bounced back to the
   user.
4. **Todo hygiene.** If the agent claims pending todos but never created a todo
   board, or has not moved the board across many tools, it gets one deterministic
   reminder per condition, then stops.
5. **Background waits.** If a background task is still running and no todo
   remains, the session settles normally (`bg_wait`). The background completion
   event will wake it up.
6. **Verification evidence.** Edits (`edit`, `write`, `multiedit`, `notebookedit`,
   or editing shell commands such as `sed -i`, `patch`, redirection, `mv`) bump
   an edit version and mark the session dirty. A successful verification command
   only counts for the current edit version and must be relevant: strong
   verification commands (tests, type checks, syntax checks) always count, while
   generic commands (`grep`, `curl`, etc.) must mention a changed file. Unrelated
   success commands do not satisfy verification.
7. **DONE handling.**
   - `DONE` with edits but no verification → one `verify_first` continuation;
     if still unverified, stop with `done_unverified`.
   - `DONE` with remaining pending todos → one alignment nudge, then stop
     `done_with_pending_todos`.
   - `DONE` containing a next-step promise, running-process claims without a
     background task, or skipped requested research → one corrective nudge each.
   - In an explicit long-run request, a `DONE` gets one `done_long_run` re-check
     (bounded by `PI_DONE_LONG_RUN_MAX`) before settling.
8. **Progress-driven continuation.** Pending todos, long-run mode with tools
   executed, or a real checkpoint (successful tools executed in this segment, no
   stale todo, below checkpoint budget, no repeated zero-wave streak) continue.
9. **Fuses.** Consecutive continuations with no todo movement, repeated identical
   reasons, or no-progress streaks trigger `wave_none_fuse`, `same_reason_loop`,
   or `no_progress` stops.

Each reason code is recorded in a structured receipt (via `pi.appendEntry`) so
sessions can be audited later.

### Safety gates

- **Authorization-sensitive actions**: payment, spending, deletion, publishing,
  credentials, cross-machine writes, browser/UI destructive actions, and similar
  decisions are matched by `detectAuthorizationAsk`. They are never auto-approved
  or bypassed by a continuation.
- **Stop/ban latches**: explicit stop or prohibition requests set a persistent
  latch (24-hour TTL). A later unambiguous "continue" or `/autocontinue on`
  releases it.
- **Interrupted runs**: `outcome=aborted` is not resurrected by the normal
  settle path; the recovery path only handles bounded cases and re-checks the
  stop state and budget first.
- **Pseudo tool calls**: text that looks like a tool-call markup is stopped with
  `pseudo_toolcall_guard` rather than treated as progress.
- **Optional judge**: when enabled, only eligible stop reasons
  (`done`, `blocker`, `done_long_run_settled`, `same_reason_loop`,
  `done_with_pending_todos`) are reviewed; never authorization asks. The judge
  returns JSON `{verdict: "stop" | "continue", next?, why?}` with a 200-token cap
  and timeout. Failure or malformed output falls back to the deterministic stop.

### Session rotation

When the session has been compacted at least 3 times or is at least 8 hours old,
and a continuation would otherwise happen, `auto-continue` writes a handoff
Markdown file (`goal`, pending items, last message, verification status) to
`~/.pi/agent/handoff/` atomically. Only if the write succeeds does it stop with
`rotate_session`; otherwise it keeps working to avoid losing context.

## 2. background-tasks

### State machine

```text
            spawn
              │
              ▼
           running ── exit code 0 ──────────► completed
              │── non-zero exit ────────────► failed
              │── timeout (rc 124) ─────────► timed_out
              │── bg_kill / kill signal ────► cancelled
              └── pid gone, no exit code ──► orphaned
```

Terminal states never transition again. `reconcile()` runs on `bg_status`, on a
1.2-second sweep timer, and after session start. It reads `exit_code` first; if
absent and the process is dead, it marks `orphaned`.

### Durability and notifications

- Task metadata is written atomically (`task.json.tmp-<pid>` + rename).
- The wrapper shell script records stdout/stderr to append-only log files and
  writes the exit code into `exit_code`.
- `notified` is stored in `task.json`. A terminal task gets one notification with
  `event_id = <id>:<status>`. If `pi.sendMessage` throws, `notified` is reset so
  the next sweep retries.
- Notifications use `followUp` + `triggerTurn`, waking the model with a message
  that instructs it to call `bg_status` and verify real output before claiming
  completion.
- In headless runs (`!ctx.hasUI`), notifications are suppressed unless
  `PI_BG_NOTIFY_HEADLESS=1` to avoid marking a notification as delivered where
  no turn can run.
- Process groups make `bg_kill` and timeout cleanup effective for command trees
  (children of `/bin/sh -c`).

### Timeouts

When `timeout_ms` is provided, the wrapper uses a small `perl` alarm-based
timeout (portable across macOS and Linux where GNU `timeout` may be absent). On
expiry it terminates the command group and records exit code 124, mapping to
`timed_out`. An additional in-process timer reconciles slightly after the
deadline.

## 3. ralph-loop-guard

- Activation writes `.pi-ralph-loop.json` (or `$PI_RALPH_LOOP_FILE`) with
  `promise`, `max_iterations`, `iteration`, and optional `goal`.
- On `agent_settled`, it scans the last assistant text in the branch:
  - if `promise` is present: notify completion, delete the loop file;
  - if `iteration >= max_iterations`: notify cap reached, delete the loop file;
  - otherwise: increment `iteration`, persist, and send a continuation message
    that states the iteration count, the missing promise, and the goal.
- The guard is intentionally orthogonal to `auto-continue`: it does not evaluate
  todos or blockers. Do not arm both for the same run unless you want the
  promise contract to override normal settle decisions.

## Test strategy

The suite (`tests/`) is built around exported pure functions plus targeted
end-to-end harnesses for extension wiring:

- `auto-continue.test.ts` — decision matrix, gates, todo semantics, verification
  relevance, error retries, compaction recovery, research detection, and source
  wiring checks for `bgRunning`.
- `auto-continue-nudge-cap.test.ts` — in-turn reminder cap.
- `auto-continue.pending-prune.test.ts` — pending subagent TTL pruning.
- `auto-continue.post-compaction.test.ts` — post-compaction resume cases.
- `background-tasks.test.ts` — background task lifecycle, timeouts, cancellation,
  orphan reconciliation, and idempotent notifications.

Tests set `PI_AUTO_CONTINUE_STATE_DIR` and `PI_BG_TASKS_DIR` to temporary
directories and never read or modify the user's live Pi state.
