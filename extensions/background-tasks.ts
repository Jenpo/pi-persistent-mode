/**
 * background-tasks — Pi 版「后台任务 + 完成事件通知」最小闭环（2026-12-19，MVP-2）
 *
 * 来源：四方会审（RV-20261219-pi-control-diff，单席 GPT ACCEPT_WITH_CONDITIONS）P0-1：
 *   Air M5 Claude 的跟进靠 82 次 Bash run_in_background + 10 次 Monitor → 98 条 task-notification
 *   自动唤醒；Pi core bash 没有 run_in_background，ctx_execute background 7d 使用 0 次。
 * 本扩展只做最小生命周期：registry / runner / monitor / notification / result retrieval / orphan 标记。
 *
 * 设计：
 * - 任务状态落盘 <stateDir>/<id>/task.json（默认 ~/.pi/agent/state/bg-tasks；PI_BG_TASKS_DIR 可覆盖）。
 * - 子进程 detached 跑 /bin/sh 包装脚本；包装脚本把真实退出码写进 exit 文件（父进程/Pi 重启后仍可回收）。
 * - 状态机只允许：running → completed | failed | timed_out | cancelled | orphaned。
 * - 通知幂等：task.notified=true 才发；发的是 event_id = <id>:<status>，同一任务同一终态只通知一次。
 * - orphaned（进程没了又没有退出码）绝不报 completed/DONE；模型必须用 bg_status 看到真实状态。
 * - 通知走 pi.sendMessage({deliverAs:"followUp", triggerTurn:true})，等价 Claude task-notification。
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type BgStatus = "running" | "completed" | "failed" | "timed_out" | "cancelled" | "orphaned";

export interface BgTask {
  id: string;
  label: string;
  command: string;
  session_id: string;
  /** 2026-12-24：会话文件路径（adoptTasks 轮转搬运用）。 */
  session_file?: string;
  owner_pid?: number;
  cwd: string;
  pid: number;
  status: BgStatus;
  exit_code: number | null;
  started_at: number;
  finished_at: number | null;
  timeout_ms: number | null;
  stdout_path: string;
  stderr_path: string;
  exit_path: string;
  notified: boolean;
  event_id: string | null;
  reason?: string;
}

const TERMINAL = new Set<BgStatus>(["completed", "failed", "timed_out", "cancelled", "orphaned"]);

/** 2026-12-19（Air decision 复审）：超时包装——命令跑在独立进程组，超时 TERM→KILL 整组，退出码 124。 */
export const TIMEOUT_PL =
  'my $t=shift; my $p=fork; if(!$p){setpgrp(0,0); exec @ARGV or exit 127} $SIG{ALRM}=sub{kill "TERM",-$p; sleep 2; kill "KILL",-$p; exit 124}; alarm $t; waitpid($p,0); my $s=$?; exit(($s & 127) ? 128+($s & 127) : $s >> 8)';

export function isTerminal(s: BgStatus): boolean {
  return TERMINAL.has(s);
}

export function stateDir(): string {
  return process.env.PI_BG_TASKS_DIR || path.join(os.homedir(), ".pi", "agent", "state", "bg-tasks");
}

function taskDir(id: string): string {
  return path.join(stateDir(), id);
}

function taskFile(id: string): string {
  return path.join(taskDir(id), "task.json");
}

