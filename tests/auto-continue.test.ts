// 2026-11-01: 统一隔离 stop-latch 状态文件（e2e/单元均不得写穿生产）
process.env.PI_AUTO_CONTINUE_STATE_DIR = `/tmp/pi-auto-continue-iso-${process.pid}-${Date.now()}`;
// 2026-12-18: 套件固定 auto 模式。~/.zshrc 的 PI_AUTO_CONTINUE=off 会短路 enabled，
// 让「还有 pending 就必须续跑」等断言在 off 环境里假失败（测试应验代码，不验 shell）。
process.env.PI_AUTO_CONTINUE = "auto";

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import install, {
  decideContinuation,
  nextReasonStreak,
  detectLongRunRequest,
  isLongRunGrant,
  detectOwnerQuestion,
  detectPacingStop,
  detectAuthorizationAsk,
  isD4Sentence,
  projectOf,
  STALE_TODO_TOOLS_PER_PROJECT,
  pendingTodosOf,
  isResumeOnly,
  nudge,
  toolSucceeded,
  mergeTaskGoal,
  taskInputKind,
  isShellEdit,
  todoStaleness,
  STALE_TODO_TOOLS,
  TODO_NO_PROGRESS_TOOLS,
  TODO_TAIL_TOOLS,
  TODO_TAIL_GATE_TOOLS,
  BLOCKER_WORK_MAX_CONTINUES,
  DONE_LONG_RUN_MAX_CONTINUES,
  detectImplicitLongRun,
  todoFingerprint,
  todoDescriptionFingerprint,
  extractSubagentIds,
  subagentCollected,
  VERIFY_COMMAND,
  isVerificationRelevant,
  ROTATE_COMPACTIONS,
  ROTATE_MAX_AGE_MS,
  shouldRotateSession,
  lastPendingTodoItems,
  renderHandoff,
  writeHandoffAtomic,
  hasHandoffForSession,
  hotReloadPendingMark,
  markHotReloadResume,
  sessionIdFromCtx,
  RUNNING_HINT,
  RUNNING_NEGATED,
} from "../extensions/auto-continue.ts";

const base = {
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
// 2026-12-19：2→3（7d 实测 31 次 outcome:error 停里 27 次紧跟 owner 裸「继续」=87%，多为瞬时断流）。
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true }).reason, "error_retry_2");
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true, errorNudges: 2 }).reason, "error_retry_2");
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true, errorNudges: 3 }).reason, "outcome:error");
// 2026-11-21 契约变更：D4/输入交接先续一次（把不需要授权的部分做完），第二次才停
assert.equal(decideContinuation({ ...base, outcome: "error", authorizationAsk: true }).reason, "authorization_ask_nudge");
assert.equal(decideContinuation({ ...base, outcome: "error", authorizationAsk: true, authAskNudged: true }).reason, "authorization_ask");
assert.equal(decideContinuation({ ...base, outcome: "error", stopLatched: true }).reason, "stop_latched");
// 2026-12-18：browser 窄作用域锁不再把 pacingStop 置真（旧写法 || stopLatch?.active 绕过窄门）。
// 没碰过浏览器 → 不得 stop_latched；真碰过浏览器 → 才停。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, stopLatched: true, latchScope: "browser", browserTouched: false }).reason,
  "pending_todos",
  "browser 窄锁且未碰浏览器不得冻死无关工作",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, stopLatched: true, latchScope: "browser", browserTouched: true }).reason,
  "stop_latched",
  "真碰过浏览器才按 browser 锁停",
);
assert.equal(decideContinuation({ ...base, used: 24 }).reason, "budget");
assert.equal(decideContinuation({ ...base, elapsedMs: 121 * 60 * 1000 }).reason, "wall_clock");

// gate/blocker：2026-11-21 契约「第一次续一次把不受阻部分做完」；2026-12-19 放宽——
// 7d 实测 178 次 blocker 停里 120 次紧跟 owner 裸「继续」(67%)：BLOCKED 只挡住一件事，
// 只要 todo 还挂着未完成项就能再续（上限 BLOCKER_WORK_MAX_CONTINUES），到上限仍 BLOCKED 才停。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 3, lastText: "BLOCKED：需要你确认是否删除旧数据" }).reason,
  "blocker_nudge",
);
// 2026-12-19：BLOCKED 含 D4 词（删除）时，即使有 pending todo 也不得续跑推进越过门。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 3, lastText: "BLOCKED：需要你确认是否删除旧数据", blockerNudged: true }).reason,
  "blocker",
);
assert.equal(
  decideContinuation({
    ...base,
    pendingTodos: 3,
    lastText: "BLOCKED：需要你确认是否删除旧数据",
    blockerNudged: true,
    blockerNudges: BLOCKER_WORK_MAX_CONTINUES,
  }).reason,
  "blocker",
);
// REVIEW_REQUIRED 第二次也直接停（不因 pending todo 续跑）。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "REVIEW_REQUIRED: 等独立复验", blockerNudged: true }).reason,
  "blocker",
);
// 没有未完成 todo 且没有下一步 → 第一次纠正后即停（BLOCKED 是合法终态，不能无限续）。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, lastText: "BLOCKED：等外部维护窗口" }).reason,
  "blocker_nudge",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, lastText: "BLOCKED：等外部维护窗口", blockerNudged: true }).reason,
  "blocker",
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
// 真 D4 交接在生产里由 authorizationAsk 分支先截住（见上 authorization_ask 断言），走不到 blocker 分支。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "NEED_DECISION: 需要你授权购买 GPU", blockerNudged: true, authorizationAsk: true, authAskNudged: true }).reason,
  "authorization_ask",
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

