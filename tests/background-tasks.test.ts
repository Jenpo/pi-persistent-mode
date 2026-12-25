// 2026-12-19 MVP-2: background-tasks 生命周期 / 幂等通知 / orphaned 不得冒充 completed
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "pi-bg-"));
process.env.PI_BG_TASKS_DIR = dir;
process.env.PI_BG_NOTIFY = "1";

const mod = await import("../extensions/background-tasks.ts");
const install = mod.default;
const { spawnTask, readTask, listTasks, reconcile, isTerminal, pidAlive, writeTaskForTest } = mod as any;

// install with fake pi
const tools = new Map<string, any>();
const hooks = new Map<string, Function[]>();
const sent: any[] = [];
const pi: any = {
  on: (ev: string, fn: Function) => hooks.set(ev, [...(hooks.get(ev) || []), fn]),
  registerTool: (def: any) => tools.set(def.name, def),
  sendMessage: (msg: any, opts: any) => sent.push({ msg, opts }),
  appendEntry: () => {},
};
install(pi);
for (const n of ["bg_run", "bg_status", "bg_kill", "bg_watch"]) assert.ok(tools.has(n), `missing tool ${n}`);

const ctx: any = { hasUI: true, sessionManager: { getSessionId: () => "sid-bg-test" } };  // 2026-12-19: hasUI 门（Air delta A）——测试模拟 TUI 有 UI 场景
const call = (name: string, params: any) => tools.get(name).execute("tc", params, undefined, undefined, ctx);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1) success task → completed exit 0 + output readable via bg_status
const r1 = await call("bg_run", { command: "echo hello-bg; echo err-line >&2; exit 0", label: "ok" });
const id1 = JSON.parse(r1.content[0].text).task_id;
assert.match(id1, /^bg-/);
let t1: any = null;
for (let i = 0; i < 40; i++) {
  const s = JSON.parse((await call("bg_status", { id: id1 })).content[0].text);
  if (s.status !== "running") { t1 = s; break; }
  await sleep(100);
}
assert.equal(t1?.status, "completed", "exit 0 必须收口为 completed");
assert.equal(t1?.exit_code, 0);
assert.match(t1?.stdout_tail, /hello-bg/);
assert.match(t1?.stderr_tail, /err-line/);

// 2) failure task → failed exit 3（不是 completed）
const r2 = await call("bg_run", { command: "echo boom; exit 3" });
const id2 = JSON.parse(r2.content[0].text).task_id;
let t2: any = null;
for (let i = 0; i < 40; i++) {
  const s = JSON.parse((await call("bg_status", { id: id2 })).content[0].text);
  if (s.status !== "running") { t2 = s; break; }
  await sleep(100);
}
assert.equal(t2?.status, "failed");
assert.equal(t2?.exit_code, 3);
assert.match(t2?.stdout_tail, /boom/);

// 3) timeout → timed_out 且进度组被杀
const r3 = await call("bg_run", { command: "sleep 5", timeout_ms: 250 });
const id3 = JSON.parse(r3.content[0].text).task_id;
let t3: any = null;
for (let i = 0; i < 40; i++) {
  const s = JSON.parse((await call("bg_status", { id: id3 })).content[0].text);
  if (s.status !== "running") { t3 = s; break; }
  await sleep(100);
}
assert.equal(t3?.status, "timed_out");

// 4) cancel → cancelled
const r4 = await call("bg_run", { command: "sleep 5" });
const id4 = JSON.parse(r4.content[0].text).task_id;
const k = JSON.parse((await call("bg_kill", { id: id4 })).content[0].text);
assert.equal(k.status, "cancelled");

