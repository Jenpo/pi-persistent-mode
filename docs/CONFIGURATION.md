# Configuration reference

This document covers every command, tool, environment variable, and state file
exposed by `pi-persistent-mode`. Defaults are chosen to be safe for ordinary
interactive Pi sessions; you only need to change anything for specialized
workloads.

## Commands

### `/autocontinue`

Registered by `extensions/auto-continue.ts`.

| Usage | Effect |
| --- | --- |
| `/autocontinue` or `/autocontinue status` | Show whether auto-continue is enabled, this turn's usage (`used/budget`), checkpoint budget, wall-clock limit, todo status, last settle decision, and any active stop latch. |
| `/autocontinue on` | Enable auto-continue for this session (overrides `PI_AUTO_CONTINUE=off` for the live process). |
| `/autocontinue off` | Disable auto-continue for this session. |
| `/autocontinue max N` | Set the per-user-request continuation budget to `N` (clamped to 1..200). |
| `/autocontinue reset` | Reset per-request counters (continuations used, nudged flags, progress streaks). |

### `/ralph-loop` and `/ralph-stop`

Registered by `extensions/ralph-loop-guard.ts`.

```text
/ralph-loop <PROMISE> [MAX_ITERATIONS] [GOAL...]
```

- `PROMISE` is the literal string that must appear in the assistant's final
  message for the loop to finish. Default if omitted: `ALL_DONE`.
- `MAX_ITERATIONS` is parsed only if the second token is numeric; default `100`.
- Everything after the promise and optional max is stored as the goal. If the
  second token is not numeric, the whole argument string becomes the goal.

Examples:

```text
/ralph-loop ALL_DONE Finish the migration and make all tests pass
/ralph-loop COMPLETE 25 Port the remaining modules
/ralph-stop
```

State file: `$PI_RALPH_LOOP_FILE` or `<session cwd>/.pi-ralph-loop.json`:

```json
{
  "promise": "ALL_DONE",
  "max_iterations": 100,
  "iteration": 0,
  "goal": "Finish the migration and make all tests pass"
}
```

`/ralph-stop` deletes the file. The loop also self-deletes it when the promise is
seen or `iteration >= max_iterations`.

## Tools

### `bg_run`

Start a long-running shell command in the background.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `command` | string | yes | Command executed via `/bin/sh -c` in a dedicated process group. |
| `label` | string | no | Human-readable label used in status and notifications. |
| `cwd` | string | no | Working directory; defaults to the current session directory. |
| `timeout_ms` | number | no | Timeout in milliseconds; on expiry the process group is killed and the task becomes `timed_out` with exit code `124`. |

Returns JSON with `task_id`, `status`, `pid`, `timeout_ms`, `log_dir`, and a
short note. The spawned wrapper writes stdout, stderr, and the exit code to disk,
so state survives Pi restarts.

### `bg_status`

Inspect background tasks.

| Parameter | Type | Description |
| --- | --- | --- |
| `id` | string | Task id to inspect. Omit to list the most recent 20 tasks for this session. |
| `include_output` | boolean | For a single task, include bounded stdout/stderr tails. |
| `tail_chars` | number | Tail length per stream for a single task (clamped 200..20000, default 3000). |

Reconciles `running` tasks against the exit-code file and process liveness
before reporting. Terminal states: `completed`, `failed`, `timed_out`,
`cancelled`, `orphaned`.

### `bg_kill`

Cancel a running task.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | yes | Task id. Sends SIGTERM to the process group, then SIGKILL after 800 ms; marks the task `cancelled`. |

### `bg_watch`

Run a condition check in the background; wake this session when it succeeds or
times out.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `check` | string | yes | Shell command; exit code `0` means the condition is satisfied. |
| `label` | string | no | Human-readable label. |
| `interval_s` | number | no | Re-check interval in seconds (minimum 10, default 120). |
| `max_hours` | number | no | Maximum wait in hours (default 6, maximum 24). On expiry the task ends `timed_out` / rc=124. |

The watch is implemented as a regular background task whose command loops until
the condition holds or the deadline expires, so its state and notification
behavior are the same as `bg_run`.

## Environment variables

### Auto-continue