// todo 刷新三连门：首次纠正续跑，第二次仍不动也不停，继续强制刷新（不靠停机警告）。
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
// 2026-12-20（OMP A/B 实测：Pi 任务 B 13 轮/27 工具轮询 vs OMP 2 轮）：后台任务在跑且未写 DONE，
// 必须在 todo_unknown_long_run / long_run / checkpoint 之前停为 bg_wait（等完成通知唤醒，不再自续轮询）。
assert.equal(
  decideContinuation({ ...base, longRunRequested: true, pendingTodos: -1, segmentTools: 3, bgRunning: 1, lastText: "已启动后台任务，等完成通知。" }).reason,
  "bg_wait",
);
assert.equal(
  decideContinuation({ ...base, longRunRequested: true, pendingTodos: -1, segmentTools: 3, todoUnknownNudged: true, bgRunning: 2, lastText: "构建仍在运行。" }).reason,
  "bg_wait",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, segmentTools: 2, bgRunning: 1, lastText: "等通知。" }).reason,
  "bg_wait",
);
// 有 pending todo 仍有活可干：bg 在跑也继续推进 todo，不被 bg_wait 冻住。
assert.equal(
  decideContinuation({ ...base, longRunRequested: true, pendingTodos: 2, bgRunning: 1, lastText: "后台在跑，继续改另一项。" }).reason,
  "pending_todos",
);
// 后台还在跑时文本里的 DONE 是假完成（如「DONE: 后台任务已启动，等待唤醒」）→ 同样停为 bg_wait。
assert.equal(
  decideContinuation({ ...base, longRunRequested: true, pendingTodos: 0, bgRunning: 1, lastText: "DONE: 后台任务已启动，等待完成事件唤醒。" }).reason,
  "bg_wait",
);
// 2026-12-20 事故回归：bgRunning 算出来了但没进 decideContinuation 入参 → 输入恒 undefined，
// 单测全绿而现场 bg_wait 门静默失效（B 题 27 轮/83 工具）。加源级接线断言。
{
  const src = readFileSync(new URL("../extensions/auto-continue.ts", import.meta.url), "utf8");
  const call = src.match(/const decision = decideContinuation\(\{[\s\S]*?\n    \}\);/)?.[0] ?? "";
  assert.ok(call.includes("bgRunning,"), "settle 调用点必须把 bgRunning 传进 decideContinuation");
}
// 后台任务结束（bgRunning=0）后 DONE 才走收口分支。
assert.equal(
  decideContinuation({ ...base, longRunRequested: true, pendingTodos: 0, bgRunning: 0, lastText: "DONE: 已核对产物。" }).reason,
  "done_long_run",
);
// 短读者：bgRunning=0 时长跑未知 todo 行为不变。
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

// 2026-12-19（MVP-1 证据型完成）：最后一次相关验收命令失败（rc≠0）时，模型自述 DONE 压不过工具证据。
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, lastText: "DONE: 改好了。" }).reason,
  "verify_first",
  "失败验收后先要求修复/重跑一次",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, verifyNudged: true, lastText: "DONE: 改好了。" }).reason,
  "done_verify_failed",
  "第二次仍带失败证据的 DONE 必须标 done_verify_failed（不得当 done）",
);
// NO_VERIFY_EXPLANATION 不能再帮失败验收的 DONE 过关
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, lastText: "DONE: 纯文档改动，无需运行验收。" }).reason,
  "verify_first",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, verifyNudged: true, lastText: "DONE: 纯文档改动，无需运行验收。" }).reason,
  "done_verify_failed",
);
// 优先级高于 DONE + pending todo 与长跑轮
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, pendingTodos: 2, lastText: "DONE: 改好了。" }).reason,
  "verify_first",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, verifyNudged: true, pendingTodos: 2, lastText: "DONE: 改好了。" }).reason,
  "done_verify_failed",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, longRunRequested: true, lastText: "DONE: 改好了。" }).reason,
  "verify_first",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: true, verifyNudged: true, longRunRequested: true, lastText: "DONE: 改好了。" }).reason,
  "done_verify_failed",
);
// 无失败证据（verifyFailed=false）时既有语义不变
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: false, verifyNudged: true, lastText: "DONE: 纯文档改动，无需运行验收。" }).reason,
  "done",
);
assert.equal(
  decideContinuation({ ...base, dirty: true, verified: false, verifyFailed: false, verifyNudged: true, lastText: "DONE: 改好了。" }).reason,
  "done_unverified",
);
// nudge 文本带失败上下文
{
  const msg = nudge(1, 24, "verify_first", { verifyFailed: true, lastVerifyCommand: "npm test" });
  assert.match(msg, /上一条验收命令失败/);
  assert.match(msg, /npm test/);
}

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
// 2026-12-18：长跑轮里 DONE 不再当「任务终结」（owner 连打「继续」：40 会话回放 136/272 次
// done 是 long_run=true 且 pending_todos=0）。长跑轮 → done_long_run 执行未验收纠正/续跑；
// 非长跑轮仍是 done。
{
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, longRunRequested: true, lastText: "DONE: 全部完成。" }).reason,
    "done_long_run",
  );
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, longRunRequested: true, lastText: "全部完成，全部收口。" }).reason,
    "done_long_run",
  );
  // 验收门先于长跑续跑：改了文件没验收仍先 verify_first
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, longRunRequested: true, dirty: true, verified: false, lastText: "DONE: 改好了。" }).reason,
    "verify_first",
  );
  // 非长跑轮语义不变
  assert.equal(decideContinuation({ ...base, pendingTodos: 0, lastText: "DONE: 全部完成。" }).reason, "done");
  // 熔断前置：done_long_run 不得绕过 todo_force_refresh / no_progress（todo 未对齐转提示，不停）
  const waveLong = decideContinuation({ ...base, pendingTodos: 0, longRunRequested: true, waveNoneStreak: 2, lastText: "DONE: 全部完成。" });
  assert.equal(waveLong.action, "continue");
  assert.equal(waveLong.reason, "todo_force_refresh");
  const waveCheckpoint = decideContinuation({ ...base, pendingTodos: 0, segmentTools: 2, waveNoneStreak: 2, lastText: "阶段汇报。" });
  assert.equal(waveCheckpoint.action, "continue");
  assert.equal(waveCheckpoint.reason, "todo_force_refresh");
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, longRunRequested: true, noProgress: 3, noProgressFuse: 3, lastText: "DONE: 全部完成。" }).reason,
    "no_progress",
  );
}

// DONE + todo 全完成 → 非长跑轮收口；长跑轮续跑（见上）
await emit("before_agent_start", { messageType: "user", prompt: "继续，直到完成" });
const done = await emit("agent_before_settle", {
  ...settle("全部完成，全部收口。"),
  context: {
    contextMessages: [
      { role: "user", content: [{ type: "text", text: "继续，直到完成" }] },
      { role: "assistant", content: [{ type: "text", text: "已经完成所有任务，全部收口。" }] },
      { role: "toolResult", toolName: "todo", details: { tasks: [{ id: 1, status: "completed" }] } },
    ],
    canContinue: true,
  },
});
assert.equal(done?.continue, true, "long-run DONE keeps going (done_long_run)");
assert.equal(receipts.at(-2)?.data?.reason, "done_long_run");

