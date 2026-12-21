# pi-persistent-mode

Persistent mode for [Pi](https://pi.dev): keep long-running tasks moving without
babysitting the loop.

The package bundles three Pi extensions that work together:

| Extension | What it does |
| --- | --- |
| `auto-continue.ts` | Intercepts `agent_before_settle` / `turn_end` and sends a bounded continuation when there is still work you asked for: pending todos, unfinished long-run goals, unverified "DONE" claims, skipped research, or an unnecessary hand-off back to the user. Stops on real blockers and gates. |
| `background-tasks.ts` | Native background tool trio: `bg_run`, `bg_status`, `bg_kill`, plus `bg_watch` to wake the session when a long command or readiness condition finishes. |
| `ralph-loop-guard.ts` | Ralph-style promise loop: `/ralph-loop` arms a completion promise; the guard refuses to let the run settle until the promise appears or the iteration budget runs out. `/ralph-stop` disarms it. |

## Install

From GitHub (no npm auth needed):

```bash
pi install git:github.com/Jenpo/pi-persistent-mode
```

From npm (once published):

```bash
pi install npm:pi-persistent-mode
```

Try it without touching your settings:

```bash
pi -e git:github.com/Jenpo/pi-persistent-mode
```

On npm, this package carries the `pi-package` keyword so it can be discovered in
the [Pi package gallery](https://pi.dev/packages).

## Auto-continue

When a model ends a turn with a status summary and no tool call, Pi normally
returns control to the editor. `auto-continue` decides whether the run should
continue based on deterministic rules:

- **Continue** when there are pending todos, the user explicitly asked for a
  long run, the last message says work is still coming, an error is transient
  (bounded retries), or a completion claim is missing verification.
- **Stop** when the turn is disabled or non-normal, budget/wall-clock is
  exhausted, the user interrupted, or the task is genuinely `DONE`.
- **Respect gates**: `BLOCKED`, `NEED_DECISION`, `REVIEW_REQUIRED`, and
  authorization-sensitive actions (payment, deletion, publishing, credentials,
  cross-machine writes, legal/medical decisions) are never bypassed by a
  continuation. Safety boundaries stay explicit in every injected nudge.
- An optional LLM judge can double-check stop decisions against the user's
  goal before the run settles.

Useful controls:

- `/autocontinue off` and `/autocontinue on` toggle it at runtime.
- `PI_AUTO_CONTINUE=off` disables it via environment.
- `PI_AUTO_CONTINUE_MAX`, `PI_AUTO_CONTINUE_MAX_MINUTES`,
  `PI_AUTO_CONTINUE_STATE_DIR`, and `PI_AUTO_CONTINUE_CHECKPOINT_MAX` tune
  budgets and state.

## Background tasks

Tools exposed to the model:

- `bg_run` — start a long shell command and return its task id immediately.
  Output goes to log files; completion notifies the session.
- `bg_status` — inspect tasks and recent output for this session.
- `bg_kill` — terminate a running task group.
- `bg_watch` — register a condition command (exit 0 = satisfied), re-checked on
  an interval, waking the session when it succeeds or times out.

State defaults to `~/.pi/agent/state/bg-tasks`; override with
`PI_BG_TASKS_DIR`.

## Ralph loop guard

```text
/ralph-loop <promise> <goal...>
```

Arms a loop file (`.pi-ralph-loop.json` in the workspace or
`$PI_RALPH_LOOP_FILE`) with the completion promise, `max_iterations`, and
`goal`. While armed, the extension listens on `agent_settled` and, if the
promise is not present in the final text, follows up to keep the agent going.
Remove the promise condition by writing it in the final answer or running
`/ralph-stop`.

## Development

Requires Node >= 22 (the tests use `node --experimental-strip-types`).

```bash
npm test
```

The suite covers continuation decisions (todo staleness, verification gates,
D4 gates, error retries, checkpoint budgets, compaction recovery), background
task lifecycle/timeouts/idempotent notifications, and end-to-end extension
wiring. Tests run fully isolated: state dirs are temp directories and no Pi
installation is required.

## Safety notes

- Extensions run inside your Pi process and can execute shell commands for
  background tasks. Review the code before installing.
- Continuations never grant new permissions; they only ask the model to keep
  working within the original request and stop at explicit decision gates.
- No telemetry, no network calls from the extensions themselves.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT
