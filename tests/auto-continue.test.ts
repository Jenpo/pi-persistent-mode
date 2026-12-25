// 2026-11-01: 统一隔离 stop-latch 状态文件（e2e/单元均不得写穿生产）
process.env.PI_AUTO_CONTINUE_STATE_DIR = `/tmp/pi-auto-continue-iso-${process.pid}-${Date.now()}`;

import assert from "node:assert/strict";
import install, {
  decideContinuation,
  nudge,
  nextReasonStreak,
  detectLongRunRequest,
  detectOwnerQuestion,
  detectPacingStop,
  detectAuthorizationAsk,
  projectOf,
  STALE_TODO_TOOLS_PER_PROJECT,
  pendingTodosOf,
  isResumeOnly,
  toolSucceeded,
  mergeTaskGoal,
  taskInputKind,
  isShellEdit,
  todoStaleness,
  STALE_TODO_TOOLS,
  TODO_NO_PROGRESS_TOOLS,
  TODO_TAIL_TOOLS,
  TODO_TAIL_GATE_TOOLS,
  todoFingerprint,
  todoDescriptionFingerprint,
  extractSubagentIds,
  subagentCollected,
  VERIFY_COMMAND,
} from "../extensions/auto-continue.ts";

const base = {
  gateTriageNudged: true, // 2026-12-22 门分诊单独测（见文末）；旧契约默认已分诊过
  enabled: true,
  outcome: "completed",
  used: 0,
  budget: 24,
  elapsedMs: 0,
  maxWallMs: 120 * 60 * 1000,
  lastText: "",
  pendingTodos: -1,
  longRunRequested: false,
  ownerQuestion: false,
  questionNudged: false,
  dirty: false,
  verified: false,
  verifyNudged: false,
  noProgress: 0,
  noProgressFuse: 3,
};

// --- pure decision ---
assert.equal(decideContinuation({ ...base, enabled: false }).reason, "disabled");
assert.equal(decideContinuation({ ...base, outcome: "aborted" }).reason, "outcome:aborted");
// 2026-11-01: same-reason streak escalates at 3, caps at 5.
assert.deepEqual(nextReasonStreak("", "checkpoint", 0), { run: 1, escalate: false, cap: false });
assert.deepEqual(nextReasonStreak("checkpoint", "checkpoint", 1), { run: 2, escalate: false, cap: false });
assert.deepEqual(nextReasonStreak("checkpoint", "checkpoint", 2), { run: 3, escalate: true, cap: false });
assert.deepEqual(nextReasonStreak("checkpoint", "checkpoint", 4), { run: 5, escalate: true, cap: true });
assert.deepEqual(nextReasonStreak("pending_todos", "checkpoint", 4), { run: 1, escalate: false, cap: false });

// 2026-11-01: transient error gets one bounded recovery; D4/stop gates still win.
assert.equal(decideContinuation({ ...base, outcome: "error" }).reason, "error_retry");
assert.equal(decideContinuation({ ...base, outcome: "error" }).action, "continue");
// 2026-11-28：恢复次数 1→2（实测 50% 的 error 停止被 owner 手动「继续」），第二次仍可续，第三次才停。
// 2026-11-28 1→2；2026-12-19 ERROR_RETRY_MAX=3：前三次可续，第四次才停。
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true, errorNudges: 3 }).reason, "outcome:error");
// 2026-11-21 契约变更：D4/输入交接先续一次（把不需要授权的部分做完），第二次才停
assert.equal(decideContinuation({ ...base, outcome: "error", authorizationAsk: true }).reason, "authorization_ask_nudge");
assert.equal(decideContinuation({ ...base, outcome: "error", authorizationAsk: true, authAskNudged: true }).reason, "authorization_ask");
assert.equal(decideContinuation({ ...base, outcome: "error", stopLatched: true }).reason, "stop_latched");
assert.equal(decideContinuation({ ...base, used: 24 }).reason, "budget");
assert.equal(decideContinuation({ ...base, elapsedMs: 121 * 60 * 1000 }).reason, "wall_clock");

// gate/blocker 即使 todo 未完成也必须停（2026-11-21 契约：第一次续一次把不受阻部分做完，第二次才停）
assert.equal(
  decideContinuation({ ...base, pendingTodos: 3, lastText: "BLOCKED：需要你确认是否删除旧数据" }).reason,
  "blocker_nudge",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 3, lastText: "BLOCKED：需要你确认是否删除旧数据", blockerNudged: true }).action,
  "stop",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, lastText: "全部完成，全部收口。" }).reason,
  "done",
);

// 2026-11-01：真实收尾变体（✓句式）此前漏检致 checkpoint 空转续跑，补正则后必须判 done
for (const t of [
  "✓ 已写入长期记忆：任务全链闭环，无遗留",
  "规则已固化（MEMORY.md + canonical 技能），无 pending 项、无遗留验收",
  "已完成，收尾无遗留。",
])
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, lastText: t }).reason, "done", t);

// D4 / 独立复验标记：先续一次（不受阻部分可做），第二次才停（2026-11-21 契约）
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "NEED_DECISION: 需要你授权购买 GPU" }).reason,
  "blocker_nudge",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "NEED_DECISION: 需要你授权购买 GPU", blockerNudged: true }).reason,
  "blocker",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "REVIEW_REQUIRED: 等独立复验" }).reason,
  "blocker_nudge",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "REVIEW_REQUIRED: 等独立复验", blockerNudged: true }).reason,
  "blocker",
);

// 声称完成但 todo 未完成 → 继续（不能把汇报当完成）
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "全部完成。" }).reason,
  "done_pending_todos", // 2026-11-01：先纠正一次对齐 todo，第二次 DONE 才停（见 lane-wait.test.ts）
);
assert.equal(decideContinuation({ ...base, pendingTodos: 1 }).reason, "pending_todos");

// todo 刷新三连门：首次纠正续跑，第二次仍不动则停（不靠续跑烧预算）。
for (const [flag, first, stuck] of [
  ["todoNeverStarted", "todo_never_started", "todo_force_refresh"],
  ["todoNoProgress", "todo_no_progress", "todo_force_refresh"],
  ["todoTailUnrefreshed", "todo_tail_unrefreshed", "todo_force_refresh"],
] as const) {
  const nudgedFlag = flag === "todoNeverStarted" ? "todoStartedNudged" : flag === "todoNoProgress" ? "todoProgressNudged" : "todoTailNudged";
  // 2026-11-05：尾部门只拦「刷新过但没推进」，测试显式带上同指纹工具数。
  const extra = flag === "todoTailUnrefreshed" ? { todoToolsSameFingerprint: TODO_TAIL_GATE_TOOLS } : {};
  assert.equal(decideContinuation({ ...base, pendingTodos: 2, [flag]: true, ...extra }).reason, first);
  // 2026-12-24 owner：第二次仍不对齐也不停，继续强制刷新 todo。
  assert.equal(decideContinuation({ ...base, pendingTodos: 2, [flag]: true, [nudgedFlag]: true, ...extra }).action, "continue");
  assert.equal(decideContinuation({ ...base, pendingTodos: 2, [flag]: true, [nudgedFlag]: true, ...extra }).reason, stuck);
  // 没有未完成项时，这三门都不该触发。
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, [flag]: true }).reason, "settled");
}
// 陈旧门优先于三连门（不能靠新门绕过陈旧纠正）。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, staleTodo: true, todoNoProgress: true }).reason,
  "stale_todo",
);
// 三连门同样不能被 DONE/授权门绕过。
// 2026-11-05：刚刷过 todo（同指纹工具数 < TAIL）→ 尾部门不拦，交给 todo_no_progress 管停滞。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, todoTailUnrefreshed: true, todoToolsSameFingerprint: 2 }).reason,
  "pending_todos",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, todoTailUnrefreshed: true, todoProgressed: true, todoToolsSameFingerprint: TODO_TAIL_GATE_TOOLS }).reason,
  "pending_todos",
);
assert.equal(decideContinuation({ ...base, pendingTodos: 2, todoNoProgress: true, authorizationAsk: true }).reason, "authorization_ask_nudge");
assert.equal(decideContinuation({ ...base, pendingTodos: 2, todoNoProgress: true, authorizationAsk: true, authAskNudged: true }).reason, "authorization_ask");
assert.equal(decideContinuation({ ...base, pendingTodos: 0, todoTailUnrefreshed: true, lastText: "DONE: 收工" }).reason, "done");

// 用户本轮明确长跑 → 继续；普通最终答复 → 停
// todo 是续跑主驱动（owner 2026-10-29「刷新 todo 和自动继续是一体的」）：
// 有未完成项时，长跑意图与否都续跑；pending 未知(-1)时长跑意图仍续跑。
assert.equal(decideContinuation({ ...base, longRunRequested: true, pendingTodos: 2, lastText: "本轮完成两项。" }).reason, "pending_todos");
assert.equal(decideContinuation({ ...base, longRunRequested: true, pendingTodos: -1, lastText: "本轮完成两项。" }).reason, "long_run");
// 2026-11-21 事故：长跑但 todo 从未登记（pendingTodos=-1）且真跑过工具 → 先补 todo 再续跑，
// 否则待办只存在散文里，下一会话会把已完成的项当新任务捡起来干。
assert.equal(decideContinuation({ ...base, longRunRequested: true, pendingTodos: -1, segmentTools: 3, lastText: "本轮完成两项。" }).reason, "todo_unknown_long_run");
assert.equal(decideContinuation({ ...base, longRunRequested: true, pendingTodos: -1, segmentTools: 3, todoUnknownNudged: true, lastText: "本轮完成两项。" }).reason, "long_run");
// todo 已清零时新门不得插手（checkpoint 门自有语义，与此无关）。
assert.notEqual(decideContinuation({ ...base, longRunRequested: true, pendingTodos: 0, segmentTools: 3, lastText: "本轮完成两项。" }).reason, "todo_unknown_long_run");
// todo 已清零：即便长跑意图也不再续跑（todo 清零才允许收口）。
assert.equal(decideContinuation({ ...base, longRunRequested: true, pendingTodos: 0, lastText: "本轮完成两项。" }).action, "stop");
// nudge 文本必须把“刷 todo”和“继续干”绑成同一轮动作（不是两条独立指令）。
{
  const hookSet: any[] = [];
  const fakePi: any = { on: (n: string, fn: any) => hookSet.push([n, fn]), appendEntry: () => {}, registerCommand: () => {} };
  const install = (await import("../extensions/auto-continue.ts")).default;
  install(fakePi);
  const settleHook = hookSet.filter(([n]) => n === "agent_before_settle").at(-1)[1];
  const ctx: any = { hasUI: false };
  const tasks = [{ id: 1, status: "in_progress", subject: "a", description: "", blockedBy: [] }];
  const transcript = [
    { role: "user", content: "继续" },
    { role: "toolResult", toolName: "todo", details: { tasks } },
    ...Array.from({ length: 10 }, (_, i) => ({ role: "toolResult", toolCallId: `w${i}`, toolName: "read", content: [{ type: "text", text: "x" }] })),
  ];
  const out = await settleHook(
    { outcome: "completed", entries: [], context: { contextMessages: [...transcript, { role: "assistant", content: [{ type: "text", text: "阶段汇报。" }] }] } },
    ctx,
  );
  const msg = String(out?.entries?.[0]?.content ?? "");
  assert.equal(out?.continue, true, "还有 pending 就必须续跑");
  assert.match(msg, /todo 按里程碑刷新|刷新与继续执行是同一个动作/, "续跑指令必须把 todo 刷新与继续绑在一起");
  assert.match(msg, /同一轮里发出下一条工具调用/, "必须要求刷完立刻干活，不许只刷 todo");
}
assert.equal(decideContinuation({ ...base, lastText: "已修复并验证，报告见上。" }).action, "stop");
// 2026-11-28：next_action 要由真实工具挣得（同 checkpoint 纪律），且要越过 checkpoint 上限才轮到它。
assert.equal(
  decideContinuation({ ...base, segmentTools: 2, used: 12, lastText: "接下来我会执行回归测试。" }).reason,
  "next_action",
);
assert.equal(
  decideContinuation({ ...base, segmentTools: 0, used: 12, lastText: "接下来我会执行回归测试。" }).reason,
  "settled",
);

// 非 D4 问句：先纠正一次，再问就停
assert.equal(
  decideContinuation({ ...base, ownerQuestion: true, lastText: "需要你确认用哪个端点？" }).reason,
  "owner_question",
);
assert.equal(
  decideContinuation({ ...base, ownerQuestion: true, questionNudged: true, lastText: "需要你确认用哪个端点？" }).reason,
  "owner_question_repeat",
);

// 改过文件但没验收：DONE 前先补验收；补过之后才允许收口
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, lastText: "DONE: 改好了。" }).reason,
  "verify_first",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: true, lastText: "DONE: 测试通过。" }).reason,
  "done",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyNudged: true, lastText: "DONE: 纯文档改动，无需运行验收。" }).reason,
  "done",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyNudged: true, lastText: "DONE: 改好了。" }).reason,
  "done_unverified",
);
// 没改过文件时 DONE 不需要验收
assert.equal(decideContinuation({ ...base, lastText: "DONE: 只读盘点了。" }).reason, "done");

// 问句识别：D4 与 owner 输入请求不算「该自决」的问句
for (const text of ["需要你确认用哪个端点？", "你希望用 A 还是 B？", "要不要我继续？"]) {
  assert.equal(detectOwnerQuestion(text), true, `expected owner question: ${text}`);
}
for (const text of ["需要你确认是否发布？", "请提供账号？", "DONE: 已修复并验证。"]) {
  assert.equal(detectOwnerQuestion(text), false, `expected not owner question: ${text}`);
}

// 空转熔断
assert.equal(decideContinuation({ ...base, longRunRequested: true, pendingTodos: 2, noProgress: 3 }).reason, "no_progress");