// 非长跑轮：DONE + todo 全完成 → 收口（咨询类消息不隐式上膛）
await emit("before_agent_start", { messageType: "user", prompt: "解释一下这段代码" });
const doneNormal = await emit("agent_before_settle", {
  ...settle("全部完成，全部收口。"),
  context: {
    contextMessages: [
      { role: "user", content: [{ type: "text", text: "解释一下这段代码" }] },
      { role: "assistant", content: [{ type: "text", text: "全部完成，全部收口。" }] },
      { role: "toolResult", toolName: "todo", details: { tasks: [{ id: 1, status: "completed" }] } },
    ],
    canContinue: true,
  },
});
assert.equal(doneNormal, undefined, "non-long-run DONE with all todos complete must settle");

// 2026-12-19（owner「不要再每步都停」）：长跑意图跨轮粘住。
// 现场：长跑中 owner 只回「授权」/「现在开始轮转」→ longRunRequested 被清 → 模型写 DONE 就停在半路。
for (const text of ["继续", "继续梳理优化断点", "授权", "现在开始轮转", "好的", "可以", "开始"]) {
  assert.equal(isLongRunGrant(text), true, `expected long-run grant: ${text}`);
}
for (const text of ["处理一下磁盘占用", "查一下磁盘占用并汇报", "解释一下这段代码", ""]) {
  assert.equal(isLongRunGrant(text), false, `expected non-grant: ${text}`);
}
{
  await emit("session_start", {});
  await emit("before_agent_start", { messageType: "user", prompt: "继续，直到完成" });
  // 长跑中只回「授权」→ 继承长跑资格，DONE 走 done_long_run 续跑而不是停
  await emit("before_agent_start", { messageType: "user", prompt: "授权" });
  const r = await emit("agent_before_settle", settle("DONE: 本段完成。"));
  assert.equal(r?.continue, true, "授权继承长跑意图，DONE 仍续跑");
  assert.equal(receipts.at(-2)?.data?.reason, "done_long_run");
  assert.ok(receipts.some((x) => x.data?.event === "long_run_inherited"));
  // 非授权的新指令 → 解除长跑继承；咨询类（无动作词）不隐式上膛，DONE 正常收口
  await emit("before_agent_start", { messageType: "user", prompt: "解释一下这段代码" });
  const r2 = await emit("agent_before_settle", settle("DONE: 解释完了。"));
  assert.equal(r2, undefined, "咨询类新指令不继承长跑，DONE 应收口");
  // 2026-12-19：普通任务消息默认隐式上膛（owner「不要再每步都停」）→ DONE 先续一次复核，
  // 第二次 DONE 即收口（有界，不靠 no_progress 烧 3 轮）。
  await emit("before_agent_start", { messageType: "user", prompt: "处理一下磁盘占用" });
  assert.ok(
    receipts.some((x) => x.data?.event === "long_run_detected" && x.data?.source === "implicit"),
    "普通任务消息应隐式上膛",
  );
  const rImp1 = await emit("agent_before_settle", settle("DONE: 全部完成。"));
  assert.equal(rImp1?.continue, true, "隐式长跑：第一次 DONE 先续一次复核");
  assert.equal(receipts.at(-2)?.data?.reason, "done_long_run");
  const rImp2 = await emit("agent_before_settle", settle("DONE: 复核完毕，确实全部完成。"));
  assert.equal(rImp2, undefined, "隐式长跑：第二次 DONE 即收口（done_long_run_settled）");
  assert.equal(receipts.at(-1)?.data?.event, "decision_stop");
  assert.equal(receipts.at(-1)?.data?.reason, "done_long_run_settled");
  // 显式停顿 → 解除长跑
  await emit("before_agent_start", { messageType: "user", prompt: "继续，直到完成" });
  await emit("message_end", { message: { role: "user", content: "等我回复" } });
  const r3 = await emit("agent_before_settle", settle("DONE: 本段完成。"));
  assert.notEqual(r3?.continue, true, "显式停顿后不得续跑");
  // 会话重启 → 长跑资格清零（与既有重启语义一致）
  await emit("session_start", {});
  await emit("before_agent_start", { messageType: "user", prompt: "授权" });
  const r4 = await emit("agent_before_settle", settle("DONE: 本段完成。"));
  assert.notEqual(r4?.continue, true, "重启后单条授权不凭空开启长跑");
  await emit("session_start", {});
}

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
assert.equal(mergeTaskGoal("审计Pi自动化", "包括 baseline 也要优化"), "审计Pi自动化\n- 补充要求：包括 baseline 也要优化");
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
assert.match(String(failedVerification?.entries?.[0]?.content), /上一条验收命令失败/);
assert.match(String(failedVerification?.entries?.[0]?.content), /npm test/);
assert.match(String(failedVerification?.entries?.[0]?.content), /原任务：修复目标甲并运行测试/);
assert.match(String(failedVerification?.entries?.[0]?.content), /及时维护 todo/);
assert.match(String(failedVerification?.entries?.[0]?.content), /子代理默认后台起|回收结果并核验/);
assert.ok(
  receipts.some((r) => r.data?.event === "continuation" && r.data?.reason === "verify_first"
    && r.data?.verify_evidence?.failed === true && r.data?.verify_evidence?.last_ok === false
    && r.data?.verify_evidence?.last_command === "npm test"),
  "续跑回执必须带真实失败验收证据（命令/ok/时间）",
);
// 第二次仍写 DONE：失败工具证据压过模型自述 → 停机且原因必须是 done_verify_failed（不是 done/done_unverified）
const failedDone = await emit("agent_before_settle", settle("DONE: 纯文档改动，无需运行验收。"));
assert.equal(failedDone, undefined, "失败验收后不许静默 done");
assert.ok(
  receipts.some((r) => r.data?.event === "decision_stop" && r.data?.reason === "done_verify_failed"
    && r.data?.verify_evidence?.failed === true),
  "停机回执必须标 done_verify_failed 并带 verify_evidence",
);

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
// 2026-12-18：裸「继续」是长跑轮，DONE 走 done_long_run（续跑）——续跑本身已证明验收通过；
// 非长跑轮 DONE 才是收口。
assert.equal((await emit("agent_before_settle", settle("DONE: 改好了。")))?.continue, true, "改后重跑通过 → done_long_run 续跑");
assert.equal(receipts.at(-2)?.data?.reason, "done_long_run");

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
// 重启恢复后 longRunRequested 已随 resetTurn 清零（非长跑轮）：验收通过 → done 收口。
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
  assert.equal(
    receipts.filter((r: any) => r.data?.event === "decision_stop" && /stale_todo|unrefreshed|_stuck/.test(String(r.data?.reason))).length,
    0,
    "不得以 todo 未对齐停止",
  );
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
const longGoal = mergeTaskGoal("", `${'甲'.repeat(600)}末尾补充：包括 baseline 也要优化`);
assert.ok(longGoal.includes("包括 baseline 也要优化"), "长目标必须保留末段补充要求");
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