export function tailFile(p: string, maxChars = 4000): string {
  try {
    const size = fs.statSync(p).size;
    const start = Math.max(0, size - maxChars);
    const fd = fs.openSync(p, "r");
    try {
      const buf = Buffer.alloc(Math.min(maxChars, Math.max(0, size - start)));
      fs.readSync(fd, buf, 0, buf.length, start);
      const s = buf.toString("utf8");
      return start > 0 ? `…(${start}B 省略)…\n${s}` : s;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** 2026-12-19（Air decision）：取 stdout 最后一行非空内容，给状态栏用。 */
export function lastLine(text: string): string {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

/** 2026-12-19（Air decision）：CLI 状态栏文案——`后台 N 跑 · ok/total 完成 · <label> <分钟>m · <最后一行输出>`。 */
export function statusLine(tasks: BgTask[]): string | undefined {
  const running = tasks.filter((t) => t.status === "running");
  const recentDone = tasks.filter(
    (t) => TERMINAL.has(t.status) && t.finished_at && Date.now() - t.finished_at < 10 * 60_000,
  );
  if (!running.length && !recentDone.length) return undefined;
  const parts = [`后台 ${running.length} 跑`];
  if (recentDone.length) {
    const ok = recentDone.filter((t) => t.status === "completed").length;
    parts.push(`${ok}/${recentDone.length} 完成`);
  }
  const cur = running[running.length - 1];
  if (cur) {
    const mins = Math.round((Date.now() - cur.started_at) / 60_000);
    const ll = lastLine(tailFile(cur.stdout_path, 400)).slice(0, 70);
    parts.push(`${cur.label || cur.command.slice(0, 30)} ${mins}m${ll ? " · " + ll : ""}`);
  }
  return parts.join(" · ");
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

function writeTask(t: BgTask): void {
  try {
    const f = taskFile(t.id);
    const tmp = `${f}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(t, null, 1));
    fs.renameSync(tmp, f);
  } catch {
    /* state dir may be removed (cleanup/tests); never crash the host session */
  }
}

export function readTask(id: string): BgTask | null {
  try {
    const t = JSON.parse(fs.readFileSync(taskFile(id), "utf8")) as BgTask;
    return t && typeof t.id === "string" ? t : null;
  } catch {
    return null;
  }
}

export function listTasks(sessionId?: string): BgTask[] {
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(stateDir()).filter((n) => {
      try {
        return fs.statSync(path.join(stateDir(), n)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
  const out: BgTask[] = [];
  for (const id of ids) {
    const t = readTask(id);
    if (!t) continue;
    if (sessionId && t.session_id && t.session_id !== sessionId) continue;
    out.push(t);
  }
  return out.sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0));
}

/**
 * 2026-12-24：会话轮转（/pi-rotate → newSession）后，旧会话登记的后台任务跟着搬到新会话。
 * 只搬「未通知」的任务；已通知的终态任务留原处。返回搬动条数。
 */
export function adoptTasks(fromFile: string, toSid: string, toFile: string): number {
  if (!fromFile || !toSid || fromFile === toFile) return 0;
  let n = 0;
  for (const t of listTasks()) {
    if (t.session_file !== fromFile || t.notified) continue;
    const cur = readTask(t.id) ?? t;
    cur.session_id = toSid;
    cur.session_file = toFile;
    cur.owner_pid = process.pid;
    writeTask(cur);
    n += 1;
  }
  return n;
}

/** 2026-12-19（Air delta C1）：auto-continue 用——本会话还有在跑的后台任务吗（有就说明「等」挂在事件上，不该再逼续跑）。 */
export function runningForSession(sessionId: string): BgTask[] {
  if (!sessionId) return [];
  return listTasks(sessionId).filter((t) => t.status === "running" && pidAlive(t.pid));
}

/** 只允许合法状态迁移：running → terminal；terminal 不再变。 */
export function transition(t: BgTask, next: BgStatus, exitCode: number | null, reason?: string): BgTask {
  if (isTerminal(t.status)) return t;
  if (!isTerminal(next)) throw new Error(`illegal transition running -> ${next}`);
  t.status = next;
  t.exit_code = exitCode;
  t.finished_at = Date.now();
  t.reason = reason;
  t.event_id = `${t.id}:${next}`;
  return t;
}

/**
 * 对账（monitor / orphan reaper）：running 任务如果能读到包装脚本写的退出码，就按退出码收口；
 * 读不到但进程已死 → orphaned（不冒充 completed）；超时由调用方 timer 处理。
 */
export function reconcile(t: BgTask): BgTask {
  if (t.status !== "running") return t;
  let exitText = "";
  try {
    exitText = fs.readFileSync(t.exit_path, "utf8").trim();
  } catch {
    exitText = "";
  }
  if (exitText !== "" && /^-?\d+$/.test(exitText)) {
    const rc = Number(exitText);
    // 2026-12-19（Air decision）：超时 rc=124 → timed_out（与 GNU timeout 一致），其它非 0 → failed。
    transition(t, rc === 0 ? "completed" : rc === 124 ? "timed_out" : "failed", rc);
    writeTask(t);
    return t;
  }
  if (t.pid > 0 && !pidAlive(t.pid)) {
    // 再读一次退出码：避免进程在检查间隙刚写完 exit 文件。
    try {
      exitText = fs.readFileSync(t.exit_path, "utf8").trim();
    } catch {
      exitText = "";
    }
    if (exitText !== "" && /^-?\d+$/.test(exitText)) {
      const rc = Number(exitText);
      transition(t, rc === 0 ? "completed" : rc === 124 ? "timed_out" : "failed", rc);
    } else {
      transition(t, "orphaned", null, "process_gone_without_exit_code");
    }
    writeTask(t);
  }
  return t;
}

function newId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `bg-${Date.now().toString(36)}-${rand}`;
}

const TIMERS = new Map<string, ReturnType<typeof setTimeout>>();

function killGroup(t: BgTask, next: BgStatus, reason: string): BgTask {
  if (isTerminal(t.status)) return t;
  try {
    process.kill(-t.pid, "SIGTERM");
  } catch {
    try {
      process.kill(t.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  const hard = setTimeout(() => {
    try {
      process.kill(-t.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }, 800);
  hard.unref?.();
  const cur = readTask(t.id) ?? t;
  if (!isTerminal(cur.status)) {
    transition(cur, next, null, reason);
    try {
      writeTask(cur);
    } catch {
      /* state dir gone */
    }
  }
  return cur;
}

/** 2026-12-19（Air delta B）：bg_watch —— 把「等条件」变成一个会自己结束的后台命令（rc=0 满足，超时 rc=124）。 */
export function watchCommand(check: string, intervalS: number, maxHours: number): string {
  const iv = Math.max(10, Math.floor(intervalS));
  const deadline = Math.max(60, Math.floor(maxHours * 3600));
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return [
    `t0=$(date +%s); n=0`,
    `while :; do n=$((n+1))`,
    `  if out=$(perl -e 'alarm shift; exec @ARGV' 60 /bin/bash -c ${q(check)} 2>&1); then echo "[watch] 条件满足（第 $n 次检查）"; echo "$out" | tail -5; exit 0; fi`,
    `  echo "[watch] $(date +%H:%M) 第 $n 次未满足: $(echo "$out" | tail -1 | cut -c1-160)"`,
    `  [ $(( $(date +%s) - t0 )) -ge ${deadline} ] && { echo "[watch] 超过 ${maxHours}h 仍未满足"; exit 124; }`,
    `  sleep ${iv}`,
    `done`,
  ].join("\n");
}

export function spawnTask(opts: {
  command: string;
  label?: string;
  cwd?: string;
  timeout_ms?: number;
  session_id?: string;
  session_file?: string;
}): BgTask {
  const id = newId();
  const dir = taskDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const stdout_path = path.join(dir, "stdout.log");
  const stderr_path = path.join(dir, "stderr.log");
  const exit_path = path.join(dir, "exit_code");
  const script_path = path.join(dir, "run.sh");
  const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const timeoutMs = opts.timeout_ms && opts.timeout_ms > 0 ? opts.timeout_ms : 0;
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  // 2026-12-19（Air decision 复审）：命令跑在自己的进程组里，超时 TERM→KILL 整组，退出码 124
  // （macOS 没有 GNU timeout；旧写法超时后 exit_code 为 null，子进程成孤儿继续跑）。
  const runLine = timeoutMs
    ? `perl -e ${shq(TIMEOUT_PL)} ${secs} /bin/sh -c "$PI_BG_COMMAND" >> "$PI_BG_STDOUT" 2>> "$PI_BG_STDERR"`
    : `/bin/sh -c "$PI_BG_COMMAND" >> "$PI_BG_STDOUT" 2>> "$PI_BG_STDERR"`;
  fs.writeFileSync(
    script_path,
    `#!/bin/sh\ncd "$PI_BG_CWD" 2>/dev/null || cd "$HOME"\n${runLine}\nrc=$?\nprintf '%s\\n' "$rc" > "$PI_BG_EXIT_FILE"\nexit $rc\n`,
    { mode: 0o700 },
  );
  const outFd = fs.openSync(stdout_path, "a");
  const errFd = fs.openSync(stderr_path, "a");
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn("/bin/sh", [script_path], {
      cwd: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd(),
      detached: true,
      stdio: ["ignore", outFd, errFd],
      env: {
        ...process.env,
        PI_BG_COMMAND: opts.command,
        PI_BG_EXIT_FILE: exit_path,
        PI_BG_STDOUT: stdout_path,
        PI_BG_STDERR: stderr_path,
        PI_BG_CWD: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd(),
      },
    });
  } finally {
    try {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
    } catch {
      /* noop */
    }
  }
  const t: BgTask = {
    id,
    label: String(opts.label ?? "").slice(0, 120),
    command: opts.command,
    session_id: String(opts.session_id ?? ""),
    session_file: String(opts.session_file ?? ""),
    owner_pid: process.pid,
    cwd: opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd(),
    pid: Number(child.pid ?? 0),
    status: "running",
    exit_code: null,
    started_at: Date.now(),
    finished_at: null,
    timeout_ms: opts.timeout_ms && opts.timeout_ms > 0 ? opts.timeout_ms : null,
    stdout_path,
    stderr_path,
    exit_path,
    notified: false,
    event_id: null,
  };
  writeTask(t);
  child.on("exit", (code) => {
    const cur = readTask(id) ?? t;
    if (isTerminal(cur.status)) return;
    reconcile(cur);
    const timer = TIMERS.get(id);
    if (timer) {
      clearTimeout(timer);
      TIMERS.delete(id);
    }
    void code;
  });
  child.on("error", (err: any) => {
    const cur = readTask(id) ?? t;
    if (isTerminal(cur.status)) return;
    transition(cur, "failed", null, `spawn_error:${String(err?.message ?? err).slice(0, 120)}`);
    writeTask(cur);
  });
  if (t.timeout_ms) {
    // 2026-12-19（Air decision）：超时由 run.sh 里的 perl alarm 负责（整组 TERM→KILL，rc=124 写 exit 文件）。
    // JS 定时器只做兑底，须晚于 perl 的 2s TERM→KILL 窗口，否则会先杀掉外层 perl 导致 rc 写不出去。
    const timer = setTimeout(() => {
      const cur = readTask(id) ?? t;
      if (cur.status === "running") killGroup(cur, "timed_out", `timeout_${t.timeout_ms}ms`);
      TIMERS.delete(id);
    }, t.timeout_ms + 3000);
    timer.unref?.();
    TIMERS.set(id, timer);
  }
  return t;
}

export function taskSummary(t: BgTask, includeOutput = false, tailChars = 3000): Record<string, unknown> {
  const s: Record<string, unknown> = {
    id: t.id,
    label: t.label,
    status: t.status,
    exit_code: t.exit_code,
    pid: t.pid,
    started_at: new Date(t.started_at).toISOString(),
    finished_at: t.finished_at ? new Date(t.finished_at).toISOString() : null,
    timeout_ms: t.timeout_ms,
    reason: t.reason,
    event_id: t.event_id,
    command: t.command.slice(0, 300),
  };
  if (includeOutput || isTerminal(t.status)) {
    s.stdout_tail = tailFile(t.stdout_path, tailChars);
    s.stderr_tail = tailFile(t.stderr_path, tailChars);
  }
  return s;
}

function sessionFileOf(ctx: any): string {
  try {
    const f = ctx?.sessionManager?.getSessionFile?.();
    if (f) return String(f);
  } catch {
    /* noop */
  }
  return "";
}

function sessionIdOf(ctx: any): string {
  try {
    const s = ctx?.sessionManager?.getSessionId?.();
    if (s) return String(s);
  } catch {
    /* noop */
  }
  return String(ctx?.sessionId ?? "");
}

export default function backgroundTasks(pi: ExtensionAPI): void {
  const tasksByName = [
    {
      name: "bg_run",
      label: "Run background command",
      description:
        "Start a long-running shell command in the background and return immediately with task id/pid. Process output goes to log files; a completion notification will wake this session. Use for waits/renders/training/polls instead of a foreground sleep or long command (>60s). Always check with bg_status before declaring DONE.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run in background (via /bin/sh -c)." },
          label: { type: "string", description: "Short human-readable label." },
          cwd: { type: "string", description: "Working directory (defaults to session cwd)." },
          timeout_ms: { type: "number", description: "Optional timeout in ms; task becomes timed_out and process group is killed." },
        },
        required: ["command"],
      } as never,
    },
    {
      name: "bg_status",
      label: "Check background tasks",
      description:
        "Inspect background tasks in this session: without id returns running/recent tasks; with id returns status, exit_code, stdout_tail, stderr_tail. Orphaned tasks have no exit code and must not be reported as completed.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Task id (from bg_run). Omit to list." },
          include_output: { type: "boolean", description: "Include stdout/stderr tails for running tasks." },
          tail_chars: { type: "number", description: "Tail length per stream (default 3000)." },
        },
      } as never,
    },
    {
      name: "bg_kill",
      label: "Cancel background task",
      description: "Cancel a running background task (kills its process group) and mark it cancelled.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Task id" } },
        required: ["id"],
      } as never,
    },
    {
      name: "bg_watch",
      label: "Background watch",
      description:
        "Watch a condition command in the background (exit 0 = satisfied): re-check every interval_s seconds; wake this session when it succeeds or after max_hours (rc=124). Use for waiting on downloads/transfers/builds/service readiness instead of BLOCKED + owner 继续.",
      parameters: {
        type: "object",
        properties: {
          check: { type: "string", description: "Condition command: exit 0 means satisfied, e.g. test -f /x/done or curl -sf host/health" },
          label: { type: "string", description: "Short human-readable label." },
          interval_s: { type: "number", description: "Check interval seconds (default 120, min 10)." },
          max_hours: { type: "number", description: "Max wait hours (default 6, max 24)." },
          cwd: { type: "string" },
        },
        required: ["check"],
      } as never,
    },
  ];
  for (const def of tasksByName) {
    pi.registerTool({
      ...def,
      async execute(_toolCallId: string, params: any, _signal: any, _onUpdate: any, ctx: any) {
        try {
          if (def.name === "bg_watch") {
            const check = String(params?.check ?? "");
            if (!check.trim()) return { content: [{ type: "text", text: "bg_watch: check is required" }], isError: true };
            const hours = Math.min(24, Math.max(0.02, Number(params?.max_hours ?? 6)));
            const cmd = watchCommand(check, Number(params?.interval_s ?? 120), hours);
            const t = spawnTask({
              command: cmd,
              label: params?.label || `watch ${check.slice(0, 40)}`,
              cwd: params?.cwd,
              timeout_ms: hours * 3600_000 + 120_000,
              session_id: sessionIdOf(ctx),
              session_file: sessionFileOf(ctx),
            });
            const out = {
              task_id: t.id,
              status: t.status,
              pid: t.pid,
              note: "等待条件已登记（满足或超时会自动唤醒本会话）。登记后做不依赖它的部分或收尾，不要 sleep 轮询。",
            };
            return { content: [{ type: "text", text: JSON.stringify(out) }], details: out };
          }
          if (def.name === "bg_run") {
            const command = String(params?.command ?? "");
            if (!command.trim()) return { content: [{ type: "text", text: "bg_run: command is required" }], isError: true };
            const t = spawnTask({
              command,
              label: params?.label,
              cwd: params?.cwd,
              timeout_ms: Number(params?.timeout_ms) > 0 ? Number(params.timeout_ms) : undefined,
              session_id: sessionIdOf(ctx),
              session_file: sessionFileOf(ctx),
            });
            const out = {
              task_id: t.id,
              status: t.status,
              pid: t.pid,
              timeout_ms: t.timeout_ms,
              log_dir: path.dirname(t.stdout_path),
              note: "任务在后台运行；完成会自动发通知。期间做其它工作，收口前用 bg_status 核对。",
            };
            return { content: [{ type: "text", text: JSON.stringify(out) }], details: out };
          }
          if (def.name === "bg_status") {
            const id = String(params?.id ?? "");
            const includeOutput = Boolean(params?.include_output);
            const tailChars = Math.max(200, Math.min(20000, Number(params?.tail_chars) || 3000));
            if (id) {
              let t = readTask(id);
              if (!t) return { content: [{ type: "text", text: `bg_status: task not found: ${id}` }], isError: true };
              t = reconcile(t);
              const out = taskSummary(t, includeOutput, tailChars);
              return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], details: out };
            }
            const sid = sessionIdOf(ctx);
            const list = listTasks(sid || undefined).map((x) => {
              const r = reconcile(x);
              return taskSummary(r, false, tailChars);
            });
            const out = { count: list.length, tasks: list.slice(-20) };
            return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], details: out };
          }
          // bg_kill
          const id = String(params?.id ?? "");
          let t = readTask(id);
          if (!t) return { content: [{ type: "text", text: `bg_kill: task not found: ${id}` }], isError: true };
          t = reconcile(t);
          if (!isTerminal(t.status)) t = killGroup(t, "cancelled", "cancelled_by_agent");
          const timer = TIMERS.get(id);
          if (timer) {
            clearTimeout(timer);
            TIMERS.delete(id);
          }
          const out = taskSummary(t, true, 1000);
          return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], details: out };
        } catch (e: any) {
          return { content: [{ type: "text", text: `background-tasks error: ${String(e?.message ?? e)}` }], isError: true };
        }
      },
    } as never);
  }

  // 通知（事件驱动）：每 1.2s 对账本会话 running 任务；终态且未通知过 → 发一次 followUp 消息唤醒模型。
  // timer 只在本进程存活时跑；Pi 重启后 session_start 立即补一次对账 + 通知（幂等由 notified 保证）。
  let lastStatus: string | undefined;
  const sweep = (ctx: any) => {
    const sid = sessionIdOf(ctx);
    const mine = listTasks(sid || undefined).map((r) => reconcile(r));
    for (const t of mine) {
      if (!sid && t.session_id) continue;
      if (!isTerminal(t.status) || t.notified) continue;
      const notify = String(process.env.PI_BG_NOTIFY ?? "1") !== "0";
      if (!notify) continue;
      // 2026-12-19（Air delta A）：无头 `pi -p` 里进程随本轮结束退出，进程内 followUp 那一轮永远不会跑；
      // 已记 notified=true 则 launchd 兜底也不接 → 事件静默丢失。无 UI 时不在进程内发，留给 bin/pi_bg_resume.py。
      if (!ctx?.hasUI && process.env.PI_BG_NOTIFY_HEADLESS !== "1") continue;
      // 只唤醒“这个任务的会话”：session_id 匹配，或旧任务没写 session_id。
      if (t.session_id && sid && t.session_id !== sid) continue;
      t.notified = true;
      try {
        writeTask(t);
      } catch {
        /* noop */
      }
      const summary = taskSummary(t, true, 1200);
      try {
        pi.sendMessage(
          {
            customType: "bg-task-notify",
            content:
              `[后台任务通知] event_id=${t.event_id} task_id=${t.id} status=${t.status} exit_code=${t.exit_code} label=${t.label || t.command.slice(0, 60)}\n` +
              `用 bg_status(id="${t.id}") 读取完整输出并核对结果；${t.status === "completed" ? "完成只能基于真实输出验收。" : "失败/超时/取消/孤儿任务不得当作 DONE。"}\n` +
              `stdout_tail:\n${String(summary.stdout_tail ?? "").slice(0, 800)}`,
            display: true,
            details: { event_id: t.event_id, task: summary },
          },
          { deliverAs: "followUp", triggerTurn: true },
        );
      } catch {
        // 发送失败：回滚 notified，下一轮重试（通知丢失可从 registry 恢复）。
        t.notified = false;
        try {
          writeTask(t);
        } catch {
          /* noop */
        }
      }
    }
    // 2026-12-19（Air decision）：CLI 状态栏显示后台进度（只在有 UI 时设，无 UI 不碰）。
    try {
      const line = statusLine(mine);
      if (line !== lastStatus && ctx?.hasUI && typeof ctx?.ui?.setStatus === "function") {
        ctx.ui.setStatus("bg", line);
        lastStatus = line;
      }
    } catch {
      /* UI 不可用不影响主流程 */
    }
  };

  let currentCtx: any = null;
  pi.on("session_start", async (_event: any, ctx: any) => {
    currentCtx = ctx;
    // 2026-12-24：auto-continue 的 /pi-rotate 在 newSession 前设 __piRotateParent；新会话头里 parentSession 对上才搬任务。
    try {
      const g = globalThis as any;
      const parent = String(ctx?.sessionManager?.getHeader?.()?.parentSession ?? "");
      if (parent && g.__piRotateParent === parent) {
        const n = adoptTasks(parent, sessionIdOf(ctx), sessionFileOf(ctx));
        g.__piRotateParent = undefined;
        if (n) pi.appendEntry?.("bg_task", { at: new Date().toISOString(), event: "adopt_on_rotate", from: parent, count: n });
      }
    } catch { /* 搬不动不影响启动；pi_bg_resume 会按轮转链找到新会话 */ }
    try {
      sweep(ctx);
    } catch {
      /* noop */
    }
  });
  // 工具调用后顺手更新 ctx，保证通知发到最新会话。
  pi.on("tool_execution_end", async (_event: any, ctx: any) => {
    if (ctx) currentCtx = ctx;
  });
  const timer = setInterval(() => {
    try {
      if (currentCtx) sweep(currentCtx);
    } catch {
      /* noop */
    }
  }, 1200);
  timer.unref?.();
  process.on("exit", () => {
    try {
      clearInterval(timer);
    } catch {
      /* noop */
    }
  });
}

/** 测试钩子：直接写回 task.json（与内部 writeTask 同路径）。 */
export function writeTaskForTest(t: BgTask): void { writeTask(t); }