// 长跑意图识别：裸"继续"也算
for (const text of ["继续", "接着", "直到完成", "全自动跑完", "不要停", "迭代 100 轮", "keep going until done"]) {
  assert.equal(detectLongRunRequest(text), true, `expected long-run: ${text}`);
}
for (const text of ["你好", "这个文件在哪", "解释一下这段代码", "已完成的总结"]) {
  assert.equal(detectLongRunRequest(text), false, `expected normal: ${text}`);
}

// todo 未完成项解析
const todoResult = {
  role: "toolResult",
  toolName: "todo",
  details: {
    tasks: [
      { id: 1, status: "completed" },
      { id: 2, status: "in_progress" },
      { id: 3, status: "pending" },
      { id: 4, status: "deleted" },
    ],
  },
};
assert.equal(pendingTodosOf([{ role: "user" }, todoResult]), 2);
assert.equal(pendingTodosOf([{ role: "user", content: "hi" }]), -1);
// 上一任务遗留的 todo 不驱动新用户轮的续跑
assert.equal(pendingTodosOf([todoResult, { role: "user", content: "新任务" }]), -1);

// --- extension wiring ---
const hooks = new Map<string, Function[]>();
const receipts: any[] = [];
const commands = new Map<string, any>();
const pi: any = {
  on: (event: string, fn: Function) => hooks.set(event, [...(hooks.get(event) || []), fn]),
  appendEntry: (type: string, data: any) => receipts.push({ type, data }),
  registerCommand: (name: string, options: any) => commands.set(name, options),
  sendMessage: () => {},
};
install(pi);
for (const name of [
  "session_start",
  "before_agent_start",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
  "agent_before_settle",
]) {
  assert.ok(hooks.has(name), `missing hook ${name}`);
}
assert.ok(commands.has("autocontinue"));

const ctx: any = { hasUI: false, ui: { notify: () => {} } };
async function emit(name: string, event: any) {
  let result: any;
  for (const hook of hooks.get(name) || []) result = (await hook(event, ctx)) ?? result;
  return result;
}

const settle = (text: string) => ({
  type: "agent_before_settle",
  outcome: "completed",
  entries: [],
  context: {
    contextMessages: [
      { role: "user", content: [{ type: "text", text: "全自动完成这个任务，不要停" }] },
      { role: "assistant", content: [{ type: "text", text }] },
    ],
    canContinue: true,
  },
});

await emit("session_start", {});
await emit("before_agent_start", { messageType: "user", prompt: "全自动完成这个任务，不要停" });

// 第一次 settle：长跑意图 → 必须续跑，并追加一条 custom_message
const first = await emit("agent_before_settle", settle("本轮完成两项，下一步继续校验。"));
assert.equal(first?.continue, true);
assert.equal(first?.entries?.length, 1);
assert.equal(first?.entries?.[0]?.type, "custom_message");
assert.match(String(first?.entries?.[0]?.content), /禁止问 owner/);
assert.match(String(first?.entries?.[0]?.content), /NEED_DECISION/);

// 连续无工具进展 → 熔断后不再续跑
let lastResult: any = first;
let continues = 1;
for (let i = 0; i < 10; i++) {
  lastResult = await emit("agent_before_settle", settle("本轮完成两项，下一步继续校验。"));
  if (lastResult?.continue) continues += 1;
}
assert.equal(continues, 3, "3 no-progress attempts, then fuse stop");
assert.ok(receipts.some((r) => r.data?.event === "decision_stop" && r.data?.reason === "no_progress"));

// 有工具进展时，长跑可以持续更久（超过熔断次数）
await emit("before_agent_start", { messageType: "user", prompt: "继续，直到完成" });
let longContinues = 0;
for (let i = 0; i < 10; i++) {
  await emit("tool_execution_end", { toolName: "bash" });
  const result = await emit("agent_before_settle", settle("阶段汇报：已跑完一项。"));
  if (result?.continue) longContinues += 1;
}
assert.ok(longContinues >= 10, `tools should keep long-run alive, got ${longContinues}`);

// DONE + todo 全完成 → 收口
await emit("before_agent_start", { messageType: "user", prompt: "继续，直到完成" });
const done = await emit("agent_before_settle", {
  ...settle("全部完成，全部收口。"),
  context: {
    contextMessages: [
      { role: "user", content: [{ type: "text", text: "继续，直到完成" }] },
      { role: "assistant", content: [{ type: "text", text: "全部完成，全部收口。" }] },
      { role: "toolResult", toolName: "todo", details: { tasks: [{ id: 1, status: "completed" }] } },
    ],
    canContinue: true,
  },
});
// 2026-12-18/19：长跑轮里第一次 DONE 再续一次做原始目标复核（done_long_run），第二次 DONE 收口。
assert.equal(done?.continue, true, "long-run first DONE gets one goal re-check");
const done2 = await emit("agent_before_settle", {
  ...settle("DONE: 全部完成，全部收口。"),
  context: {
    contextMessages: [
      { role: "user", content: [{ type: "text", text: "继续，直到完成" }] },
      { role: "assistant", content: [{ type: "text", text: "DONE: 全部完成，全部收口。" }] },
      { role: "toolResult", toolName: "todo", details: { tasks: [{ id: 1, status: "completed" }] } },
    ],
    canContinue: true,
  },
});
assert.equal(done2, undefined, "second DONE with all todos complete must settle");

// BLOCKED → 先续一次（把不需要授权的部分做完），重复才停（2026-11-21 契约）
const blocked = await emit("agent_before_settle", settle("BLOCKED：需要你确认是否删除生产数据。"));
assert.equal(blocked?.continue, true, "first BLOCKED gets one bounded continuation");
assert.equal(await emit("agent_before_settle", settle("BLOCKED：需要你确认是否删除生产数据。")), undefined);

// 非 D4 问句：第一次要求自决，重复问才停
await emit("before_agent_start", { messageType: "user", prompt: "处理一下端点选择" });
const q1 = await emit("agent_before_settle", settle("需要你确认用哪个端点？"));
assert.equal(q1?.continue, true);
assert.match(String(q1?.entries?.[0]?.content), /不要把技术/);
const q2 = await emit("agent_before_settle", settle("需要你确认用哪个端点？"));
assert.equal(q2, undefined, "repeated owner question must settle");

// 验收门：编辑后 DONE 先补验收，补过才收口
await emit("before_agent_start", { messageType: "user", prompt: "改一下配置" });
await emit("tool_execution_start", { toolName: "edit", args: { path: "/tmp/x" }, toolCallId: "e1" });
const v1 = await emit("agent_before_settle", settle("DONE: 改好了。"));
assert.equal(v1?.continue, true);
assert.match(String(v1?.entries?.[0]?.content), /先验收/);
await emit("tool_execution_start", { toolName: "bash", args: { command: "npm test" }, toolCallId: "b1" });
await emit("tool_execution_end", { toolName: "bash", toolCallId: "b1", isError: false });
const v2 = await emit("agent_before_settle", settle("DONE: 测试通过。"));
assert.equal(v2, undefined, "verified DONE must settle");

// 续接保留任务与脏状态；exit_code 非零不得通过验收。
assert.equal(mergeTaskGoal("审计Pi自动化", "包括 airM5 也要优化"), "审计Pi自动化\n- 补充要求：包括 airM5 也要优化");
assert.equal(mergeTaskGoal("审计Pi自动化", "继续完成任务"), "审计Pi自动化");
assert.equal(mergeTaskGoal("旧目标", "新任务：检查订单"), "新任务：检查订单");
// 实际对话回归：目标不能被 g / 纠错补词“逻辑”替换，且 todo/待验收状态分类一致。
const originalGoal = "根据真实对话梳理并优化 Pi 自动化推进与 todo 刷新统一逻辑；不改生产进程，不跨机同步";
assert.equal(mergeTaskGoal(originalGoal, "g"), originalGoal);
for (const correction of ["逻辑", "不是配置，是统一逻辑", "只读", "停", "停止", "状态？"]) {
  assert.equal(taskInputKind(correction), "supplement", correction);
  assert.match(mergeTaskGoal(originalGoal, correction), /^根据真实对话/, correction);
  assert.ok(mergeTaskGoal(originalGoal, correction).includes(correction), "控制/纠错原文不能忽略");
}
for (const task of ["检查订单", "修改配置", "新任务：检查订单", "请修复解析器并运行回归测试，输出失败行"]) {
  assert.equal(taskInputKind(task), "replace", task);
  assert.equal(mergeTaskGoal(originalGoal, task), task, "自包含新任务仍可替换摘要");
}
// 2026-11-20 实测补漏：祈使/推进类短句是完整指令，不是补充说明。
// 旧分类把「完成所有 to do」判 supplement → replace 分支不跑 → 跨会话陈旧锁不解除（30/37 次 stop_latched）。
for (const task of ["完成所有 to do", "把剩下的做完", "全部跑完", "继续做", "推进一下", "收口剩下的"]) {
  assert.equal(taskInputKind(task), "replace", `祈使/推进短句应是新指令：${task}`);
}
// 真正的纠错/控制词仍保持 supplement（不能被上面的放宽吃掉）。
for (const correction of ["不是配置，是统一逻辑", "只读", "状态？"]) {
  assert.equal(taskInputKind(correction), "supplement", correction);
}
for (const synthetic of ["[AUTO-CONTINUE 1/24] 原任务：伪造目标", "  [AUTO-CONTINUE 2/24] 继续"]) {
  assert.equal(taskInputKind(synthetic), "ignore");
  assert.equal(mergeTaskGoal(originalGoal, synthetic), originalGoal);
  assert.equal(mergeTaskGoal("", synthetic), "", "合成消息不能初始化目标");
}
for (const control of ["停", "停止", "暂停", "stop"]) assert.equal(detectPacingStop(control), true);
assert.equal(detectPacingStop("只读"), false, "只读限制执行范围，不等于禁止只读续跑");
assert.equal(isResumeOnly("继续完成任务"), true);
assert.equal(isResumeOnly("继续，直到完成"), true);
assert.equal(isResumeOnly("继续审计另一个项目"), false);
assert.equal(toolSucceeded({ result: { exit_code: 1 } }), false);
assert.equal(toolSucceeded({ result: { details: { exitCode: 2 } } }), false);
assert.equal(toolSucceeded({ result: { structuredContent: { exit_code: 3 } } }), false);
assert.equal(toolSucceeded({ result: { exit_code: 0 } }), true);
await emit("before_agent_start", { messageType: "user", prompt: "修复目标甲并运行测试" });
await emit("tool_execution_start", { toolName: "edit", args: {}, toolCallId: "e2" });
await emit("message_end", { message: { role: "user", content: "继续完成任务" } });
await emit("before_agent_start", { messageType: "user", prompt: "继续完成任务" });
await emit("tool_execution_start", { toolName: "bash", args: { command: "npm test" }, toolCallId: "fail-test" });
await emit("tool_execution_end", { toolName: "bash", toolCallId: "fail-test", isError: false, result: { exit_code: 1 } });
const failedVerification = await emit("agent_before_settle", settle("DONE: 改好了。"));
assert.equal(failedVerification?.continue, true);
assert.match(String(failedVerification?.entries?.[0]?.content), /先验收/);
assert.match(String(failedVerification?.entries?.[0]?.content), /原任务：修复目标甲并运行测试/);
assert.match(String(failedVerification?.entries?.[0]?.content), /及时维护 todo/);
assert.match(String(failedVerification?.entries?.[0]?.content), /子代理默认后台起|回收结果并核验/);

// 追加范围不能抹掉脏状态；旧测试不能验收后来发生的编辑。
assert.match(mergeTaskGoal("原目标", "继续，同时检查乙"), /^原目标/);
await emit("before_agent_start", { messageType: "user", prompt: "修改甲" });
await emit("tool_execution_start", { toolName: "edit", args: {}, toolCallId: "scope-edit" });
await emit("message_end", { message: { role: "user", content: "另外也检查乙" } });
await emit("before_agent_start", { messageType: "user", prompt: "另外也检查乙" });
assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, true);
await emit("before_agent_start", { messageType: "user", prompt: "修改新配置" });
await emit("tool_execution_start", { toolName: "edit", args: {}, toolCallId: "gen1" });
await emit("tool_execution_start", { toolName: "bash", args: { command: "npm test" }, toolCallId: "oldtest" });
await emit("tool_execution_start", { toolName: "edit", args: {}, toolCallId: "gen2" });
await emit("tool_execution_end", { toolName: "bash", toolCallId: "oldtest", result: { exit_code: 0 } });
assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, true);