// 2026-12-18：blocker 协议标记只认行首，正文/读数里的 blocked 不得把 DONE/正常收尾误判成 blocker。
// 7 天实测：177 次 blocker 停里 38 次是 DONE 文本里带 `blocked=1`/`blocked 3→1`，23 次是行内提及 blocked。
{
  const doneWithStats = "▸ 本轮指标：ops blocked 3→1、gaps=6；31 tests passed。\n\nDONE: 矩阵管线闭环，证据已落盘。";
  const d1 = decideContinuation({ ...base, pendingTodos: 0, lastText: doneWithStats });
  assert.equal(d1.reason, "done", "行内 blocked 读数不得覆盖 DONE");
  const d2 = decideContinuation({ ...base, pendingTodos: 2, lastText: "当前 blocked=1，先做不受阻的页面。" });
  assert.equal(d2.reason, "pending_todos", "行内 blocked 不是 blocker 协议行");
  const d3 = decideContinuation({ ...base, pendingTodos: 0, lastText: "6 小时不可达写 BLOCKED。\n\nDONE: 本轮部署完成。" });
  assert.equal(d3.reason, "done", "正文里提到 BLOCKED 一词不算协议行");
  // 行首协议标记（含项目符号）仍按 blocker 处理
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, lastText: "▸ 收尾说明\n• BLOCKED: credentials unavailable, owner must re-provision" }).reason,
    "blocker_nudge",
    "行首项目符号 BLOCKED 仍是 blocker",
  );
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, blockerNudged: true, waitRegisterNudged: true, lastText: "BLOCKED: 等外部恢复" }).reason,
    "blocker",
  );
}