// 5) orphan：pid 已死且没有退出码 → orphaned，绝不 completed
const id5 = "bg-orphan-test";
const d5 = join(dir, id5);
const fs = await import("node:fs");
fs.mkdirSync(d5, { recursive: true });
const orphan = {
  id: id5, label: "orphan", command: "true", session_id: "sid-bg-test", cwd: dir, pid: 999999,
  status: "running", exit_code: null, started_at: Date.now(), finished_at: null, timeout_ms: null,
  stdout_path: join(d5, "stdout.log"), stderr_path: join(d5, "stderr.log"), exit_path: join(d5, "exit_code"),
  notified: false, event_id: null,
};
fs.writeFileSync(join(d5, "task.json"), JSON.stringify(orphan));
const fixed = reconcile(orphan);
assert.equal(fixed.status, "orphaned", "没退出码的死进程必须 orphaned");
assert.equal(fixed.exit_code, null);
assert.ok(isTerminal("orphaned"));

// 6) 通知幂等：sweep 两次只发一条；event_id 复用
await hooks.get("session_start")![0]({}, ctx);
const n1 = sent.filter((x) => x.msg?.details?.event_id === `bg-orphan-test:orphaned`).length;
// 再手动 dump + sweep：simulate tick by calling session_start again
await hooks.get("session_start")![0]({}, ctx);
const n2 = sent.filter((x) => x.msg?.details?.event_id === `bg-orphan-test:orphaned`).length;
assert.equal(n1, 1, "orphaned 应通知一次");
assert.equal(n2, 1, "已通知任务不得重复通知（幂等）");
assert.ok(sent.some((x) => /后台任务通知/.test(String(x.msg?.content)) && x.opts?.triggerTurn === true && x.opts?.deliverAs === "followUp"));

// 7) 状态迁移非法：terminal 不再变
const again = reconcile(fixed);
assert.equal(again.status, "orphaned");

rmSync(dir, { recursive: true, force: true });
console.log("PASS: background-tasks 生命周期/超时/取消/orphan/幂等通知");

// 2026-12-24：/pi-rotate 后旧会话未通知的后台任务搬到新会话；已通知的留原处。
{
  const { adoptTasks } = await import("../extensions/background-tasks.ts") as any;
  const { mkdtempSync: mk2, rmSync: rm2 } = await import("node:fs");
  const { tmpdir: td2 } = await import("node:os");
  const { join: j2 } = await import("node:path");
  const root2 = mk2(j2(td2(), "bg-adopt-"));
  const oldEnv = process.env.PI_BG_TASKS_DIR;
  process.env.PI_BG_TASKS_DIR = root2;
  try {
    const t1 = spawnTask({ command: "exit 0", label: "pending", session_id: "OLD", session_file: "/s/old.jsonl" });
    const t2 = spawnTask({ command: "exit 0", label: "done", session_id: "OLD", session_file: "/s/old.jsonl" });
    const cur2 = readTask(t2.id)!; cur2.notified = true; cur2.status = "completed"; writeTaskForTest(cur2);
    // 不同会话的任务不动
    const t3 = spawnTask({ command: "exit 0", label: "other", session_id: "X", session_file: "/s/x.jsonl" });

    const n = adoptTasks("/s/old.jsonl", "NEW", "/s/new.jsonl");
    assert.equal(n, 1, "只搬未通知且属于旧会话的 1 条");
    const moved = readTask(t1.id)!;
    assert.equal(moved.session_id, "NEW");
    assert.equal(moved.session_file, "/s/new.jsonl");
    assert.equal(moved.owner_pid, process.pid);
    assert.equal(readTask(t2.id)!.session_id, "OLD", "已通知的留原处");
    assert.equal(readTask(t3.id)!.session_id, "X", "别的会话不动");
    assert.equal(adoptTasks("/s/new.jsonl", "NEW", "/s/new.jsonl"), 0, "同一会话不搬");
  } finally {
    process.env.PI_BG_TASKS_DIR = oldEnv;
    rm2(root2, { recursive: true, force: true });
  }
  console.log("PASS: adoptTasks 轮转后搬未通知后台任务");
}