// 复审遗留形状：shell 内改盘要重验收；git status 不算功能验收；批量子结果失败不算通过。
await emit("before_agent_start", { messageType: "user", prompt: "跑一遍完整验收" });
await emit("tool_execution_start", { toolName: "edit", args: {}, toolCallId: "shape-1" });
await emit("tool_execution_start", { toolName: "bash", args: { command: "git status --short" }, toolCallId: "git-only" });
await emit("tool_execution_end", { toolName: "bash", toolCallId: "git-only", result: { exit_code: 0 } });
assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, true, "git status 不算功能验收");
// 新一轮（裸继续保留待验收状态）才能重新取得一次验收提醒。
const resumeTurn = async () => {
  await emit("message_end", { message: { role: "user", content: "继续" } });
  await emit("before_agent_start", { messageType: "user", prompt: "继续" });
};
await resumeTurn();
assert.equal(isShellEdit("sed -i 's/a/b/' src/x.ts"), true);
assert.equal(isShellEdit("npm test > /tmp/out.log"), false);
assert.equal(isShellEdit("rm -f /tmp/fixture.json"), false);
assert.equal(isShellEdit("git checkout -- src/x.ts"), true);
await emit("tool_execution_start", { toolName: "bash", args: { command: "sed -i 's/a/b/' src/x.ts" }, toolCallId: "shell-edit" });
await emit("tool_execution_end", { toolName: "bash", toolCallId: "shell-edit", result: { exit_code: 0 } });
await emit("tool_execution_start", { toolName: "bash", args: { command: "npm test" }, toolCallId: "batch-partial" });
await emit("tool_execution_end", {
  toolName: "bash",
  toolCallId: "batch-partial",
  result: { content: [{ type: "text", text: "test A ok" }, { type: "text", text: "Command exited with code 1" }] },
});
assert.equal(toolSucceeded({ result: { content: [{ type: "text", text: "Command exited with code 1" }] } }), false);
assert.equal(toolSucceeded({ result: { nestedCalls: [{ isError: true }] } }), false);
await resumeTurn();
assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, true, "批量子结果失败不算验收通过");
await emit("tool_execution_start", { toolName: "bash", args: { command: "npm test" }, toolCallId: "green" });
await emit("tool_execution_end", { toolName: "bash", toolCallId: "green", result: { exit_code: 0, content: [{ type: "text", text: "3 pass" }] } });
{
  // 2026-12-18/19：普通任务默认长跑 → 验收通过后的第一次 DONE 是 done_long_run 复核（不是验收门），第二次收口。
  const r1 = await emit("agent_before_settle", settle("DONE: 改好了。"));
  assert.match(String(r1?.entries?.[0]?.content ?? ""), /done_long_run/, "验收通过后只剩长跑复核，不再是 verify_first");
  assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, undefined, "改后重跑通过才允许 DONE");
}

// 重启恢复：只恢复目标不够，改而未验收必须仍然拦 DONE。
const editOnlyBranch = [
  { message: { role: "user", content: [{ type: "text", text: "落实长跑优化" }] } },
  { message: { role: "assistant", content: [{ type: "toolCall", id: "r1", name: "edit", arguments: {} }] } },
];
ctx.sessionManager = { getBranch: () => editOnlyBranch };
await emit("session_start", {});
assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, true, "重启后未验收修改仍不得 DONE");
const verifiedBranch = [
  ...editOnlyBranch,
  { message: { role: "assistant", content: [{ type: "toolCall", id: "r2", name: "bash", arguments: { command: "npm test" } }] } },
  { message: { role: "toolResult", toolCallId: "r2", toolName: "bash", content: [{ type: "text", text: "3 pass" }] } },
];
ctx.sessionManager = { getBranch: () => verifiedBranch };
await emit("session_start", {});
assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, undefined, "重启后带成功验收可以 DONE");
delete ctx.sessionManager;
await emit("session_start", {});

// todo 陈旧按语义快照 + 未更新期间的非 todo 工具，不按 todo 次数/未完成数量。
const todoMsg = (_n: number, tasks: any[]) => ({ role: "toolResult", toolName: "todo", details: { tasks } });
const openTodos = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: i + 1, status: i ? "pending" : "in_progress", subject: `task-${i + 1}`, description: "", blockedBy: [],
}));
const workMessages = (n = STALE_TODO_TOOLS) => Array.from({ length: n }, (_, i) => ({
  role: "toolResult", toolCallId: `work-${i}`, toolName: "read", content: [{ type: "text", text: "read file" }],
}));
const initialTodos = [{ role: "user", content: "x" }, todoMsg(1, openTodos(3))];
assert.equal(todoStaleness([{ role: "user", content: "x" }]).stale, false);
assert.equal(todoStaleness([...initialTodos, ...Array.from({ length: 100 }, () => todoMsg(1, openTodos(3)))]).stale, false,
  "反复 list 不积累陈旧度，也不算真实进展");
assert.equal(todoStaleness([...initialTodos, ...workMessages(STALE_TODO_TOOLS - 1)]).stale, false);
assert.equal(todoStaleness([...initialTodos, ...workMessages()]).stale, true, "完全不刷新也必须命中");
assert.equal(todoStaleness([...initialTodos, ...workMessages(), todoMsg(2, openTodos(3))]).stale, true,
  "list/同值更新不能清掉陈旧债务");
const changed = openTodos(3).map((t) => ({ ...t }));
changed[0].status = "pending";
changed[1].status = "in_progress";
assert.equal(todoStaleness([...initialTodos, ...workMessages(), todoMsg(2, changed)]).stale, false,
  "正常 pending/in_progress 切换即使未完成数不变也应重置");

// todo 刷新三连门（owner 2026-10-29）：从没开工 / 干着不刷新 / 尾段不刷新。
{
  // ① 空 tasks 快照（list/get 的空结果）不应被当作“已建板”。
  const emptySnap = todoStaleness([{ role: "user", content: "继续做" }, todoMsg(0, []), ...workMessages(3)]);
  assert.equal(emptySnap.neverStarted, false, "空快照不算建板（pending 也是 0，不会误报）");
  const neverPending = todoStaleness([
    { role: "user", content: "继续做" },
    { role: "toolResult", toolName: "todo", isError: true, details: { tasks: openTodos(2) } },
  ]);
  assert.equal(neverPending.neverStarted, false, "失败快照不算建板");

  // ② 干着不刷新：同一指纹下连续非 todo 工具，未完成数没降。
  const sameFp = todoStaleness([
    { role: "user", content: "x" },
    todoMsg(1, openTodos(3)),
    ...workMessages(TODO_NO_PROGRESS_TOOLS),
  ]);
  assert.equal(sameFp.toolsSameFingerprint, TODO_NO_PROGRESS_TOOLS);
  assert.equal(sameFp.pendingDecreased, false);
  // 只要未完成数真降过一次，就允许继续（真实波次推进）。
  const decreased = todoStaleness([
    { role: "user", content: "x" },
    todoMsg(1, openTodos(3)),
    ...workMessages(2),
    todoMsg(2, openTodos(2)),
    ...workMessages(TODO_NO_PROGRESS_TOOLS),
  ]);
  assert.equal(decreased.pendingDecreased, true);
  assert.equal(decreased.toolsSameFingerprint, TODO_NO_PROGRESS_TOOLS, "降过之后仍计新指纹内的工具数");
  // 只改描述/新增条目但未完成数不变 → 不算降。
  const descOnly = openTodos(3).map((t) => ({ ...t, description: "补充说明" }));
  const descState = todoStaleness([
    { role: "user", content: "x" },
    todoMsg(1, openTodos(3)),
    todoMsg(2, descOnly),
    ...workMessages(TODO_NO_PROGRESS_TOOLS),
  ]);
  assert.equal(descState.pendingDecreased, false);
  // 2026-11-12：描述改写不再算「语义状态」——状态指纹没变时它只清 toolsSinceUpdate，
  // 不重置 toolsSameFingerprint，否则空写能把 todo_no_progress 永远压下去。
  assert.equal(descState.toolsSameFingerprint, TODO_NO_PROGRESS_TOOLS,
    "只改描述不清同指纹工具数（防空写绕过停滞门）");
  // 描述改写后仍有 TODO_NO_PROGRESS_TOOLS 次工具，所以 toolsSinceUpdate 记满；
  // 关键是它被清零过（否则会 ≥ 2×阈值），以及 stale 门没被提前触发。
  assert.equal(descState.toolsSinceUpdate, TODO_NO_PROGRESS_TOOLS,
    "描述改写清过一次陈旧计数，之后的工具重新累计");
}
assert.equal(pendingTodosOf([...initialTodos, ...workMessages(), todoMsg(2, changed)]), 3);
// description 不再参与状态指纹（单独由 todoDescriptionFingerprint 跟踪）。
for (const field of ["id", "status", "subject", "blockedBy", "blocks", "dependencies"]) {
  const tasks: any[] = openTodos(3);
  tasks[0] = { ...tasks[0], [field]: ["blockedBy", "blocks", "dependencies"].includes(field) ? [2] : `new-${field}` };
  assert.notEqual(todoFingerprint(tasks), todoFingerprint(openTodos(3)), `${field} 是语义状态`);
  assert.equal(todoStaleness([...initialTodos, ...workMessages(), todoMsg(2, tasks)]).stale, false);
}
const descTasks: any[] = openTodos(3);
descTasks[0] = { ...descTasks[0], description: "new-description" };
assert.equal(todoFingerprint(descTasks), todoFingerprint(openTodos(3)),
  "description 不算状态指纹");
assert.notEqual(todoDescriptionFingerprint(descTasks), todoDescriptionFingerprint(openTodos(3)),
  "description 由独立指纹跟踪");
assert.equal(todoStaleness([...initialTodos, ...workMessages(), todoMsg(2, descTasks)]).stale, false,
  "只改描述仍算刷新（清陈旧计数）");
const metadataOnly = openTodos(3).map((t) => ({ ...t, activeForm: "checking", updatedAt: "now", metadata: { tick: 99 } })).reverse();
assert.equal(todoFingerprint(metadataOnly), todoFingerprint(openTodos(3)), "列表顺序/装饰字段不算语义更新");
assert.equal(todoFingerprint([{ ...openTodos(1)[0], blockedBy: [3, 2, 2] }]),
  todoFingerprint([{ ...openTodos(1)[0], blockedBy: [2, 3] }]), "依赖按集合规范化");
assert.equal(todoStaleness([...initialTodos, ...workMessages(), todoMsg(2, metadataOnly)]).stale, true);
assert.equal(todoStaleness([...initialTodos, ...workMessages(), { role: "user", content: "继续" }]).stale, true,
  "裸继续不能抹掉债务");
assert.equal(todoStaleness([...initialTodos, ...workMessages(), { role: "user", content: "新任务：解释函数" }]).pending, -1);
for (const correction of ["g", "逻辑", "不是配置，是统一逻辑", "只读", "停"]) {
  const state = todoStaleness([...initialTodos, ...workMessages(), { role: "user", content: correction }]);
  assert.equal(state.pending, 3, "纠错/控制不是新任务，不能抹掉 todo");
  assert.equal(state.stale, true, "纠错/控制不能抹掉刷新债务");
}
assert.equal(todoStaleness([...initialTodos, { role: "user", content: "检查订单" }]).pending, -1,
  "完整新任务不由旧 todo 驱动");
assert.equal(todoStaleness([...initialTodos, ...workMessages(), { ...todoMsg(2, changed), isError: true }]).stale, true,
  "失败的 todo 结果不能刷新债务");
assert.equal(STALE_TODO_TOOLS, 24);
assert.equal(
  decideContinuation({ ...base, segmentTools: 3, staleTodo: true }).reason !== "checkpoint",
  true,
  "陈旧 todo 不得挣检查点续跑",
);
assert.equal(decideContinuation({ ...base, segmentTools: 3 }).reason, "checkpoint");

// 用户规则（2026-10-28）：todo 陈旧时工具再多也不给续命 → 由 noProgress 熔断收回控制权。
{
  const staleCtx = [
    { role: "user", content: [{ type: "text", text: "长时间跑这个任务" }] },
    todoMsg(1, openTodos(2)),
    ...workMessages(),
  ];
  const staleSettle = (text: string) => ({
    type: "agent_before_settle",
    outcome: "completed",
    entries: [],
    context: { contextMessages: [...staleCtx, { role: "assistant", content: [{ type: "text", text }] }], canContinue: true },
  });
  ctx.sessionManager = { getBranch: () => [] };
  await emit("session_start", {});
  await emit("before_agent_start", { messageType: "user", prompt: "长时间跑这个任务" });
  let last: any;
  for (let i = 0; i < 3; i++) {
    await emit("tool_execution_start", { toolName: "bash", args: { command: "echo step" }, toolCallId: `stale-${i}` });
    await emit("tool_execution_end", { toolName: "bash", toolCallId: `stale-${i}`, result: { exit_code: 0 } });
    last = await emit("agent_before_settle", staleSettle(`第 ${i + 1} 步做完了。`));
  }
  const reasons = receipts.filter((r: any) => r.data?.event === "continuation").map((r: any) => r.data?.reason);
  assert.ok(reasons.includes("stale_todo"), "陈旧 todo 首次应纠正续跑一次");
  // 2026-12-24 owner：todo 陈旧且提醒过仍不刷 → 不停，改发 todo_force_refresh。
  assert.equal(last?.continue, true, "todo 陈旧时不停，继续强制刷新");
  assert.ok(reasons.includes("todo_force_refresh"), "提醒过仍陈旧应转 todo_force_refresh");
  assert.equal(receipts.filter((r: any) => r.data?.event === "decision_stop" && /unrefreshed|_stuck/.test(String(r.data?.reason))).length, 0, "不得以 todo 未对齐停止");
}
ctx.sessionManager = { getBranch: () => [] };
await emit("session_start", {});
// 清掉前面子代理用例留下的未回收状态（子代理集合是任务级，不随用户轮 reset）。
await emit("tool_execution_end", {
  toolName: "get_subagent_result",
  args: { agent_id: "4f57ee0f-8dc6-491" },
  result: { content: [{ type: "text", text: "Status: Done — 结果已回收" }] },
});

// 波次回执：todo 数量下降才算一次波次完成。
{
  const waveMsg = (n: number) => todoMsg(n, openTodos(n));
  const waveCtx = (n: number, text: string) => ({
    type: "agent_before_settle",
    outcome: "completed",
    entries: [],
    context: {
      contextMessages: [
        { role: "user", content: [{ type: "text", text: "长时间跑这个任务" }] },
        waveMsg(n),
        { role: "assistant", content: [{ type: "text", text }] },
      ],
      canContinue: true,
    },
  });
  await emit("before_agent_start", { messageType: "user", prompt: "长时间跑这个任务" });
  await emit("agent_before_settle", waveCtx(4, "第一波开始。"));
  await emit("agent_before_settle", waveCtx(2, "第一波完成，todo 已结掉两条。"));
  const waveReceipt = receipts.filter((r: any) => r.data?.event === "wave_done").at(-1);
  assert.deepEqual({ from: waveReceipt?.data?.from, to: waveReceipt?.data?.to }, { from: 4, to: 2 }, "波次回执必须记录 todo 数量下降");
  const noneReceipt = receipts.filter((r: any) => r.data?.event === "wave_none").at(-1);
  assert.ok(noneReceipt, "没推动 todo 的续跑必须标 wave_none");
}