// 2026-11-28：BLOCKED + 仍有 todo + 显式下一步 → 只多发一次把不受阻部分做完；其余 BLOCKED 仍停。
// 2026-12-19：上限 2→3，且 todo 仍挂未完成项时不再要求正文命中 NEXT_ACTION（7d 实测 67% blocker 停被
// owner 手动「继续」）。到上限仍 BLOCKED 才停。
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, blockerNudged: true, lastText: "BLOCKED: 上游 502。下一步：修改不受阻的页面" }).reason,
  "blocker_nudge_2",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, blockerNudged: true, blockerNudges: 2, lastText: "BLOCKED: 上游 502。下一步：修改不受阻的页面" }).reason,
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
// 2026-11-21 契约：BLOCKED 先续一次，第二次才停
assert.equal(
  decideContinuation({ ...base, segmentTools: 2, lastText: "BLOCKED: 等 owner 处理凭证。" }).reason,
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

// 2026-12-19（owner「不要再每步都停」）：普通任务消息默认隐式上膛。
for (const text of ["优化网店首单转化", "处理一下磁盘占用", "修复登录失败", "把这周的审计补上", "帮我改一下配置并验证"]) {
  assert.equal(detectImplicitLongRun(text), true, `expected implicit long-run: ${text}`);
}
for (const text of [
  "解释一下这段代码",
  "为什么这么慢",
  "给我三个方案对比一下",
  "看看这个日志是什么意思",
  "查一下磁盘占用",
  "好的",
  "停一下",
  "先停，等我回复",
  "继续",
]) {
  assert.equal(detectImplicitLongRun(text), false, `expected no implicit long-run: ${text}`);
}
// 应急开关：PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN=0 关闭隐式上膛。
{
  const prev = process.env.PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN;
  process.env.PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN = "0";
  assert.equal(detectImplicitLongRun("处理一下磁盘占用"), false, "env 开关关掉隐式长跑");
  if (prev === undefined) delete process.env.PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN;
  else process.env.PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN = prev;
}
// 长跑轮 DONE 有界：第一次 done_long_run，达到 DONE_LONG_RUN_MAX_CONTINUES 即收口。
assert.equal(
  decideContinuation({ ...base, longRunRequested: true, pendingTodos: 0, lastText: "DONE: 做完了。" }).reason,
  "done_long_run",
);
assert.equal(
  decideContinuation({
    ...base,
    longRunRequested: true,
    pendingTodos: 0,
    doneLongRunContinues: DONE_LONG_RUN_MAX_CONTINUES,
    lastText: "DONE: 做完了。",
  }).reason,
  "done_long_run_settled",
);

// 没有问号的"把决定交回 owner"也要纠正
assert.equal(detectOwnerQuestion("需要你决定接下来做哪个"), true);

// outcome:error 每个用户请求最多恢复三次（2026-11-28 1→2；2026-12-19 2→3：7d 实测 31 次 error 停里 27 次紧跟裸「继续」）；pacing/D4/预算/墙钟仍优先。
assert.equal(decideContinuation({ ...base, outcome: "error" }).reason, "error_retry");
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true }).reason, "error_retry_2");
assert.equal(decideContinuation({ ...base, outcome: "error", errorNudged: true, errorNudges: 2 }).reason, "error_retry_2");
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
assert.equal(detectAuthorizationAsk("请提供服务器登录路径"), true);
assert.equal(detectAuthorizationAsk("已发布到线上，回执 200"), false);
assert.equal(detectAuthorizationAsk("磁盘占用已查完"), false);
// 2026-10-31 baseline 实测误判：D4 词只出现在陈述句里，交回句是 D0 技术问题 → 不硬停，走 owner_question 纠正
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
// 2026-12-22 残余限制优化：技术/配置/脚本修改的「授权/批准」是技术自决，不是 D4 硬停
for (const techAsk of [
  "需要你授权修改配置吗？",
  "是否授权修改脚本和开关？",
  "请你批准修改代码文件？",
  "是否授权 clone 并试跑？",
  "授权把 stop-latch 置为 inactive",
  "批准技术变更并选择实现方案？",
  "NEED_DECISION: 是否授权修改配置？",
  "NEED_DECISION: 授权修改脚本文件",
]) {
  assert.equal(detectAuthorizationAsk(techAsk), false, `技术授权请求不应硬停: ${techAsk}`);
  assert.equal(detectOwnerQuestion(techAsk), true, `技术授权请求应纠正自决: ${techAsk}`);
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 2, lastText: techAsk, authorizationAsk: detectAuthorizationAsk(techAsk), ownerQuestion: detectOwnerQuestion(techAsk) }).reason,
    "owner_question",
    `技术授权请求首轮应纠正自决: ${techAsk}`,
  );
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 2, lastText: techAsk, authorizationAsk: detectAuthorizationAsk(techAsk), ownerQuestion: detectOwnerQuestion(techAsk), questionNudged: true }).reason,
    "owner_question_repeat",
    `技术授权请求重复才停: ${techAsk}`,
  );
}
// 真 D4 仍硬停（付费/不可逆删除/公开发布/凭证登录/权限/跨机或生产写入/电源）
for (const d4 of [
  "需要你授权购买 GPU",
  "需要你确认是否删除旧数据",
  "报告已写完。要不要我把旧频道的 4 支稿子删除？",
  "这一步要发布吗？等你确认",
  "是否公开发布模型？",
  "这一步要扫码登录吗？",
  "是否授权扩大权限？",
  "授权修改 Air 配置？",
  "是否授权把配置跨机同步？",
  "需要你确认是否修改生产环境配置？",
  "是否授权操作真实插座电源？",
  "NEED_DECISION: 是否付费订阅该数据源？",
]) {
  assert.equal(detectAuthorizationAsk(d4), true, `真 D4 必须硬停: ${d4}`);
  assert.equal(detectOwnerQuestion(d4), false, `真 D4 不应降级为自决: ${d4}`);
  assert.equal(isD4Sentence(d4), true, `isD4Sentence 真 D4: ${d4}`);
}
// 2026-12-22 残余限制优化：设备离线/训练运行中/定时窗口属于「等外部条件」，先要求 bg_watch 登记再收口
for (const waitText of [
  "BLOCKED: WP 离线且远程唤醒通路断裂，本轮无新增可执行动作。",
  "BLOCKED: 训练仍在运行（step 1284 / 2500），等达到 2500 再验收。",
  "BLOCKED: 当前为白班窗口，4 集 QUEUED_GPU_BUSY，夜窗 20:00 放行。",
]) {
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, lastText: waitText }).reason,
    "wait_register",
    `外部等待应先登记 bg_watch: ${waitText}`,
  );
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 0, lastText: waitText, waitRegisterNudged: true }).reason,
    "blocker_nudge",
    `已提醒过登记则走正常分支: ${waitText}`,
  );
}
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, lastText: "DONE: 夜间渲染作业仍在等待 WP 设备恢复。" }).reason,
  "done_still_running",
);
assert.equal(
  decideContinuation({ ...base, pendingTodos: 0, lastText: "DONE: 夜间渲染作业仍在等待 WP 设备恢复。", doneRunningNudged: true }).reason,
  "done",
);
// 2026-12-24 owner：todo 停滞即使正文在等外部条件也不停，统一转 todo_force_refresh（预算/墙钟仍兜底）
{
  const waitStatus = "▸ 现状（15:20 CST）：WP 仍 offline（Host is down），窗口外只探测不落写。todo #7 已按现状重写。";
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 2, todoNoProgress: true, todoProgressNudged: true, lastText: waitStatus }).reason,
    "todo_force_refresh",
  );
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 2, todoNoProgress: true, todoProgressNudged: true, waitRegisterNudged: true, lastText: waitStatus }).action,
    "continue",
  );
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 2, todoNoProgress: true, todoProgressNudged: true, lastText: "还在检查代码，暂无结论。" }).reason,
    "todo_force_refresh",
  );
}
// 2026-12-22：剩余 todo 明确等未来时间窗/触发条件时，DONE 安静收口（不误报 todo 未清）
{
  const waitTodoDone =
    "▸ 看板对齐：#8 保持 pending，description 已写明触发条件（日期 ≥ 12-27 且 owner 授权预算后重开）。\nDONE: todo 已对齐";
  assert.equal(decideContinuation({ ...base, pendingTodos: 1, lastText: waitTodoDone }).reason, "done_wait");
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 1, lastText: waitTodoDone, doneWithPendingNudged: true }).reason,
    "done_wait",
  );
  assert.equal(
    decideContinuation({ ...base, pendingTodos: 1, lastText: "DONE: 本段完成，但还有一条待办没处理。" }).reason,
    "done_pending_todos",
  );
}
// 非等待的 BLOCKED 不应被误判成 wait_register
assert.equal(
  decideContinuation({ ...base, lastText: "BLOCKED: 等独立复验" }).reason,
  "blocker_nudge",
);
// 非 D4 的 BLOCKED 仍走原 blocker 分支；真 D4 的 BLOCKED 仍被门挡住
assert.equal(
  decideContinuation({ ...base, pendingTodos: 2, lastText: "BLOCKED: 需要你确认是否删除旧数据", blockerNudged: true }).reason,
  "blocker",
);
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
  // 2026-12-19：普通任务消息隐式上膛 → 子代理清零后的第一次 DONE 先续一次复核（done_long_run），
  // 第二次 DONE 才收口（done_long_run_settled）。
  const fin1 = await emit("agent_before_settle", settle("DONE: 代码审查完成。"));
  assert.equal(fin1?.continue, true);
  assert.equal(receipts.at(-1)?.data.reason, "done_long_run");
  assert.equal(await emit("agent_before_settle", settle("DONE: 代码审查完成。")), undefined);
  assert.equal(receipts.at(-1)?.data.reason, "done_long_run_settled");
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
  for (let i = 0; i < 12; i += 1) msgs.push(bashIn("/repo/P"));
  const sameProject = todoStaleness(msgs, "/repo/P");
  assert.equal(sameProject.pending, 2);
  assert.equal(sameProject.projectTools, 12);
  // 2026-11-12：项目级陈旧阈值 12→24（与 bin/todo_hygiene_audit.py 同源），12 次不再算陈旧。
  assert.equal(sameProject.stale, false, "12 次还没到项目级陈旧阈值 24");
  for (let i = 0; i < 12; i += 1) msgs.push(bashIn("/repo/P"));
  const deeper = todoStaleness(msgs, "/repo/P");
  assert.equal(deeper.projectTools, 24);
  assert.equal(deeper.stale, true, "同一项目内 24 次工具没刷 todo 必须判陈旧");
  // 另建一份只含 12 次的样本，验证跨项目不互相拖累（msgs 已被上面加到 24）。
  const crossMsgs = [{ role: "user", content: "在项目 P 里干活" }, todoResult(tasks)];
  for (let i = 0; i < 12; i += 1) crossMsgs.push(bashIn("/repo/P"));
  const otherProject = todoStaleness(crossMsgs, "/repo/Q");
  assert.equal(otherProject.projectTools, 0);
  assert.equal(otherProject.stale, false, "别的项目里干活不应拖累本项目 todo");
  assert.equal(projectOf({ args: { path: "/repo/P/src/a.ts" } }), "/repo/P/src");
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