| Variable | Default | Range / values | Purpose |
| --- | --- | --- | --- |
| `PI_AUTO_CONTINUE` | `auto` | `auto` or `off` | Starting enabled state. `off` disables the extension unless re-enabled with `/autocontinue on`. |
| `PI_AUTO_CONTINUE_MAX` | `40` | 1..200 | Continuations per user request. |
| `PI_AUTO_CONTINUE_MAX_MINUTES` | `240` | 1..1440 | Wall-clock cap for automatic continuation in a turn. |
| `PI_AUTO_CONTINUE_CHECKPOINT_MAX` | `12` | 1..200 | Maximum plain progress-checkpoint continuations. |
| `PI_AUTO_CONTINUE_STATE_DIR` | `~/.pi/agent/state/auto-continue` | directory | Where the stop-latch state file is stored. |
| `PI_AUTO_CONTINUE_JUDGE` | unset (off) | `1` / `0` | Enable the optional LLM stop/continue judge. When unset, the judge is enabled if `~/.pi/agent/state/auto-continue-judge` contains `on`. |
| `PI_AUTO_CONTINUE_JUDGE_MAX` | `2` | 0..10 | Maximum judge calls per user request. |
| `PI_AUTO_CONTINUE_JUDGE_TIMEOUT_MS` | `120000` | 1000..300000 | Judge request timeout. |
| `PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN` | `1` | `0` disables | Treat certain long-running user requests as implicit long-run goals. |
| `PI_DONE_LONG_RUN_MAX` | `1` | integer | Extra "re-check the original goal" continuations after a long-run `DONE`. |
| `PI_TODO_NUDGE_DISPLAY` | unset | `1` shows | Todo reminders are injected for the model only by default (`display: false`); set to `1` to also show them in the transcript. |
| `PI_POST_COMPACT_WAIT_MS` | `20000` | milliseconds | Wait after compaction for the session to settle before post-compaction continuation checks. |
| `PI_POST_COMPACT_STEP_MS` | `1000` | milliseconds | Poll step while waiting after compaction. |
| `PI_LANE_WAIT_MAX_MS` | `600000` | milliseconds | Maximum wait for a provider endpoint to recover after transport errors before giving up on retry. |
| `PI_LANE_WAIT_STEP_MS` | `15000` | milliseconds | Poll step for provider recovery checks. |

Notes:

- `PI_AUTO_CONTINUE=off` set in the parent shell can be overridden for a running
  session by `/autocontinue on`. The helper file
  `~/.pi/agent/state/auto-continue-env-override` containing `auto` is also read
  as an override for long-lived sessions; explicit `/autocontinue off` still
  wins.
- The LLM judge only runs on eligible stop reasons and only if Pi exposes
  `ctx.modelRegistry` and `ctx.model`. Its output is a single JSON verdict; it can
  turn an eligible stop into one bounded continue, never bypass hard gates.

### Background tasks

| Variable | Default | Values | Purpose |
| --- | --- | --- | --- |
| `PI_BG_TASKS_DIR` | `~/.pi/agent/state/bg-tasks` | directory | Root for per-task state, logs, and exit-code files. |
| `PI_BG_NOTIFY` | `1` | `0` disables | Publish completion notifications. |
| `PI_BG_NOTIFY_HEADLESS` | unset | `1` enables | In headless `pi -p` runs, events cannot wake a closed UI, so notifications are skipped by default unless this is set. |

Internal variables (`PI_BG_COMMAND`, `PI_BG_CWD`, `PI_BG_EXIT_FILE`,
`PI_BG_STDOUT`, `PI_BG_STDERR`, `PI_BG_NOTIFY`) are set by the wrapper script for
the child process; do not set them yourself.

### Ralph loop

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_RALPH_LOOP_FILE` | `<cwd>/.pi-ralph-loop.json` | Override the loop activation file path. |

## State layout

```text
~/.pi/agent/state/
├── auto-continue/
│   └── agent-stop-latch.json        # stop/ban latch (24h TTL; auto-continue only)
├── auto-continue-judge             # optional file: content "on" enables judge
├── auto-continue-env-override      # optional file: content "auto" overrides PI_AUTO_CONTINUE=off
├── session-rotation.json           # per-session compaction/age tracking for rotation
└── bg-tasks/
    └── <task-id>/
        ├── task.json               # status, pid, times, paths, notified flag, event_id
        ├── stdout.log
        ├── stderr.log
        └── exit_code               # written by the wrapper when the command exits

~/.pi/agent/handoff/                  # handoff markdown written by session rotation
<cwd>/.pi-ralph-loop.json             # active Ralph loop, deleted on completion/stop
```

The `auto-continue` session-rotation feature stops continuing a session that has
been compacted at least 3 times or is at least 8 hours old, but only after
atomically writing a handoff document to `~/.pi/agent/handoff/`. If the handoff
cannot be written, the extension keeps the session going rather than losing work.

## Tuning guidance

- **More persistent long tasks**: raise `PI_AUTO_CONTINUE_MAX` and
  `PI_AUTO_CONTINUE_MAX_MINUTES`. Keep the zero-progress fuses in place; they are
  what prevent runaway loops.
- **Cheaper sessions**: lower `PI_AUTO_CONTINUE_CHECKPOINT_MAX` (for example 6)
  and keep the LLM judge off.
- **Long builds/renders/downloads**: prefer `bg_run` + `bg_watch` over raising
  continuation budgets. The wait is event-driven and uses no model turns until
  the task finishes.
- **Unattended runs**: leave `PI_BG_NOTIFY_HEADLESS` unset unless your headless
  runner has a separate re-entry mechanism for the notification.