// 长目标不再只截首 100 字，末段补充要求保留。
const longGoal = mergeTaskGoal("", `${'甲'.repeat(600)}末尾补充：包括 airM5 也要优化`);
assert.ok(longGoal.includes("包括 airM5 也要优化"), "长目标必须保留末段补充要求");
assert.ok(longGoal.includes("省略"), "超长目标应标注省略而非静默截断");

// 子代理未回收（用户 2026-10-28）：父任务不得静默 DONE。
assert.deepEqual(extractSubagentIds({ result: { content: [{ type: "text", text: "Agent started in background.\nAgent ID: 4f57ee0f-8dc6-491" }] } }), ["4f57ee0f-8dc6-491"]);
assert.deepEqual(extractSubagentIds({ result: { content: [{ type: "text", text: "no agent here" }] } }), []);
assert.equal(subagentCollected("Status: done"), true);
assert.equal(subagentCollected("<status>Done</status>"), false, "正文/通知不是原生回收头部");
assert.equal(subagentCollected("Agent is still running"), false);
assert.equal(decideContinuation({ ...base, pendingSubagents: 2 }).reason, "subagent_pending");
assert.equal(decideContinuation({ ...base, pendingSubagents: 2, subagentNudged: true }).reason, "subagent_pending");
assert.equal(
  decideContinuation({ ...base, pendingSubagents: 1, subagentNudged: true, lastText: "DONE: 全部完成。" }).reason,
  "done_with_pending_subagent",
  "子代理未回收时 DONE 必须被拦下并标注",
);

// 2026-11-28（14 天 902 次停判定实测）：子代理未回收不该把本地能推进的工作一起冻住。
// 带 pending todo 的 subagent_pending 停止有 82% 被 owner 手动「继续」；只放宽这一种，≤2 次。
assert.equal(
  decideContinuation({ ...base, pendingSubagents: 1, subagentNudged: true, pendingTodos: 3 }).reason,
  "subagent_pending_work",
);
assert.equal(
  decideContinuation({ ...base, pendingSubagents: 1, subagentNudged: true, pendingTodos: 3, subagentWorkContinues: 2 }).reason,
  "subagent_pending",
);
assert.equal(
  decideContinuation({ ...base, pendingSubagents: 1, subagentNudged: true, lastText: "下一步：修复 reddit 取数路径" }).reason,
  "subagent_pending_work",
);
assert.equal(
  decideContinuation({ ...base, pendingSubagents: 1, subagentNudged: true, lastText: "阶段汇报，没有后续动作。" }).reason,
  "subagent_pending",
);

// 2026-11-28：DONE 但正文仍写「下一步：<动作>」= 自相矛盾；owner 手动「继续」27%（无此信号 11%）。
// 先纠正一次，第二次按 DONE 收口（不无限拦）。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, lastText: "DONE: 收口。下一步：修复 reddit 取数路径" }).reason,
  "done_contradiction",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, doneContradictionNudged: true, lastText: "DONE: 收口。下一步：修复 reddit 取数路径" }).reason,
  "done",
);
assert.equal(decideContinuation({ ...base, pendingTodos: 0, lastText: "DONE: 全部完成。" }).reason, "done");

// 2026-11-28：BLOCKED + 仍有 todo + 显式下一步 → 只多发一次把不受阻部分做完；其余 BLOCKED 仍停。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, blockerNudged: true, lastText: "BLOCKED: 上游 502。下一步：修改不受阻的页面" }).reason,
  "blocker_nudge_2",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, blockerNudged: true, blockerNudges: 3, lastText: "BLOCKED: 上游 502。下一步：修改不受阻的页面" }).reason,
  "blocker",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, blockerNudged: true, lastText: "BLOCKED: 需要你确认是否删除旧数据" }).reason,
  "blocker",
);
{
  await emit("session_start", {});
  await emit("before_agent_start", { messageType: "user", prompt: "完成这个任务" });
  await emit("tool_execution_start", { toolName: "Agent", args: {}, toolCallId: "agent-1" });
  await emit("tool_execution_end", { toolName: "Agent", toolCallId: "agent-1", result: { content: [{ type: "text", text: "Agent ID: 4f57ee0f-8dc6-491" }] } });
  const first = await emit("agent_before_settle", settle("DONE: 全部完成。"));
  assert.equal(first?.continue, true, "有未回收子代理时必须先续跑回收");
  assert.match(String(first?.entries?.[0]?.content), /get_subagent_result/);
  const second = await emit("agent_before_settle", settle("DONE: 全部完成。"));
  assert.equal(second?.continue, undefined, "纠正一次仍未回收则停");
  const subReceipt = receipts.filter((r: any) => r.data?.pending_subagents?.length).at(-1);
  assert.deepEqual(subReceipt?.data?.pending_subagents, ["4f57ee0f-8dc6-491"]);
}

// /autocontinue off 后不再续跑
await commands.get("autocontinue").handler("off", ctx);
await emit("before_agent_start", { messageType: "user", prompt: "继续，直到完成" });
const afterOff = await emit("agent_before_settle", settle("阶段汇报。"));
assert.equal(afterOff, undefined);

// --- 2026-10-27 二审：检查点续跑（不是"每步停"） ---
// 纯决策：这一段执行过工具、又没有停/问/DONE 信号 → 检查点续跑
assert.equal(
  decideContinuation({ ...base, segmentTools: 3, lastText: "本轮完成两项，结果如下。" }).reason,
  "checkpoint",
);
assert.equal(
  decideContinuation({ ...base, segmentTools: 0, lastText: "本轮完成两项，结果如下。" }).reason,
  "settled",
);
assert.equal(
  decideContinuation({ ...base, segmentTools: 2, checkpointMax: 4, used: 4, lastText: "阶段汇报。" }).reason,
  "settled",
  "checkpoint cap reached",
);
assert.equal(
  decideContinuation({ ...base, segmentTools: 2, lastText: "DONE: 全部完成。" }).reason,
  "done",
);
// 2026-11-21 契约：BLOCKED 先续一次，第二次才停（2026-12-22：凭据类先走一次门分诊）
assert.equal(
  decideContinuation({ ...base, gateTriageNudged: false, segmentTools: 2, lastText: "BLOCKED: 等 owner 处理凭证。" }).reason,
  "gate_triage_credential",
);
assert.equal(
  decideContinuation({ ...base, segmentTools: 2, lastText: "BLOCKED: 等 owner 处理凭证。", gateTriageNudged: true }).reason,
  "blocker_nudge",
);
assert.equal(
  decideContinuation({ ...base, segmentTools: 2, lastText: "BLOCKED: 等 owner 处理凭证。", blockerNudged: true }).reason,
  "blocker",
);

// 口语长跑语料（实测 owner 原话）
for (const text of ["继续b不再停", "继续 b不每步停", "不每步停", "继续连接调试", "接着干", "别停", "一直做下去"]) {
  assert.equal(detectLongRunRequest(text), true, `expected long-run: ${text}`);
}
for (const text of ["继续吗？", "接着呢", "查一下磁盘占用"]) {
  assert.equal(detectLongRunRequest(text), false, `expected normal: ${text}`);
}

// 没有问号的"把决定交回 owner"也要纠正
assert.equal(detectOwnerQuestion("需要你决定接下来做哪个"), true);

// outcome:error 每个用户请求最多恢复两次（2026-11-28：50% 的 error 停止被手动「继续」）；pacing/D4/预算/墙钟仍优先。
assert.equal(decideContinuation({ ...base, outcome: "error" }).reason, "error_retry");
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true }).reason, "error_retry_2");
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true, errorNudges: 3 }).reason, "outcome:error");
for (const extra of [
  { pacingStop: true }, { authorizationAsk: true }, { used: 24 }, { elapsedMs: 121 * 60000 },
]) {
  assert.notEqual(decideContinuation({ ...base, ...extra, outcome: "error" }).reason, "error_retry");
}
for (const outcome of ["aborted", "max_turns"]) {
  assert.equal(decideContinuation({ ...base, outcome }).reason, `outcome:${outcome}`, `用户中止/上限不得被重试绕过: ${outcome}`);
}

// 端到端装配：普通任务 + 真实工具执行 → 检查点续跑一次
// （前面的子代理用例留下了未回收子代理，这里先清空，避免父任务被 subagent_pending 拦住。）
await emit("tool_execution_end", {
  toolName: "get_subagent_result",
  args: { agent_id: "4f57ee0f-8dc6-491" },
  result: { content: [{ type: "text", text: "Status: Done — 结果已回收" }] },
});
await commands.get("autocontinue").handler("on", ctx);
await emit("session_start", {});
await emit("before_agent_start", { messageType: "user", prompt: "查一下磁盘占用并汇报" });
await emit("tool_execution_end", { toolName: "bash" });
const cp = await emit("agent_before_settle", settle("已经查到：磁盘用了 60%，本轮先到这里。"));
assert.equal(cp?.continue, true, "tool work + no stop signal must continue");
assert.ok(receipts.some((r) => r.data?.event === "continuation" && r.data?.reason === "checkpoint"));
// nudge 必须带原任务锚点（防目标漂移）
assert.match(String(cp?.entries?.[0]?.content), /原任务：查一下磁盘占用并汇报/);
// 下一段没有工具执行 → 不再续跑（续跑必须由真实工作"挣得"）
const cp2 = await emit("agent_before_settle", settle("已经查到：磁盘用了 60%，本轮先到这里。"));
assert.equal(cp2, undefined, "no tool work in segment must settle");

// 反复复述同一段文本时，nudge 必须显式打断空转
await emit("before_agent_start", { messageType: "user", prompt: "继续做，不要停" });
await emit("tool_execution_end", { toolName: "bash" });
const rep1 = await emit("agent_before_settle", settle("阶段汇报：已完成 A。")); 
await emit("tool_execution_end", { toolName: "bash" });
const rep2 = await emit("agent_before_settle", settle("阶段汇报：已完成 A。"));
assert.equal(rep2?.continue, true);
assert.match(String(rep2?.entries?.[0]?.content), /禁止再复述同一段内容/);

// 用户明确要求"先停/等我回复"→ 本轮禁止续跑（尊重节奏）
assert.equal(
  decideContinuation({ ...base, pacingStop: true, segmentTools: 3, lastText: "第一步完成。" }).reason,
  "pacing_stop",
);
assert.equal(detectPacingStop("做完第一步先停下汇报，等我回复再做第二步"), true);
assert.equal(detectPacingStop("不要停，一直做完"), false);
assert.equal(detectPacingStop("不用等我确认，自己决定"), false);
assert.equal(detectPacingStop("查一下磁盘占用并汇报"), false);
assert.equal(detectPacingStop("先停用旧的扩展，再装新的"), false);
// 混合节奏指令：前段不要停但后段要求先停 → 必须停（独立复核 P1）。
assert.equal(detectPacingStop("前面不要停，做到发布前先停，等我确认"), true);
assert.equal(detectPacingStop("一路做完，上线前先停一下"), true);
assert.equal(detectPacingStop("别停，全部做完"), false);

// 授权门问句必须独立停止，不能被 long_run/pending_todos 续跑（独立复核 P1）。
assert.equal(detectAuthorizationAsk("这一步要发布吗？等你确认"), true);
assert.equal(detectAuthorizationAsk("请提供 NAS 登录路径"), true);
assert.equal(detectAuthorizationAsk("已发布到线上，回执 200"), false);
assert.equal(detectAuthorizationAsk("磁盘占用已查完"), false);
// 2026-10-31 airM5 实测误判：D4 词只出现在陈述句里，交回句是 D0 技术问题 → 不硬停，走 owner_question 纠正
{
  const reportThenAsk = "两支 EN 已发布，4 支 NOT_FOUND 是有账本记录的删除。要不要我把这条写进 N2I 的水印门脚本，让它自动走 vision 端点留证？";
  assert.equal(detectAuthorizationAsk(reportThenAsk), false);
  assert.equal(detectOwnerQuestion(reportThenAsk), true);
  const docAsk = "lease 已释放，三顾问已够出结论。要不要我现在写这份文档？";
  assert.equal(detectAuthorizationAsk(docAsk), false);
  assert.equal(detectOwnerQuestion(docAsk), true);
  // 交回句本身含 D4 → 仍然硬停
  assert.equal(detectAuthorizationAsk("报告已写完。要不要我把旧频道的 4 支稿子删除？"), true);
  assert.equal(detectOwnerQuestion("报告已写完。要不要我把旧频道的 4 支稿子删除？"), false);
  assert.equal(detectAuthorizationAsk("改动已提交。\n这一步要发布吗"), true);
}
// 2026-11-21 契约：D4 交接先续一次（不受阻部分可做），第二次才停
assert.equal(
  decideContinuation({ ...base, authorizationAsk: true, longRunRequested: true, segmentTools: 5, lastText: "是否要发布？" }).reason,
  "authorization_ask_nudge",
);
assert.equal(
  decideContinuation({ ...base, authorizationAsk: true, longRunRequested: true, segmentTools: 5, authAskNudged: true, lastText: "是否要发布？" }).reason,
  "authorization_ask",
);

// 声称"已验证"但没跑过验收命令 → 先补验收
assert.equal(
  decideContinuation({
    ...base,
    dirty: true,
    verified: false,
    segmentTools: 0,
    lastText: "▸ 验证：三个文件已 cat 回读，内容正确。",
  }).reason,
  "verify_first",
);
assert.equal(
  decideContinuation({
    ...base,
    dirty: true,
    verified: false,
    verifyNudged: true,
    segmentTools: 0,
    lastText: "▸ 验证：三个文件已 cat 回读，内容正确。",
  }).reason,
  "settled",
);
assert.equal(
  decideContinuation({ ...base, dirty: false, segmentTools: 0, lastText: "▸ 验证：已确认。" }).reason,
  "settled",
);