// 2026-12-20：DONE 但外部进程仍在跑（回放：DONE 后裸继续 20 抽 14 条 done_premature）。
{
  const real = [
    "DONE: 06:37 现场：round=46 @06:33:08 rc=0，driver pid 69356 仍在运行，deadline 07:00 自行退出。",
    "DONE: 已补齐 决策记录。训练还在跑（epoch 3/10），结果出来再对比。",
    "DONE: 目录登记已完成并通过机检验收；HF 仓库分片下载仍在进行（约 83%）。",
  ];
  for (const t of real) {
    const d = decideContinuation({ ...base, lastText: t, pendingTodos: 0 });
    assert.equal(d.reason, "done_still_running", t);
    assert.equal(d.action, "continue");
    // 纠正过一次 → 正常收口
    assert.equal(decideContinuation({ ...base, lastText: t, pendingTodos: 0, doneRunningNudged: true }).reason, "done");
    // 已登记后台任务 → 不拦（本机新版在 DONE 前短路为 bg_wait，等完成事件唤醒）
    assert.equal(decideContinuation({ ...base, lastText: t, pendingTodos: 0, bgRunning: 1 }).reason, "bg_wait");
  }
  // 真完成的 DONE 不误拦（含「运行」「进程」等词但不是仍在跑）
  const finished = [
    "DONE: 3 个真故障已修并验收通过（service A 200/item、service B 200/TWD），进程已退出 rc=0。",
    "DONE: 一张对比图已发到你手机（Telegram message_id 341）。",
    "DONE: 运行 run_extension_tests.sh → ALL GREEN（node:50 files）。",
    "DONE: 网关已 kickstart，`launchctl list` PID 25689 存活，Telegram 18:26 Connected。",
    "DONE: 交接要点：训练中断于 209/2500，200 步 checkpoint 已保存，WP 开机后可续。",
    "DONE: 整夜值守收口——夜窗已于 07:00 结束，无遗留等待进程。",
    "DONE: 根因写入决策；launchd job 仍在，guard 已拉起；另一台设备的同步项仍在待办列表。",
  ];
  for (const t of finished)
    assert.equal(decideContinuation({ ...base, lastText: t, pendingTodos: 0 }).reason, "done", t);
  // D4 不受影响
  assert.notEqual(decideContinuation({ ...base, lastText: "NEED_DECISION: 训练仍在跑，是否公开发布模型？", pendingTodos: 0 }).reason,
    "done_still_running");
  // 否定句先剔除：无遗留等待进程 / 不再轮询等待 不算「仍在跑」
  assert.equal(RUNNING_HINT.test("无遗留等待进程".replace(RUNNING_NEGATED, "")), false);
  assert.equal(RUNNING_HINT.test("不再轮询等待".replace(RUNNING_NEGATED, "")), false);
}
console.log("PASS: DONE 但进程仍在跑 → 纠正一次去 bg_watch；已登记/真完成/D4 不拦");

// 2026-12-20 research_skipped：7 天 owner 81 轮要搜/调研，只有 25 轮真调检索工具。
{
  const m = await import("../extensions/auto-continue.ts");
  // 真实漏搜原句→ 外搜意图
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
  assert.equal(m.isResearchCall("mcp__search__web_search", {}), true);
  assert.equal(m.isResearchCall("web_fetch", {}), true);
  assert.equal(m.isResearchCall("bash", { command: "python3 scripts/deep_research.py --query x" }), true);
  assert.equal(m.isResearchCall("bash", { command: "grep -rn foo /repo" }), false);
  assert.equal(m.isResearchCall("read", { path: "docs/web-search-notes.md" }), false);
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
  assert.match(nudge(1, 40, "research_skipped", {}), /web_search[\s\S]*web_fetch/);
}
console.log("PASS: owner 要搜却没搜 → 纠正一次去 web_search/web_fetch；本地搜索/已搜/豁免/D4 不拦");


// 2026-12-16（四方会审 B）：验收必须与改动相关；强验证器/无路径/shell 改盘不误杀。
assert.equal(isVerificationRelevant("pytest -q", ["src/app.ts"]), true, "pytest 应放行");
assert.equal(isVerificationRelevant("node --test src/app.ts", ["src/app.ts"]), true, "node --test 应放行");
assert.equal(isVerificationRelevant("python3 /tmp/check_app.py", ["src/app.ts"]), false, "无关脚本不应算验收");
assert.equal(isVerificationRelevant("grep -c foo /tmp/other.log", ["src/app.ts"]), false, "无关 grep 不应算验收");
assert.equal(isVerificationRelevant("grep -c build src/app.ts", ["src/app.ts"]), true, "提到改过文件名应放行");
assert.equal(isVerificationRelevant("grep -c foo /tmp/x.log", ["src/app.ts"], true), true, "shell 改盘未知路径应退回旧行为");
assert.equal(isVerificationRelevant("grep -c foo /tmp/x.log", []), true, "无路径记录应保持旧行为");
console.log("PASS: 验收命令相关性门（强验证器/文件关联/未知路径回退）");

// 2026-12-16（A 会话轮转，四方会审两席阈值修订：≥3 压缩或 ≥8h）
const rot = (o: Record<string, unknown> = {}) => ({
  compactions: 0, ageMs: 0, dirty: false, verified: false, pendingSubagents: 0, ...o,
});
assert.equal(shouldRotateSession(rot({ compactions: ROTATE_COMPACTIONS - 1, ageMs: ROTATE_MAX_AGE_MS - 1 })), false, "未达阈值不转");
assert.equal(shouldRotateSession(rot({ compactions: ROTATE_COMPACTIONS })), true, "3 次压缩应转");
assert.equal(shouldRotateSession(rot({ ageMs: ROTATE_MAX_AGE_MS })), true, "8h 应转");
assert.equal(shouldRotateSession(rot({ compactions: 9, dirty: true, verified: false })), false, "改过未验收不得轮转");
assert.equal(shouldRotateSession(rot({ compactions: 9, dirty: true, verified: true })), true, "已验收可转");
assert.equal(shouldRotateSession(rot({ compactions: 9, pendingSubagents: 1 })), false, "子代理未回收不转");
// 2026-12-22：已轮转过的会话不再重复触发（生产 7 天 66 次 rotate_session 里 62 次是重复拦截）。
assert.equal(shouldRotateSession(rot({ compactions: 9, alreadyRotated: true })), false, "已轮转过不再重复转");

// 2026-12-19: Pi 1.10 session id lives on ctx.sessionManager.getSessionId().
// Previously ctx.sessionId was always undefined → rotation counter never wrote state.
assert.equal(sessionIdFromCtx({ sessionManager: { getSessionId: () => "sid-live" }, sessionId: "stale" }), "sid-live", "1.10 sessionManager.getSessionId 优先");
assert.equal(sessionIdFromCtx({ sessionId: "sid-legacy" }), "sid-legacy", "legacy ctx.sessionId 回退");
assert.equal(sessionIdFromCtx({}, { sessionId: "sid-event" }), "sid-event", "event.sessionId 回退");
assert.equal(sessionIdFromCtx({ sessionManager: { getSessionId: () => { throw new Error("dead ctx"); } }, sessionId: "sid-fallback" }), "sid-fallback", "取 id 抛错时回退不崩");

const handoff = renderHandoff({
  sessionId: "ses_abc", goal: "把首单数据补上", decisionReason: "pending_todos",
  pendingTodos: 2, pendingItems: ["- [pending] 修表单"], lastText: "已修一半",
  dirty: true, verified: true, editVersion: 3, verifyCalls: 1, compactions: 3, ageMs: 1000,
});
for (const sec of ["## 目标", "## 状态", "## 未完成 todo", "## 最后验证回执", "## 下一步"]) {
  assert.ok(handoff.includes(sec), `交接缺段 ${sec}`);
}
assert.ok(handoff.includes("修表单") && handoff.includes("把首单数据补上"), "交接应含 todo 与目标");

const todos = [
  { role: "toolResult", toolName: "todo", details: { tasks: [
    { content: "已完成项", status: "completed" }, { content: "待办项", status: "in_progress" },
  ] } },
];
assert.deepEqual(lastPendingTodoItems(todos as any), ["- [in_progress] 待办项"], "只列未完成 todo");

const td = mkdtempSync(join(tmpdir(), "pi-handoff-"));
try {
  const p = writeHandoffAtomic(td, "ses/abc", "hello");
  assert.ok(p && readFileSync(p, "utf8") === "hello", "交接原子写应成功且过滤路径字符");
  assert.equal(writeHandoffAtomic("/dev/null/not-a-dir", "x", "y"), null, "写失败必须返回 null（不得静默）");
} finally {
  rmSync(td, { recursive: true, force: true });
}
console.log("PASS: A 会话轮转（阈值/门/交接 5 段/待办提取/原子写失败返回 null）");

// 2026-12-20（R-20261220-28-air B 项）：无收口行回放测试（真实末句作 fixture）。
// 判据：enabled 下「无收口行（无 DONE:/BLOCKED:/NEED_DECISION:）+ 仍有剩余工作信号」不得 settle，
// 必须 continue（checkpoint/pending_todos 等），否则属「该续没续」判据漏；D4 门不放松。
const noCloseFixtures = [
  "▸ 阶段小结（含证据） • 已做到：ep73 已发布 ✓（series/usa.json state=POSTED）",
  "▸ 本轮收口  • 存量改动（3 文件，均未提交）",
  "▸ 进度（2026-12-16 11:26 CST）  　• S8NazaNudeV4Train RUNNING，step 1284 / 2500（51%）",
  "现在做到哪：WP 离线约 57 分钟，自愈循环（pid 35078）仍在等，最长窗口约 90 分钟。",
  "▸ 已做到哪（证据）  ▸ 改动（7 处）",
];
for (const t of noCloseFixtures) {
  const d = decideContinuation({ ...base, lastText: t, pendingTodos: -1, segmentTools: 10 });
  assert.equal(d.action, "continue", `无收口行且有剩余信号必须续跑: ${t.slice(0, 30)}`);
  assert.equal(d.reason, "checkpoint", `应走 checkpoint: ${t.slice(0, 30)}`);
}
// D4 门不放松：需 owner 决策的文本仍必须 stop
assert.equal(
  decideContinuation({ ...base, lastText: "BLOCKED: 需要你确认是否删除旧数据。", blockerNudged: true, blockerNudges: 3 }).reason,
  "blocker",
);
// disabled 开关关闭时仍立即 stop（enabled=false 是 owner 闸门，不被文本绕过）
assert.equal(decideContinuation({ ...base, enabled: false, lastText: noCloseFixtures[0], segmentTools: 10 }).reason, "disabled");
console.log("PASS: 无收口行回放（enabled 必续 / D4 仍停 / disabled 仍停）");