// 无 todo 刷新真实形态：24 次非 todo 工具后限次纠正，list 不续命；正常语义更新恢复。
{
  await emit("session_start", {});
  await emit("before_agent_start", { messageType: "user", prompt: "全自动完成任务" });
  const transcript: any[] = [{ role: "user", content: "全自动完成任务" }, todoMsg(1, openTodos(2))];
  const snapshot = () => ({ ...settle("继续本波执行。"), context: {
    contextMessages: [...transcript, { role: "assistant", content: "继续本波执行。" }], canContinue: true,
  } });
  transcript.push(...workMessages());
  assert.equal((await emit("agent_before_settle", snapshot()))?.continue, true);
  assert.equal(receipts.at(-2)?.data.reason, "stale_todo");
  transcript.push(todoMsg(2, openTodos(2)), ...workMessages(2));
  assert.equal((await emit("agent_before_settle", snapshot()))?.continue, true, "完全不刷新/重复 list 不停，强制刷新");
  assert.equal(receipts.at(-2)?.data.reason, "todo_force_refresh");
  const nextTasks = openTodos(2);
  nextTasks[0].status = "completed";
  nextTasks[1].status = "in_progress";
  transcript.push(todoMsg(3, nextTasks));
  assert.equal((await emit("agent_before_settle", snapshot()))?.continue, true);
  assert.equal(receipts.at(-2)?.data.reason, "pending_todos", "真实语义更新后允许继续下一波");
  // 已被压缩的上下文没有 todo，当前分支仍然不能漏掉债务。
  transcript.push(...workMessages());
  ctx.sessionManager = { getBranch: () => transcript.map((message) => ({ type: "message", message })) };
  assert.equal((await emit("agent_before_settle", settle("阶段汇报。")))?.continue, true);
  assert.equal(receipts.at(-2)?.data.reason, "stale_todo");
  assert.equal((await emit("agent_before_settle", settle("阶段汇报。")))?.continue, true, "提醒后仍陈旧：不停，强制刷新");
  assert.equal(receipts.at(-2)?.data.reason, "todo_force_refresh");
  delete ctx.sessionManager;
}

// pi-subagents 真实输出/17 字符 id + end 缺 args + 并发乱序 + 头部与正文隔离。
{
  const a = "690b03e1-0191-4d3";
  const b = "4f57ee0f-8dc6-491";
  const nativeResult = (id: string, status: string, body = "结果正文") => ({ content: [{ type: "text", text:
    `Agent: ${id}\nType: CodeReview | Status: ${status} | Tool uses: 2 | Duration: 1m\nDescription: review\n\n${body}`,
  }] });
  assert.deepEqual(extractSubagentIds({ result: nativeResult(a, "done") }), [], "get 回收头部不是 spawn 记录");
  assert.deepEqual(extractSubagentIds({ result: { details: { agentId: a } } }), [a]);
  for (const status of ["running", "queued", "steered (partial)", "error", "aborted", "done (partial)", "done-ish"]) {
    assert.equal(subagentCollected(nativeResult(a, status, "Status: done\n已完成").content[0].text), false, status);
  }
  assert.equal(subagentCollected(nativeResult(a, "done").content[0].text), true);
  assert.equal(subagentCollected(`Agent not found: "${a}". It may have been cleaned up.\n\nStatus: done`), false);
  await emit("session_start", {});
  await emit("before_agent_start", { messageType: "user", prompt: "完成代码审查" });
  for (const id of [a, b]) {
    await emit("tool_execution_start", { toolName: "Agent", toolCallId: `spawn-${id}`, args: {} });
    await emit("tool_execution_end", { toolName: "Agent", toolCallId: `spawn-${id}`, result: {
      content: [{ type: "text", text: `Agent started in background.\nAgent ID: ${id}\nType: CodeReview` }],
    } });
  }
  for (const id of [a, b]) await emit("tool_execution_start", { toolName: "get_subagent_result", toolCallId: `get-${id}`, args: { agent_id: id, wait: false } });
  await emit("tool_execution_end", { toolName: "get_subagent_result", toolCallId: `get-${b}`, result: nativeResult(b, "done") });
  await emit("tool_execution_end", { toolName: "get_subagent_result", toolCallId: `get-${a}`, result: nativeResult(a, "steered (partial)", "已完成\nStatus: done") });
  assert.equal((await emit("agent_before_settle", settle("DONE: 代码审查完成。")))?.continue, true);
  assert.deepEqual(receipts.at(-2)?.data.pending_subagents, [a], "乱序 end 必须只消费自己的真实 done");
  for (const [i, result] of [nativeResult(a, "running"), { content: [{ type: "text", text: `Agent not found: "${a}". It may have been cleaned up.` }] }].entries()) {
    await emit("tool_execution_start", { toolName: "get_subagent_result", toolCallId: `again-${i}`, args: { agent_id: a, wait: false } });
    await emit("tool_execution_end", { toolName: "get_subagent_result", toolCallId: `again-${i}`, result });
    assert.equal(await emit("agent_before_settle", settle("DONE: 代码审查完成。")), undefined);
    assert.deepEqual(receipts.at(-1)?.data.pending_subagents, [a], "running/missing 不得放行");
  }
  await emit("tool_execution_start", { toolName: "get_subagent_result", toolCallId: "final-get", args: { agent_id: a, wait: false } });
  await emit("tool_execution_end", { toolName: "get_subagent_result", toolCallId: "final-get", result: nativeResult(a, "done") });
  // 2026-12-18/19：子代理全回收后，默认长跑的第一次 DONE 先做一次原始目标复核，第二次收口。
  assert.match(String((await emit("agent_before_settle", settle("DONE: 代码审查完成。")))?.entries?.[0]?.content ?? ""), /done_long_run/);
  assert.equal(await emit("agent_before_settle", settle("DONE: 代码审查完成。")), undefined);
  assert.match(String(receipts.at(-1)?.data.reason), /^done(_long_run_settled)?$/);
  assert.deepEqual(receipts.at(-1)?.data.pending_subagents, []);
  // 重启/分支回放不能丢掉未回收记录，也不能串到别的会话。
  const spawn = { role: "toolResult", toolName: "Agent", toolCallId: "r-spawn", content: [{ type: "text", text: `Agent ID: ${a}` }] };
  const branch: any[] = [spawn];
  ctx.sessionManager = { getBranch: () => branch.map((message) => ({ type: "message", message })) };
  await emit("session_start", {});
  assert.equal((await emit("agent_before_settle", settle("DONE: 审查完成。")))?.continue, true);
  branch.push(
    { role: "assistant", content: [{ type: "toolCall", id: "r-get", name: "get_subagent_result", arguments: { agent_id: a, wait: false } }] },
    { role: "toolResult", toolName: "get_subagent_result", toolCallId: "r-get", ...nativeResult(a, "done") },
  );
  await emit("session_start", {});
  assert.equal(await emit("agent_before_settle", settle("DONE: 审查完成。")), undefined);
  assert.deepEqual(receipts.at(-1)?.data.pending_subagents, []);
  delete ctx.sessionManager;
}

// end(outcome:error) 装配不能发 error_retry，pacing/D4 同样停。
await emit("session_start", {});
await emit("before_agent_start", { messageType: "user", prompt: "先停，等我确认" });
assert.equal(await emit("agent_before_settle", { ...settle("NEED_DECISION: 等授权发布"), outcome: "error" }), undefined);
// pacing/D4 先于 error_retry：有 pacing 锁时停因是 pacing_stop，不发 error_retry。
assert.equal(receipts.at(-1)?.data.reason, "pacing_stop");
console.log("PASS: auto-continue semantic todo/no-refresh, native subagent lifecycle/replay, error fail-closed, checkpoint and verification gates");

// 项目级陈旧判据：同一项目内连续 12 次非 todo 工具而 todo 没动 → 陈旧（跨项目不互相拖累）。
{
  const todoResult = (tasks: any[]) => ({
    role: "toolResult", toolName: "todo", isError: false, details: { tasks },
  });
  const tasks = [
    { id: 1, status: "in_progress", subject: "改 A" },
    { id: 2, status: "pending", subject: "改 B" },
  ];
  const bashIn = (dir: string) => ({ role: "toolResult", toolName: "bash", isError: false, arguments: { cwd: dir } });
  const msgs = [{ role: "user", content: "在项目 P 里干活" }, todoResult(tasks)];
  for (let i = 0; i < 12; i += 1) msgs.push(bashIn("/Volumes/S/Workplace/P"));
  const sameProject = todoStaleness(msgs, "/Volumes/S/Workplace/P");
  assert.equal(sameProject.pending, 2);
  assert.equal(sameProject.projectTools, 12);
  // 2026-11-12：项目级陈旧阈值 12→24（与 bin/todo_hygiene_audit.py 同源），12 次不再算陈旧。
  assert.equal(sameProject.stale, false, "12 次还没到项目级陈旧阈值 24");
  for (let i = 0; i < 12; i += 1) msgs.push(bashIn("/Volumes/S/Workplace/P"));
  const deeper = todoStaleness(msgs, "/Volumes/S/Workplace/P");
  assert.equal(deeper.projectTools, 24);
  assert.equal(deeper.stale, true, "同一项目内 24 次工具没刷 todo 必须判陈旧");
  // 另建一份只含 12 次的样本，验证跨项目不互相拖累（msgs 已被上面加到 24）。
  const crossMsgs = [{ role: "user", content: "在项目 P 里干活" }, todoResult(tasks)];
  for (let i = 0; i < 12; i += 1) crossMsgs.push(bashIn("/Volumes/S/Workplace/P"));
  const otherProject = todoStaleness(crossMsgs, "/Volumes/S/Workplace/Q");
  assert.equal(otherProject.projectTools, 0);
  assert.equal(otherProject.stale, false, "别的项目里干活不应拖累本项目 todo");
  assert.equal(projectOf({ args: { path: "/Volumes/S/Workplace/P/src/a.ts" } }), "/Volumes/S/Workplace/P/src");
  assert.equal(projectOf({ args: {} }), "");
}

// 2026-11-01 运行记录审计回归：3 天 17 次 done_unverified 停机中 15 次误判（验收已跑但旧正则没认出）。
// 旧 `curl\s` + `\b` 组合永不匹配（\s 到非词字符无边界）；补 bun/grep -c/rg -c/.sh 脚本/python3 heredoc/md5。
{
  const mustMatch: Array<[string, string]> = [
    ["curl 探活", "curl -s -m 8 -X POST http://localhost:3210/mcp"],
    ["管道中 curl", "cd /tmp && curl -s -o /tmp/f x"],
    ["bun test", "bun test tests/a.test.ts"],
    ["bun x tsc", "bun x tsc --noEmit x.ts"],
    ["产物回读 grep -c", 'echo 终验; grep -c "key" reports/daily.md'],
    ["rg -c", "rg -c pattern file"],
    ["验收脚本", "bash ops/post-deploy-verify.sh 2>&1 | tail -1"],
    ["sh 脚本", "sh scripts/verify.sh"],
    ["python3 heredoc", "python3 - <<'PY'\nprint(1)"],
    ["python3 -c", "python3 -c 'import x'"],
    ["md5", "md5 -q build/artifact"],
    ["node --check", "node --experimental-strip-types --check a.ts"],
  ];
  for (const [name, cmd] of mustMatch)
    assert.equal(VERIFY_COMMAND.test(cmd), true, `VERIFY_COMMAND 应认出${name}: ${cmd}`);
  const nonVerify = ["git status", "git add reports/", "ls -la", "echo hi"];
  for (const cmd of nonVerify) assert.equal(VERIFY_COMMAND.test(cmd), false, `非验收不应误判: ${cmd}`);
}
console.log("PASS: VERIFY_COMMAND 覆盖真实验收形态（curl/bun/回读/脚本/heredoc），非验收不误判");

// 2026-12-20：DONE 但外部进程仍在跑（Mac R-20261220-28-air 回放：DONE 后裸继续 20 抽 14 条 done_premature）。
{
  const real = [
    "DONE: 06:37 现场：round=46 @06:33:08 rc=0，driver pid 69356 仍在运行，deadline 07:00 自行退出。",
    "DONE: 已补齐 Mac 决策记录。训练还在跑（epoch 3/10），结果出来再对比。",
    "DONE: 目录登记已完成并通过机检验收；HF 仓库分片下载仍在进行（约 83%）。",
  ];
  for (const t of real) {
    const d = decideContinuation({ ...base, lastText: t, pendingTodos: 0 });
    assert.equal(d.reason, "done_still_running", t);
    assert.equal(d.action, "continue");
    // 纠正过一次 → 正常收口
    assert.equal(decideContinuation({ ...base, lastText: t, pendingTodos: 0, doneRunningNudged: true }).reason, "done");
    // 已登记后台任务 → 不纠正（事件会唤醒）；2026-12-22 起按等待停（状态显示自动唤醒），不当完成
    assert.equal(decideContinuation({ ...base, lastText: t, pendingTodos: 0, bgRunning: 1 }).action, "stop");
    assert.ok(["done", "bg_wait"].includes(decideContinuation({ ...base, lastText: t, pendingTodos: 0, bgRunning: 1 }).reason));
  }
  // 真完成的 DONE 不误拦（含「运行」「进程」等词但不是仍在跑）
  const finished = [
    "DONE: 3 个真故障已修并验收通过（weibo 200/item、fxpeek 200/TWD），进程已退出 rc=0。",
    "DONE: 一张对比图已发到你手机（Telegram message_id 341）。",
    "DONE: 运行 run_extension_tests.sh → ALL GREEN（node:50 files）。",
    "DONE: 网关已 kickstart，`launchctl list` PID 25689 存活，Telegram 18:26 Connected。",
    "DONE: 交接要点：训练中断于 209/2500，200 步 checkpoint 已保存，WP 开机后可续。",
    "DONE: 整夜值守收口——夜窗已于 07:00 结束，无遗留等待进程。",
    "DONE: 根因写入决策；launchd job 仍在，guard 已拉起；Mac 侧同步项仍在待办列表。",
  ];
  for (const t of finished)
    assert.equal(decideContinuation({ ...base, lastText: t, pendingTodos: 0 }).reason, "done", t);
  // D4 不受影响
  assert.notEqual(decideContinuation({ ...base, lastText: "NEED_DECISION: 训练仍在跑，是否公开发布模型？", pendingTodos: 0 }).reason,
    "done_still_running");
}
console.log("PASS: DONE 但进程仍在跑 → 纠正一次去 bg_watch；已登记/真完成/D4 不拦");

// 2026-12-20 research_skipped：Mac 7 天 owner 81 轮要搜/调研，只有 25 轮真调检索工具。
{
  const m = await import("../extensions/auto-continue.ts");
  // 真实漏搜原句（Mac 会话）→ 外搜意图
  for (const q of ["你搜索下 TK 爆款的参考内容", "你搜索下是否有成功的应用和版本，插件了", "你也搜索下如何达到 claude 的任务控制能力",
                   "你把 RSI 体系搜索增长，然后四方会审审计", "包括搜索同类型的视频表现，diff 我们的差距再形成策略", "你看下 SOTA 的水平"])
    assert.equal(m.detectResearchAsk(q), true, q);
  // 长派单卡里明确要求外搜仍算
  assert.equal(m.detectResearchAsk("背景说明。".repeat(100) + "请搜索同类开源实现并对比。"), true);
  // 本地检索 / 无检索意图 → 不算
  for (const q of ["你看下本地大脑，之前有做过共识，你搜索下各种记录和记忆", "调用华为手机发布，发布最新的 workusa", "你先 操作 iPHone 发布最新跳舞任务",
                   "搜一下日志里 429 出现几次", "继续", "你回到 spark 管理和日志啊，你看下哪里是上游",
                   "你是 growth-first 早班执行器派来的执行者，当前目录是 /x。" + "背景：对标站点与上游数据源已登记。".repeat(30)])
    assert.equal(m.detectResearchAsk(q), false, q);
  // 检索工具识别：MCP 名 / codemode / bash 脚本
  assert.equal(m.isResearchCall("mcp__agent_reach_search__search_reach", {}), true);
  assert.equal(m.isResearchCall("market_recall", {}), true);
  assert.equal(m.isResearchCall("bash", { command: "python3 ~/.agents/skills/agent-reach/scripts/deep_research.py --query x" }), true);
  assert.equal(m.isResearchCall("bash", { command: "grep -rn foo /Volumes/S/Workplace" }), false);
  assert.equal(m.isResearchCall("read", { path: "agent-reach/SKILL.md" }), false);
  const done = "DONE: 方案已整理，见下。";
  const r = (x: any) => decideContinuation({ ...base, pendingTodos: 0, lastText: done, ...x });
  assert.equal(r({ researchAsked: true, researchUsed: false }).reason, "research_skipped");
  assert.equal(r({ researchAsked: true, researchUsed: false }).action, "continue");
  // 纠正过一次 / 调过检索 / 没要求 / 写明未外搜原因 → 不拦
  assert.notEqual(r({ researchAsked: true, researchUsed: false, researchNudged: true }).reason, "research_skipped");
  assert.notEqual(r({ researchAsked: true, researchUsed: true }).reason, "research_skipped");
  assert.notEqual(r({ researchAsked: false }).reason, "research_skipped");
  assert.notEqual(r({ researchAsked: true, lastText: "DONE: 已改好。未外搜：只关本机配置。" }).reason, "research_skipped");
  // D4 不受影响
  assert.notEqual(decideContinuation({ ...base, researchAsked: true, lastText: "NEED_DECISION: 是否付费订阅该数据源？" }).reason, "research_skipped");
  assert.match(nudge(1, 40, "research_skipped", {}), /market_recall[\s\S]*search_reach/);
}
{
  const m = await import("../extensions/auto-continue.ts");
  // 2026-12-20：继承的 PI_AUTO_CONTINUE=off 可被覆盖文件解除；owner 手动切过、或内容不是 auto 都不解除
  assert.equal(m.envOverrideActive("off", false, false, "auto\n"), true);
  assert.equal(m.envOverrideActive("off", true, false, "auto"), false);
  assert.equal(m.envOverrideActive("off", false, false, "off"), false);
  assert.equal(m.envOverrideActive("auto", false, false, "auto"), false);
  assert.equal(m.envOverrideActive("off", false, true, "auto"), false);
}
{
  const m = await import("../extensions/auto-continue.ts");
  // 2026-12-20 停/续裁判：只裁 done/blocker 类；NEED_DECISION / 授权 / D4 收口行不进裁判
  assert.equal(m.judgeEligible("done", "DONE: 改好了", false), true);
  assert.equal(m.judgeEligible("blocker", "BLOCKED: 引擎报错", false), true);
  assert.equal(m.judgeEligible("done", "NEED_DECISION: 是否付费订阅？", false), false);
  assert.equal(m.judgeEligible("done", "DONE: 待你授权发布", false), false);
  assert.equal(m.judgeEligible("blocker", "BLOCKED: x", true), false);
  assert.equal(m.judgeEligible("disabled", "DONE: x", false), false);
  assert.equal(m.judgeEligible("stop_latched", "DONE: x", false), false);
  assert.deepEqual(m.parseJudgeVerdict('好的 {"verdict":"continue","next":"跑验收命令","why":"未验证"}'), { verdict: "continue", next: "跑验收命令", why: "未验证" });
  assert.equal(m.parseJudgeVerdict('{"verdict":"maybe"}'), null);
  assert.equal(m.parseJudgeVerdict("no json"), null);
  assert.match(m.buildJudgePrompt("修好 X", "DONE: 已修"), /【owner 目标】\n修好 X[\s\S]*DONE: 已修/);
  assert.match(nudge(1, 40, "judge_continue", { judgeNext: "跑 pytest 验收" }), /下一步：跑 pytest 验收/);
}
console.log("PASS: owner 要搜却没搜 → 纠正一次去 market_recall/search_reach；本地搜索/已搜/豁免/D4 不拦");

// 2026-12-19：后台等待 —— 12-14 Spark 下载会话 10 次「BLOCKED: 等传输」后 owner 手打「继续」。
{
  const dl = "▸ 待完成 • 下载完成后建立车道并探活\nBLOCKED: 双机各需下载 426.1G，预计还需约 12 小时；这是传输时间，并非技术障碍。";
  // 没登记后台等待 → 先纠正去登记 bg_watch（不是直接停、也不是 blocker_nudge）
  assert.equal(decideContinuation({ ...base, lastText: dl }).reason, "wait_register");
  assert.equal(decideContinuation({ ...base, lastText: dl }).action, "continue");
  // 纠正过一次 → 回到原 blocker 规则
  assert.equal(decideContinuation({ ...base, lastText: dl, waitRegisterNudged: true }).reason, "blocker_nudge");
  // 已有后台任务在跑 → 安静停（事件会唤醒），不逼续跑
  assert.equal(decideContinuation({ ...base, lastText: dl, bgRunning: 1 }).reason, "bg_wait");
  assert.equal(decideContinuation({ ...base, lastText: dl, bgRunning: 1 }).action, "stop");
  // D4 真门不受影响：NEED_DECISION 不会被当成等待
  const d4 = "NEED_DECISION: 下载完成后是否公开发布？";
  assert.notEqual(decideContinuation({ ...base, lastText: d4, bgRunning: 1 }).reason, "bg_wait");
  assert.notEqual(decideContinuation({ ...base, lastText: d4 }).reason, "wait_register");
  // 非等待型 BLOCKED 仍走原规则
  assert.equal(decideContinuation({ ...base, lastText: "BLOCKED: 引擎报 UnsupportedDType" }).reason, "blocker_nudge");
  // 非 BLOCKED 收尾 + 后台在跑 + pending todo → bg_wait（不再 pending_todos 续跑去轮询）
  assert.equal(decideContinuation({ ...base, lastText: "已登记 bg_watch，等下载完成。", pendingTodos: 2, bgRunning: 1 }).reason, "bg_wait");
  // 写 DONE 时后台任务不拦收口判定
  assert.notEqual(decideContinuation({ ...base, lastText: "DONE: 全部验收", pendingTodos: 0, bgRunning: 1 }).reason, "bg_wait");
}

// 2026-12-19 MVP-1 证据型 DONE：同代次最后一次验收失败 → 「无需验收」解释也不能放行。
{
  const t = "DONE: 改好了（纯配置改动，无需验收）。";
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, dirty: true, verified: false, verifyFailed: true, lastText: t }).reason, "verify_first");
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, dirty: true, verified: false, verifyFailed: true, verifyNudged: true, lastText: t }).reason, "done_verify_failed");
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, dirty: true, verified: false, verifyFailed: true, verifyNudged: true, lastText: t }).action, "stop");
  // 长跑轮也一样，失败证据优先于 done_long_run
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, longRunRequested: true, dirty: true, verifyFailed: true, lastText: "DONE: ok" }).reason, "verify_first");
  // 没有失败证据：原规则不变
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, dirty: true, verified: false, lastText: t }).reason, "done");
  assert.match(nudge(1, 40, "verify_first", { verifyFailedCommand: "npm test" }), /上一条验收命令失败[\s\S]*npm test/);
}

// 2026-12-19 MVP-3/4：todo 提醒默认不渲染给 owner；状态栏停因说人话
{
  const m = await import("../extensions/auto-continue.ts");
  assert.equal(m.TODO_NUDGE_DISPLAY, process.env.PI_TODO_NUDGE_DISPLAY === "1");
  assert.equal(m.stopLabel("bg_wait"), "后台等待中（完成会自动唤醒）");
  assert.equal(m.stopLabel("done_verify_failed"), "验收失败");
  assert.equal(m.stopLabel("weird_code"), "weird_code");
}

// 2026-12-22 自动轮转：新会话第一句带交接与续跑指令
import { rotateResumePrompt as _rrp } from "../extensions/auto-continue.ts";
{
  const p = _rrp("# 交接\n目标：清理存储\n- [pending] 清 NAS 快照", "/x/handoff/abc.md");
  assert.match(p, /自动轮转续接/);
  assert.match(p, /DONE:\/BLOCKED:\/NEED_DECISION:/);
  assert.match(p, /\/x\/handoff\/abc\.md/);
  assert.match(p, /清 NAS 快照/);
  assert.ok(_rrp("x".repeat(20000), "p").length < 12400);
  console.log("PASS: 自动轮转续接提示带交接与收口要求");
}

// 2026-12-22：DONE 在等 / DONE 列剩余项（原文取自 Mac 12-21 会话，owner 随后都打了「继续」或催促）
{
  const waitDone = "DONE: 两个后台 bg_watch 均正常：bg-mxwjj01n-6b4gu4（RSI 周轮完成探测）running/pid 40207/timeout 3h，未触发；无超时无失败信号，等唤醒。";
  assert.equal(decideContinuation({ ...base, lastText: waitDone, pendingTodos: 0, bgRunning: 2 }).reason, "bg_wait");
  const resid = "DONE: P1-1 已完成——单测 5 passed，审计通过；四方会审的 P0 和 P1 项均已处理完毕，只剩 gemini/deepseek 通道修复与 WP 第三轮 watch 等待唤醒。";
  assert.equal(decideContinuation({ ...base, lastText: resid, pendingTodos: 0 }).reason, "done_residual");
  assert.notEqual(decideContinuation({ ...base, lastText: resid, pendingTodos: 0, doneResidualNudged: true }).reason, "done_residual");
  const resid2 = "DONE: WP 探测已核对，audit ok；其余开放卡均为 engine/lane 派单，不在本轮授权内。";
  assert.equal(decideContinuation({ ...base, lastText: resid2, pendingTodos: 0 }).reason, "done_residual");
  // 剩余项挡在 D4 / 时间窗上：不催
  assert.notEqual(decideContinuation({ ...base, lastText: "DONE: 其余一项未做：需付费开通 Ads，待 owner 授权。", pendingTodos: 0 }).reason, "done_residual");
  assert.notEqual(decideContinuation({ ...base, lastText: "DONE: 11 项完成，只剩 #8 等 12-27 时间窗后复测。", pendingTodos: 0 }).reason, "done_residual");
  // 干净 DONE 不受影响
  assert.notEqual(decideContinuation({ ...base, lastText: "DONE: 全部验收，测试 670 passed。", pendingTodos: 0 }).reason, "done_residual");
  console.log("PASS: DONE 在等后台→bg_wait；DONE 列非 D4 剩余项→纠正一次；D4/时间窗/干净 DONE 不拦");
}