// 2026-12-24 残余限制回归（轮转一次性 / 同理由豁免 / 等待收口 / 不可重试 400 / pacing 误判 / 只读验收）
import {
  shouldRotateSession as _srs,
  isBoundedLongRunReason as _iblr,
  NON_RETRYABLE_PROVIDER_ERROR as _nrpe,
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
  const td = mkdtempSync(join(tmpdir(), "pi-handoff-guard-"));
  try {
    assert.equal(hasHandoffForSession("sid-not-yet", td), false, "无交接文件不算已轮转");
    writeFileSync(join(td, "sid-done.md"), "handoff");
    assert.equal(hasHandoffForSession("sid-done", td), true, "有交接文件即已轮转");
    writeFileSync(join(td, "sid_a_b.md"), "handoff");
    assert.equal(hasHandoffForSession("sid/a?b", td), true, "路径字符清洗后仍能识别");
    assert.equal(hasHandoffForSession("sid-other", td), false, "别会话交接不串用");
  } finally { rmSync(td, { recursive: true, force: true }); }
  console.log("PASS: 交接文件存在 = 已轮转（磁盘标记不依赖 40 条易淘汰轮转记录）");
}

{
  const td = mkdtempSync(join(tmpdir(), "pi-hot-reload-mark-"));
  try {
    assert.equal(hotReloadPendingMark("sid-a", td), null, "无标记不拦");
    writeFileSync(join(td, "sid-a.json"), JSON.stringify({ at: "x", from: "a", to: "b", resume: false }));
    assert.ok(hotReloadPendingMark("sid-a", td), "有效标记应识别");
    assert.equal(markHotReloadResume("sid-a", td), true, "补写 resume 应成功");
    assert.equal(JSON.parse(readFileSync(join(td, "sid-a.json"), "utf8")).resume, true, "resume 应置 true");
    writeFileSync(join(td, "bad.json"), "not json");
    assert.equal(hotReloadPendingMark("bad", td), null, "坏标记不拦");
    assert.equal(markHotReloadResume("missing", td), false, "无标记补写返回 false");
  } finally { rmSync(td, { recursive: true, force: true }); }
  console.log("PASS: 热更新标记识别与 resume 补写（坏标记不拦）");
}

// 2026-12-24 research follow-ups: strict closing markers, external completion verify,
// deadline wrap-up turn, and rate-limit/quota waiting.
{
  const { closingMarkerText, lastProtocolLine } = await import("../extensions/auto-continue.ts");
  assert.equal(closingMarkerText("说明\n```md\nDONE: fake inside fence\n```\n继续工作"), "说明\n继续工作");
  assert.equal(closingMarkerText("说明\n```\nBLOCKED: fake\n```\n还在做"), "说明\n还在做");
  assert.equal(closingMarkerText("> BLOCKED: quoted example\n> DONE: quoted\n正在继续"), "正在继续");
  assert.equal(lastProtocolLine("> BLOCKED: 引用里的示例\n正在继续"), "");
  assert.equal(closingMarkerText("DONE: 真的收尾\n"), "DONE: 真的收尾");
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
  const { completionVerifyCommand, runCompletionVerify } = await import("../extensions/auto-continue.ts");
  const td = mkdtempSync(join(tmpdir(), "pi-completion-verify-"));
  try {
    const vdir = join(td, "completion-verify");
    mkdirSync(vdir, { recursive: true });
    writeFileSync(join(vdir, "sid-a.cmd"), "true\n");
    const env: any = { PI_COMPLETION_VERIFY_CMD: "", PI_AUTO_CONTINUE_STATE_DIR: td };
    assert.equal(completionVerifyCommand("sid-a", env), "true");
    assert.equal(completionVerifyCommand("sid-missing", env), "");
    assert.equal(completionVerifyCommand("sid-a", { ...env, PI_COMPLETION_VERIFY_CMD: "echo override" }), "echo override");
    assert.deepEqual(
      (({ ok, code }) => ({ ok, code }))(runCompletionVerify("true", td)),
      { ok: true, code: 0 },
    );
    const bad = runCompletionVerify("echo detail >&2; exit 3", td);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 3);
    assert.match(bad.output, /detail/);
    const slow = runCompletionVerify("sleep 2", td, 120);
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
  } finally { rmSync(td, { recursive: true, force: true }); }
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
  const { RATE_LIMIT_ERROR, RATE_LIMIT_WAIT_MAX, rateLimitWaitMs } = await import("../extensions/auto-continue.ts");
  assert.ok(RATE_LIMIT_ERROR.test("429 Too Many Requests"));
  assert.ok(RATE_LIMIT_ERROR.test("You exceeded your current quota"));
  assert.ok(RATE_LIMIT_ERROR.test("rate_limit_exceeded"));
  assert.ok(!RATE_LIMIT_ERROR.test("Connection error"));
  const rl = "429 Too Many Requests: rate limit exceeded, retry after 30s";
  assert.equal(
    decideContinuation({ ...base, outcome: "error", errorMessage: rl, errorNudges: 3 }).reason,
    "error_rate_limit_wait",
  );
  assert.equal(
    decideContinuation({ ...base, outcome: "error", errorMessage: rl, rateLimitWaits: RATE_LIMIT_WAIT_MAX }).reason,
    "outcome:error_rate_limit_exhausted",
  );
  assert.equal(
    decideContinuation({ ...base, outcome: "error", errorMessage: "400 invalid_request_error: rate limit field invalid" }).reason,
    "outcome:error_fatal",
  );
  assert.equal(rateLimitWaitMs("retry after 30s", 1, { baseMs: 1000, maxMs: 600000 }), 30000);
  assert.equal(rateLimitWaitMs("try again in 2m 30s", 1, { baseMs: 1000, maxMs: 600000 }), 150000);
  assert.equal(rateLimitWaitMs("no hint", 1, { baseMs: 15000, maxMs: 300000 }), 15000);
  assert.equal(rateLimitWaitMs("no hint", 2, { baseMs: 15000, maxMs: 300000 }), 30000);
  assert.equal(rateLimitWaitMs("no hint", 10, { baseMs: 15000, maxMs: 300000 }), 300000);
  assert.equal(rateLimitWaitMs("retry after 9999s", 1, { baseMs: 1000, maxMs: 300000 }), 300000);
  assert.match(nudge(1, 24, "error_rate_limit_wait", { includeProtocol: false, rateLimitError: rl }), /429/);
  console.log("PASS: 限流/配额错误单独分类——解析 Retry-After/退避有界等待重试，400 fatal 仍优先");
}