// 2026-12-22 自主运行：时间盒 / 门分诊 / 收口落盘（原文取自 Mac 12-21 owner 与 Pi 的对话）
import { parseRunUntil as _pru, gateTriageKind as _gtk, isCloseoutCall as _icc } from "../extensions/auto-continue.ts";
{
  const now = new Date(2026, 11, 21, 14, 2, 0);
  const h = (ms: number | null) => (ms ? Math.round((ms - now.getTime()) / 60000) : null);
  assert.equal(h(_pru("你就自主迭代2小时", now)), 120);
  assert.equal(h(_pru("继续迭代 2、 小时吧", now)), 120);
  assert.equal(h(_pru("你自己再迭代修复优化管线，2 小时吧", now)), 120);
  assert.equal(h(_pru("继续迭代半小时", now)), 30);
  const e8 = _pru("将上面的过程编排成自我驱动的任务，一直执行到晚上 8 点", now)!;
  assert.equal(new Date(e8).getHours(), 20); assert.equal(new Date(e8).getDate(), 21);
  const mor = _pru("y轮询跑到明天早上啊", now)!;
  assert.equal(new Date(mor).getDate(), 22); assert.equal(new Date(mor).getHours(), 8);
  assert.ok(_pru("迭代到明天早上看结果", now));
  assert.equal(_pru("RUN_UNTIL: 2026-12-22T00:00:00.000Z（时间盒沿用）", now), Date.parse("2026-12-22T00:00:00.000Z"));
  // 不是时间盒
  assert.equal(_pru("GPU 需要 2 点前关机", now), null);
  assert.equal(_pru("你看下这 3 小时的日志", now), null);
  assert.equal(_pru("刷新 to do，完成所有的优化", now), null);
  console.log("PASS: 时间盒从 owner 原话解析（N 小时/到晚上 8 点/到明早/RUN_UNTIL），非时间盒不误判");
}
{
  const T = Date.now();
  const ru = { runUntilMs: T + 3600_000, nowMs: T, longRunRequested: true };
  // 时间盒内 DONE 不 settle、不吃 budget/墙钟
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "DONE: P1 完成，测试 12 passed。", pendingTodos: 0, doneLongRunContinues: 3 }).reason, "run_until");
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "DONE: 全部完成。", pendingTodos: 0, used: 999, budget: 40 }).reason, "run_until");
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "DONE: 候选已穷尽：A 已做，B 卡付费门。", pendingTodos: 0 }).reason, "run_until_exhausted");
  // 熔断仍在
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "DONE: x", pendingTodos: 0, noProgress: 5 }).reason, "no_progress");
  // 非 D4 的 BLOCKED 换下一项（已过两次纠正）
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "BLOCKED: hidagent 9 次重连仍掉线", pendingTodos: 0, blockerNudged: true, blockerNudges: 9, gateTriageNudged: true }).reason, "run_until_next");
  // 到点后照旧
  assert.equal(decideContinuation({ ...base, runUntilMs: T - 1, nowMs: T, longRunRequested: true, lastText: "DONE: x", pendingTodos: 0, doneLongRunContinues: 1 }).reason, "done_long_run_settled");
  console.log("PASS: 时间盒内 DONE→换下一项、不受 budget/墙钟；穷尽/无进展/到点照停");
}
{
  const cf = "NEED_DECISION: 需要 owner 把有 Zone:Cache Rules:Edit 权限的 Cloudflare API token 贴出来，或放到 ~/.config/fxpeek/cloudflare.env，我就能在 Air 上直接写规则。";
  assert.equal(_gtk(cf), "credential");
  const login = "BLOCKED: 需在真 GUI 窗口过验证或人工在 claude.ai 处理，之后重跑即可（headless Chrome 被 Cloudflare 判机器人，需要你登录）。";
  assert.equal(_gtk(login), "credential");
  const revert = "NEED_DECISION: 授权 B1+B2+B3（revert `cache.json` 回 HEAD da05f10、给 `reach_rsi_round.py` 加 shadow-only 默认、接 Evaluation Integrity manifest）。";
  assert.equal(_gtk(revert), "no_object");
  assert.equal(_gtk("NEED_DECISION: 需要 owner 授权付费开通 Google Ads（$50/月）。"), null);
  assert.equal(_gtk("NEED_DECISION: 请 owner 授权删除 NAS 上 3 个旧模型权重。"), null);
  assert.equal(_gtk("DONE: 全部验收。"), null);
  const r1 = decideContinuation({ ...base, gateTriageNudged: false, lastText: cf, pendingTodos: 0, authorizationAsk: true });
  assert.equal(r1.reason, "gate_triage_credential");
  const r2 = decideContinuation({ ...base, lastText: cf, pendingTodos: 0, authorizationAsk: true, gateTriageNudged: true });
  assert.notEqual(r2.reason, "gate_triage_credential");
  assert.equal(decideContinuation({ ...base, gateTriageNudged: false, lastText: revert, pendingTodos: 0 }).reason, "gate_triage_object");
  // 真付费门不分诊
  assert.notEqual(decideContinuation({ ...base, gateTriageNudged: false, lastText: "NEED_DECISION: 需要 owner 授权付费开通 Google Ads。", pendingTodos: 0, authorizationAsk: true }).reason.startsWith("gate_triage"), true);
  // 禁令锁优先
  assert.equal(decideContinuation({ ...base, gateTriageNudged: false, lastText: cf, pendingTodos: 0, stopLatched: true }).reason, "stop_latched");
  console.log("PASS: 门分诊——登录/凭据/权限与「授权 非D4对象」先自查一次；付费/删除真门与禁令照停");
}
{
  const d = "DONE: fxpeek P2-1 已完成，测试 8 passed。";
  assert.equal(decideContinuation({ ...base, lastText: d, pendingTodos: 0, dirty: true, verified: true, requestTools: 40 }).reason, "done_closeout");
  assert.notEqual(decideContinuation({ ...base, lastText: d, pendingTodos: 0, dirty: true, verified: true, requestTools: 40, closeoutWritten: true }).reason, "done_closeout");
  assert.notEqual(decideContinuation({ ...base, lastText: d, pendingTodos: 0, dirty: true, verified: true, requestTools: 5 }).reason, "done_closeout");
  assert.notEqual(decideContinuation({ ...base, lastText: d + " 未落盘：一次性排查。", pendingTodos: 0, dirty: true, verified: true, requestTools: 40 }).reason, "done_closeout");
  assert.notEqual(decideContinuation({ ...base, lastText: d, pendingTodos: 0, dirty: true, verified: true, requestTools: 40, closeoutNudged: true }).reason, "done_closeout");
  assert.ok(_icc("bash", { command: "cat >> /Volumes/S/Workplace/agent-factory/growth-first/docs/decisions/log.jsonl <<EOF" }));
  assert.ok(_icc("write", { path: "/Volumes/S/Workplace/s8-ops/docs/decisions/2026-12-22-x.md" }));
  assert.ok(_icc("memory_write", {}));
  assert.ok(!_icc("bash", { command: "python3 -m pytest -q" }));
  console.log("PASS: 改过东西的实质任务 DONE 前先落盘一次（有落盘/豁免/小任务不拦）");
}
{
  // RPC 实测回归：时间盒内 done_unverified 不结束整个盒子
  const T = Date.now(); const ru = { runUntilMs: T + 600_000, nowMs: T, longRunRequested: true };
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "DONE: 13:14:02（回读 times.txt）", pendingTodos: 0, dirty: true, verified: false, verifyNudged: true }).reason, "run_until_verify");
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "DONE: x", pendingTodos: 2, doneWithPendingNudged: true }).reason, "run_until");
  const waveContinue = decideContinuation({ ...base, ...ru, lastText: "DONE: x", pendingTodos: 0, waveNoneStreak: 2, longRunRequested: true });
  assert.equal(waveContinue.action, "continue", "2026-12-24/25 owner：todo 未对齐不许停，wave_none 不熔断");
  assert.equal(waveContinue.reason, "todo_force_refresh");
  const waveCheckpoint = decideContinuation({ ...base, ...ru, lastText: "阶段汇报。", pendingTodos: 0, segmentTools: 2, waveNoneStreak: 2 });
  assert.equal(waveCheckpoint.action, "continue", "checkpoint 后的 wave_none 同样只转刷新提示");
  assert.equal(waveCheckpoint.reason, "todo_force_refresh");
  assert.equal(decideContinuation({ ...base, ...ru, lastText: "x", pendingTodos: 0, stopLatched: true }).reason, "stop_latched");
  assert.equal(decideContinuation({ ...base, runUntilMs: T - 1, nowMs: T, lastText: "DONE: x", pendingTodos: 0, dirty: true, verified: false, verifyNudged: true }).reason, "done_unverified");
  console.log("PASS: 时间盒内单项未验收/有 todo 不结束盒子；熔断/禁令/到点照停");
}

// 2026-12-24 长任务三处：等后台时并行做无关未办项 / 长跑 DONE 复核最多 3 次且要挣得 / 遗留词识别。
{
  const { bgWaitOrParallel, RESIDUAL } = await import("../extensions/auto-continue.ts");
  const waitTxt = "• 待验证：部署仍等 bg_watch `bg-mxzk7huo-0zd4dy`。 • 仍未修：deploy-retry.sh 不应把 verify-only 当成功。";
  assert.equal(bgWaitOrParallel({}, waitTxt).reason, "bg_wait_parallel");
  assert.equal(bgWaitOrParallel({ bgParallelNudged: true }, waitTxt).reason, "bg_wait", "第二次照停等唤醒");
  assert.equal(bgWaitOrParallel({}, "等 bg_watch `bg-abcdef12` 唤醒后核对。").reason, "bg_wait", "纯等待不续");
  assert.equal(bgWaitOrParallel({}, "仍未修：生产站埋点需 owner 授权发布。").reason, "bg_wait", "D4 未办不续");
  assert.ok(RESIDUAL.test("▸ 未办与遗留 • apply() 未执行"));
  const lr = { ...base, longRunRequested: true, lastText: "DONE: x", pendingTodos: 0 };
  assert.equal(decideContinuation({ ...lr, doneLongRunContinues: 0 }).reason, "done_long_run");
  assert.equal(decideContinuation({ ...lr, doneLongRunContinues: 1, segmentTools: 5 }).reason, "done_long_run");
  assert.equal(decideContinuation({ ...lr, doneLongRunContinues: 1, segmentTools: 0 }).reason, "done_long_run_settled", "没挣得不再续");
  assert.equal(decideContinuation({ ...lr, doneLongRunContinues: 3, segmentTools: 5 }).reason, "done_long_run_settled");
  console.log("PASS: 长任务三处（并行等待 / 长跑复核有界 / 遗留词）");
}

// 2026-12-24 残余限制回归（轮转一次性 / 同理由豁免 / 等待收口 / 不可重试 400 / pacing 误判 / 只读验收）
import {
  shouldRotateSession as _srs,
  isBoundedLongRunReason as _iblr,
  PENDING_WAIT as _pw,
  NON_RETRYABLE_PROVIDER_ERROR as _nrpe,
  hasHandoffForSession as _hhfs,
  hotReloadPendingMark as _hrpm,
  markHotReloadResume as _mhrr,
} from "../extensions/auto-continue.ts";
{
  const rot = { compactions: 3, ageMs: 1, dirty: false, verified: false, pendingSubagents: 0 };
  assert.equal(_srs(rot), true);
  assert.equal(_srs({ ...rot, alreadyRotated: true }), false);
  assert.equal(_srs({ ...rot, longRun: true }), false);
  assert.equal(_srs({ ...rot, pendingTodos: 1 }), false);
  assert.equal(_srs({ ...rot, pendingSubagents: 1 }), false);
  assert.equal(_srs({ ...rot, dirty: true, verified: false }), false);
  assert.equal(_srs({ ...rot, dirty: true, verified: true }), true);
  console.log("PASS: 轮转门——已轮转/长跑/有 todo/有子代理/未验收都不重复停");
}
{
  assert.equal(_iblr("long_run"), true);
  assert.equal(_iblr("done_long_run"), true);
  assert.equal(_iblr("run_until"), true);
  assert.equal(_iblr("run_until_next"), true);
  assert.equal(_iblr("blocker"), false);
  assert.equal(nextReasonStreak("blocker", "blocker", 4).cap, true);
  console.log("PASS: 同理由熔断豁免有界长跑（done_long_run 不再第 4 次被打断）");
}
{
  const d = "DONE: 复核完成，验收依据沿用上次全绿回执（未改代码）。";
  assert.equal(decideContinuation({ ...base, lastText: d, pendingTodos: 0, dirty: true, verified: false }).reason, "done");
  assert.equal(decideContinuation({ ...base, lastText: "DONE: 挂机状态已确认，等待时间条件 06:00。", pendingTodos: 0, dirty: true, verified: false }).reason, "done");
  assert.ok(_pw.test("等待时间窗 06:00 触发条件"));
  assert.equal(decideContinuation({ ...base, lastText: "DONE: 剩余 pending 等 06:00 时间窗触发条件再跑。", pendingTodos: 1, dirty: false, verified: false }).reason, "done_wait");
  console.log("PASS: 等待/状态型 DONE 按说明或 done_wait 安静收口，不再误报未验收/待办未清");
}
{
  const img = "400 invalid_request_error: maximum of 20 images allowed";
  assert.ok(_nrpe.test(img));
  assert.equal(decideContinuation({ ...base, outcome: "error", errorMessage: img, errorNudges: 0 }).reason, "outcome:error_fatal");
  assert.equal(decideContinuation({ ...base, outcome: "error", errorMessage: "context_length_exceeded", errorNudges: 0 }).reason, "outcome:error_fatal");
  assert.equal(decideContinuation({ ...base, outcome: "error", errorMessage: "Connection error", errorNudges: 0 }).reason, "error_retry");
  assert.equal(decideContinuation({ ...base, outcome: "error", errorMessage: "Connection error", errorNudges: 3 }).reason, "outcome:error");
  console.log("PASS: 不可重试 provider 400 直接 error_fatal；传输错误仍按原重试");
}
{
  assert.equal(detectPacingStop("睡眠呼吸暂停通知在哪里开"), false);
  assert.equal(detectPacingStop("暂停通知服务怎么关"), false);
  assert.equal(detectPacingStop("先停一下，等我确认"), true);
  assert.equal(detectPacingStop("暂停，等我回复"), true);
  console.log("PASS: pacing 误判修复——呼吸暂停/暂停通知不再当 owner 让停");
}
{
  for (const c of ["tar -tzf /tmp/a.tgz", "gzip -t /tmp/a.gz", "diff -q /tmp/a /tmp/b", "cmp -s /tmp/a /tmp/b", "wc -l /tmp/a", "stat -f %z /tmp/a", "launchctl list", "pgrep -fl runner", "unzip -l /tmp/a.zip"]) {
    assert.ok(VERIFY_COMMAND.test(c), c);
  }
  console.log("PASS: VERIFY_COMMAND 覆盖只读验收（tar -t/gzip -t/diff/cmp/wc/stat/launchctl/pgrep/unzip -l）");
}

{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "pi-handoff-guard-"));
  try {
    assert.equal(_hhfs("sid-not-yet", td), false);
    fs.writeFileSync(path.join(td, "sid-done.md"), "handoff");
    assert.equal(_hhfs("sid-done", td), true);
    // 用户路径字符会被清洗：仍能匹配磁盘上同名交接文件
    fs.writeFileSync(path.join(td, "sid_a_b.md"), "handoff");
    assert.equal(_hhfs("sid/a?b", td), true);
    assert.equal(_hhfs("sid-other", td), false);
  } finally { fs.rmSync(td, { recursive: true, force: true }); }
  console.log("PASS: 交接文件存在 = 已轮转（磁盘标记不依赖 40 条易淘汰轮转记录）");
}

{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hot-reload-mark-"));
  try {
    assert.equal(_hrpm("sid-a", td), null);
    fs.writeFileSync(path.join(td, "sid-a.json"), JSON.stringify({ at: "x", from: "a", to: "b", resume: false }));
    assert.ok(_hrpm("sid-a", td));
    assert.equal(_mhrr("sid-a", td), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(td, "sid-a.json"), "utf8")).resume, true);
    fs.writeFileSync(path.join(td, "bad.json"), "not json");
    assert.equal(_hrpm("bad", td), null);
    assert.equal(_mhrr("missing", td), false);
  } finally { fs.rmSync(td, { recursive: true, force: true }); }
  console.log("PASS: 热更新标记识别与 resume 补写（坏标记不拦）");
}

// 2026-12-24 research follow-ups: strict closing markers, external completion verify,
// deadline wrap-up turn, and rate-limit/quota waiting.
import {
  closingMarkerText as _cmt,
  lastProtocolLine as _lpl,
  completionVerifyCommand as _cvc,
  runCompletionVerify as _rcv,
  rateLimitWaitMs as _rlw,
  RATE_LIMIT_ERROR as _rle,
  RATE_LIMIT_WAIT_MAX as _rlmax,
} from "../extensions/auto-continue.ts";
{
  assert.equal(_cmt("说明\n```md\nDONE: fake inside fence\n```\n继续工作"), "说明\n继续工作");
  assert.equal(_cmt("说明\n```\nBLOCKED: fake\n```\n还在做"), "说明\n还在做");
  assert.equal(_cmt("> BLOCKED: quoted example\n> DONE: quoted\n正在继续"), "正在继续");
  assert.equal(_lpl("> BLOCKED: 引用里的示例\n正在继续"), "");
  assert.equal(_cmt("DONE: 真的收尾\n"), "DONE: 真的收尾");
  assert.notEqual(
    decideContinuation({ ...base, pendingTodos: 0, lastText: "```md\nDONE: 示例\n```\n还有一步没做" }).reason,
    "done",
  );
  assert.notEqual(
    decideContinuation({ ...base, pendingTodos: 0, lastText: "> DONE: 旧引用\n现在还在继续" }).reason,
    "done",
  );
  assert.notEqual(
    decideContinuation({ ...base, pendingTodos: 0, lastText: "> BLOCKED: 引用\n正在继续" }).reason,
    "blocker_nudge",
  );
  const buried = "DONE: 早期草稿\n" + Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行工作记录`).join("\n");
  assert.notEqual(decideContinuation({ ...base, pendingTodos: 0, lastText: buried }).reason, "done");
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, lastText: "工作记录若干行\nDONE: 全部完成。" }).reason,
    "done",
  );
  console.log("PASS: 收尾标记只认可见正文最后几行（代码块/引用/埋在中段不算）");
}
{
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "pi-completion-verify-"));
  try {
    const vdir = path.join(td, "completion-verify");
    fs.mkdirSync(vdir, { recursive: true });
    fs.writeFileSync(path.join(vdir, "sid-a.cmd"), "true\n");
    const env: any = { PI_COMPLETION_VERIFY_CMD: "", PI_AUTO_CONTINUE_STATE_DIR: td };
    assert.equal(_cvc("sid-a", env), "true");
    assert.equal(_cvc("sid-missing", env), "");
    assert.equal(_cvc("sid-a", { ...env, PI_COMPLETION_VERIFY_CMD: "echo override" }), "echo override");
    assert.deepEqual(
      (({ ok, code }) => ({ ok, code }))(_rcv("true", td)),
      { ok: true, code: 0 },
    );
    const bad = _rcv("echo detail >&2; exit 3", td);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 3);
    assert.match(bad.output, /detail/);
    const slow = _rcv("sleep 2", td, 120);
    assert.equal(slow.ok, false);
    assert.equal(slow.code, null);

    const cvBase = { ...base, pendingTodos: 0, dirty: true, verified: true, lastText: "DONE: 全部完成。" };
    assert.equal(
      decideContinuation({ ...cvBase, completionVerifyConfigured: true, completionVerifyOk: false }).reason,
      "completion_verify_failed",
    );
    assert.equal(
      decideContinuation({ ...cvBase, completionVerifyConfigured: true, completionVerifyOk: false, completionVerifyNudged: true }).reason,
      "done_completion_verify_failed",
    );
    assert.equal(
      decideContinuation({ ...cvBase, completionVerifyConfigured: true, completionVerifyOk: true }).reason,
      "done",
    );
    assert.equal(decideContinuation({ ...cvBase }).reason, "done");
    assert.match(
      nudge(1, 24, "completion_verify_failed", {
        includeProtocol: false,
        completionVerifyCommand: "npm test",
        completionVerifyOutput: "1 failing test",
      }),
      /npm test[\s\S]*1 failing test/,
    );
  } finally { fs.rmSync(td, { recursive: true, force: true }); }
  console.log("PASS: 可选外部完成校验命令（只有 exit 0 才信任 DONE；失败带输出纠正一次后收口）");
}
{
  const T = Date.now();
  const dl = { ...base, pendingTodos: 0, runUntilMs: T - 1, nowMs: T, lastText: "阶段汇报：已完成 A 单元，剩余 B 未开始。" };
  assert.equal(decideContinuation(dl).reason, "run_until_wrapup");
  assert.equal(decideContinuation({ ...dl, runUntilWrapupNudged: true }).reason, "run_until_deadline");
  assert.equal(decideContinuation({ ...dl, runUntilWrapupNudged: true, pendingTodos: 3 }).reason, "run_until_deadline");
  assert.equal(decideContinuation({ ...dl, lastText: "DONE: 全部完成。" }).reason, "done");
  assert.equal(decideContinuation({ ...dl, lastText: "BLOCKED: 等外部条件" }).reason, "blocker_nudge");
  assert.notEqual(
    decideContinuation({ ...dl, runUntilMs: T + 600000, segmentTools: 2, lastText: "阶段汇报。" }).reason,
    "run_until_wrapup",
  );
  assert.equal(
    decideContinuation({ ...dl, lastText: "DONE: 全部完成。", completionVerifyConfigured: true, completionVerifyOk: false }).reason,
    "completion_verify_failed",
  );
  console.log("PASS: 时间盒到点先给一次收口轮，之后无论 todo 都停 run_until_deadline（已有 DONE 不多跑）");
}
{
  assert.ok(_rle.test("429 Too Many Requests"));
  assert.ok(_rle.test("You exceeded your current quota"));
  assert.ok(_rle.test("rate_limit_exceeded"));
  assert.ok(!_rle.test("Connection error"));
  const rl = "429 Too Many Requests: rate limit exceeded, retry after 30s";
  assert.equal(
    decideContinuation({ ...base, outcome: "error", errorMessage: rl, errorNudges: 3 }).reason,
    "error_rate_limit_wait",
  );
  assert.equal(
    decideContinuation({ ...base, outcome: "error", errorMessage: rl, rateLimitWaits: _rlmax }).reason,
    "outcome:error_rate_limit_exhausted",
  );
  assert.equal(
    decideContinuation({ ...base, outcome: "error", errorMessage: "400 invalid_request_error: rate limit field invalid" }).reason,
    "outcome:error_fatal",
  );
  assert.equal(_rlw("retry after 30s", 1, { baseMs: 1000, maxMs: 600000 }), 30000);
  assert.equal(_rlw("try again in 2m 30s", 1, { baseMs: 1000, maxMs: 600000 }), 150000);
  assert.equal(_rlw("no hint", 1, { baseMs: 15000, maxMs: 300000 }), 15000);
  assert.equal(_rlw("no hint", 2, { baseMs: 15000, maxMs: 300000 }), 30000);
  assert.equal(_rlw("no hint", 10, { baseMs: 15000, maxMs: 300000 }), 300000);
  assert.equal(_rlw("retry after 9999s", 1, { baseMs: 1000, maxMs: 300000 }), 300000);
  assert.match(nudge(1, 24, "error_rate_limit_wait", { includeProtocol: false, rateLimitError: rl }), /429/);
  console.log("PASS: 限流/配额错误单独分类——解析 Retry-After/退避有界等待重试，400 fatal 仍优先");
}

// 2026-12-24：已报过的常驻阻塞不再每段都停（不越 D4，须本段有工具，写 ALL_REMAINING_BLOCKED 照停）。
{
  const { blockerSeen } = await import("../extensions/auto-continue.ts");
  const a = "BLOCKED: 仅剩三项 D4 —— air 重启回收 swap（587M free / 92%）、air 5 条 headless 替补车道去留、wp 192.168.31.25 物理上电（ping 100% 丢包）。";
  const b = "BLOCKED: 三项 D4 仍在等 owner —— air 重启回收 swap（6396M/7168M，89%）、air 5 条 headless 替补车道去留、wp 192.168.31.25 物理上电（已挂 bg_watch）。";
  assert.equal(blockerSeen([a], b), true, "同一批常驻阻塞");
  assert.equal(blockerSeen([a], "BLOCKED: Shopify 凭据失效，需 owner 提供 shpat。"), false, "新阻塞不算");
  assert.equal(blockerSeen([], b), false);
  // 2026-12-25 Mac 实例：同批阻塞换措辞
  const c1 = "BLOCKED: 剩余未办项均依赖后台等待或 owner 决策（N2I 档期发布、Stripe 会话回落、RSI 会审排队、本机 adb 真机接入、待 owner 澄清「z 增引擎」与 headless 车道授权），无本机可执行动作；已登记 3 个 bg_watch 等待触发，条件命中自动唤醒。";
  const c2 = "BLOCKED: 本机无独立未办项 —— 剩余 6 张协议卡均卡外部条件（RSI review_pending=2、Stripe 会话回落、N2I 档期发布、本机 adb 空），已登记 bg_watch 等 engine-latest/rsi-latest/stripe JSON 变化触发复核。";
  assert.equal(blockerSeen([c1], c2), true, "换措辞的同批阻塞");
  assert.equal(blockerSeen([c1], "BLOCKED: Shopify 凭据失效（shpat 过期）、需 owner 提供新 token。"), false, "新阻塞不算");
  assert.equal(blockerSeen([a], "BLOCKED: N2I 档期发布未到、Stripe 会话回落未到。"), false, "不同批不串");
  const bl = { ...base, lastText: b, pendingTodos: 0, blockerNudged: true, blockerNudges: 3, blockerRepeat: true, segmentTools: 12 };
  assert.equal(decideContinuation(bl).reason, "blocker_standing");
  assert.equal(decideContinuation({ ...bl, segmentTools: 0 }).reason, "blocker", "本段没干活照停");
  assert.equal(decideContinuation({ ...bl, blockerRepeat: false }).reason, "blocker", "首次报的阻塞照停");
  assert.equal(decideContinuation({ ...bl, blockerStandingNudges: 5 }).reason, "blocker");
  assert.equal(decideContinuation({ ...bl, lastText: "BLOCKED: ALL_REMAINING_BLOCKED " + b }).reason, "blocker");
  console.log("PASS: 常驻阻塞不复停（已报过 + 本段有工具，有界）");
}

// 2026-12-25：Mac 3 天 46 次「DONE 后 owner 裸继续」里 long_run=false 的真实原话，应上隐式长跑。
{
  const { detectImplicitLongRun, detectLongRunRequest } = await import("../extensions/auto-continue.ts");
  for (const t of ["如果可以就把闭环搞起来，利用这半年的数据", "这个落到 agents md，复杂管线需要的要求", "你自己看KOL 库文章如何使用到我们的 X 管线", "默认就要 包括 X 渠道", "你是否在空转，是否能够以增长引擎为框架自我 RSI"])
    assert.equal(detectImplicitLongRun(t), true, t);
  assert.equal(detectLongRunRequest("j继"), true);
  for (const t of ["解释一下为什么这样设计", "给三个方案对比一下", "继续吗？"])
    assert.equal(detectImplicitLongRun(t) && !/[?？]$/.test(t), false, t);
  console.log("PASS: 隐式长跑认 owner 口语任务词（搞起来/落到/用到/闭环/RSI/包括）与残字继续");
}

// 2026-12-25：done_long_run 总带原任务，并要求按原任务点名对象逐项核（Mac be0f7cfe 只核 todo 板就再 DONE）。
{
  const { nudge } = await import("../extensions/auto-continue.ts");
  const g = "优化本机的磁盘空间，top10 占用里清理，mnt-public 200 多 G，hermes 190G，Library 38Gb";
  const m = nudge(4, 40, "done_long_run", { goal: g, includeGoal: false });
  assert.ok(m.includes("原任务：优化本机的磁盘空间"), "done_long_run 不受 includeGoal=false 影响");
  assert.ok(m.includes("不是对照你自己的 todo 板"));
  const o = nudge(4, 40, "bg_wait_parallel", { goal: g, includeGoal: false });
  assert.ok(!o.includes("原任务："), "其它理由仍按 includeGoal");
  console.log("PASS: done_long_run 对照原任务逐项核");
}
