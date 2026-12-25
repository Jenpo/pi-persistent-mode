/**
 * auto-continue.ts — Pi 长任务有界自动续跑（owner 2026-10-27）
 *
 * 问题：Pi 的 agent loop 只在模型继续发工具调用时进入下一 turn；模型一旦输出
 * 阶段汇报（"本轮完成两项…"）而不发工具调用，run 就 settle 回编辑器，用户必须
 * 反复输入"继续"。实测 8 个会话里出现 57 次裸"继续"，典型模式是上一轮做完 3–34
 * 步后在检查点停下。
 *
 * 机制：注册 `agent_before_settle` 边界（Pi 1.4 官方扩展点）。在 run 即将结算时
 * 追加一条 custom_message（user 侧可见）并返回 `continue: true`，让 Pi 再发一次
 * 模型请求。是否续跑由纯函数 `decideContinuation` 判定，按优先级：
 *
 * 2026-11-06 补盲区：settle 只在模型纯文本收尾时触发；模型连续发工具调用的长回合
 * （实测最坏 1159 次工具不刷 todo）里门全程失明。另注册 `turn_end` 边界（每个
 * assistant turn 都触发，含带 toolCall 的）做回合内 todo 提醒：pending>0 且同指纹
 * 工具积满 TODO_TAIL_TOOLS → 注入一条短提醒并 continue（每轮 todo 语义刷新后最多一次）。
 *   关闭 / 非 normal 结束 / 预算用尽 / 超时 / BLOCKED / NEED_DECISION /
 *   REVIEW_REQUIRED / DONE / 连续无进展 → 停；
 *   有 pending todo / 用户本轮明确要求长跑 / 上一条自述"接下来执行" → 续。
 * 决策级与状态定义见 docs/specs/decision-authority-and-task-states.md。
 *
 * 安全边界（不因续跑扩大授权）：
 * - 续跑指令显式保留付费/删除/发布/凭证/跨机写入/owner 决策门；
 * - 不切换模型、不重建上下文、不伪造进度；
 * - 被用户中断（outcome=aborted）或护栏 abort 时不复活；
 * - 每个用户轮最多 `PI_AUTO_CONTINUE_MAX` 次（默认 24），墙钟上限 120 分钟，
 *   连续 3 次零进展即停；`/autocontinue off` 随时关。
 *
 * 关闭方式：`/autocontinue off`，或环境变量 `PI_AUTO_CONTINUE=off`。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runningForSession } from "./background-tasks.ts";

// 2026-11-01：24→40，配合墙钟 240 分钟（owner 贴出 24/24 用尽的续跑）。
const DEFAULT_BUDGET = 40;
// 2026-11-01：120→240。Mac 48h 有 4 次 wall_clock 停机后 owner 手动「继续」（任务仍在推进）；续跑次数 budget 仍兜底。
const DEFAULT_MAX_WALL_MINUTES = 240;
const NO_PROGRESS_FUSE = 3;

// 2026-12-16（四方会审 A，阈值由两席复核：6 次压缩/12h 太晚，改 ≥3 次或 ≥8h）：
// 长会话轮转 —— 达阈值且处于可交接点时，停止本会话自动续跑并写 5 字段交接文件（目标/状态/
// 未完成 todo/最后验证回执/下一步）。宁可不转，不可丢活：验证未过/有在飞子代理/交接写不出
// 都保持原续跑行为；只有「本来要 continue」时才转（自然结束不重复开新会话）。
export const ROTATE_COMPACTIONS = 3;
export const ROTATE_MAX_AGE_MS = 8 * 3600 * 1000;

export interface RotateInput {
  compactions: number;
  ageMs: number;
  dirty: boolean;
  verified: boolean;
  pendingSubagents: number;
  /** 2026-12-24：本会话已轮转过（交接已写/已请求新会话）：不再重复拦停同一会话。 */
  alreadyRotated?: boolean;
  /** 2026-12-24：长跑进行中（owner 要求做到 DONE/时间盒），轮转停会打断无人值守任务 → 不转。 */
  longRun?: boolean;
  /** 2026-12-24：还有未完成 todo（或子代理）时仍在推进；轮转停会丢连续性 → 不转。 */
  pendingTodos?: number;
}

export function shouldRotateSession(i: RotateInput): boolean {
  if (i.alreadyRotated) return false;
  if (i.longRun) return false;
  if (i.pendingSubagents > 0) return false;
  if ((i.pendingTodos ?? 0) > 0) return false;
  // 改过文件未过验收 = 验证还没收口，先让 verify_first 把活验完（评审条件③）。
  if (i.dirty && !i.verified) return false;
  return i.compactions >= ROTATE_COMPACTIONS || i.ageMs >= ROTATE_MAX_AGE_MS;
}

/** 2026-12-22：自动轮转后新会话的第一句（用户消息，好让新会话按长跑任务识别并续跑）；纯函数。 */
export function rotateResumePrompt(handoffMd: string, handoffPath: string): string {
  return [
    "【自动轮转续接】上一会话压缩过多已自动轮转到本会话。按下面交接继续原任务直到 DONE:/BLOCKED:/NEED_DECISION:，不要复述、不要等确认。",
    `交接文件：${handoffPath}`,
    "",
    String(handoffMd ?? "").slice(0, 12000),
  ].join("\n");
}

export function lastPendingTodoItems(messages: any[]): string[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === "toolResult" && m.toolName === "todo" && Array.isArray(m?.details?.tasks)) {
      return m.details.tasks
        .filter((t: any) => t?.status === "pending" || t?.status === "in_progress")
        .map((t: any) => `- [${t.status}] ${String(t.content ?? t.title ?? t.description ?? "").slice(0, 160)}`);
    }
  }
  return [];
}

export interface HandoffInput {
  sessionId: string;
  goal: string;
  decisionReason: string;
  pendingTodos: number;
  pendingItems: string[];
  lastText: string;
  dirty: boolean;
  verified: boolean;
  editVersion: number;
  verifyCalls: number;
  compactions: number;
  ageMs: number;
  now?: string;
}

export function renderHandoff(i: HandoffInput): string {
  const at = i.now ?? new Date().toISOString();
  const last = String(i.lastText ?? "").trim().slice(-1500);
  return [
    `# Session handoff ${i.sessionId}`,
    `generated_at: ${at}`,
    `rotate_reason: compactions=${i.compactions} age_min=${Math.round(i.ageMs / 60000)}`,
    "",
    "## 目标",
    String(i.goal || "(未捕获：见原会话最后一条用户任务消息)").slice(0, 1200),
    "",
    "## 状态",
    `- 原会话续跑理由: ${i.decisionReason}`,
    `- 未完成 todo 数: ${i.pendingTodos}`,
    "",
    "## 未完成 todo",
    i.pendingItems.length ? i.pendingItems.join("\n") : `(未拿到任务明细；pending=${i.pendingTodos})`,
    "",
    "## 最后验证回执",
    `- dirty=${i.dirty} verified=${i.verified} edit_version=${i.editVersion} verify_calls=${i.verifyCalls}`,
    "- 最后助手文本（尾段）：",
    last ? "```\n" + last + "\n```" : "(空)",
    "",
    "## 下一步",
    `在新会话先读本文件与项目入口，核对未完成 todo 与验证状态，从原续跑理由「${i.decisionReason}」对应的工作继续；不要重做已完成步骤。`,
    "",
  ].join("\n");
}

export function writeHandoffAtomic(dir: string, sessionId: string, content: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    const safe = String(sessionId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
    const target = join(dir, `${safe}.md`);
    const tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, target);
    return target;
  } catch {
    return null;
  }
}

function rotationStateFile(): string {
  return join(homedir(), ".pi/agent/state/session-rotation.json");
}

/** 2026-12-19：Pi 1.7 的 ctx 没有 sessionId 字段（旧写法恒为空 → 会话轮转/计数在 Air 从未生效）。 */
export function sessionIdOf(ctx: any): string {
  try { return String(ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionId ?? ""); } catch { return String(ctx?.sessionId ?? ""); }
}

function handoffDir(): string {
  return join(homedir(), ".pi/agent/handoff");
}

/** 2026-12-24：磁盘上已有本会话交接文件 = 已经轮转过（不依赖易被轮换/淘汰的内存状态）。 */
export function hasHandoffForSession(sessionId: string, dir = handoffDir()): boolean {
  try {
    const safe = String(sessionId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
    return existsSync(join(dir, `${safe}.md`));
  } catch { return false; }
}

/** 2026-12-24：hot-reload 已发出重载请求的标记文件（存在 = 等待 run 空闲以重载）。 */
export function hotReloadPendingMark(sessionId: string, dir?: string): string | null {
  try {
    const safe = String(sessionId || "").replace(/[^\w.-]/g, "_");
    if (!safe) return null;
    const base = dir ?? process.env.PI_HOT_RELOAD_DIR ?? join(process.env.PI_AGENT_DIR || join(homedir(), ".pi/agent"), "state/hot-reload");
    const p = join(base, `${safe}.json`);
    if (!existsSync(p)) return null;
    JSON.parse(readFileSync(p, "utf8"));
    return p;
  } catch { return null; }
}

/** 2026-12-24：给待重载标记补 resume=true——续跑门为热更新让路后，重载完自动接回原任务。 */
export function markHotReloadResume(sessionId: string, dir?: string): boolean {
  const p = hotReloadPendingMark(sessionId, dir);
  if (!p) return false;
  try {
    const mark = JSON.parse(readFileSync(p, "utf8"));
    mark.resume = true;
    mark.resume_at = new Date().toISOString();
    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(mark), "utf8");
    renameSync(tmp, p);
    return true;
  } catch { return false; }
}

/** 2026-12-24（Vercel ralph-loop verifyCompletion 模式）：可选的「外部完成校验」。
 *  命令来自 PI_COMPLETION_VERIFY_CMD 或 state/completion-verify/<sid>.cmd；只有命令 exit 0 才信任 DONE。
 *  返回空串 = 未配置（保持旧行为）。 */
export function completionVerifyCommand(sessionId: string, env: NodeJS.ProcessEnv = process.env, stateDir?: string): string {
  const fromEnv = String(env.PI_COMPLETION_VERIFY_CMD ?? "").trim();
  if (fromEnv) return fromEnv;
  try {
    const safe = String(sessionId || "").replace(/[^\w.-]/g, "_");
    if (!safe) return "";
    const dir = stateDir || join(env.PI_AUTO_CONTINUE_STATE_DIR || join(env.PI_AGENT_DIR || join(homedir(), ".pi/agent"), "state"), "completion-verify");
    return readFileSync(join(dir, `${safe}.cmd`), "utf8").trim();
  } catch { return ""; }
}

export function runCompletionVerify(
  command: string,
  cwd: string,
  timeoutMs = envNumber("PI_COMPLETION_VERIFY_TIMEOUT_MS", 120_000, 1000, 600_000),
): { ok: boolean; code: number | null; output: string; ms: number } {
  const t0 = Date.now();
  const res = spawnSync(String(command), { shell: true, cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8" });
  const out = `${res.stdout ?? ""}${res.stderr ?? ""}${res.error ? `\n${res.error.message}` : ""}`.trim();
  return { ok: !res.error && res.status === 0, code: typeof res.status === "number" ? res.status : null, output: out.slice(-2000), ms: Date.now() - t0 };
}

interface RotRec {
  compactions: number;
  first_seen: number;
  last_seen: number;
  /** 2026-12-24：轮转已发生时间；非空则本会话不再重复触发 rotate_session 停。 */
  rotated_at?: number;
  /** 2026-12-24：轮转交接文件路径（审计用）。 */
  rotated_handoff?: string;
}

/** 2026-12-22：时间盒按 sessionId 落盘，热加载（同 sid）后恢复；轮转靠续接 prompt 里的 RUN_UNTIL 行带过去。 */
function runUntilFile(): string {
  return process.env.PI_RUN_UNTIL_STATE
    || (process.env.PI_AUTO_CONTINUE_STATE_DIR ? join(process.env.PI_AUTO_CONTINUE_STATE_DIR, "run-until.json") : join(homedir(), ".pi/agent/state/run-until.json"));
}
export function loadRunUntil(sid: string, nowMs = Date.now()): number {
  try {
    const m = JSON.parse(readFileSync(runUntilFile(), "utf8"));
    const v = Number(m?.[sid] ?? 0);
    return v > nowMs ? v : 0;
  } catch { return 0; }
}
export function saveRunUntil(sid: string, ms: number, nowMs = Date.now()): void {
  if (!sid) return;
  try {
    let m: Record<string, number> = {};
    try { m = JSON.parse(readFileSync(runUntilFile(), "utf8")) || {}; } catch {}
    for (const k of Object.keys(m)) if (!(Number(m[k]) > nowMs)) delete m[k];
    if (ms > nowMs) m[sid] = ms; else delete m[sid];
    mkdirSync(dirname(runUntilFile()), { recursive: true });
    writeFileSync(runUntilFile() + ".tmp", JSON.stringify(m));
    renameSync(runUntilFile() + ".tmp", runUntilFile());
  } catch {}
}

function loadRotation(): Record<string, RotRec> {
  try {
    const raw = JSON.parse(readFileSync(rotationStateFile(), "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function saveRotation(m: Record<string, RotRec>): void {
  try {
    const now = Date.now();
    const kept: Record<string, RotRec> = {};
    for (const [k, v] of Object.entries(m)) {
      if (v && typeof v === "object" && now - Number(v.last_seen ?? 0) < 7 * 86400_000) kept[k] = v;
    }
    const entries = Object.entries(kept)
      .sort((a, b) => b[1].last_seen - a[1].last_seen)
      .slice(0, 40);
    const f = rotationStateFile();
    mkdirSync(dirname(f), { recursive: true });
    const tmp = `${f}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries), null, 1), "utf8");
    renameSync(tmp, f);
  } catch {
    /* 状态写失败不阻断：只影响下次计数起点 */
  }
}

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

// 用户本轮是否明确要求长跑（"直到完成/全自动/不要停/继续"等）。
// 2026-10-27 二审：按真实语料补齐口语形态（实测 owner 写过"继续b不再停""继续 b不每步停""继续连接调试"，
// 旧正则一条都不命中，导致整轮 longRunRequested=false）。
const LONG_RUN_REQUEST = new RegExp(
  [
    "直到(?:真正|全部)?(?:完成|做完|收口|结束|搞定)",
    "一次(?:性)?(?:做完|完成|跑完|搞定)",
    "全自动(?:完成|跑完|执行|推进|做)?",
    "不(?:要|再|会|用|许)?(?:停|中断|每步|等我)|别(?:停|中断)|不必(?:停|等我)",
    "(?:每步|一步步|一步一步).{0,6}(?:停|问|等)",
    "不用(?:问我|确认|等我|征求意见)|别问我|不要问我",
    "持续(?:执行|推进|迭代|优化|做完|做)",
    "连续(?:执行|迭代|跑|做|干)",
    "长跑|长任务|跑完(?:为止|再停)|做完为止|收口为止|干完为止",
    "迭代\\s*\\d+\\s*轮|一口气|连着做|接着干|自己决定|你来判断(?:就行)?|一直(?:做|跑|干|弄|执行|推进)",
    "keep\\s+going|until\\s+(?:it'?s\\s+)?done|don'?t\\s+stop",
    "^\\s*(?:继续|接着|然后|继续吧|往下|go\\s*on|continue)\\s*[。.!！]?\\s*$",
  ].join("|"),
  "i",
);

// 用户明确要求"先停/等我回复"：本轮禁止自动续跑（尊重节奏，不抢跑）。
const PACING_STOP = /(?<!呼吸|睡眠|心室|心脏)(?:先|暂|稍)停(?!用|掉|通知|提醒|告警|服务|功能|按钮|设置|模式|页面|状态|键|菜单|选项|消息|测试|药)|停下来|停一下|等我(?:回复|确认|说|指令)|等我|我回复后再|先汇报再等|不要继续|别继续/i;

// ── 常驻禁令（2026-10-30 事故）：owner 的「停/不许/不允许/禁止」必须能穿透 auto-continue。
// 事故现场：owner 只写了 "stop～" 与 "不允许有弹窗脚本存在"，PACING_STOP 一条都不命中，
// 且 pacingStop 每轮 resetTurn() 清空 → 下一轮续跑把「原任务」重新锚上来，继续弹窗 2 次。
// 所以禁令需要 a) 覆盖真实口语/英文/全角标点；b) 粘到会话结束，只有显式放行才解除。
const STOP_WORD = /(?:^|[\s，,。.!！？?~～…])(?:stop|halt|abort|cancel|quit)\b|^\s*(?:停|停手|停止|停下|暂停|打住)\s*[。.!！~～…]?\s*$|停(?:下来|一下|手)|打住/i;

// 常驻禁令：不是「这一轮先停」，而是「以后不许这样」。命中即上锁。
const STANDING_BAN = new RegExp(
  [
    "不(?:允许|许可|准|许)",
    "禁止",
    "不(?:可|得|能)(?:再)?(?:这样|这么|此|调|用|起|弹|写|改|动)",
    "别再|别再(?:干|做|弄|动|弹|跑|执行)",
    "以后(?:不要|别|不许|不准)",
    "不要再(?:弹|起|跑|执行|调用|碰)",
    // 2026-11-20 补漏（实测「不要用 Chrome 起窗口」漏判）：旧式只认「不要再…」，
    // 没有「再」的「不要用/别用/不要起/不要碰」全都逃过禁令，等于禁令失效。
    "(?:不要|别|不准|不许)(?:用|起|调|碰|动|开|跑)",
    "no more|never (?:do|run|launch)|do not (?:run|launch|do|use)",
  ].join("|"),
  "i",
);

// 显式放行：解除禁令。必须没有被否定（"别继续""不要继续"不是放行）。
const LATCH_RELEASE = new RegExp(
  [
    "^\\s*(?:继续|接着|放行|解禁|恢复|可以了|行了|好了|现在可以|继续吧|接着干|往下|干吧)\\s*[。.!！~～…]?\\s*$",
    "\\b(?:resume|continue|go ahead|unblock|release)\\b",
  ].join("|"),
  "i",
);

// 句中明确要求推进（不限整句形式）。禁令句里出现这些 = 禁令只约束某一类动作，不禁止推进。
const ADVANCE_ANYWHERE = /(?:继续(?:推进|做|执行|跑|干|迭代|往下)|一直(?:做|跑|干|推进)|直到(?:完成|做完|收口)|不要停|别停|不用(?:问我|停|等))/i;

export function detectStandingBan(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  // "不要每步停/不用问我" 是长跑指令，不是禁令。
  if (LONG_RUN_REQUEST.test(t)) return false;
  if (LATCH_RELEASE.test(t)) return false;
  // 2026-11-20（实测 8 次上锁 4 次释放，37 次 stop_latched 冻结后续会话）：
  // 「禁止把 PID 当完成证据，继续推进」这类句子本意是约束汇报口径，不是禁止推进，
  // 但旧 LONG_RUN_REQUEST 只认整句锚定的「^继续…$」，句中带「继续推进/继续做/一直做」全不豁免。
  // 禁令只约束某一类动作时，句中明确要求继续 → 按推进优先，不上锁。
  if (ADVANCE_ANYWHERE.test(t)) return false;
  return STANDING_BAN.test(t);
}

/** 是否该上「停止/禁令」锁（合并单轮 stop 与常驻 ban）。 */
/** 禁令作用域：能从原话里认出资源类别就窄化，认不出才用 global。 */
export type BanScope = "browser" | "global";

const BAN_SCOPE_BROWSER = /(?:弹窗|弹窗脚本|窗口|浏览器|chrome|chromium|cdp|headless|web-?start|open\s+-)/i;

export function banScopeOf(text: string): BanScope {
  return BAN_SCOPE_BROWSER.test(String(text ?? "")) ? "browser" : "global";
}

export function detectStopLatch(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  if (LONG_RUN_REQUEST.test(t)) return false;
  if (LATCH_RELEASE.test(t)) return false;
  if (detectStandingBan(t)) return true;
  if (/^\s*(?:停|停止|暂停|stop|halt)\s*[。.!！~～…]?\s*$/i.test(t)) return true;
  return STOP_WORD.test(t);
}

/** 是否显式解除锁（没被否定的放行指令）。 */
export function detectLatchRelease(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  if (/(?:别|不要|先别|不用|暂不|不准|不许)\s*(?:继续|放行|恢复)/i.test(t)) return false;
  if (/(?:不|未)\s*(?:用|要|需)\s*(?:继续|放行)/i.test(t)) return false;
  return LATCH_RELEASE.test(t);
}

// 短指令默认当长跑意图：≤14 字的"继续/接着/往下/接着干"开头，多带口语尾巴（继续b不再停）。
// 2026-12-25：Mac 实测 owner 打字常带拼音残字（「j继」「继」），也算继续。
const SHORT_CONTINUE = /^\s*(?:[a-z]{0,2}继(?:续)?|接着|往下|干|做|跑|go\s*on|continue)/i;

// 2026-11-01: a pseudo tool call is owned by pseudo-toolcall-guard (it retries once
// with the real tool interface). If auto-continue also fires, the model gets two
// nudges for one turn. Detect the same tags and stand down.
const PSEUDO_TOOLCALL = /<\/?(?:tool_call|tool_name|arg_key|arg_value|arguments|function_call|function_results|tool_use|tool_result)\b[^>]*>|<\|tool_call\|>|<\|tool_sep\|>|<\|tool_calls_section_begin\|>/i;

// 需要 owner 介入或被门挡住：命中即停，即使 todo 还有未完成项。
// 2026-12-18（owner：长任务总是每步停；7 天实测 177 次 blocker 停里约 1/3 是误判）：
// 旧正则用 \bBLOCKED\b + /i 做全文匹配，模型在 DONE 收尾里写指标读数（`blocked=1`、`ops blocked 3→1`）
// 或说明「6 小时不可达写 BLOCKED」都会命中 → 在 DONE 分支之前把正常收尾判成 blocker stop，
// owner 只能每步手打「继续」（7 天 346/495 文本收尾后手动继续，69.9%）。
// 判据：协议标记只认**行首**（可带 ▸•-* 项目符号）的 BLOCKED/NEED_DECISION/REVIEW_REQUIRED/STOPPED_*，
// 以及行首的中文交接句式；正文/行内/表格读数里的 blocked 一律不算。外部研究同向：停止条件应由协议标记
// 与环境产物判定，模型自述统计里的词不能当控制信号。
const BLOCKER = new RegExp(
  [
    "^\\s*(?:[▸•\\-*]\\s*)?(?:BLOCKED\\b|NEED_DECISION\\b|REVIEW_REQUIRED\\b|STOPPED_[A-Z_]+)",
    "^\\s*(?:[▸•\\-*]\\s*)?(?:无法继续|权限不足|permission\\s+denied)",
    "^\\s*(?:[▸•\\-*]\\s*)?需要(?:你|owner)(?:确认|授权|提供|决定|介入)",
    "^\\s*(?:[▸•\\-*]\\s*)?请(?:确认|授权|提供|批准)",
    "^\\s*(?:[▸•\\-*]\\s*)?等待(?:你|owner)(?:的)?(?:确认|授权|回复|批准)",
    "^\\s*(?:[▸•\\-*]\\s*)?(?:待授权|待?owner\\s*决策)",
    "^\\s*(?:[▸•\\-*]\\s*)?(?:删除确认|付费(?:确认|授权)|发布(?:确认|授权)|凭证(?:确认|轮换))",
  ].join("|"),
  "mi",
);

/** 2026-12-19：BLOCKED 其实是「等时间/传输/外部任务」——该登记 bg_watch 而不是停住等 owner 打「继续」。 */
// 2026-12-20（Mac 回放 R-20261220-28-air：DONE 后裸「继续」20 抽 14 条是 done_premature，多数 DONE 正文写着
// 「driver pid … 仍在运行」「下载仍在进行 83%」——外部进程还在跑就收口，owner 只能手打继续去看结果）。
// 不收「PID … 存活」：Air 14 天回放 35 条 DONE 里 4 条是常驻服务健康读数（网关 PID 存活），是终态不是待办。
export const RUNNING_HINT = /(?:仍|还)在(?:运行|跑|进行|下载|传输|上传|训练|渲染|同步|编译|构建)|(?:下载|传输|上传|训练|渲染|同步|编译|构建|任务|进程|driver|daemon|job)[^\n。；;]{0,8}(?:仍|还)在(?:运行|跑|进行)|(?:下载|传输|训练|渲染)进行中|still\s+running|in\s+progress/i;
// 否定/已结束说法先剔除再判（Mac 935 条 DONE 回放误报：「无遗留等待进程」「不再轮询等待」）。
export const RUNNING_NEGATED = /(?:无|没有|不再|未见|已无)[^，。；;\n]{0,8}(?:等待|运行|在跑|进程)/g;
// 2026-12-20 research_skipped：Mac 7 天 81 轮 owner 要搜索/调研，只有 25 轮真调了检索工具。
// 外部检索意图（「搜索本地大脑/记忆/日志/代码」不算，先剥掉再判）。
export const RESEARCH_LOCAL = /(?:搜索|搜一下|搜下|搜搜|查一下|查下|检索)(?:一下|下)?[^。，,；;\n]{0,6}(?:本地|大脑|记忆|记录|日志|代码|仓库|文件|目录|会话|台账|历史)/g;
export const RESEARCH_ASK = /搜索|搜一下|搜下|搜搜|调研|研究一下|SOTA|对标|同类(?:型)?的|爆款|竞品|业界|网上|外网|查(?:一下|下)?上游|上游(?:issue|release|仓库|社区)|最佳实践|best\s+practices?|论文|arxiv|开源(?:方案|实现|项目)|有没有(?:现成|成熟)|成功的(?:应用|案例)|deep\s*research|web\s+search/i;
// 长消息多是派单卡（GF 执行器/协议单，背景里带「对标/上游」等名词）：只认明确的搜索/调研祈使。
export const RESEARCH_IMPERATIVE = /(?:你|请|先|再|去|也|并)(?:可以|要|需要)?(?:搜索|搜一下|搜下|调研|外搜)|做(?:一下|一轮)?(?:外部)?调研|外部检索|deep_research|search_reach/;
export function detectResearchAsk(text: string): boolean {
  const t = String(text ?? "").replace(RESEARCH_LOCAL, "");
  return t.length > 400 ? RESEARCH_IMPERATIVE.test(t) : RESEARCH_ASK.test(t);
}
// 检索工具：MCP agent-reach / 四方外搜 / 内置 web；bash 里跑 agent-reach 脚本同样算。
export const RESEARCH_TOOL = /search_reach|deep_research|discover_reach|market_recall|external_search|external_scrape|web_search|web_fetch|x_search/i;
export const RESEARCH_BASH = /agent-reach|reach_tools|deep_research|search_fallback|market_recall|x_search|se_answer/i;
export function isResearchCall(name: string, args: any): boolean {
  if (RESEARCH_TOOL.test(String(name ?? ""))) return true;
  const n = String(name ?? "").toLowerCase();
  if (n === "bash" || n.startsWith("ctx_execute") || n === "codemode")
    return RESEARCH_BASH.test(typeof args === "string" ? args : JSON.stringify(args ?? {}));
  return false;
}
const RESEARCH_WAIVED = /未外搜|无需外(?:部)?搜|不需要外(?:部)?(?:搜索|检索)|no\s+external\s+search/i;
export const WAIT_HINT = /等待?(?:下载|传输|上传|构建|编译|渲染|训练|同步|复制|拷贝|任务|进程|完成|结果|服务|重启|启动|就绪|生效|窗口|索引|审核|部署)|下载(?:中|完成后|进度)|传输(?:时间|中)|预计(?:还需|还要|剩余)|还需(?:约)?\s*\d+(?:\.\d+)?\s*(?:分钟|小时|min|h)|正在(?:下载|传输|构建|编译|渲染|训练|同步)|(?:到达|达到)终态后|完成后(?:即|再|会|自动)|waiting\s+for|until\s+.*(?:finish|complete|ready)/i;

// 2026-12-24（对齐成熟 Stop-hook 实现）：协议收尾标记只认「可见正文的最后几行」——
// 去掉 ``` / ~~~ fenced code 块与 > 引用块，只看最后 CLOSING_TAIL_LINES 个非空行。
// 防止正文/cmd 输出/引用日志里出现 DONE/BLOCKED 被误当成收尾控制信号。
const CLOSING_TAIL_LINES = 12;
export function closingMarkerText(text: string): string {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const visible: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) { fence = m[1][0]; continue; }
      if (m[1][0] === fence) { fence = null; continue; }
    }
    if (fence) continue;
    if (/^\s*>/.test(line)) continue;
    visible.push(line);
  }
  const nonEmpty = visible.map((l) => l.trim()).filter(Boolean);
  return nonEmpty.slice(-CLOSING_TAIL_LINES).join("\n");
}

/**
 * 2026-12-24（Mac 3 天 16 次「BLOCKED 后 owner 裸继续」回放：推后 16/16 都接着干了 8–86 次工具）：
 * 主形态是同一张「常驻外部阻塞清单」（WP 关机 / swap 需重启 / iPhone 镜像断 / Spark 超时…）每段收尾复读一遍就停。
 * 判「已报过」：本条 BLOCKED 行与本会话之前任一条的字二元组 Jaccard ≥ 0.4 或重叠系数 ≥ 0.6。纯函数。
 */
/** 每条 BLOCKED 都会写的套话，不算「阻塞项」（否则不同批阻塞靠套话互相命中）。 */
const BLOCKER_BOILERPLATE = /可执行|外部条件|未办项|剩余|已登记|bg_?watch|触发|唤醒|owner决策|等owner|已完成部分|已闭环/i;
export function blockerSeen(prev: readonly string[], line: string): boolean {
  const grams = (x: string) => {
    const t = String(x ?? "").replace(/^\s*(?:[▸•\-*]\s*)?(?:BLOCKED|NEED_DECISION)\s*[:：]?/, "").replace(/[\s`'"，,。；;：:（）()、\[\]—\-]/g, "");
    const g = new Set<string>();
    for (let i = 0; i + 1 < t.length; i++) g.add(t.slice(i, i + 2));
    return g;
  };
  const a = grams(line);
  if (a.size < 6) return false;
  // 2026-12-25（Mac 06e0d7a0 03:07）：同一批阻塞换了措辞复读（Jaccard 0.23 / 重叠 0.40）漏判 → 停 → owner「继续吧」后又干 189 次工具。
  // 补一条按「阻塞项」比：括号/顿号/分号切出的项，≥2 项各自在旧行里出现（项内二元组覆盖 ≥0.6）即算已报过。
  const items = (x: string) => String(x ?? "")
    .replace(/^\s*(?:[▸•\-*]\s*)?(?:BLOCKED|NEED_DECISION)\s*[:：]?/, "")
    .split(/[、，,；;（）()。—]+/)
    .map((s) => s.replace(/[\s`'"：:\[\]\-]/g, ""))
    .filter((s) => s.length >= 4 && !BLOCKER_BOILERPLATE.test(s));
  const itemHit = (it: string, pg: Set<string>) => {
    let n = 0, tot = 0;
    for (let i = 0; i + 1 < it.length; i++) { tot++; if (pg.has(it.slice(i, i + 2))) n++; }
    return tot > 0 && n / tot >= 0.6;
  };
  const mine = items(line);
  return prev.some((p) => {
    const b = grams(p);
    if (mine.length >= 2 && mine.filter((it) => itemHit(it, b)).length >= 2) return true;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    // 实测复读对 Jaccard 0.48 / 重叠系数 0.67；不同阻塞 ≤0.04。
    return inter / (a.size + b.size - inter) >= 0.4 || (Math.min(a.size, b.size) >= 12 && inter / Math.min(a.size, b.size) >= 0.6);
  });
}
/** 长跑里「已报过的阻塞」最多再续几次（每次须本段有真实工具）。 */
export const BLOCKER_STANDING_MAX = Number(process.env.PI_BLOCKER_STANDING_MAX ?? 5);
/** 模型声明剩余工作全部依赖已报阻塞时写这个词，照停。 */
export const ALL_BLOCKED = /ALL_REMAINING_BLOCKED|剩余工作全部依赖/;

export function lastProtocolLine(text: string): string {
  const m = closingMarkerText(text).match(/^\s*(?:[▸•\-*]\s*)?(?:BLOCKED|NEED_DECISION)\b.*$/gm);
  return m ? m[m.length - 1] : "";
}

// 自述完成：只有 todo 也全部完成时才允许收口，避免"声称完成但 todo 还挂着"。
const DONE = /\bDONE\b|mission\s+(?:complete|done)|全部完成|已经完成所有|所有(?:任务|项)(?:均)?已完成|全部收口|无未完成项|收口完成|已完成[，,：:、]|任务全链闭环|任务闭环|无遗留(?=[。．]|$)|已固化|已写入长期记忆/i;  // 2026-11-01 补真实收尾变体：✓句式收尾（已写入长期记忆/任务闭环/无遗留/已固化）实测 3 连漏检致 checkpoint 空转续跑

// D4 owner 门：命中即停；这些词出现在问句里也不允许自动续跑。
// 2026-11-01 审计：验证码/扫码是真人动作门（qiita reCAPTCHA 实例），与凭证同级，不可自动代答。
const D4_GATE = /付费|花钱|充值|购买|下单|删除|删掉|发布|公开|凭证|密钥|密码|权限|授权|跨机|生产环境|lease|验证码|扫码|人机验证/i;
// 请 owner 提供具体输入（账号/路径/文件），不是技术方案选择，允许停。
const OWNER_INPUT = /请提供|发我|给我.*(?:账号|路径|文件|链接)|你的(?:账号|邮箱|手机|地址)|缺少.*(?:账号|凭证|路径)/i;
// 把技术/方案/业务选择交回 owner 的问句。
// 2026-11-21 实测漏检（owner 连打三次「继续」的机制原因）：我写「要用页级数据得二选一：
// 1. … 2. … 要哪条？」—— 「要哪条」「要哪个」不在表里，于是 detectOwnerQuestion=false，
// 续跑门把「已给出结论 + 只是问一句」当成收工，等 owner 手动推。
// 补：要哪(条/个/种)、走哪条、二选一/选一个、倾向哪种，以及「要么…要么」式并列选择。
const OWNER_QUESTION =
  /需要你(?:确认|决定|选择|拍板)|要不要我|要我(?:去|来|帮你)|你希望|是否要|请你(?:确认|决定|选择)|你来定|你决定|选哪(?:个|一|条|种)|用哪(?:个|一)|要哪(?:个|一|条|种)|走哪(?:条|个)|二选一|选一(?:个|条|种)|倾向哪|还是[^。！？\n]{0,30}[?？]/i;
const QUESTION_MARK = /[?？]|吗\s*[。.!！]?\s*$/m;
// 没有问号也算"把决定交回 owner"的口语句式（实测"需要你决定"这类收尾会让长任务每步停）。
const SOFT_DECISION_HANDOVER = /需要你(?:确认|决定|选择|拍板|定)|你(?:来|帮我)定|请你(?:确认|决定|选择)|要不要我|选哪(?:个|一)/i;

// 验收命令：编辑后至少跑过一条，才允许 DONE（纯文档任务可说明依据后放行）。
// 2026-10-28 复审：git status/diff 只证明“看到了差异”，不构成功能验收，故移出验收集。
// 2026-11-01 运行记录审计（3 天 17 次 done_unverified 停机，15 次误判：模型已跑成功验收但旧正则没认出）：
// - `curl\s` 后接 `\b` 永不匹配（\s 到非词字符无边界）→ 纯 curl 探活全漏，改 `curl(?=\s)`；
// - 补 bun test/run/x（本机主力 runner，3 天 109 次漏记）、grep/rg -c -q（产物回读）、
//   bash/sh 跑 .sh 验收脚本、python3 -c/- heredoc（350 次漏记）、md5、wget。
export const VERIFY_COMMAND =
  /(?:^|\s)(?:pytest|npm\s+(?:run\s+)?test|node\s+\S*(?:check|test)|--check|go\s+test|cargo\s+test|swift\s+test|python3?\s+(?:-m|-c|-)|curl(?=\s)|wget(?=\s)|shasum|sha256sum|md5(?=\s)|tsc|eslint|biome|vitest|jest|bun\s+(?:test|run|x)|bash\s+-n|(?:bash|sh)\s+[^\s]*\.sh\b|grep\s+-[cq]|rg\s+-[cq]|tar\s+-t\w*|gzip\s+-t|(?:diff|cmp|wc|stat|file)(?=\s)|launchctl\s+list|pgrep(?=\s)|unzip\s+-l)(?:\b|\s)|\.test\.(?:ts|js|py)\b/i;

// 2026-12-16（四方会审 B）：验收命令必须和改动相关，不能拿无关的 `grep -c`/`curl`
// 冒充验收。强验证器（测试/类型检查/语法检查）一律放行；其余命令必须提到改过的文件名。
// 只有 shell 改盘、拿不到路径时退回旧行为（unknownPaths=true），避免误杀。
const STRONG_VERIFY =
  /(?:^|\s)(?:pytest|npm\s+(?:run\s+)?test|node\s+--test|tsc|eslint|biome|go\s+test|cargo\s+test|swift\s+test|vitest|jest|bun\s+(?:test|run)|bash\s+-n|python3?\s+-m\s+(?:pytest|compileall))(?:\b|\s)/i;

export function isVerificationRelevant(
  command: string,
  paths: Iterable<string>,
  unknownPaths = false,
): boolean {
  if (unknownPaths) return true;
  const list = [...paths].filter(Boolean);
  if (list.length === 0) return true;
  if (STRONG_VERIFY.test(command)) return true;
  return list.some((p) => {
    const base = p.split(/[\\/]/).filter(Boolean).pop() || p;
    return (base.length > 1 && command.includes(base)) || command.includes(p);
  });
}
// shell 内改动：不经 edit 工具也可能改盘，必须同样计入待验收代次。
const SHELL_EDIT = [
  /(?:^|[;&|]\s*)sed\s+-i/,
  /(?:^|[;&|]\s*)perl\s+-\S*i/,
  /(?:^|[;&|]\s*)(?:tee|truncate)\s/,
  /(?:^|[;&|]\s*)(?:patch|git\s+apply|git\s+checkout|git\s+restore)\b/,
  /(?:^|[;&|]\s*)(?:mv|cp|rm|mkdir|touch|chmod|ln)\s+(?:-{1,2}[\w-]+(?:\s+|$))*[^\s|;&>-]/,
  />>?\s*(?!\/tmp\/|\/dev\/null|\$TMPDIR)[\w./~$-]+/,
  /\bdd\s+of=/,
];
// 声称做过/验证过：没有真实验收命令时，不认（Anthropic harness 实测：模型会不做端到端验证就mark完成）。
const COMPLETION_CLAIM =
  /已验证|验证通过|测试通过|校验通过|已确认|回读|PASS\b|已创建|已写入|已修改|已完成|已部署|已修复/i;
/** 剩余待办明确是在等未来时间窗/触发条件（不是漏做）：DONE 时可安静收口，不再当成 todo 未清。 */
export const PENDING_WAIT =
  /触发条件|等待(?:时间窗|时间条件|窗口|日期|授权|到)|时间窗|最早\s*\d{1,2}[-/月]|日期\s*[≥>=]|到期(?:后|再)|等[^。\n]{0,16}(?:后|再)(?:跑|做|重新|推进|处理)|保持\s*pending|保留[^。\n]{0,6}pending|pending[^。\n]{0,24}(?:等|触发|时间|日期)/i;
const NO_VERIFY_EXPLANATION =
  /无需(?:运行)?验收|不需要(?:运行)?验收|不需要再验收|无需再验收|不必(?:再)?验收|验收依据沿用|沿用(?:上次|前次|已有)验收|纯文档|只读(?:任务|盘点)|不涉及(?:代码|运行)|挂机状态|单纯等待|等待(?:时间条件|时间窗|条件|窗口)|只(?:做|是)?状态(?:同步|回报)|no\s+verification\s+needed/i;
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "notebookedit"]);

// 上一条自述"接下来要执行"（只作非长跑轮的补充信号，避免把建议当成未完成）。
// 2026-11-28（实测）：原文只认「下一步：修复」里没有冒号的写法，而真实语料几乎都带「：」或
// 行首项目符号（▸/•），导致「下一步：…」完全不被识别 → DONE/subagent 停在矛盾处，owner 手动继续。
// 2026-12-22（Mac 12-21 读数：98 次 DONE 后 owner 裸「继续」/催促 50 次）：
// DONE 正文列着「只剩/其余/还差/未完成/不在本轮」= 自认没做完；带这类句子的 DONE 被催比例 55%（干净 DONE 40%）。
export const RESIDUAL = /(?:只剩|还剩|剩余|剩下|其余[^。；\n]{0,24}(?:未|没|待|不在)|还差|尚未|未完成|没做完|不在本轮(?:授权|范围)?内?|留到下(?:一)?轮|后续再|仍未(?:修|查|处理|做|执行|跑|接)|未办|遗留(?:项|问题)?[:：]|未执行|未处理)/;
// DONE 正文说在等本会话的后台任务（bg_watch/等唤醒）= 不是完成，是等待；owner 看到 DONE 以为停了，63% 会手打「继续」。
export const DONE_WAITING = /bg_watch|bg-[a-z0-9]{6,}|等(?:待)?唤醒|继续等待|等它(?:完成|结束)|满足后(?:自动)?(?:唤醒|继续)|仍在(?:跑|运行)|还在(?:跑|运行)/;
/**
 * 2026-12-24（Mac 12-23/24：bg_wait 停 80 次、owner 手推 27 次 34%）：等后台时正文还列着与等待无关的未办项
 * （「仍未修 X」「未查 Y」）就停 = 把能并行的活也挂起了。先续一次去做那些；第二次照停等事件唤醒。
 */
export function bgWaitOrParallel(input: { bgParallelNudged?: boolean }, text: string): ContinuationDecision {
  const sents = String(text ?? "").split(/[。；;\n]/).filter((x) => RESIDUAL.test(x) && !DONE_WAITING.test(x));
  if (!input.bgParallelNudged && sents.length > 0 && actionableResidual(sents.join("\n")))
    return { action: "continue", reason: "bg_wait_parallel" };
  return { action: "stop", reason: "bg_wait" };
}
/** RESIDUAL 命中的句子里没有 D4 词才算「可做而没做」；纯函数。 */
export function actionableResidual(text: string): boolean {
  const sents = String(text ?? "").split(/[。；;\n]/).filter((x) => RESIDUAL.test(x));
  // 「不在本轮授权内」说的是范围，不是 D4 门：先去掉再判 D4
  return sents.length > 0 && sents.some((x) => {
    const y = x.replace(/不在本轮(?:授权|范围)?内?/g, "");
    return !D4_GATE.test(y) && !/NEED_DECISION|时间窗|\d{1,2}-\d{1,2}\s*(?:后|再|起)/.test(y);
  });
}

/**
 * 2026-12-22（Mac Pi 12-21 读数：owner 197 条里 14 条是「迭代 2 小时 / 跑到明天早上 / 到晚上 8 点」，
 * done_long_run 最多续 1 次就 settled → owner 每次重下时长）：从 owner 原话解析时间盒截止时刻。
 * 识别：N 小时/半小时/N h/N 分钟（带 迭代|跑|执行|持续|自主|挂机|轮询|做 等动作）、到(今天|今晚)?晚上/下午 N 点、
 * 到明天(早上|上午)?/明早/通宵（→ 次日 08:00）、轮转续接里的「RUN_UNTIL: <ISO>」。纯函数（now 注入）。
 */
const CN_NUM: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 半: 0.5 };
export function parseRunUntil(text: string, now: Date = new Date()): number | null {
  const t = String(text ?? "");
  const iso = t.match(/RUN_UNTIL:\s*(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)/);
  if (iso) { const ms = Date.parse(iso[1]); return Number.isFinite(ms) ? ms : null; }
  const act = /迭代|跑|执行|持续|自主|挂机|轮询|做|干|推进|优化|驱动|运行|监督/;
  const dur = t.match(/(\d+(?:\.\d+)?|[一两二三四五六七八九十半])\s*[、,，]?\s*(?:个)?\s*(小时|h\b|hours?|分钟|min)/i);
  if (dur && act.test(t)) {
    const n = CN_NUM[dur[1]] ?? Number(dur[1]);
    const unitMin = /分钟|min/i.test(dur[2]) ? 1 : 60;
    if (Number.isFinite(n) && n > 0 && n * unitMin <= 24 * 60) return now.getTime() + n * unitMin * 60_000;
  }
  const at = (dayOffset: number, h: number, m = 0) => {
    const d = new Date(now.getTime()); d.setDate(d.getDate() + dayOffset); d.setHours(h, m, 0, 0); return d.getTime();
  };
  if (/(?:到|跑到|驱动到?|直到|迭代到|执行到)\s*明(?:天|日)?\s*(?:早上?|上午|早晨|天亮)?|明早|通宵/.test(t) && (act.test(t) || /到明/.test(t))) return at(1, 8);
  const clock = t.match(/(?:到|跑到|直到|执行到|迭代到)\s*(?:今天|今晚)?\s*(早上|上午|中午|下午|晚上|傍晚)?\s*(\d{1,2}|[一两二三四五六七八九十]{1,2})\s*(?:点|:00|：00)(半)?/);
  if (clock) {
    let h = CN_NUM[clock[2]] ?? Number(clock[2]);
    if (clock[2] === "十一") h = 11; if (clock[2] === "十二") h = 12;
    if (/下午|晚上|傍晚/.test(clock[1] ?? "") && h < 12) h += 12;
    if (!Number.isFinite(h) || h > 24) return null;
    let ms = at(0, h, clock[3] ? 30 : 0);
    if (ms <= now.getTime()) ms = at(1, h, clock[3] ? 30 : 0);
    return ms;
  }
  return null;
}

/**
 * 2026-12-22 门分诊（Mac Pi 12-21：20 次 blocker 停里多数是 owner 认为 Pi 自己能做的「门」——用已开 Chrome 登录、
 * 复用 owner 早先贴过的 token、revert 一个缓存文件、「授权啊，你要我说几次」）。不放松任何真门，只在第一次停到
 * 登录/凭据/权限类或「请授权 <非 D4 对象>」时先逼一次自查：凭据先枚举全部来源（L0 凭据分诊），请求对象不在 D4 清单就自己做。
 */
const GATE_CRED = /登录|登陆|凭据|凭证|token|密钥|api\s*key|cookie|扩权|权限|hcaptcha|验证码|人机|cloudflare\s*验证|弹窗|有头|可见窗口|profile/i;
const GATE_ASKS = /你|owner|请|需要|麻烦|手动|人工/;
const D4_OBJECT = /付费|花钱|充值|购买|下单|退款|删除|删掉|清空|发布|公开|上架|发帖|对外|凭证|凭据|密钥|密码|token|权限|登录|跨机|生产环境|线上配置|lease|验证码|扫码|人机验证|关机|断电|电源|重启.*(?:主机|服务器)/i;
export function gateTriageKind(text: string): "credential" | "no_object" | null {
  const t = String(text ?? "");
  const tail = t.trim().split(/\n/).slice(-6).join("\n").slice(-900);
  const needLine = (t.match(/^\s*(?:[▸•\-*]\s*)?(?:NEED_DECISION|BLOCKED)\b.*$/gm) ?? []).pop() ?? "";
  const ask = needLine || tail;
  if (!GATE_ASKS.test(ask) && !/授权|批准/.test(ask)) return null;
  if (GATE_CRED.test(ask)) return "credential";
  if (/授权|批准|同意|允许|放行/.test(ask)) {
    const obj = ask.replace(/授权|批准|同意|允许|放行|确认/g, "");
    if (!D4_OBJECT.test(obj)) return "no_object";
  }
  return null;
}

/** 收口落盘证据（日志/决策/文档/大脑/followup/回执）；纯函数。 */
export const CLOSEOUT_PATH = /docs\/decisions|\/decisions\/|(?:^|[\/\s])logs?\/|log\.jsonl|INDEX\.md|CHANGELOG|followups-|handoffs\/|receipts?\/|brain-decision|agent-brain\s+(?:write|ingest|episode|candidate|add)|memory\/daily|\.md\b.*(?:>>|tee)|(?:>>|tee\s+-a).*\.(?:md|jsonl)/i;
export function isCloseoutCall(toolName: string, args: any): boolean {
  const n = String(toolName ?? "").toLowerCase();
  if (n === "memory_write") return true;
  const blob = n === "bash" ? String(args?.command ?? "") : (n === "write" || n === "edit") ? String(args?.path ?? args?.file_path ?? "") : (n.startsWith("ctx_execute") ? String(args?.code ?? "") : "");
  return !!blob && CLOSEOUT_PATH.test(blob);
}
const CLOSEOUT_WAIVED = /未落盘[:：]|无需落盘|已落盘|已记录|已写入(?:日志|决策|文档|大脑)|回执[:：]/;
export const CLOSEOUT_MIN_TOOLS = 20;
export const RUN_EXHAUSTED = /候选已穷尽|RUN_EXHAUSTED/;

const NEXT_ACTION = new RegExp(
  [
    "(?:^|[\\n。；])\\s*(?:[▸•\\-*]\\s*)?(?:接下来|下一步|随后|然后|下面|接着)(?:我|会|将|要|需要|准备|马上|现在|再|先)*(?:\\s*[:：]\\s*|\\s*)(?:执行|运行|调用|读取|修改|写入|继续|完成|修复|验证|实现|推进|收尾|重跑|检查|确认|部署|安装|切换|测试|启动|打开|拉取|提交|排查|复跑)",
    "(?:^|[\\n。；])\\s*(?:[▸•\\-*]\\s*)?(?:我|我们)(?:现在|先|接下来|马上|这就)?\\s*(?:去|来)?\\s*(?:执行|运行|调用|读取|修改|写入|部署|修复|验证|排查|重跑)",
    "让我(?:现在|先)?\\s*(?:来)?\\s*(?:执行|运行|调用|读取|写入|检查|重跑)",
    "let\\s+me\\s+(?:now\\s+)?(?:run|call|execute|check|read|write|fix)",
  ].join("|"),
  "i",
);

export type ContinuationDecision = { action: "continue" | "stop"; reason: string };

export type ContinuationInput = {
  enabled: boolean;
  outcome: string;
  /** 2026-12-24：assistant errorMessage，用于识别不可重试的 provider 400（不再盲重试 3 次）。 */
  errorMessage?: string;
  /** 2026-12-24：限流/配额错误已等待重试次数（上限 RATE_LIMIT_WAIT_MAX）。 */
  rateLimitWaits?: number;
  /** 2026-12-24：可选外部完成校验（配置了命令时只有 exit 0 才信任 DONE）。 */
  completionVerifyConfigured?: boolean;
  completionVerifyOk?: boolean;
  completionVerifyNudged?: boolean;
  completionVerifyCommand?: string;
  completionVerifyOutput?: string;
  used: number;
  budget: number;
  elapsedMs: number;
  maxWallMs: number;
  lastText: string;
  /** -1 表示本轮没有 todo 记录（未知）；0 表示全部完成。 */
  pendingTodos: number;
  longRunRequested: boolean;
  /** 最后一条 assistant 是否在把非 D4 选择交回 owner。 */
  ownerQuestion: boolean;
  /** 助手在问授权/凭证/输入（D4 或 owner 提供输入）：必须停，不得续跑推进。 */
  authorizationAsk?: boolean;
  /** 2026-11-21：D4/输入类交接已纠正过一次（再问就停）。 */
  authAskNudged?: boolean;
  /** 2026-11-21：BLOCKED 已纠正过一次（再 BLOCKED 就停）。 */
  blockerNudged?: boolean;
  /** 2026-12-19：本会话仍在跑的后台任务（bg_run/bg_watch）数。>0 时「等」挂在事件上，结束会自动唤醒。 */
  bgRunning?: number;
  /** 2026-12-19：已就「BLOCKED 只是在等，却没登记 bg_watch」纠正过一次。 */
  waitRegisterNudged?: boolean;
  /** 2026-12-20：DONE 正文写着外部进程仍在跑、却没登记后台任务 → 已纠正过一次 */
  doneRunningNudged?: boolean;
  /** 2026-12-20：本轮 owner 要求外部搜索/调研；本轮是否调过检索工具；是否已纠正过一次 */
  researchAsked?: boolean;
  researchUsed?: boolean;
  researchNudged?: boolean;
  /** 本轮是否已经因 ownerQuestion 续跑过一次。 */
  questionNudged: boolean;
  /** 本轮已经对一次 error 做过恢复尝试。 */
  errorNudged?: boolean;
  /** 2026-11-28：本轮的 error 恢复尝试次数（上限 ERROR_RETRY_MAX）。 */
  errorNudges?: number;
  /** 2026-11-28：BLOCKED 但还有明确下一步时，已额外续跑的次数。 */
  blockerNudges?: number;
  /** 2026-12-24：本条 BLOCKED 与本会话之前报过的阻塞基本相同。 */
  blockerRepeat?: boolean;
  /** 2026-12-24：已因「阻塞已报过」续跑的次数。 */
  blockerStandingNudges?: number;
  /** 2026-12-19：长跑轮 DONE（todo 已清零）已续跑次数，上限 DONE_LONG_RUN_MAX_CONTINUES。 */
  doneLongRunContinues?: number;
  /** 2026-11-28：子代理未回收但本地仍有工作，已续跑的次数。 */
  subagentWorkContinues?: number;
  /** 2026-11-28：DONE 与「下一步：…」矛盾，已纠正过一次。 */
  doneContradictionNudged?: boolean;
  doneResidualNudged?: boolean;
  /** 2026-12-24：等后台时已因「还有不依赖它的活」续过一次。 */
  bgParallelNudged?: boolean;
  /** 2026-12-22：时间盒截止（ms）与当前时刻；未到期时 DONE/settled 不收工，换下一项继续。 */
  runUntilMs?: number;
  nowMs?: number;
  /** 2026-12-24：到点后的收口轮是否已给过（给过一次即停为 run_until_deadline）。 */
  runUntilWrapupNudged?: boolean;
  gateTriageNudged?: boolean;
  closeoutNudged?: boolean;
  closeoutWritten?: boolean;
  requestTools?: number;
  /** 本轮是否改过文件。 */
  dirty: boolean;
  /** 改完之后是否跑过成功的验收命令。 */
  verified: boolean;
  /** 本轮是否已经因缺验收续跑过一次。 */
  verifyNudged: boolean;
  /** 2026-12-19 MVP-1：当前代次最后一次验收命令失败（rc≠0）。压过 NO_VERIFY_EXPLANATION / 长跑 / pending 分支。 */
  verifyFailed?: boolean;
  /** 本轮已经因「先刷 todo」续跑过一次。 */
  todoRefreshNudged?: boolean;
  /** 本轮已经因「长跑但 todo 从未登记」续跑过一次。 */
  todoUnknownNudged?: boolean;
  /** 用户本轮明确要求先停/等他回复。 */
  pacingStop?: boolean;
  /** 会话级停止/禁令锁（跨轮粘住，只有显式放行才解除）。 */
  stopLatched?: boolean;
  /** 2026-11-20：锁的作用域。browser 锁只挡浏览器/窗口类动作，不该冻住无关的长任务。 */
  latchScope?: BanScope;
  /** 本段是否真跑过浏览器/窗口类动作（只有它才可能撞上 browser 锁）。 */
  browserTouched?: boolean;
  /** 上一次 settle 之后这一段里真实执行了多少次工具（"挣来的续跑"依据）。 */
  segmentTools?: number;
  /** todo 连续多次没变（陈旧），不参与挣检查点。 */
  staleTodo?: boolean;
  /** 未显式要求长跑时，检查点续跑次数上限（默认 12）。 */
  checkpointMax?: number;
  /** todo 陈旧时已经纠正过一次（不再重复续跑）。 */
  staleNudged?: boolean;
  /** 本轮有 pending 但一次 todo 都没调过（从没开工）。 */
  todoNeverStarted?: boolean;
  /** 同一 todo 语义下非 todo 工具已达阈值且未完成数没降（干着但不刷新）。 */
  todoNoProgress?: boolean;
  /** 本轮收尾时仍挂着 pending，且距上次语义刷新已超过尾段阈值。 */
  todoTailUnrefreshed?: boolean;
  /** 同一指纹下的非 todo 工具数（尾部门用它区分「刷新过」与「压根没刷」）。 */
  todoToolsSameFingerprint?: number;
  /** 本轮 todo 是否真推进过（未完成数下降 / 语义刷新后仍有进展）。 */
  todoProgressed?: boolean;
  /** 未开工门已经纠正过一次。 */
  todoStartedNudged?: boolean;
  /** 无进展门已经纠正过一次。 */
  todoProgressNudged?: boolean;
  /** 尾段门已经纠正过一次。 */
  todoTailNudged?: boolean;
  /** 2026-11-01：已就「写了 DONE 但 todo 仍有未完成项」纠正过一次。 */
  doneWithPendingNudged?: boolean;
  /** 连续「续跑但 todo 未完成数没降」次数（wave_none 熔断）。 */
  waveNoneStreak?: number;
  /** 还没回收的子代理数量（含失败/超时的）。 */
  pendingSubagents?: number;
  subagentNudged?: boolean;
  noProgress: number;
  noProgressFuse?: number;
};

const DEFAULT_CHECKPOINT_MAX = 12;
/**
 * 2026-11-28（902 次停判定实测，近 14 天）：几类「过早收工」的量化信号——
 *   subagent_pending + 仍有 pending todo：82% 被 owner 手动「继续」；
 *   DONE 但正文仍写「下一步：…」：27%（无此信号仅 11%）；
 *   outcome:error：50%（n=6，方向一致但样本小）。
 * 处理：只放宽这三类，且每次 settle 有界（≤2），其余门不动。
 */
export const SUBAGENT_WORK_MAX_CONTINUES = 2;
export const BLOCKER_WORK_MAX_CONTINUES = 3;
export const ERROR_RETRY_MAX = 3;
/** 2026-12-19：长跑轮里 DONE（todo 已清零）最多再续几次做「原始目标复核」。 */
// 2026-12-24（Mac 12-23/24 读数：done_long_run_settled 停 60 次，owner 手推 28 次 47%）：长跑轮 1 次复核不够，
// 提到 3 次；但第 2 次起必须由上一段真实工具「挣得」（segmentTools>0），纯文本 DONE 复读照旧收口。
export const DONE_LONG_RUN_MAX_CONTINUES = Number(process.env.PI_DONE_LONG_RUN_MAX ?? 3);
/** 同一 todo 语义下，非 todo 工具达到此数且未完成数没降 → 判“干着不刷新”。 */
export const TODO_NO_PROGRESS_TOOLS = 12;
/**
 * 2026-11-03（owner「按你的建议来」）：8→12。实测 4 天 84 会话：续跑 220 次里 wave_none 214 次
 * （94% 没推动 todo），其中 todo_tail_unrefreshed 15 次 + todo_refresh_first 硬门反复触发。
 * todo 是里程碑不是心跳：8 次工具（约一个可验收单元）就逼刷，模型只能改写描述凑数，
 * 反而让指纹变化掩盖真实停滞。改到 12 次与 TODO_NO_PROGRESS_TOOLS 对齐：刷新频率 = 一个工作单元。
 */
export const TODO_TAIL_TOOLS = 12;
/**
 * 2026-11-12 实测（4591 次 todo 写、460 会话）：刷新间隔 p50=5、p75=13，gap≤2 占 44%，
 * 说明 12 次逼刷已被模型用「连写两次凑数」对冲；4 天审计另有 31 次同值空写。
 * 收尾门放宽到 18（约 1.5 个工作单元），只在真正长尾段才拦，避免同一轮反复逼刷。
 */
export const TODO_TAIL_GATE_TOOLS = 18;
/**
 * 2026-11-12：回合内提醒门槛。单条 in_progress 正在推进时，12 次就提醒属于噪音
 * （本会话实测：11 次提醒里 0 次在 5 次工具内真刷了 todo）。单条提到 20，多条保持 12。
 */
export const TODO_IN_TURN_SINGLE_TOOLS = 20;
/**
 * 2026-11-22 建板提醒（对齐 Claude Code 的 TodoWrite 软提醒）：Air 7 天 36 会话里只有 2 个建过板，
 * 164/98/91 次工具的长会话全程无板——todo_never_started 需要 pending>0（先有板），对「从没建板」失明。
 * 本任务内成功的非 todo 工具达到此数且仍无板 → 回合内一次性软提醒（不进 decideContinuation、不占续跑预算、
 * 不拦收尾）；单步/只读任务可忽略。
 */
export const TODO_NO_BOARD_TOOLS = 20;
/**
 * 2026-12-19 MVP-3 降噪：Air 7 天 83 次注入里 59 次是 todo 提醒（回合内 36 / 建板 15 / 空写 8），每条都渲染到 owner 的 CLI。
 * Claude CLI 的同类提醒是 system-reminder（模型可见、用户不可见）。门限与安全门不变，只改显示；`PI_TODO_NUDGE_DISPLAY=1` 恢复显示。
 */
export const TODO_NUDGE_DISPLAY = process.env.PI_TODO_NUDGE_DISPLAY === "1";
/** 2026-12-19 MVP-4：状态栏停因说人话（owner 说人话硬规则）；未登记的码原样显示。 */
export const STOP_LABEL: Record<string, string> = {
  done: "已完成", done_long_run_settled: "已完成", done_unverified: "完成但未验收", done_verify_failed: "验收失败",
  done_with_pending_todos: "完成但 todo 未清", bg_wait: "后台等待中（完成会自动唤醒）", blocker: "受阻",
  authorization_ask: "等你授权", owner_question_repeat: "等你回答", pacing_stop: "你让停", stop_latched: "停止锁",
  disabled: "自动续跑关闭", budget: "续跑次数用完", wall_clock: "超时", no_progress: "无进展熔断",
  "outcome:error": "出错", "outcome:error_fatal": "出错（不可重试）", done_wait: "已完成（剩余待办等外部条件）", settled: "本段结束", rotate_session: "已轮转新会话", subagent_pending: "等子代理",
};
export function stopLabel(reason: string): string { return STOP_LABEL[reason] ?? reason; }
/**
 * 2026-11-12 空写判据：同一 todo 语义在 5 分钟内再次写入 → 记为空写（noop）。
 * 实测 4 天 32 次同值空写，多为「为了续跑而刷」；空写不归零债务，也不再被当成里程碑。
 */
export const TODO_NOOP_WINDOW_MS = 5 * 60 * 1000;
/** 同一 todo 语义下多久没动才算「陈旧」（与 bin/todo_hygiene_audit.py 同源）。 */
export const TODO_STALE_TOOLS = 24;
/**
 * 连续多少次「续跑但 todo 未完成数没降」(wave_none) 后从 checkpoint 切到强制刷新提示。
 *
 * 2026-12-24/25 owner：todo 未对齐不许停，只能再发提示逼刷新（todo_force_refresh，无次数上限；
 * 预算/墙钟/no_progress 仍兜底）——wave_none 不再熔断停止，也不再向 owner 发停止告警。
 */
export const WAVE_NONE_FUSE = 2;

/** 传输类错误：连接断开、流被切断、服务重启。不含 4xx 业务错误。 */
/** 2026-12-24：不可重试的 provider 请求错误（400 invalid_request / 图片数超限 / 上下文超长）——重试只会同样失败。 */
export const NON_RETRYABLE_PROVIDER_ERROR =
  /invalid_request_error|maximum of \d+ images|context[_ ]length[_ ]exceeded|prompt is too long|input is too long|max_tokens[^\n]{0,30}exceed|request too large|too many images|image[^\n]{0,30}(?:exceed|too large|too many)|\b400\s+Bad Request\b/i;
export const TRANSPORT_ERROR = /Connection error|terminated|Stream ended without finish_reason|This operation was aborted|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|other side closed|502|503|504/i;
/** 2026-12-24：限流/配额类错误——与 400 fatal、普通传输错误分开：按 Retry-After/退避有界等待后重试。 */
export const RATE_LIMIT_ERROR =
  /rate[\s_-]*limit|too many requests|\b429\b|quota|usage limit|insufficient_quota|resource_exhausted|throttl|requests? per minute|tokens? per minute/i;
export const RATE_LIMIT_WAIT_MAX = envNumber("PI_RATE_LIMIT_WAIT_MAX", 3, 1, 10);
/** 从错误文本解析 Retry-After/「try again in 2m 30s」；没有就指数退避（15s → 30s → 60s），封顶 maxMs。 */
export function rateLimitWaitMs(
  errorMessage: string,
  attempt: number,
  opts: { baseMs?: number; maxMs?: number } = {},
): number {
  const maxMs = opts.maxMs ?? envNumber("PI_RATE_LIMIT_WAIT_MAX_MS", 300_000, 0, 3_600_000);
  const baseMs = opts.baseMs ?? envNumber("PI_RATE_LIMIT_WAIT_MIN_MS", 15_000, 0, 3_600_000);
  const text = String(errorMessage ?? "");
  const unit = (n: number, u: string): number =>
    /^ms|milli/i.test(u) ? n : /^(s|sec)/i.test(u) ? n * 1000 : /^(m|min)/i.test(u) ? n * 60_000 : n * 3_600_000;
  let parsed = 0;
  const retryAfter = text.match(/retry[-_ ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|m|min|minutes?|h|hours?)?/i);
  const human = text.match(/(?:retry|try again|wait|reset|available)[^\n]{0,40}?(?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:h|hr|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\s*){1,4})/i);
  if (retryAfter) parsed = unit(Number(retryAfter[1]), retryAfter[2] || "s");
  else if (human) {
    const re = /(\d+(?:\.\d+)?)\s*(h|hr|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)/gi;
    let mm: RegExpExecArray | null;
    while ((mm = re.exec(human[1]))) parsed += unit(Number(mm[1]), mm[2]);
  }
  if (!(parsed > 0)) parsed = baseMs * Math.pow(2, Math.max(0, attempt - 1));
  return Math.max(0, Math.min(maxMs, Math.round(parsed)));
}
/** 2026-12-06：压缩后等 run 空闲再补判续跑的上限/步长。 */
export const POST_COMPACT_WAIT_MS = Number(process.env.PI_POST_COMPACT_WAIT_MS ?? 20_000);
export const POST_COMPACT_STEP_MS = Number(process.env.PI_POST_COMPACT_STEP_MS ?? 1_000);
// GF-D-20261224-07 F8：实测 Spark 升级停机 55 分钟，旧上限 10 分钟就 lane_down；默认放宽到 3 小时，仍可被 env 覆盖。
export const LANE_WAIT_MAX_MS = Number(process.env.PI_LANE_WAIT_MAX_MS ?? 10_800_000);
export const LANE_WAIT_STEP_MS = Number(process.env.PI_LANE_WAIT_STEP_MS ?? 15_000);
// GF-D-20261224-07 F8：等待步长指数增长，封顶 120s（减少长停机期间的探测次数）。
export const LANE_WAIT_STEP_CAP_MS = Number(process.env.PI_LANE_WAIT_STEP_CAP_MS ?? 120_000);

// GF-D-20261224-07 F8：探测步长翻倍并封顶。
export function nextLaneStepMs(prev: number, capMs: number): number { return Math.min(capMs, prev * 2); }

// GF-D-20261224-07 F8：区分传输类中断（车道挂了）与用户按 Esc（真用户中止）。
export function classifyAbort(errText: string, laneHealthy: boolean): "transport" | "user" | "other" {
  const t = String(errText ?? "");
  if (TRANSPORT_ERROR.test(t)) return "transport";
  // Claude 复核 12-24：Mac 12-17 实测停机时报 "Request aborted"，同按「车道不通才算传输类」处理。
  if (/^(request )?aborted\.?$/i.test(t.trim())) return laneHealthy ? "user" : "transport";
  return "other";
}

/** 等 provider 恢复：先探 <root>/health（TensorFold 等），不通再探 <base>/models；返回是否健康与等待时长。 */
export async function waitForLane(baseUrl: string, maxMs: number, stepMs: number,
                                  probe: (url: string) => Promise<boolean> = defaultProbe): Promise<{ healthy: boolean; waitedMs: number; probes: number }> {
  if (!baseUrl) return { healthy: true, waitedMs: 0, probes: 0 };
  const base = baseUrl.replace(/\/+$/, "");
  const root = base.replace(/\/v1$/, "");
  const t0 = Date.now(); let probes = 0;
  // GF-D-20261224-07 F8：每次探测后步长按 nextLaneStepMs 增长（cap 不小于初始 stepMs）。
  const capMs = Math.max(stepMs, LANE_WAIT_STEP_CAP_MS);
  let cur = stepMs;
  while (true) {
    probes += 1;
    if ((await probe(`${root}/health`)) || (await probe(`${base}/models`))) return { healthy: true, waitedMs: Date.now() - t0, probes };
    if (Date.now() - t0 + cur > maxMs) return { healthy: false, waitedMs: Date.now() - t0, probes };
    await new Promise((r) => setTimeout(r, cur));
    cur = nextLaneStepMs(cur, capMs);
  }
}
async function defaultProbe(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return false;
    const body = await res.text();
    return !/"ok":\s*false/.test(body);
  } catch { return false; }
}

/**
 * 2026-12-22 时间盒软停：到点前，这些「本项收口」类停不结束整个时间盒（RPC 实测：一项没被认出验收 → done_unverified 把 3 分钟盒子停在第 2 轮）。
 * 熔断/门/禁令/等待/穷尽不在此列，照停。
 */
const RUN_UNTIL_SOFT = new Set(["done", "done_unverified", "done_verify_failed", "done_with_pending_todos", "done_long_run_settled", "done_with_pending_subagent", "settled", "subagent_pending"]);
export function decideContinuation(input: ContinuationInput): ContinuationDecision {
  const d = decideCore(input);
  const active = (input.runUntilMs ?? 0) > (input.nowMs ?? Date.now());
  if (!active || d.action !== "stop" || !RUN_UNTIL_SOFT.has(d.reason) || input.outcome !== "completed") return d;
  if (RUN_EXHAUSTED.test(closingMarkerText(input.lastText ?? ""))) return { action: "stop", reason: "run_until_exhausted" };
  if (d.reason === "done_unverified" || d.reason === "done_verify_failed") return { action: "continue", reason: "run_until_verify" };
  return { action: "continue", reason: "run_until" };
}

/** 纯决策函数：可单测，不读进程状态。 */
function decideCore(input: ContinuationInput): ContinuationDecision {
  if (!input.enabled) return { action: "stop", reason: "disabled" };
  // 禁令锁优先于一切续跑理由（含 long_run）：owner 说了不许，就不再自动推进。
  // 2026-11-20 修正（现场：browser 作用域的锁把 FXpeek 四方会审整段冻住）：窄作用域只在
  // 本段真碰过该类动作时才挡；没碰过浏览器就不该停，否则锁把无关工作一起冻死。
  if (input.stopLatched) {
    const narrow = (input.latchScope ?? "global") !== "global";
    if (!narrow || input.browserTouched) return { action: "stop", reason: "stop_latched" };
  }
  if (input.pacingStop) return { action: "stop", reason: "pacing_stop" };
  // 授权门：助手把付费/删除/发布/凭证/权限或缺少输入交回用户，绝不能靠续跑越过。
  // 2026-11-21：D4/输入类交接仍立即停（那是真门）；非 D4 的 owner 问句改为**先续一次**，
  // 让模型在续跑里把不需要 owner 决定的主干做完，第二次仍问才停。
  // 2026-11-21 实测（owner 连打三次「继续」）：D4 交接也会被「先续一次」吸收 ——
  // 若本轮已给出结论/证据且只差一句授权，续跑能先把不需要授权的部分做完；
  // 第二次仍停在 D4 就停（不无限追问）。真门（付费/删除/发布）不因续跑被绕过，只是不被当收工。
  const runUntilActive = (input.runUntilMs ?? 0) > (input.nowMs ?? Date.now());
  // 门分诊：第一次停在登录/凭据/权限或「授权 <非 D4 对象>」时先自查一次（真门第二次照停）。
  if (!input.gateTriageNudged && input.outcome === "completed") {
    const lt = closingMarkerText(input.lastText ?? "");
    const isStopAsk = input.authorizationAsk || BLOCKER.test(lt) || /^\s*(?:[▸•\-*]\s*)?NEED_DECISION\b/m.test(lt);
    const kind = isStopAsk ? gateTriageKind(lt) : null;
    if (kind) return { action: "continue", reason: kind === "credential" ? "gate_triage_credential" : "gate_triage_object" };
  }
  if (input.authorizationAsk) {
    if (!input.authAskNudged) return { action: "continue", reason: "authorization_ask_nudge" };
    return { action: "stop", reason: "authorization_ask" };
  }
  if (input.used >= input.budget && !runUntilActive) return { action: "stop", reason: "budget" };
  if (input.elapsedMs > input.maxWallMs && !runUntilActive) return { action: "stop", reason: "wall_clock" };
  // 2026-11-01：实测 31 次 error 停机里 29 次被 owner 手动「继续」，说明多数是
  // 瞬时错误（连接/SSE/服务重启）而不是真实失败。允许每个用户请求最多恢复一次，
  // 但必须先过 stop/pacing/D4/预算/墙钟门；nudge 明确要求先核对副作用、不盲目重放写操作。
  if (input.outcome === "error") {
    if (NON_RETRYABLE_PROVIDER_ERROR.test(String(input.errorMessage ?? "")))
      return { action: "stop", reason: "outcome:error_fatal" };
    // 2026-12-24：限流/配额错误与普通传输错误分开——按 Retry-After/退避有界等待后重试，不立刻当失败停。
    if (RATE_LIMIT_ERROR.test(String(input.errorMessage ?? ""))) {
      const waits = input.rateLimitWaits ?? 0;
      if (waits < RATE_LIMIT_WAIT_MAX) return { action: "continue", reason: "error_rate_limit_wait" };
      return { action: "stop", reason: "outcome:error_rate_limit_exhausted" };
    }
    const retries = input.errorNudges ?? (input.errorNudged ? 1 : 0);
    if (retries < ERROR_RETRY_MAX) {
      return { action: "continue", reason: retries === 0 ? "error_retry" : "error_retry_2" };
    }
    return { action: "stop", reason: "outcome:error" };
  }
  // 其余非 completed（aborted 等）仍不重放。
  if (input.outcome !== "completed") return { action: "stop", reason: `outcome:${input.outcome}` };

  const text = input.lastText ?? "";
  const tail = closingMarkerText(text);
  // 2026-12-19 MVP-1 证据型 DONE（Mac 四维 diff P0-2）：模型可以写「无需验收」解释让失败的验收蒙混过关；
  // 以工具证据为准——同代次最后一次验收失败时，DONE/完成声明先打回重验一次，第二次停为 done_verify_failed。
  if (input.verifyFailed && (DONE.test(tail) || COMPLETION_CLAIM.test(text))) {
    if (!input.verifyNudged) return { action: "continue", reason: "verify_first" };
    return { action: "stop", reason: "done_verify_failed" };
  }
  // 2026-12-24：可选外部完成校验（Vercel verifyCompletion 模式）——配置了命令时只有 exit 0 才信任 DONE。
  // 失败先打回修一次（带命令/输出），第二次仍失败停在 done_completion_verify_failed。
  if (DONE.test(tail) && input.completionVerifyConfigured && !input.completionVerifyOk) {
    if (!input.completionVerifyNudged) return { action: "continue", reason: "completion_verify_failed" };
    return { action: "stop", reason: "done_completion_verify_failed" };
  }
  // 2026-12-24（Claude autopilot deadline 模式）：时间盒到点先给一次收口轮（写清产物/未完成/协议标记），
  // 收口轮之后不管 todo 还剩什么都停为 run_until_deadline（不再自动开新工作）。
  // 已经写出收尾协议标记（DONE/BLOCKED/NEED_DECISION/RUN_EXHAUSTED）则视为已收口，不额外多跑一轮。
  const deadlineHit = (input.runUntilMs ?? 0) > 0 && (input.nowMs ?? Date.now()) >= (input.runUntilMs ?? 0);
  if (deadlineHit) {
    const closed = BLOCKER.test(tail) || DONE.test(tail) || RUN_EXHAUSTED.test(tail);
    if (!input.runUntilWrapupNudged && !closed) return { action: "continue", reason: "run_until_wrapup" };
    if (input.runUntilWrapupNudged) return { action: "stop", reason: "run_until_deadline" };
  }

  // 非 D4 的 owner 问句先纠正一次，不把技术/方案/业务选择交回 owner（最多纠正两次）。
  if (input.ownerQuestion) {
    if (!input.questionNudged) return { action: "continue", reason: "owner_question" };
    return { action: "stop", reason: "owner_question_repeat" };
  }
  // 2026-11-21 实测（owner 连打三次「继续」）：BLOCKED 也立即收工，但多数 BLOCKED 只挡住一件事，
  // 其余验收项仍可做。改为先续一次（把不受阻部分做完），第二次仍 BLOCKED 才停。
  if (BLOCKER.test(tail)) {
    // 2026-12-19（owner「像 Claude 一样后台跟进、CLI 里更新状态」）：14 天 15 次 blocker 停里 7 次
    // 紧跟 owner 裸「继续」，主因是「BLOCKED: 等下载/传输/外部任务」。
    // ① 已有本会话后台任务在跑 → 等待挂在事件上，安静收尾（不再逼续跑空转），完成通知自动唤醒；
    // ② 只是在等却没登记 → 先纠正一次：用 bg_watch 登记条件，然后继续做别的或收尾。
    // D4 真门（NEED_DECISION/授权类）不走这两条。
    const d4 = /^\s*(?:[▸•\-*]\s*)?NEED_DECISION\b/m.test(tail) || D4_GATE.test(lastProtocolLine(text));
    if (!d4 && (input.bgRunning ?? 0) > 0) return bgWaitOrParallel(input, tail);
    if (!d4 && WAIT_HINT.test(text) && !input.waitRegisterNudged)
      return { action: "continue", reason: "wait_register" };
    if (!input.blockerNudged) return { action: "continue", reason: "blocker_nudge" };
    // 2026-11-28：BLOCKED 后 owner 手动「继续」占 26%。只放宽「显式下一步 + 仍有未完项」这一种：
    // 把不受阻的部分做完（有界），纯 BLOCKED/等复验仍然立即停，D4 门不受影响。
    // 2026-12-19（7d 实测：178 次 blocker 停里 120 次紧跟 owner 裸「继续」=67%）：
    // BLOCKED 只挡住一件事，todo 仍挂着未完成项就说明还有不受阻的活。旧条件要求正文必须
    // 命中 NEXT_ACTION 才续 → 模型写「BLOCKED: 等 X」顺带挂在 pending todo 上就停死。
    // 改为「有 pending todo 或 有下一步」即续，上限 3 次（blocker 是合法终态，不能无限续）。
    // 2026-12-19：D4 门（删除/付费/发布/授权…）与 REVIEW_REQUIRED 第二次即停，不因「还有 pending todo」被续跑推着越过。
    const gate = d4 || /^\s*(?:[▸•\-*]\s*)?REVIEW_REQUIRED\b/m.test(tail);
    if (
      !gate &&
      ((input.pendingTodos ?? 0) > 0 || NEXT_ACTION.test(text)) &&
      (input.blockerNudges ?? 1) < BLOCKER_WORK_MAX_CONTINUES
    )
      return { action: "continue", reason: "blocker_nudge_2" };
    if (runUntilActive && !gate) return { action: "continue", reason: "run_until_next" };
    // 2026-12-24：同一批阻塞已经报给 owner 过、这一段又真干了活 → 再停一次也不会有人解它，只会等 owner 打「继续」。
    // 不越 D4：提示明确要求不碰这些阻塞项，只做原目标里不依赖它们的部分；写 ALL_REMAINING_BLOCKED 或本段无工具即停。
    if (input.blockerRepeat && (input.segmentTools ?? 0) > 0 && !ALL_BLOCKED.test(text) &&
        (input.blockerStandingNudges ?? 0) < BLOCKER_STANDING_MAX)
      return { action: "continue", reason: "blocker_standing" };
    return { action: "stop", reason: "blocker" };
  }

  // 子代理未回收（用户 2026-10-28「上个任务没完成的 agent/子任务」）：
  // DONE 前先逼一次回收核验；仍未回收则停为 subagent_pending（不静默收工）。
  if ((input.pendingSubagents ?? 0) > 0) {
    if (!input.subagentNudged) return { action: "continue", reason: "subagent_pending" };
    // 2026-11-28（14 天实测）：带 pending todo 的 subagent_pending 停止，82%（14/17）被 owner 手动「继续」。
    // 子代理是并行收集门，不该把本地还能推进的工作一起冻住；有明确未完项/下一步时继续推进（有界）。
    if (
      ((input.pendingTodos ?? 0) > 0 || NEXT_ACTION.test(text)) &&
      (input.subagentWorkContinues ?? 0) < SUBAGENT_WORK_MAX_CONTINUES
    )
      return { action: "continue", reason: "subagent_pending_work" };
    if (DONE.test(tail)) return { action: "stop", reason: "done_with_pending_subagent" };
    return { action: "stop", reason: "subagent_pending" };
  }

  // 先限制陈旧纠正，再考虑验收/长跑等信号，不能靠其他 nudge 绕过陈旧门。
  if (input.pendingTodos > 0 && input.staleTodo) {
    if (!input.staleNudged) return { action: "continue", reason: "stale_todo" };
    // 2026-12-24 owner：todo 未对齐不许停，只能再发提示逼刷新（todo_force_refresh，无次数上限；预算/墙钟仍兜底）。
    return { action: "continue", reason: "todo_force_refresh" };
  }

  // todo 刷新三连门（owner 2026-10-29「todo 经常不刷新」实测）：
  // ① 从没开工：本轮说有未完成项却一次没建/没写 todo → 直接要求先建板；
  // ② 干着不刷新：同一语义下连续非 todo 工具且未完成数没降 → 要求按真实进度刷；
  // ③ 尾段不刷新：本轮收尾仍挂 pending，且同指纹下已积累 ≥TODO_TAIL_TOOLS 次非 todo 工具
  //    （即刷新过但没推进）→ 收尾前必须先对齐。刚刷过的会话不再被这扇门拦（2026-11-05）。
  // 三扇门各自只纠正一次；第二次仍不动就停（不再用续跑烧预算）。
  if (input.pendingTodos > 0 && input.todoNeverStarted) {
    if (!input.todoStartedNudged) return { action: "continue", reason: "todo_never_started" };
    return { action: "continue", reason: "todo_force_refresh" };
  }
  if (input.pendingTodos > 0 && input.todoNoProgress) {
    if (!input.todoProgressNudged) return { action: "continue", reason: "todo_no_progress" };
    return { action: "continue", reason: "todo_force_refresh" };
  }
  // 2026-11-05：尾部门只在「刷新过但没推进」时才拦。实测 7 天 16 次 tail 门，gap 全在 8-14，
  // 其中 8 次是模型刚按上一轮指令刷过 todo（gap 归 0-1）却又被同一扇门再拦一次——空刷不是停滞，
  // 该拦的是 todo_no_progress（同指纹 12 次没降），不是「离上次刷新过了几步」。
  if (
    input.pendingTodos > 0 &&
    input.todoTailUnrefreshed &&
    !input.todoProgressed &&
    (input.todoToolsSameFingerprint ?? 0) >= TODO_TAIL_GATE_TOOLS
  ) {
    if (!input.todoTailNudged) return { action: "continue", reason: "todo_tail_unrefreshed" };
    return { action: "continue", reason: "todo_force_refresh" };
  }

  // 2026-11-01（owner 贴出 24/24 空转）：模型已写 DONE 并给出证据，只剩一条要等 11-06 定时自动执行的 todo，
  // 续跑仍按「有 pending」逼它反复验收，6 分钟里又写了 4 次 DONE。DONE + 剩余 todo：只纠正一次（结掉/写明等待
  // 条件/BLOCKED），第二次 DONE 即停。
  if (DONE.test(tail) && input.pendingTodos > 0) {
    // 改过文件还没验收：先验收，再谈对齐 todo。
    if (input.dirty && !input.verified && !input.verifyNudged && !NO_VERIFY_EXPLANATION.test(text))
      return { action: "continue", reason: "verify_first" };
    // 2026-12-24：剩余 todo 明确是未来时间窗/触发条件等待时，DONE 已写明条件即正确收口。
    if (PENDING_WAIT.test(text) && /pending|待办|todo/i.test(text)) return { action: "stop", reason: "done_wait" };
    if (!input.doneWithPendingNudged) return { action: "continue", reason: "done_pending_todos" };
    return { action: "stop", reason: "done_with_pending_todos" };
  }
  if (DONE.test(tail) && input.pendingTodos <= 0) {
    if (input.dirty && !input.verified) {
      if (NO_VERIFY_EXPLANATION.test(text)) return { action: "stop", reason: "done" };
      if (!input.verifyNudged) return { action: "continue", reason: "verify_first" };
      return { action: "stop", reason: "done_unverified" };
    }
    // 2026-11-28（14 天实测）：DONE 但正文仍写「下一步：<动作>」时，owner 手动「继续」27%（无此信号 11%）。
    // 矛盾信号先纠正一次：要么把剩下的做完，要么写 BLOCKED 并写等待条件。
    if (NEXT_ACTION.test(text) && !input.doneContradictionNudged)
      return { action: "continue", reason: "done_contradiction" };
    // 2026-12-22：DONE 但正文说在等本会话已登记的后台任务 → 按等待处理（状态栏显示自动唤醒），不当完成。
    if ((input.bgRunning ?? 0) > 0 && DONE_WAITING.test(text)) return bgWaitOrParallel(input, text);
    // 2026-12-22：DONE 里列了非 D4 的剩余项 → 纠正一次：做掉，或逐项写出挡住它的 D4 门。
    if (!input.doneResidualNudged && actionableResidual(text)) return { action: "continue", reason: "done_residual" };
    // 2026-12-22：owner 12-21 有 22 条是「落日志/文档/大脑」——改过东西的实质任务收口前先落盘一次。
    if (input.dirty && !input.closeoutWritten && !input.closeoutNudged && (input.requestTools ?? 0) >= CLOSEOUT_MIN_TOOLS
        && !CLOSEOUT_WAIVED.test(text))
      return { action: "continue", reason: "done_closeout" };
    // 2026-12-20：DONE 但正文说还有进程/下载/训练在跑，且本会话没有登记后台任务 → 纠正一次去 bg_watch
    // （完成会自动唤醒），而不是让 owner 隔一会儿手打「继续」看结果。已有后台任务在跑则不拦（事件会唤醒）。
    const runText = text.replace(RUNNING_NEGATED, "");
    if ((RUNNING_HINT.test(runText) || WAIT_HINT.test(runText)) && (input.bgRunning ?? 0) === 0 && !input.doneRunningNudged)
      return { action: "continue", reason: "done_still_running" };
    // 2026-12-20：owner 这轮要外搜/调研，DONE 时本轮一次检索工具都没调 → 纠正一次（写「未外搜：原因」可豁免）。
    if (input.researchAsked && !input.researchUsed && !input.researchNudged && !RESEARCH_WAIVED.test(text))
      return { action: "continue", reason: "research_skipped" };
    // 2026-12-18：owner 连打「继续」的机制原因（40 会话回放：272 次 decision_stop done 里
    // 136 次是 long_run=true 且 pending_todos=0）：长跑轮里模型把 todo 做完就写 DONE:，
    // 续跑门立刻停一次 → 每完成一段就要 owner 手打「继续」。长跑轮（本轮用户明确要求不要停）
    // 里把 DONE: 当「本段收口」而不是「任务终结」，让 todo_force_refresh / no_progress / checklist
    // / 预算继续兜底：既不空转（todo 不动时转强制刷新提示，不停止），也不让 owner 一步一停。
    // 非长跑轮、且已验收时才允许立刻 done（上面的 verify_first/done_unverified/矛盾切断仍先走）。
    if (input.longRunRequested) {
      // 2026-12-19：done_long_run 有界。旧写法只靠 no_progress(3) 兜底 → 每完成一个任务
      // 最多白烧 3 轮（todo 已清零时 wave_none 不计，no_progress 才拦）。改成最多续 1 轮：
      // 给模型一次「复核原始目标是否真做完」的机会，第二次 DONE 即收口。
      if ((input.waveNoneStreak ?? 0) >= WAVE_NONE_FUSE)
        return { action: "continue", reason: "todo_force_refresh" };
      const fuseLong = input.noProgressFuse ?? NO_PROGRESS_FUSE;
      if (input.noProgress >= fuseLong) return { action: "stop", reason: "no_progress" };
      if (runUntilActive) {
        if (RUN_EXHAUSTED.test(tail)) return { action: "stop", reason: "run_until_exhausted" };
        return { action: "continue", reason: "run_until" };
      }
      if ((input.doneLongRunContinues ?? 0) >= DONE_LONG_RUN_MAX_CONTINUES ||
          ((input.doneLongRunContinues ?? 0) >= 1 && (input.segmentTools ?? 0) === 0))
        return { action: "stop", reason: "done_long_run_settled" };
      return { action: "continue", reason: "done_long_run" };
    }
    return { action: "stop", reason: "done" };
  }

  // 改过文件、没有成功的验收命令，却在正文里声称已验证/已创建/已修复 → 先补验收一次
  // （不依赖 DONE 行；否则模型用"▸ 验证：已 cat 回读"这类无证据的话术收口）。
  if (
    input.dirty &&
    !input.verified &&
    !input.verifyNudged &&
    COMPLETION_CLAIM.test(text) &&
    !NO_VERIFY_EXPLANATION.test(text)
  ) {
    return { action: "continue", reason: "verify_first" };
  }

  const fuse = input.noProgressFuse ?? NO_PROGRESS_FUSE;
  if (input.noProgress >= fuse) return { action: "stop", reason: "no_progress" };

  // 2026-12-19：本会话还有后台任务在跑，模型自己收了这一轮 = 在等事件。不要用 pending_todos/checkpoint
  // 逼它续跑（续了只会 sleep/bg_status 轮询空转）；任务结束由 background-tasks 自动唤醒。
  if ((input.bgRunning ?? 0) > 0 && !DONE.test(tail)) return bgWaitOrParallel(input, tail);

  // todo 是续跑的主驱动（owner 2026-10-29「刷新 todo 和自动继续是一体的」）：
  // 只要 todo 还有未完成项，就必须续跑去推进它们，不需要 long_run / checkpoint 信号。
  // 实测：602 次文本收尾里 295 次收尾时还挂着 pending，其中 201 次已 >=8 次工具没刷 ——
  // 靠信号驱动会让「todo 还挂着却收工」成为默认形态。
  // 「先刷再干」硬门（2026-10-30 实测：31 次 nudge 后 30 次 wave_none，纯提示无效）：
  // todo 有 pending 且积 TAIL 次工具没动 → 这次续跑必须先刷 todo；每轮只拦一次。
  if (
    input.pendingTodos > 0 &&
    !input.staleTodo &&
    !input.todoNoProgress &&
    !input.todoTailUnrefreshed &&
    (input.todoToolsSinceUpdate ?? 0) >= TODO_TAIL_TOOLS &&
    (input.used ?? 0) >= 2 &&
    !input.todoRefreshNudged
  )
    return { action: "continue", reason: "todo_refresh_first" };
  if (input.pendingTodos > 0 && !input.staleTodo) return { action: "continue", reason: "pending_todos" };

  // 长跑但 todo 从未登记（未知）：先把「还剩什么」写进 todo 再继续（2026-11-21）。
  // 实测事故：上一轮以 outcome=error 收尾（pending_todos=-1、todo_stale=false、long_run=true），
  // 待办只写在散文总结里（"69/73/82 仍未绑"）。下一会话把这段总结当新指令，
  // 挑走了里面已完成项（AMD 成片路径）继续推进 —— 空 todo 让续跑失去唯一锚点。
  // 每轮只拦一次，避免把纯长跑变成刷 todo 的空转。
  if (
    input.pendingTodos < 0 &&
    input.longRunRequested &&
    (input.segmentTools ?? 0) > 0 &&
    !input.todoUnknownNudged
  )
    return { action: "continue", reason: "todo_unknown_long_run" };

  // todo 未知（本轮没记录）且用户没要求长跑时，不能凭 todo 续跑；
  // 只有本轮真执行过工具且未达检查点上限，才把阶段汇报当未收工。
  if (input.pendingTodos < 0 && input.longRunRequested) return { action: "continue", reason: "long_run" };

  // 检查点续跑（2026-10-27 二审）：这一段真的执行过工具、且没有停/问/DONE 信号，
  // 就不把"阶段汇报"当收工。每次续跑都必须由上一段的真实工具执行"挣得"，
  // 纯文本重复不续，避免空转烧 token。
  const segmentTools = input.segmentTools ?? 0;
  const checkpointMax = input.checkpointMax ?? DEFAULT_CHECKPOINT_MAX;
  // 复审：失败调用也算过 segmentTools 就能无限续命（反复试错不算进展）。
  // 只有本段真有成功工具、且 todo 不陈旧时，才把阶段汇报当未收工。
  // 2026-12-24/25 owner：todo 未对齐不许停，只能再发提示逼刷新（todo_force_refresh，无次数上限）。
  // 连续 WAVE_NONE_FUSE 次 wave_none 后把 checkpoint 换成 todo_force_refresh，不再停（预算/墙钟/no_progress 仍兜底）。
  if (segmentTools > 0 && !input.staleTodo && input.used < checkpointMax) {
    if ((input.waveNoneStreak ?? 0) >= WAVE_NONE_FUSE)
      return { action: "continue", reason: "todo_force_refresh" };
    return { action: "continue", reason: "checkpoint" };
  }

  // 2026-11-28：NEXT_ACTION 修好后在真实语料才首次命中（近 14 天旧正则 0 次），必须和 checkpoint
  // 同一条纪律——续跑要由上一段的真实工具「挣得」，否则模型可以只写「下一步：修复 X」空转到同理由熔断。
  if (segmentTools > 0 && NEXT_ACTION.test(text)) return { action: "continue", reason: "next_action" };
  if (runUntilActive && segmentTools > 0 && !RUN_EXHAUSTED.test(tail)) return { action: "continue", reason: "run_until" };
  return { action: "stop", reason: "settled" };
}

export function detectPacingStop(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  if (/^\s*(?:停|停止|暂停|stop)\s*[。.!！]?\s*$/i.test(t)) return true;
  // 明确的阶段暂停优先于“不要停”：“前面不要停，做到发布前先停，等我确认”必须停。
  const staged =
    /(?:做到|到|等|完成|发布|上线|提交|付款|支付|部署|删除)[^。！？\n]{0,12}(?:之前|前|再)\s*(?:先)?\s*(?:停|暂停|等我|等用户|等你|待我)|先\s*(?:停一下|停下|暂停)/i;
  if (staged.test(t)) return true;
  // “不要停/不用等我”是长跑指令，先让长跑正则吃掉。
  if (/不(?:要|用|必|许)?(?:停|等我)/i.test(t)) return false;
  return PACING_STOP.test(t);
}

export function detectLongRunRequest(text: string): boolean {
  const t = String(text ?? "");
  if (LONG_RUN_REQUEST.test(t)) return true;
  // 口语短指令："继续b不再停""继续连接调试""接着做"——短句且以继续类词开头即视为长跑意图。
  const trimmed = t.trim();
  if (!trimmed || trimmed.length > 14 || !SHORT_CONTINUE.test(trimmed)) return false;
  // 追问/确认句不算长跑（"继续吗？""接着呢？"）。
  return !/[?？]\s*$/.test(trimmed) && !/[吗呢]\s*[。.!！]?\s*$/.test(trimmed);
}

/** 2026-12-19（owner「不要再每步都停」）：长跑意图跨轮粘住时的放行/续接短语。
 *  已进入长跑后，owner 下的授权/确认（「授权」「现在开始轮转」「可以」等）不是新任务，
 *  而是同一目标的推进许可；不得让它把长跑资格清零 → 否则模型写一次 DONE 就停在半路。
 *  其它任何新指令（如「处理一下磁盘占用」）仍按新任务处理并解除长跑（普通 DONE 照常收口）。 */
export function isLongRunGrant(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (/授权|批准|同意|允许|放行/.test(t)) return true;
  return /^(?:继续|接着|往下|现在开始|开始吧|开始|干吧|做吧|好的?|好吧|可以|ok|yes|go\s*on|continue)/i.test(t)
    || /^行(?:\s*[。.!！]?\s*$|吧|啊|的)/.test(t);
}

/**
 * 2026-12-19（owner「执行不像 airM5 claude 那么高效，控制」）：普通任务消息默认按长跑意图上膛。
 * 实测 7 天 435 次 owner 手动「继续」里 155 次（55%）紧跟在 done 收口后：普通任务不开长跑 →
 * 模型一写 DONE 就停 → owner 一步一敲。Claude 侧同一任务是「一直做到做完」。
 * 只排除三类：①咨询/讨论（要方案/对比/解释/看看，答完即交付）；②显式停顿/禁令；③无动作词的纯问句。
 * 熔断全部保留（no_progress / same_reason_loop / 预算 / 墙钟；todo 未对齐转 todo_force_refresh 不停），
 * 隐式长跑不是无限跑：有进展就一直做，没进展照样停。
 * 关闭：PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN=0。
 */
const CONSULTATIVE_ONLY =
  /(?:讨论|聊聊|说一下|解释|为什么|怎么理解|什么区别|有什么区别|对比|比较|评估|建议|方案|选项|可行性|看看|看一下|列一下|有哪些|是不是|能不能|可不可以|值不值得|该不该)/i;
const TASK_VERB =
  /(?:做|改|修|跑|建|写|生成|部署|上线|发布|实现|接入|迁移|清理|补|安装|配置|排查|诊断|审计|检查|验证|对账|拉取|下载|上传|优化|重构|测试|复跑|回滚|更新|同步|提交|合并|拆分|补全|修好|搞定|处理|打开|执行|运行|完成|收口|推进|搞起来|搞定|落到|落地|落盘|用到|使用到|接上|接进|打通|闭环|梳理|整合|迭代|自我\s*RSI|RSI|包括|加上|加进|放进|固化)/;

export function detectImplicitLongRun(text: string): boolean {
  if (String(process.env.PI_AUTO_CONTINUE_IMPLICIT_LONG_RUN ?? "1") === "0") return false;
  const t = String(text ?? "").trim();
  if (t.length < 6) return false;
  if (detectPacingStop(t) || detectStandingBan(t)) return false;
  const verb = TASK_VERB.test(t);
  if (!verb) return false;
  // 「解释一下为什么…」「给三个方案对比」是咨询：没有推进动作词就不上膛。
  if (CONSULTATIVE_ONLY.test(t) && !/(?:做|改|修|跑|建|写|生成|部署|上线|发布|实现|接入|迁移|清理|优化|重构|修复|排查|诊断|验证|对账)/.test(t))
    return false;
  return true;
}

/** 2026-12-15：owner 明确要求刷新 todo（「要刷新 to do」「刷新所有的 to do」等）。 */
const TODO_REFRESH_REQUEST =
  /(?:刷新|重刷|更新|同步|梳理|整理|列出|给出|规划)[^。！？\n]{0,32}(?:to\s*do|todo|待办)|(?:to\s*do|todo|待办)[^。！？\n]{0,12}(?:刷新|重刷|更新|同步)|refresh\s+(?:the\s+)?(?:to\s*do|todo)/i;
export function detectTodoRefreshRequest(text: string): boolean {
  const t = String(text ?? "");
  return Boolean(t) && TODO_REFRESH_REQUEST.test(t);
}

/** 授权门问句：涉及 D4 或要求 owner 提供凭证/路径/账号 → 必须停。 */
const HANDOVER_TONE = /请(?:提供|确认|授权|给我)|需要你|等你|待你/i;

/**
 * 交回给用户的句子（问句/口语交接句）。D4 只在这些句子里判：
 * 2026-10-31 airM5 实测 7 次 authorization_ask 中 5 次被 owner 手动「继续」——
 * 消息别处陈述过「删除/发布/权限/lease」（如「有账本记录的删除」「已发布」）就把
 * 「要不要我写进门禁脚本？」这类 D0 问句误判成 D4 硬停。
 */
function handoverSentences(t: string): string[] {
  return t
    .split(/(?<=[。！？!?\n])/)
    .map((s) => s.trim())
    .filter(
      (s) =>
        s &&
        (/[?？]|吗\s*[。.!！]?$/.test(s) ||
          SOFT_DECISION_HANDOVER.test(s) ||
          HANDOVER_TONE.test(s) ||
          // 2026-11-01 审计："四站需注册账号（D4）——你授权哪个我提交哪个"无问号无交接词，
          // 但确是 owner 选择门；补「你/帮我 + 授权/选/决定/挑」祈使交接形。
          /(?:你|帮我)(?:来)?(?:授权|选(?:择)?|决定|挑)(?:哪个|哪一)?/i.test(s)),
    );
}

export function detectAuthorizationAsk(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  // 只有“交回给用户”的句子本身涉及 D4/具体输入才停；纯陈述（“已发布”“删除完成”）不触发。
  return handoverSentences(t).some((s) => D4_GATE.test(s) || OWNER_INPUT.test(s));
}

/** 非 D4 的 owner 问句：技术/方案/业务选择被交回 owner。 */
export function detectOwnerQuestion(text: string): boolean {
  const t = String(text ?? "");
  if (!t) return false;
  const asks = handoverSentences(t);
  if (!asks.length || asks.some((s) => D4_GATE.test(s) || OWNER_INPUT.test(s))) return false;
  return asks.some((s) => OWNER_QUESTION.test(s)) || OWNER_QUESTION.test(t);
}

function textOf(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "text")
    .map((part: any) => String(part.text ?? ""))
    .join("\n")
    .trim();
}

function hasToolCall(message: any): boolean {
  const content = message?.content;
  if (!Array.isArray(content)) return false;
  return content.some((part: any) => part?.type === "toolCall");
}

function lastAssistant(messages: any[]): any | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") return messages[i];
  }
  return undefined;
}

/** 陈旧度不是 todo 调用次数：任务语义没更新却持续执行非 todo 工具才积累债务。 */
export type TodoStaleness = {
  pending: number;
  stale: boolean;
  /** 当前项目目录内的非 todo 工具次数（项目级陈旧判据）。 */
  projectTools?: number;
  toolsSinceUpdate: number;
  fingerprint: string;
  /** 本轮有 pending 但一次 todo 写都没成功过（list/get 不算）。 */
  neverStarted?: boolean;
  /** 同一指纹下非 todo 工具数（未完成数没降时的“干着不刷新”判据）。 */
  toolsSameFingerprint?: number;
  /** 最近一次 todo 语义刷新后是否出现过未完成数下降。 */
  pendingDecreased?: boolean;
  /** 2026-11-12：同值重复写次数（描述与状态都没变），用于识别凑数刷新。 */
  noopWrites?: number;
};
export const STALE_TODO_TOOLS = 24;
/** 项目内工具次数上限：不同目录的项目各自计债，避免跨项目互相拖累。 */
export const STALE_TODO_TOOLS_PER_PROJECT = 24;

/** 从工具事件推工作目录：bash 用 cwd 参数，其余工具用路径所在目录（取不到就返回空）。 */
export function projectOf(event: any): string {
  const args = event?.args ?? {};
  const cwd = args.cwd ?? args.workdir ?? args.dir;
  if (typeof cwd === "string" && cwd.trim()) return cwd.trim();
  for (const key of ["path", "file_path", "filePath", "notebook_path"]) {
    const p = args[key];
    if (typeof p === "string" && p.includes("/")) {
      const cut = p.lastIndexOf("/");
      return cut > 0 ? p.slice(0, cut) : "/";
    }
  }
  return "";
}

/** 工具结果消息里能否看出工作目录（用于回放：重启后不能丢项目归属）。 */
function projectOfMessage(message: any): string {
  const args = message?.arguments ?? message?.args ?? {};
  const cwd = args?.cwd ?? args?.workdir ?? args?.dir;
  return typeof cwd === "string" ? cwd.trim() : "";
}

/** 排序归一化，忽略 activeForm/时间戳/元数据/列表顺序等非任务语义变化。
 *
 * 2026-11-12 审计发现：把 description 计入指纹，只要改一个描述字就能重置
 * toolsSameFingerprint，空写可以无限绕过 todo_no_progress（7 天 75 次同值空写）。
 * 门要看的是「任务是否真的推进」，所以指纹只认 status/subject/依赖：
 * 描述改写是合法刷新（会清 stale 计数），但不再冒充波次推进。
 */
export function todoFingerprint(tasks: any[]): string {
  const refs = (value: any) => Array.isArray(value) ? [...new Set(value.map(String))].sort() : [];
  const normalized = tasks.map((task: any) => ({
    id: String(task?.id ?? ""),
    status: String(task?.status ?? ""),
    subject: String(task?.subject ?? ""),
    blockedBy: refs(task?.blockedBy),
    blocks: refs(task?.blocks),
    dependencies: refs(task?.dependencies),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

/** 描述单独取指纹：用于区分「真刷新」与「同值空写」，但不参与推进判定。 */
export function todoDescriptionFingerprint(tasks: any[]): string {
  const normalized = tasks.map((task: any) => ({
    id: String(task?.id ?? ""),
    description: String(task?.description ?? ""),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export function todoStaleness(messages: any[], currentProject?: string): TodoStaleness {
  let pending = -1;
  let fingerprint = "";
  let descFingerprint = "";
  let toolsSinceUpdate = 0;
  let projectTools = 0;
  let todoWrites = 0;
  let toolsSameFingerprint = 0;
  let pendingDecreased = false;
  let noopWrites = 0;
  for (const message of messages) {
    // 裸继续/补充不抹掉原任务债务；实质新任务不继承旧 todo。
    if (message?.role === "user" && !message.synthetic) {
      const text = textOf(message);
      if (taskInputKind(text) === "replace") {
        pending = -1;
        fingerprint = "";
        descFingerprint = "";
        toolsSinceUpdate = 0;
        projectTools = 0;
        todoWrites = 0;
        toolsSameFingerprint = 0;
        pendingDecreased = false;
        noopWrites = 0;
      }
      continue;
    }
    if (message?.role !== "toolResult") continue;
    if (message.toolName === "todo") {
      const tasks = message?.details?.tasks;
      // 只接受成功的完整快照（get/list 筛选结果不应把遗漏任务当作完成）。
      if (!Array.isArray(tasks) || !toolSucceeded({ result: message, isError: message.isError }) || message.details?.error) continue;
      const next = todoFingerprint(tasks);
      const nextDesc = todoDescriptionFingerprint(tasks);
      const nextPending = tasks.filter((task: any) => task?.status === "pending" || task?.status === "in_progress").length;
      if (next !== fingerprint) {
        toolsSinceUpdate = 0;
        projectTools = 0;
        toolsSameFingerprint = 0;
        // 语义刷新且未完成数下降 = 真实波次推进；只改描述/新增条目不算降。
        if (pending >= 0 && nextPending < pending) pendingDecreased = true;
      } else {
        // 2026-11-12：状态指纹没变时，只有描述真改了才算刷新。同值重复写不重置
        // toolsSameFingerprint（否则空写能把 todo_no_progress 永远压下去），
        // 也不重置 toolsSinceUpdate（它统计的是「离上次有内容的刷新过了几步」）。
        const descChanged = nextDesc !== descFingerprint;
        if (descChanged) {
          toolsSinceUpdate = 0;
          projectTools = 0;
        } else if (tasks.length > 0 && todoWrites > 0) {
          noopWrites += 1;
        }
      }
      // 空 tasks 数组多为 list/get 的空结果，不算“建板”。
      if (tasks.length > 0) todoWrites += 1;
      fingerprint = next;
      descFingerprint = nextDesc;
      pending = nextPending;
    } else if (pending > 0) {
      toolsSinceUpdate += 1;
      toolsSameFingerprint += 1;
      const where = projectOfMessage(message);
      if (currentProject && where && where === currentProject) projectTools += 1;
    }
  }
  // 同一项目内连续干 STALE_TODO_TOOLS_PER_PROJECT 次非 todo 工具而 todo 没动：项目内陈旧。
  const projectStale = Boolean(currentProject) && pending > 0 && projectTools >= STALE_TODO_TOOLS_PER_PROJECT;
  // 陈旧门 2026-11-12 由 12 提到 24（TODO_STALE_TOOLS）：审计里 4 天仅 4 次同版不刷新，
  // 而 12 次就判陈旧等于每个工作单元必撞一次门。
  void TODO_STALE_TOOLS;
  return {
    pending,
    fingerprint,
    toolsSinceUpdate,
    projectTools,
    stale: pending > 0 && (toolsSinceUpdate >= STALE_TODO_TOOLS || projectStale),
    neverStarted: pending > 0 && todoWrites === 0,
    toolsSameFingerprint,
    pendingDecreased,
    noopWrites,
  };
}

export function pendingTodosOf(messages: any[]): number {
  return todoStaleness(messages).pending;
}

// 2026-12-06（Mac 10 天实测：287 次压缩里 198 次之后 owner 手打「继续」，其中 168 次压缩前最后一条
// assistant 是 aborted）：压缩完就停的三条路——①run 结束后的 threshold 压缩发生在 settle 门之前，
// settle 门从未判定；②ctx.compact()（manual）先 abort 正在跑的 run，而 agent_settled 兜底把 aborted
// 当成用户 Esc 不复活；③车道错误后的压缩把等车道重试冲掉。压缩后统一在空闲时补判一次。
/** 压缩前 settle 门判 DONE 家族停：上下文缩小后再续一次（续做或在小上下文里重确认 DONE）。
 *  并入自 Mac context-cap 2026-12-06 版（owner「Compacted from 98,357 tokens 应该自动继续任务」，实例 13:17 done / 13:24 done_with_pending_subagent）。 */
export const POST_COMPACT_DONE_FAMILY = new Set(["done", "done_unverified", "done_with_pending_todos", "done_with_pending_subagent"]);

export interface PostCompactionInput {
  enabled: boolean;
  mode?: string; // print/json 非交互不续
  willRetry: boolean;
  compactReason: string; // threshold | overflow | manual
  byContextCap: boolean; // context-cap.ts 发起的 manual（自动），区别于用户 /compact
  stopLatched: boolean;
  pacingStop: boolean;
  used: number;
  budget: number;
  wallExceeded: boolean;
  idle: boolean;
  hasPendingMessages: boolean;
  settledAfterCompaction: boolean; // 压缩后已有新的 settle 判定（交给 settle 门，避免双续跑）
  settleBeforeCompaction: { action: string; reason: string } | null; // 本 run 压缩前的 settle 判定
  lastText: string;
  lastStop: string; // assistant.stopReason
  lastHasTool: boolean;
  pendingTodos: number;
  longRun: boolean;
  segmentTools: number;
}

export function decidePostCompaction(i: PostCompactionInput): { resume: boolean; reason: string } {
  if (!i.enabled) return { resume: false, reason: "disabled" };
  if (i.mode === "print" || i.mode === "json") return { resume: false, reason: "non_interactive" };
  if (i.willRetry) return { resume: false, reason: "pi_retries" };
  if (i.compactReason === "manual" && !i.byContextCap) return { resume: false, reason: "user_manual_compact" };
  if (i.stopLatched) return { resume: false, reason: "stop_latched" };
  if (i.pacingStop) return { resume: false, reason: "pacing_stop" };
  if (i.used >= i.budget) return { resume: false, reason: "budget_exhausted" };
  if (i.wallExceeded) return { resume: false, reason: "wall_exceeded" };
  if (!i.idle || i.hasPendingMessages) return { resume: false, reason: "run_active" };
  if (i.settledAfterCompaction) return { resume: false, reason: "settle_gate_handled" };
  // 压缩前 settle 门已明确判停（D4/问 owner/熔断/停止锁…）就尊重；判的是 continue 则说明续跑被压缩吞了。
  if (i.settleBeforeCompaction?.action === "stop" && POST_COMPACT_DONE_FAMILY.has(i.settleBeforeCompaction.reason))
    return { resume: true, reason: "done_after_compaction" };
  if (i.settleBeforeCompaction && i.settleBeforeCompaction.action === "stop")
    return { resume: false, reason: `settle_stop:${i.settleBeforeCompaction.reason}` };
  if (!i.lastHasTool && i.lastText && (BLOCKER.test(closingMarkerText(i.lastText)) || DONE.test(closingMarkerText(i.lastText))))
    return { resume: false, reason: "closed_by_text" };
  const interrupted = i.lastHasTool || ["aborted", "error", "toolUse"].includes(i.lastStop);
  if (i.settleBeforeCompaction?.action === "continue") return { resume: true, reason: "continuation_swallowed" };
  if (interrupted) return { resume: true, reason: "interrupted_by_compaction" };
  if (i.pendingTodos > 0) return { resume: true, reason: "pending_todos" };
  if (i.longRun) return { resume: true, reason: "long_run" };
  if (i.segmentTools > 0) return { resume: true, reason: "segment_work" };
  return { resume: false, reason: "no_work_signal" };
}

export function nudge(
  used: number,
  budget: number,
  reason: string,
  extra: { goal?: string; includeGoal?: boolean; includeProtocol?: boolean; pending?: number; repeated?: boolean; staleTodo?: boolean; sameReasonRun?: number; verifyFailedCommand?: string; completionVerifyCommand?: string; completionVerifyOutput?: string; rateLimitError?: string; judgeNext?: string; runUntilMs?: number } = {},
): string {
  // 2026-11-01 精简（owner 贴出 24/24 那条 ~1.5k 字的续跑提示）：每条续跑都会追加进对话，旧版每次重复
  // 原任务全文 + 4 条通用规则，24 次 ≈ 3.6 万字留在上下文里。现在：首行 = 次数 + 原因指令；通用规则压成
  // 一行收尾协议（细则在 AGENTS.md 决策链）；原任务只在首次 / 每第 8 次 / 目标变化时附上。
  const head = (line: string) => `[AUTO-CONTINUE ${used}/${budget} · ${reason}] ${line}`;
  const specific: Record<string, string[]> = {
    run_until: [head("时间盒未到（截止 {RUN_UNTIL}，还剩 {RUN_LEFT}）：这一项收口了，任务没结束。"),
      "- 按 owner 原目标选下一个最高价值、可验证的改进项，写进 todo 立刻开做；每项做完验收并把回执落 S 盘日志。不要总结收工、不要问 owner。",
      "- 长命令用 bg_run、等外部条件用 bg_watch，等的时候做别的。真没有可做项（候选都做完或都卡在 D4 门）才写 `DONE: 候选已穷尽` 并列出候选与各自卡点。"],
    run_until_verify: [head("时间盒未到（截止 {RUN_UNTIL}）：上一项改了东西但没有通过的验收。"),
      "- 先补一条真验收（测试/--check/产物回读）或修到通过，把命令与读数记进日志；然后选下一个改进项继续。不要停下等 owner。"],
    run_until_next: [head("时间盒未到（截止 {RUN_UNTIL}）：这一项受阻，换下一项。"),
      "- 一句话记下阻塞根因（写进 todo 描述/日志），然后选下一个不受阻的改进项继续做；不要停下等 owner。"],
    gate_triage_credential: [head("你要停下让 owner 登录/给凭据/给权限。先做凭据分诊，owner 多次说过这类事你能自己做。"),
      "- 逐项查并在回复里列证据：① 本会话里 owner 是否已经贴过（token/密码/账号）② ~/.pi/agent/notes/ 与 ~/.config/*/*.env、项目 .env ③ 已登录的浏览器：复用现有 Chrome profile/cookie、CDP 连已开窗口（可见窗口 owner 授权过就 2h 内放行）④ 以前怎么成功的：`agent-brain query` + grep 近 14 天 Pi 会话同一子系统。",
      "- 任一可用就直接用、把事做完。都不行再 `NEED_DECISION:`，附上这四项各自的结果；新建/扩权凭据、付费、删除、对外发布仍是真门。"],
    gate_triage_object: [head("你在请 owner 授权，但请求的对象不在 D4 清单里（付费/删除/对外发布/凭据/权限/跨机写/生产状态/电源）。"),
      "- 代码/配置的可逆修改、回滚到 git HEAD、加默认开关、跑测试、写文档都是你自己的活：先备份或确认可回滚，直接做并验收。",
      "- 若确实涉及 D4 对象，写清是哪一类再 `NEED_DECISION:`。"],
    done_closeout: [head("改过东西的任务收口前要落盘（owner 12-21 为此追了 22 次）。"),
      "- 把本轮改了什么、为什么、怎么验的写进对应项目在 S 盘的日志/决策/文档（项目有 docs/decisions 或 log.jsonl 就用它），经验类再 `memory_write` 或写大脑候选；然后再写 `DONE:`，正文带落盘路径。确实不需要落盘，就在 DONE 里写「未落盘：<原因>」。"],
    bg_wait_parallel: [head("后台任务在跑，但你正文里还列着与它无关的未办项：等待期间先做这些。"),
      "- 挑一条不依赖后台结果的未办项直接开做（todo 里标 in_progress）；后台完成会自动唤醒，不要 sleep/轮询。",
      "- 确实全部依赖后台结果，就一句话写明依赖关系后结束本轮。"],
    done_residual: [head("DONE 里还列着没做的项（只剩/其余/还差/未完成/不在本轮）。owner 要的是全部做完。"),
      "- 能做的现在做掉并验收；确实做不了的，逐项写出挡住它的 D4 门（付费/删除/发布/凭证/权限/跨机/生产/电源）并用 `NEED_DECISION:`，或写 `BLOCKED: <根因>`；等外部条件就 bg_watch 登记。不要再以列剩余项的 DONE 收尾。"],
    subagent_pending: [head("有子代理未回收，父任务不能收口。"),
      "- 逐个 get_subagent_result(wait:false) 取回并核验产物；失败/超时的换路或缩小重派，仍无进展写 `BLOCKED: <子任务> <根因>`。"],
    done_long_run: [head("上一段以 DONE 收尾，但本轮是长跑要求：不要把它当任务终结。"),
      "- 对照下面的「原任务」逐项核，不是对照你自己的 todo 板：原任务点名的每个对象/范围/数量（如 top10、某目录/主机/盘、某个数字目标）各写一行「已做+读数」或「未做+原因」。",
      "- 有未做项且不属 D4 → 加进 todo 接着做；只剩 D4 项 → 写 `NEED_DECISION:`；全部覆盖才再写一次 `DONE: <结论>`（带验收命令与读数），空转两次即熔断。"],
    research_skipped: [head("owner 这轮要求搜索/调研，但本轮没有调用任何检索工具，答复只来自本地文件或模型记忆。"),
      "- 先 `market_recall`（我们的旧调研）→ 再 `search_reach` / `deep_research`（外部；GitHub/上游异常用 `discover_reach channels=github-issues,github-releases`），只补本地没有的部分。",
      "- 结论逐条附来源 URL 或文件路径；找不到就写「没找到」，不要补编。确实只关本地、不需要外搜，就在 DONE 里写一句「未外搜：<原因>」。"],
    judge_continue: [head("规则判你可以停，但按 owner 目标复核：还有你自己能做的剩余项。"),
      "- 下一步：{JUDGE_NEXT}",
      "- 做完再收口；若确实只剩 owner 能做的事（付费/删除/发布/凭证/实体设备/业务取舍），写 `NEED_DECISION:` 一句说清，不要写 DONE。"],
    done_still_running: [head("你写了 DONE，但正文说还有进程/下载/训练在跑：结果还没出来，这不是收口。"),
      "- 用 `bg_watch(check=<结果就绪时 exit 0 的命令>, label, interval_s, max_hours)` 登记完成条件（长命令本身用 `bg_run`）；完成会自动唤醒本会话继续验收，不需要 owner 打「继续」。",
      "- 如果那个进程与本任务验收无关，删掉那句再写 `DONE:`；登记后没别的可做就一句进度结束本轮。"],
    wait_register: [head("你写了 BLOCKED，但内容是在等（下载/传输/外部任务/服务就绪），这不是阻塞。"),
      "- 用 `bg_watch(check=<满足时 exit 0 的命令>, label, interval_s, max_hours)` 登记等待条件（长命令本身用 `bg_run`）；条件满足/超时会自动唤醒本会话，不需要 owner 打「继续」。",
      "- 登记后先做不依赖它的部分；确实没有别的可做，就写一句当前进度后结束本轮（不要 sleep 轮询，也不要再写 BLOCKED）。"],
    blocker_nudge: [head("你写了 BLOCKED：只挡住一件事，不是整个任务收工。"),
      "- 先把不受阻的部分做完（todo 里 pending/in_progress 的条目、其它验收项）；确实只剩受阻项，再写 `BLOCKED: <根因> <等什么>`。"],
    blocker_standing: [head("这批阻塞你之前已经报过（owner 已看到），再停一次没人会来解它。"),
      "- 不要碰这些阻塞项本身（不越 D4、不重试已知外部不可达）；回到原目标，挑一条不依赖它们的工作直接开做，并在 todo 里记一条「常驻阻塞：…」不再复述。",
      "- 只有原目标剩下的工作全部依赖这些阻塞时，才写 `BLOCKED: ALL_REMAINING_BLOCKED <清单>` 收尾。"],
    blocker_nudge_2: [head("仍挂着未完成项，BLOCKED 不能当收口。"),
      "- 挑一条不受阻的 todo 直接推进；同一处连续两次受阻就换路径或缩小子任务；全部只剩外部条件时写 `BLOCKED: <根因> <触发条件>`。"],
    todo_force_refresh: [head("todo 未与真实进度对齐：本轮先按证据重写 todo，再继续推进。"),
      "- 逐条核对未完成项：做完的 completed（附证据）、半成的改 description、不再做的 delete；刷完在同一轮直接发下一条工具调用，不要停下汇报，也不要等 owner。"],
    stale_todo: [head(`todo 语义已 ${STALE_TODO_TOOLS}+ 次工具未更新：先按真实进度核对。`),
      "- 做完的 completed（附证据），未完成的补 description/依赖或写 BLOCKED；勿伪造完成。"],
    todo_never_started: [head("todo 有未完成项，但本轮还没建板/写板。"),
      "- 先建出真实条目（可验收的动作与产物），同一轮直接执行第一条 in_progress。"],
    todo_no_progress: [head(`同一版 todo 已跑 ${TODO_NO_PROGRESS_TOOLS}+ 次工具，未完成数没降。`),
      "- 按现状重写 todo（做完的 completed、半成的改 description、新步骤补建），下次再出现会直接停。"],
    done_pending_todos: [head("你已写 DONE，但 todo 仍有未完成项：只做对齐，不要再重复验收。"),
      "- 逐条处理剩余 todo：已做完的 completed；要等时间/外部条件的，在 description 写明触发条件与时间后结掉（delete 或 completed），或写 `BLOCKED: <条件>`；然后再写一次 DONE 收口。"],
    todo_tail_unrefreshed: [head(`收尾时 todo 已 ${TODO_TAIL_TOOLS}+ 次工具未刷新。`),
      "- 先对齐 todo，再在同一轮发下一条工具调用，不要用进度汇报结束本轮。"],
    // 2026-11-21 事故：上一轮 error 收尾（pending_todos=-1、todo 空），待办只写在散文总结里；
    // 下一会话把那段总结当新指令，挑走了里面已完成项继续推进。空 todo = 续航没有锚点。
    todo_unknown_long_run: [head("长跑中但 todo 从未登记：先把「还剩什么」写进 todo 再继续。"),
      "- 从当前进度里抽出唯一在办项，todo create 后立即 update 为 in_progress；已完成项不进 todo。",
      "- 收尾时也是这样：结果写在散文里 MUST 同时落一条 todo（`项目: 下一动作`），否则下一次会话会把整段总结当成新指令。"],
    // GF-D-20261224-07 F8：车道中断恢复续跑的同款提示（等待后接回）。
  lane_recover: [head("上一次运行因车道中断结束（传输类错误 / 车道已恢复）。"),
    "- 先核对上一步是否已生效（产物/状态），从检查点继续，不重放写操作；同一错误再现写 `BLOCKED: <根因>`。"],
  error_retry: [head("上一次运行以错误结束（车道已恢复）。"),
      "- 先核对上一步是否已生效（产物/状态），从检查点继续，不重放写操作；同一错误再现写 `BLOCKED: <根因>`。"],
    // 2026-11-20（实测 4 天 85 次人工「继续」里 22 次紧跟在 bash `Command aborted` 之后）：
    // 工具被中断（超时/大输出/命令被杀）会让 run 以 aborted 结束，而 aborted run 按 Pi 规范跳过
    // agent_before_settle → 续跑门全程失明，只能等 owner 打字。这里补一次有界恢复。
    post_compaction_resume: [head("上下文刚压缩完：从压缩摘要与 todo 接着做未完成的部分。"),
      "- 先读摘要里的「下一步」与 todo 的 in_progress 项，直接发下一条工具调用；不要重新规划、不要复述摘要、不要重放已完成的写操作。",
      "- 若确实已全部完成：在当前（更小的）上下文里写一次 `DONE: <结论>` 并停，不再调工具。"],
    tool_abort_recover: [head("上一个工具调用被中断（超时/输出过大/命令被杀），任务并未完成。"),
      "- 先判断是「工具没跑完」还是「工具跑完了但回传被截断」：前者换更小的命令/加超时/改成分段跑，后者用 `rg -c`/`tail`/落盘再读回取结论。",
      "- 同一条命令连续被中断两次就换路径（缩小范围、写 /tmp 再读），不要原样重放。"],
    owner_question: [head("不要把技术/方案/业务选择交回 owner。"),
      "- 按默认最优方案直接做；业务策略按证据落决策文件；只有缺 owner 才能给的输入（账号/路径/文件）才允许只问这一件。"],
    verify_first: [head("先验收再收口：本轮改过文件但还没有成功的验收命令。"),
      "- 跑一条验收（测试/--check/tsc/curl/产物回读），命令与结果写进 `DONE:`；git status/diff 不算验收，纯文档/只读要说明依据。"],
    completion_verify_failed: [head("你写了 DONE，但配置的外部完成校验命令没有通过（exit≠0 或超时）。"),
      "- 不要宣布完成：按下面的校验输出修到命令 exit 0，再写一次 `DONE:` 并附校验命令与结果；确实被 D4 挡住就写 `NEED_DECISION:`/`BLOCKED:`。"],
    run_until_wrapup: [head("时间盒已到点：这是最后一轮收口，不要再开新工作。"),
      "- 收口汇报：已完成什么（附产物路径/验收命令与读数）、还剩什么、下一步是什么；按协议写 `DONE:` 或 `BLOCKED: <根因>`；需要 owner 决定写 `NEED_DECISION: <唯一动作>`。"],
    error_rate_limit_wait: [head("上一次运行撞到限流/配额（已按退避等待一段时间）。"),
      "- 先核对上一步产物是否已生效，再从检查点继续；不要重复已完成的写操作。若确认是账号配额硬上限/余额耗尽，写 `NEED_DECISION:`/`BLOCKED: <根因>`，不要空转。"],
  };
  const lines = specific[reason] ?? [head("继续执行原任务，不要复述计划，也不要用进度汇报结束本轮。"),
    "- 直接推进 todo 里 pending/in_progress 的条目或原任务剩余验收项；技术选择自行决定。"];
  if ((extra.sameReasonRun ?? 0) >= 3) lines.push(`- 同一续跑理由第 ${extra.sameReasonRun} 次：必须换路径、缩小子任务，或写 \`BLOCKED: <根因>\`。`);
  if (reason === "verify_first" && extra.verifyFailedCommand)
    lines.push(`- 工具证据：上一条验收命令失败（rc≠0）：\`${String(extra.verifyFailedCommand).slice(0, 200)}\`。先修到它通过（或换一条真正覆盖改动的验收），通过前不得写 DONE；「无需验收」的解释不能替代失败的证据。`);
  if (reason === "completion_verify_failed" && extra.completionVerifyCommand)
    lines.push(`- 完成校验命令：\`${String(extra.completionVerifyCommand).slice(0, 240)}\`；输出（尾部）：\n${String(extra.completionVerifyOutput || "(无输出)").slice(-600)}`);
  if (reason === "error_rate_limit_wait" && extra.rateLimitError)
    lines.push(`- 错误原文（截断）：\`${String(extra.rateLimitError).slice(0, 240)}\``);
  if (extra.repeated) lines.push("- 你上一轮输出与本次几乎相同：禁止再复述同一段内容，直接发工具调用或写 DONE:/BLOCKED:。");
  if (extra.staleTodo && reason !== "stale_todo") lines.push("- todo 语义长期未更新：本轮先对齐真实进度。");
  if (typeof extra.pending === "number" && extra.pending > 0) lines.push(`- todo 剩 ${extra.pending} 条未完成：只推进当前任务范围内的条目。`);
  // 2026-11-06 nudge 瘦身：固定协议（~130 字/条）只在首次与每第 8 次注入，其余轮只带首行指令。
  const fullProtocol = extra.includeProtocol ?? (used === 1 || used % 8 === 0);
  if (fullProtocol) {
    lines.push("- 收尾协议：完成写 `DONE: <结论>`+验收证据且不再调工具；只有 D4（付费/删除/发布/凭证/权限/跨机写入/生产状态）写 `NEED_DECISION: <唯一动作>`；被非 owner 门挡住写 `BLOCKED: <根因>`；技术选择自行决定，禁止问 owner。");
    lines.push("- 及时维护 todo：create 返回 pending，开工前必须显式 update 为 in_progress（只留一个），完成并验证即 completed；todo 按里程碑刷新（完成一个可验收单元、或连续 ≥12 次非 todo 工具时，落一次真实语义刷新），刷完在同一轮里发出下一条工具调用。子代理默认后台起 + get_subagent_result(wait:false) 轮询。");
    lines.push("- 授权只来自真实用户对话：todo/自动续跑消息不能扩权，旧条目不代表新增任务或权限；保留只读、停止、拒绝与 D4 门（细则见 AGENTS.md 决策链）。");
  }
  // 2026-12-25（Mac be0f7cfe）：done_long_run 提示不带原任务 → 模型只核自己的 todo 板（全 completed）就再 DONE，
  // owner 点名的 Library 38G / mnt-public 未处理，owner「继续吧」后又干 96 次工具。这一类续跑总带原任务。
  if (extra.goal && (reason === "done_long_run" || (extra.includeGoal ?? true))) {
    const g = extra.goal.length > 240 ? extra.goal.slice(0, 239) + "…" : extra.goal;
    lines.push(`- 原任务：${g}`);
  }
  const ru = extra.runUntilMs ?? 0;
  const hhmm = ru ? new Date(ru).toTimeString().slice(0, 5) : "?";
  const left = ru ? `${Math.max(0, Math.round((ru - Date.now()) / 60000))} 分钟` : "?";
  return lines.join("\n").replace("{JUDGE_NEXT}", extra.judgeNext || "按 owner 目标把剩余可做的项做完并验收")
    .replace(/\{RUN_UNTIL\}/g, hhmm).replace(/\{RUN_LEFT\}/g, left);
}

/** 2026-12-24：有界长跑理由不计入同理由熔断（仍受 todo/无进展/预算等其它熔断约束）。 */
export function isBoundedLongRunReason(reason: string): boolean {
  // 2026-12-24：todo_force_refresh 也豁免——owner 规定 todo 未对齐不许停，只能继续发刷新提示。
  return reason === "long_run" || reason === "done_long_run" || reason === "run_until" || reason === "run_until_next" || reason === "todo_force_refresh";
}

/** 连续同理由续跑的升级/熔断（2026-11-01）。纯函数，便于单测。 */
export function nextReasonStreak(
  lastReason: string,
  reason: string,
  run: number,
): { run: number; escalate: boolean; cap: boolean } {
  const n = lastReason === reason ? run + 1 : 1;
  return { run: n, escalate: n >= 3, cap: n >= 5 };
}

/** 裸续接不能覆盖原任务；带实质新指令的用户消息仍按新目标处理。 */
export function isResumeOnly(text: string): boolean {
  return /^\s*(?:继续|接着|往下|继续吧|继续完成任务|继续执行|继续任务|go\s*on|continue)(?:\s*[,，。.!！]?\s*(?:不要停|别停|直到完成|不每步停|完成任务|不要每步停))*\s*[。.!！]?\s*$/i.test(text);
}

/** 工具返回对象不抛异常也可能 exit_code!=0，不能当验收或进展。 */
export function isSupplement(text: string): boolean {
  return /^\s*(?:(?:继续|接着)\s*[,，]\s*)?(?:包括|也要|还要|另外|补充|以及|同时|该搜索|别忘|不要忘)/.test(text);
}

export type SubagentRef = { id: string; status: string };

/**
 * 从 Agent 工具结果里提取未回收的子代理（用户 2026-10-28「上个任务没完成的 agent/子任务」）：
 * 结果文本里出现 `Agent ID: <17-char-id>` / `agent_id` 或 details.agentId 就登记；
 * get_subagent_result 的原生头部 Status: done 才移除，missing/partial/error 保留待处理。
 * 只看文本，不调用任何子代理工具，也不改子代理状态。
 */
export function collectResultText(event: any): string {
  const texts: string[] = [];
  const collect = (value: any, depth: number) => {
    if (depth > 4 || !value) return;
    if (typeof value === "string") { texts.push(value); return; }
    if (Array.isArray(value)) { value.forEach((v) => collect(v, depth + 1)); return; }
    if (typeof value === "object") {
      if (typeof value.text === "string") texts.push(value.text);
      for (const key of ["content", "details", "structuredContent", "blocks"]) collect(value[key], depth + 1);
    }
  };
  collect(event?.result, 0);
  return texts.join("\n");
}

export function extractSubagentIds(event: any): string[] {
  const texts: string[] = [];
  const collect = (value: any, depth: number) => {
    if (depth > 4 || !value) return;
    if (typeof value === "string") { texts.push(value); return; }
    if (Array.isArray(value)) { value.forEach((v) => collect(v, depth + 1)); return; }
    if (typeof value === "object") {
      if (typeof value.text === "string") texts.push(value.text);
      for (const key of ["content", "details", "structuredContent", "blocks"]) collect(value[key], depth + 1);
    }
  };
  collect(event?.result, 0);
  const joined = texts.join("\n");
  const ids = new Set<string>();
  // pi-subagents 当前生成 randomUUID().slice(0, 17)，不是完整 UUID。
  for (const match of joined.matchAll(/\bAgent ID:\s*([\w-]{8,})/g)) ids.add(match[1]);
  for (const match of joined.matchAll(/agent_id"?\s*[:=]\s*"?([\w-]{8,})/g)) ids.add(match[1]);
  for (const value of [event?.result?.details, event?.result?.structuredContent]) {
    const id = value?.agentId ?? value?.agent_id;
    if (typeof id === "string" && /^[\w-]{8,}$/.test(id)) ids.add(id);
  }
  return [...ids];
}

/** 只认工具头部终态 done；结果正文自称完成、steered(partial)、missing/error 都不是成功回收。 */
export function subagentCollected(text: string): boolean {
  const header = String(text ?? "").split(/\r?\n\s*\r?\n/, 1)[0];
  if (/Agent not found|\bpartial\b/i.test(header)) return false;
  const statuses = [...header.matchAll(/(?:^|\n|\|)\s*Status\s*:\s*([^|\n]+)/gi)];
  return statuses.length === 1 && /^done\s*$/i.test(statuses[0][1]);
}

/** 2026-11-29：一个 pending 子代理超过 6h 仍未清账，视为完成通知丢失/记录已驱逐，
 *  从 pending 集合里摘掉并留回执，避免父会话无休止 `subagent_pending_work`。 */
export const PENDING_SUBAGENT_TTL_MS = 6 * 3600_000;
export function prunePendingSubagents(
  pending: Set<string>,
  since: Map<string, number>,
  now: number,
  ttlMs = PENDING_SUBAGENT_TTL_MS,
): string[] {
  const expired: string[] = [];
  for (const id of [...pending]) {
    const at = since.get(id) ?? now;
    if (now - at > ttlMs) {
      pending.delete(id);
      since.delete(id);
      expired.push(id);
    }
  }
  return expired;
}

/** 同一分类用于实时输入、分支回放、todo 债务与验收代次，避免纠错只保住标题却丢掉状态。
 * 短且不自包含的补词保留上下文；完整动作/明确新任务仍可替换，不把所有短消息忽略。
 * 分类只管理摘要与续接，不授予权限；停/只读等控制仍由真实对话和独立门约束。
 */
// ── 2026-12-20 停/续裁判（diff Claude Code → Pi）──────────────────────────────────────────────
// Claude Code 没有正则续跑门：模型自己判断做完没；长任务再挂 Stop 钩子（type:"prompt" = 另一个 LLM 看目标判
// 「该不该停」，不该停就带理由打回）。Pi 的 auto-continue 是正则替身，Mac 7 天 546 次 done/blocker 停里
// owner 手推 329 次（60%）。这里补上 Claude 式 LLM 裁判：规则判 stop 时，用当前模型（Spark DSV4.1）
// 按目标再判一次；判 continue 就带「下一步」续跑。硬边界：NEED_DECISION / 授权 / D4 / 停止锁 / disabled 不进裁判。
// 开关：PI_AUTO_CONTINUE_JUDGE=1/0，或状态文件 auto-continue-judge（judge_eval.py 夜跑回放过门自动写 on）；每条用户消息最多 PI_AUTO_CONTINUE_JUDGE_MAX 次（默认 2）。
export const JUDGE_REASONS = new Set(["done", "blocker", "done_long_run_settled", "same_reason_loop", "done_with_pending_todos"]);
export function judgeEligible(reason: string, text: string, authorizationAsk: boolean): boolean {
  if (!JUDGE_REASONS.has(reason) || authorizationAsk) return false;
  const t = String(text ?? "");
  if (/^\s*(?:[▸•\-*]\s*)?NEED_DECISION\b/m.test(t)) return false;
  // DONE 收尾行里请 owner 授权/发布/付费（「DONE: 待你授权发布」）同样是 D4，不进裁判
  const tail = t.trim().split(/\n/).slice(-2).join("\n");
  return !D4_GATE.test(lastProtocolLine(t)) && !(D4_GATE.test(tail) && /你|owner|批准|授权|确认|同意/.test(tail));
}
export const JUDGE_SYSTEM = "你是长任务执行的「停/续」裁判（同 Claude Code 的 Stop 钩子）。只输出一行 JSON。";
export function buildJudgePrompt(goal: string, last: string): string {
  return [
    "执行代理刚要结束本轮。根据 owner 的目标和代理最后一条消息判断：现在停下是否正确。",
    "判 stop 只限：1) 目标要求的事全部做完且已验证，没有代理自己能继续推进的剩余项；2) 剩余工作必须 owner 亲自做或批准（付费、删除、对外发布、凭证/登录、权限、实体设备操作、业务取舍）；3) 只能等外部事件且已登记后台等待。",
    "判 continue：还有代理自己能做的剩余项（下一步、待验证、未完成子项、只给计划没执行、把自己能做的事推给 owner、写了 DONE 但正文仍有未完成/仍在跑/待确认）。",
    '只输出一行 JSON：{"verdict":"stop|continue","next":"<continue 时：下一步具体做什么，≤40字>","why":"<≤30字>"}',
    "", "【owner 目标】", String(goal ?? "").slice(-800), "", "【代理最后一条消息】", String(last ?? "").slice(-1500),
  ].join("\n");
}
export function parseJudgeVerdict(text: string): { verdict: "stop" | "continue"; next: string; why: string } | null {
  const m = String(text ?? "").match(/\{[^{}]*"verdict"[^{}]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    if (o.verdict !== "stop" && o.verdict !== "continue") return null;
    return { verdict: o.verdict, next: String(o.next ?? "").slice(0, 120), why: String(o.why ?? "").slice(0, 80) };
  } catch { return null; }
}

/** 2026-12-20：环境变量 off 能否被覆盖文件解除（纯函数，便于测试）。owner 手动 /autocontinue 过则不覆盖。 */
export function envOverrideActive(mode: string, userToggled: boolean, enabled: boolean, content: string): boolean {
  return String(mode).toLowerCase() === "off" && !userToggled && !enabled && String(content ?? "").trim().toLowerCase() === "auto";
}

export function taskInputKind(text: string): "ignore" | "resume" | "supplement" | "replace" {
  const t = String(text ?? "").trim();
  if (!t || t.startsWith("[AUTO-CONTINUE")) return "ignore";
  if (isResumeOnly(t) || /^[a-z]$/i.test(t)) return "resume";
  if (isSupplement(t)) return "supplement";
  // 显式切换先判；“新任务：检查订单”很短，但不是对上一条的纠错。
  if (/^(?:新任务|换个任务|改为新任务|接下来(?:请)?|new\s+task)(?:\s*[:：]|$)/i.test(t)) return "replace";
  if (/^(?:不是|我说的是|纠正|更正|应该是|改成|只读|仅只读)|^(?:现在|目前|进度|状态).*[?？]$/.test(t)
    || detectPacingStop(t)) return "supplement";
  // 短输入中有“动作 + 对象”仍是完整指令（如“检查订单”“修改配置”）。
  // 2026-11-20 补漏（实测「完成所有 to do」被判 supplement → 实质新任务不解除陈旧锁，
  // 30/37 次 stop_latched 就是跨会话冻住）：祈使/推进类短句同样是完整指令，不得当补充。
  const completeAction = /^(?:请|帮我|麻烦)?\s*(?:检查|检索|查询|查一下|查看|审计|梳理|优化|修复|修改|改一下|修改一下|解释|分析|实现|编写|生成|运行|执行|测试|验证|删除|发布|部署|安装|切换|停止|停用|继续|完成|做完|跑完|收口|推进|接着做|继续做|把|全部|所有|check\s+|fix\s+|run\s+|explain\s+)\s*\S+/i;
  if (t.length <= 14 && !completeAction.test(t)) return "supplement";
  return "replace";
}

// ── 锁的落盘（跨进程/跨重启可见，也供 agent 侧只读审计）。
// 位置固定，owner/审计脚本可 cat 看当前状态；写失败一律 fail-open（不因落盘问题挡住工作）。
// 2026-11-01: env 隔离（R6/R11: 测试 e2e 曾写穿生产 latch 文件）。惰性求值——env 可能在模块加载后才被设置。
const stopLatchFile = () =>
  `${process.env.PI_AUTO_CONTINUE_STATE_DIR ?? `${process.env.HOME ?? ""}/.local/state/s8`}/agent-stop-latch.json`;

export function loadStopLatch(): StopLatch | null {
  try {
    const raw = readFileSync(stopLatchFile(), "utf8");
    const parsed = JSON.parse(raw) as StopLatch;
    if (!parsed || typeof parsed.active !== "boolean") return null;
    return latchExpired(parsed) ? null : parsed;
  } catch {
    return null;
  }
}

function saveStopLatch(latch: StopLatch | null): void {
  try {
    mkdirSync(dirname(stopLatchFile()), { recursive: true });
    writeFileSync(stopLatchFile(), JSON.stringify(latch ?? { active: false }, null, 2) + "\n");
  } catch {
    /* fail-open */
  }
}

function mergePacingStop(previous: boolean, text: string): boolean {
  if (detectPacingStop(text)) return true;
  // 补词/状态问句/g 不能悄悄解除已停；明确继续或完整新任务才开启新轮。
  if (isResumeOnly(text) || taskInputKind(text) === "replace") return false;
  return previous;
}

// ── 停止/禁令锁：跨轮粘住，显式放行才解除；24h 半开自动降级，避免误判永久锁死。
// 依据（外部调研，见 decision 2026-10-30-0018）：
//  - Veto Variable (arXiv 2609.00109): "保持否决权便宜可付、昂贵难绕" → 放行只需一句显式指令。
//  - Saltzer & Schroeder fail-safe defaults + psychological acceptability：默认拒绝、提示可操作。
//  - Circuit breaker half-open：锁超 TTL 降级为 warn 而非永久 block。
export type StopLatch = { active: boolean; scope: BanScope; reason: string; at: string };
export const STOP_LATCH_TTL_MS = 24 * 60 * 60 * 1000;

export function latchExpired(latch: StopLatch | null, now = Date.now()): boolean {
  if (!latch?.active) return true;
  const at = Date.parse(latch.at);
  if (!Number.isFinite(at)) return true;
  return now - at > STOP_LATCH_TTL_MS;
}

// ── 2026-11-20：browser 作用域锁的适用范围。锁窄化到浏览器/窗口类动作时，只有真的碰过这类
// 动作的一段才该被挡（现场：FXpeek 四方会审被 browser 锁冻住 40 分钟，owner 必须手动说「继续」）。
// 判据只认真正会开窗/驱动浏览器的动作：chrome/edge 可执行、headless-guard、浏览器类子代理、
// 以及工具名带 browser/chrome 的 MCP。
const BROWSER_CMD = /(?:Google Chrome\.app|Chromium\.app|Microsoft Edge|chrome-launcher|chromedriver|headless-guard\.sh|--remote-debugging-port|--headless)/i;
const BROWSER_AGENT = /(?:iphone-use|chrome|browser|web-?start|headless)/i;

export function touchesBrowser(toolName: string, args: Record<string, unknown> | undefined): boolean {
  const tool = String(toolName ?? "").toLowerCase();
  if (tool === "bash" || tool === "powershell") {
    return BROWSER_CMD.test(String((args as any)?.command ?? ""));
  }
  if (tool === "agent") {
    return BROWSER_AGENT.test(`${String((args as any)?.subagent_type ?? "")} ${String((args as any)?.prompt ?? "").slice(0, 200)}`);
  }
  if (tool === "ctx_execute" || tool === "ctx_batch_execute" || tool === "ctx_execute_file") {
    return BROWSER_CMD.test(JSON.stringify(args ?? {}).slice(0, 4000));
  }
  return /browser|chrome|playwright|puppeteer/.test(tool);
}

/** 纯状态迁移：显式放行 > 新禁令 > TTL 过期 > 保持。 */
export function nextStopLatch(
  prev: StopLatch | null,
  text: string,
  now = Date.now(),
): { latch: StopLatch | null; event: "release" | "set" | "expire" | "keep" | "none" } {
  const t = String(text ?? "");
  if (detectLatchRelease(t)) return { latch: null, event: prev?.active ? "release" : "none" };
  if (detectStopLatch(t)) {
    return { latch: { active: true, scope: banScopeOf(t), reason: t.slice(0, 120), at: new Date(now).toISOString() }, event: "set" };
  }
  if (prev?.active && latchExpired(prev, now)) return { latch: null, event: "expire" };
  return { latch: prev, event: "keep" };
}

/** 锁对某类动作是否生效：global 锁全挡；browser 锁只挡浏览器/窗口类动作。 */
export function latchBlocks(latch: StopLatch | null, actionClass: "browser" | "other"): boolean {
  if (!latch?.active || latchExpired(latch)) return false;
  return latch.scope === "global" || actionClass === "browser";
}

export function mergeTaskGoal(previous: string, text: string): string {
  const kind = taskInputKind(text);
  if (kind === "ignore" || kind === "resume") return previous;
  if (!previous || kind === "replace") return goalOf(text);
  const addition = goalOf(text);
  return previous.includes(addition) ? previous : `${previous}\n- 补充要求：${addition}`.slice(0, 1200);
}

export function toolSucceeded(event: any): boolean {
  if (event?.isError) return false;
  const seen = new Set<any>();
  const childKeys = ["details", "structuredContent", "nestedCalls", "results", "content", "blocks", "calls"];
  const walk = (value: any, depth: number): boolean => {
    if (!value || typeof value !== "object" || depth > 4 || seen.has(value)) return true;
    seen.add(value);
    if (Array.isArray(value)) return value.every((item) => walk(item, depth + 1));
    if (value.isError === true) return false;
    for (const key of ["exitCode", "exit_code"]) {
      if (typeof value[key] === "number" && value[key] !== 0) return false;
    }
    if (typeof value.text === "string"
      && /(?:Command exited with code|"exit_code"\s*:|\bexit code)\s*[1-9]\d*\b/i.test(value.text)) return false;
    return childKeys.every((key) => (value[key] === undefined ? true : walk(value[key], depth + 1)));
  };
  return walk(event?.result, 0);
}

/** 判定一次 shell 调用是否改了盘（改过就必须重新验收）。 */
export function isShellEdit(command: string): boolean {
  const text = String(command ?? "");
  if (!text.trim()) return false;
  // 只操作临时区的命令（日志、测试夹具）不算改动，避免每次跑测试都要求重新验收。
  const scrubbed = text.replace(/(?:^|\s)(?:-{1,2}[\w-]+=?)?(?:\/tmp\/|\$TMPDIR\/|\/var\/folders\/|\/dev\/null)\S*/g, " ");
  return SHELL_EDIT.some((pattern) => pattern.test(scrubbed));
}

/** 原任务锚点：把用户本轮指令压成一行（≤100 字），续跑时随 nudge 回灌，减少目标漂移。 */
function goalOf(text: string): string {
  // 复审：只保留前 100 字会丢掉后面的补充/边界条件（“包括 airM5”常出现在末段）。
  // 改为：≤400 字全文，超长则保留首 240 + 末 120，中间标注省略。
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= 400) return flat;
  return `${flat.slice(0, 240)}…[省略 ${flat.length - 360} 字]…${flat.slice(-120)}`;
}

/** 2026-11-12：Pi 1.4 在 session replacement / reload 之后会让旧 ctx 的每个 getter 都 throw
 *  （ctx.sessionManager / ctx.hasUI / ctx.ui 全走 ExtensionRunner.assertActive）。
 *  自动续跑正好在多轮之间读分支 + 弹通知，最容易撞上这种时序：读不到分支就当空分支
 *  （不续跑，宁可不续也不往死会话里写），通知失败静默。 */
function safeBranch(ctx: any): any[] {
	try {
		return ctx?.sessionManager?.getBranch?.() ?? [];
	} catch {
		return [];
	}
}

function uiOk(ctx: any): boolean {
	try {
		return ctx?.hasUI === true;
	} catch {
		return false;
	}
}

function setStatusCtx(ctx: any, text: string | undefined): void {
  try {
    if (typeof ctx?.ui?.setStatus === "function") ctx.ui.setStatus("auto-continue", text);
  } catch {
    /* stale ctx → 静默 */
  }
}

function notifyCtx(ctx: any, msg: string, level: "info" | "warning" | "error"): void {
	try {
		if (uiOk(ctx)) ctx.ui.notify(msg, level);
	} catch {
		/* stale ctx → 静默 */
	}
}

export default function autoContinue(pi: ExtensionAPI) {
  const mode = String(process.env.PI_AUTO_CONTINUE ?? "auto").toLowerCase();
  let enabled = mode !== "off";
  // 2026-12-20：环境变量 off 是进程启动时继承的（Mac 12-18 前 ~/.zshrc 设 off，已改回 auto，但 12-18 开的长会话
  // 到 12-20 仍按 off 停了 75 次、owner 手推 ~40 次）。运行中的进程读不到新环境 → 每次判定前看覆盖文件：
  // 内容为 auto 即视同 env 未关。只覆盖「环境变量关」，owner 在窗口里 /autocontinue off 的仍然尊重。
  let userToggled = false;
  const ENV_OVERRIDE = `${process.env.HOME ?? ""}/.pi/agent/state/auto-continue-env-override`;
  const envOffOverridden = (): boolean => {
    if (mode !== "off" || userToggled || enabled) return false;
    let content = "";
    try { content = readFileSync(ENV_OVERRIDE, "utf8"); } catch { return false; }
    return envOverrideActive(mode, userToggled, enabled, content);
  };
  let budget = envNumber("PI_AUTO_CONTINUE_MAX", DEFAULT_BUDGET, 1, 200);
  const checkpointMax = envNumber("PI_AUTO_CONTINUE_CHECKPOINT_MAX", DEFAULT_CHECKPOINT_MAX, 1, 200);
  const maxWallMs =
    envNumber("PI_AUTO_CONTINUE_MAX_MINUTES", DEFAULT_MAX_WALL_MINUTES, 1, 24 * 60) * 60 * 1000;

  let used = 0;
  let startedAt = 0;
  let longRunRequested = false;
  /** 2026-12-19：会话内长跑意图（跨用户轮粘住，session_start/显式停顿/新任务解除）。 */
  let longRunArmed = false;
  // 会话级停止/禁令锁（跨轮粘住）。从文件恢复，写入时落盘 + appendEntry 回执。
  let stopLatch: StopLatch | null = loadStopLatch();
  let userGoal = "";
  let pacingStop = false;
  let toolProgress = false;
  let segmentTools = 0;
  let lastFingerprint = "";
  let lastPending = -1;
  /** 上一波完成时的 todo 快照：用来在波次切换时留回执。 */
  let waveStartPending = -1;
  let noProgress = 0;
  /** 连续 wave_none（续跑但 todo 未完成数没降）次数；wave_done 或 todo 语义下降即清零。 */
  let waveNoneStreak = 0;
  let limitNotified = false;
  /** 2026-11-20: 本段是否真跑过浏览器/窗口类动作（browser 作用域锁只对它生效）。 */
  let browserTouched = false;
  /** 2026-11-19: 停止/禁令锁挡掉续跑时必须说出来。此前 stop_latched 只写 telemetry，界面上什么都没有——
   * 本次会话实测：锁从上一会话粘到 24h，6 次 decision_stop 全是 stop_latched，agent 与 owner 都不知道
   * 续跑已被关闭，于是表现为「只说不干」。每把锁只提示一次，避免刷屏。 */
  let latchNotified: string | null = null;
  let questionNudged = false;
  let errorNudged = false;
  let lastAnchoredGoal: string | undefined; // 2026-11-01：原任务锚点只在首次/每第 8 次/目标变化时附上
  let lastContinueReason = "";
  let sameContinueReasonRun = 0;
  let staleNudged = false;
  let authAskNudged = false;   // 2026-11-21：D4/输入交接先续一次，第二次才停
  let blockerNudged = false;   // 2026-11-21：BLOCKED 先续一次，第二次才停
  let waitRegisterNudged = false;   // 2026-12-19：等待型 BLOCKED 先纠正去登记 bg_watch
  let doneRunningNudged = false;    // 2026-12-20：DONE 但进程仍在跑 → 先纠正去登记 bg_watch
  let researchAsked = false;        // 2026-12-20：本轮 owner 要外部搜索/调研
  let judgeCallsThisPrompt = 0;     // 2026-12-20：停/续裁判本条用户消息已调用次数
  let judgeNext = "";
  // 开关：env PI_AUTO_CONTINUE_JUDGE=1/0 优先；未设则读 ~/.pi/agent/state/auto-continue-judge（内容 on 即开）。
  // 该文件由 judge_eval.py 夜跑回放评估过门后自动写入（不过门写 off），每次判定前重读。
  const JUDGE_FILE = `${process.env.HOME ?? ""}/.pi/agent/state/auto-continue-judge`;
  const judgeOn = (): boolean => {
    const env = process.env.PI_AUTO_CONTINUE_JUDGE;
    if (env === "1" || env === "0") return env === "1";
    try { return readFileSync(JUDGE_FILE, "utf8").trim().toLowerCase() === "on"; } catch { return false; }
  };
  const JUDGE_MAX = envNumber("PI_AUTO_CONTINUE_JUDGE_MAX", 2, 0, 10);
  let researchUsed = false;
  let researchNudged = false;
  // 2026-11-28：有界放宽「过早收工」三类（依据见 SUBAGENT_WORK_MAX_CONTINUES 注释）。
  let blockerNudges = 0;
  let blockerStandingNudges = 0;
  /** 本会话报过的 BLOCKED 行（跨 owner 提示保留，最多 12 条）。 */
  const blockerHistory: string[] = [];
  /** 2026-12-19：长跑轮 DONE 已续跑次数（上限 DONE_LONG_RUN_MAX_CONTINUES）。 */
  let doneLongRunContinues = 0;
  let errorNudges = 0;
  let subagentWorkContinues = 0;
  let doneContradictionNudged = false;
  let doneResidualNudged = false;
  let bgParallelNudged = false;
  let rateLimitWaits = 0;
  let completionVerifyNudged = false;
  let completionVerifyState: { ok: boolean; command: string; output: string } | null = null;
  // 2026-12-22：时间盒 / 门分诊 / 收口落盘
  let runUntilMs = 0;
  let runUntilWrapupNudged = false;
  let currentSid = "";
  let gateTriageNudged = false;
  // owner 原话里有时长/截止 → 上时间盒（并上膛长跑）；停顿/禁令 → 解除；其它消息不动（中途补充指令不清掉时间盒）。
  function applyRunUntil(text: string, stopping: boolean): void {
    if (stopping) {
      if (runUntilMs) { runUntilMs = 0; runUntilWrapupNudged = false; saveRunUntil(currentSid, 0); receipt({ event: "run_until_cleared" }); }
      return;
    }
    const ru = parseRunUntil(text);
    // 2026-12-24：上一时间盒已到点且 owner 又发来新消息（含「继续」）→ 清掉过期盒子，按新消息正常授权；
    // 否则到点后的手动「继续」会被立刻判成 run_until_deadline。
    if (runUntilMs && runUntilMs <= Date.now() && !(ru && ru > Date.now())) {
      runUntilMs = 0;
      runUntilWrapupNudged = false;
      saveRunUntil(currentSid, 0);
      receipt({ event: "run_until_expired_cleared", source: "applyRunUntil" });
    }
    if (!ru || ru <= Date.now()) return;
    runUntilMs = ru;
    runUntilWrapupNudged = false;
    longRunArmed = true;
    longRunRequested = !stopLatch?.active;
    saveRunUntil(currentSid, ru);
    receipt({ event: "run_until_set", until: new Date(ru).toISOString() });
  }
  let closeoutNudged = false;
  let closeoutWritten = false;
  let requestTools = 0;
  let todoStartedNudged = false;
  let todoProgressNudged = false;
  let todoTailNudged = false;
  let doneWithPendingNudged = false;
  /** 最近一次判定的 todo 陈旧度及语义基线。 */
  let lastStale = { stale: false, toolsSinceUpdate: 0 };
  let lastTodoFingerprint = "";
  /** 未回收的子代理 id：父任务 DONE 前必须逐个核验（用户 2026-10-28）。
   * 属于任务级状态，不随单个用户轮 reset（子代理跨轮存活）。 */
  const pendingSubagents = new Set<string>();
  /** 2026-11-29：pending 子代理第一次被看到的时间。完成通知不走 get_subagent_result，
   *  旧逻辑只在 get_subagent_result 返回 Status: done 时清账 → 一个已结束的 agent 能让父会话
   *  持续 `subagent_pending_work` 续跑数小时（实测 11-28 14:14 → 11-29 04:21，14h）。 */
  const pendingSince = new Map<string, number>();
  let pendingSubagentNudged = false;
  let dirty = false;
  let verified = false;
  let verifyNudged = false;
  let todoRefreshNudged = false;
  let todoUnknownNudged = false;
  let editVersion = 0;
  const verifyCalls = new Map<string, number>();
  /** 2026-12-19 MVP-1（证据型 DONE）：验收调用 id → 命令；最近一次同代次验收的真实结果。 */
  const verifyCommands = new Map<string, string>();
  let lastVerify: { ok: boolean; command: string; at: number; editVersion: number } | null = null;
  const recordVerify = (id: string, ok: boolean, version: number | undefined) => {
    const command = verifyCommands.get(id) ?? "";
    verifyCommands.delete(id);
    if (version !== editVersion) return;
    lastVerify = { ok, command, at: Date.now(), editVersion };
    if (ok) verified = true;
    else verified = false;   // 同代次最后一次验收失败 → 之前的通过作废
  };
  /** 2026-12-16：本任务改过的文件路径；验收命令必须提到其中至少一个（强验证器除外）。 */
  const changedPaths = new Set<string>();
  /** shell 改盘拿不到路径 → 退回旧行为，不因“无法关联文件”误杀验收。 */
  let shellEditedUnknown = false;
  // end 事件不保证带 args；并发/嵌套调用必须按 toolCallId 精确关联，不能借用最近一次参数。
  const toolCalls = new Map<string, { name: string; args: any }>();
  /** 当前干活的项目目录（工具 cwd/路径推导）；项目级 todo 陈旧判据用。 */
  let currentProject = "";
  /** 2026-11-06 回合内提醒状态：同指纹非 todo 工具计数 + 本轮已提醒过。 */
  let inTurnTodoDebt = 0;
  /** 2026-11-20：本段是否已经因「工具被中断/run aborted」补过一次续跑。 */
  let abortRecovered = false;
  /** 2026-11-20：本段 settle 边界是否已给出判定（用于 settled 兜底不重复）。 */
  let settleReceipted = false;
  /** 2026-12-06：本 run 最近一次 settle 判定（压缩后补判用）；agent_start 清零。 */
  let lastSettle: { action: string; reason: string; at: number } | null = null;
  /** 2026-12-19（owner「控制」）：托盘状态一屏可见——是否上膛、续跑次数、上次为什么停。 */
  const refreshStatus = (ctx: any) => {
    if (!enabled) return setStatusCtx(ctx, "auto-continue OFF");
    const armed = longRunRequested ? "长跑" : "自动";
    const last = lastSettle ? (lastSettle.action === "stop" ? ` · 停:${stopLabel(lastSettle.reason)}` : ` · 续跑中`) : "";
    setStatusCtx(ctx, `auto-continue ${armed} ${used}/${budget}${last}`);
  };
  /** 2026-11-12 空写硬拦：同指纹 todo 写在 NOOP 窗口内再次出现 → 静音回执，不再算刷新。 */
  let lastTodoWriteAt = 0;
  let noopTodoWrites = 0;
  let inTurnTodoNudged = false;
  /** 2026-11-29 四方会审 P1：同一条用户消息内最多 3 次回合内提醒（首次 + 2 次重试）。 */
  let nudgesThisPrompt = 0;
  /** 2026-11-22 建板提醒：本任务无板期间的成功非 todo 工具数 + 是否已提醒。 */
  let noBoardTools = 0;
  let noBoardNudged = false;
  /** 2026-12-15 显式 todo 刷新请求：当轮首个工具回合即提醒（不等 20 次），每请求一次。 */
  let todoRefreshRequested = false;
  let todoRequestNudged = false;
  const trackSubagentResult = (event: any, call?: { name: string; args: any }) => {
    const name = String(event?.toolName ?? call?.name ?? "");
    if (name === "Agent") {
      const ids = extractSubagentIds(event);
      for (const id of ids) {
        pendingSubagents.add(id);
        if (!pendingSince.has(id)) pendingSince.set(id, Date.now());
      }
      if (ids.length) pendingSubagentNudged = false;
    } else if (name === "get_subagent_result" && toolSucceeded(event)) {
      const text = collectResultText(event);
      const requested = String(call?.args?.agent_id ?? event?.args?.agent_id ?? "");
      // 工具允许 handle；头部 Agent: 给真实 id。missing/partial 绝不清账。
      const returned = text.match(/^Agent:\s*([\w-]{8,})\s*$/m)?.[1];
      if (requested && subagentCollected(text)) {
        const id = pendingSubagents.has(requested) ? requested : returned;
        if (id && (!returned || returned === id) && pendingSubagents.delete(id)) {
          pendingSince.delete(id);
          pendingSubagentNudged = false;
        }
      }
    }
  };

  const resetTurn = () => {
    used = 0;
    startedAt = 0;
    longRunRequested = false;
    userGoal = "";
    pacingStop = false;
    toolProgress = false;
    segmentTools = 0;
    lastFingerprint = "";
    lastPending = -1;
    noProgress = 0;
    waveNoneStreak = 0;
    limitNotified = false;
    browserTouched = false;
    questionNudged = false;
    errorNudged = false;
    errorNudges = 0;
    rateLimitWaits = 0;
    completionVerifyNudged = false;
    completionVerifyState = null;
    blockerNudges = 0;
    blockerStandingNudges = 0;
    waitRegisterNudged = false;
    doneRunningNudged = false;
    researchNudged = false;
    doneLongRunContinues = 0;
    subagentWorkContinues = 0;
    doneContradictionNudged = false;
    doneResidualNudged = false;
    bgParallelNudged = false;
    gateTriageNudged = false;
    closeoutNudged = false;
    doneWithPendingNudged = false;
    lastContinueReason = "";
    sameContinueReasonRun = 0;
    dirty = false;
    verified = false;
    verifyNudged = false;
    todoRefreshNudged = false;
    todoUnknownNudged = false;
    verifyCalls.clear(); verifyCommands.clear(); lastVerify = null;
    staleNudged = false;
    todoStartedNudged = false;
    todoProgressNudged = false;
    todoTailNudged = false;
    lastStale = { stale: false, toolsSinceUpdate: 0 };
    lastTodoFingerprint = "";
    waveStartPending = -1;
    inTurnTodoDebt = 0;
    lastTodoWriteAt = 0;
    inTurnTodoNudged = false;
    todoRefreshRequested = false;
    todoRequestNudged = false;
    abortRecovered = false;
    settleReceipted = false;
    // currentProject 不在这里清：同一会话跨用户轮通常还在同一个项目里干活。
  };

  const applyStopLatch = (text: string, source: string) => {
    const { latch, event } = nextStopLatch(stopLatch, text);
    if (event === "keep" || event === "none") return;
    stopLatch = latch;
    saveStopLatch(latch);
    if (event !== "release") {
      // 上锁后立刻让本轮失去长跑资格，避免同一轮继续推进。
      longRunRequested = false;
      longRunArmed = false;
      pacingStop = true;
    }
    pi.appendEntry("auto_continue", { at: new Date().toISOString(), event: `stop_latch_${event}`, source, scope: latch?.scope ?? null, reason: latch?.reason ?? null });
  };

  const receipt = (data: Record<string, unknown>) => {
    try {
      pi.appendEntry("auto_continue", { at: new Date().toISOString(), ...data });
    } catch {
      // telemetry 失败不影响主流程
    }
  };

  // 2026-11-29：后台子代理的完成走「完成通知」，不经过 get_subagent_result；
  // 只靠工具结果清账会让一个已结束的 agent 一直 pending（实测 14h）。
  // 监听 pi-subagents 的终态事件，把 id 从 pending 集合里摘掉。
  for (const evt of ["subagents:completed", "subagents:failed"]) {
    try {
      pi.events.on(evt, (event: any) => {
        const id = String(event?.id ?? "");
        if (!id) return;
        if (pendingSubagents.delete(id)) {
          pendingSince.delete(id);
          pendingSubagentNudged = false;
          receipt({ event: "subagent_settled", id, status: event?.status ?? evt });
        }
      });
    } catch {
      /* 旧版 pi 没有 events；保持原有行为 */
    }
  }

  pi.on("session_start", async (_event: any, ctx: any) => {
    blockerHistory.length = 0;
    currentSid = sessionIdOf(ctx);
    { const r = currentSid ? loadRunUntil(currentSid) : 0; runUntilWrapupNudged = false; if (r) { runUntilMs = r; longRunArmed = true; longRunRequested = !stopLatch?.active; } }
    // 2026-12-16（A）：按 sessionId 持久化轮转计数（重启/恢复不归零）。
    {
      const sid = sessionIdOf(ctx);
      if (sid) {
        const m = loadRotation();
        const now = Date.now();
        const rec = m[sid] ?? { compactions: 0, first_seen: now, last_seen: now };
        if (!rec.first_seen) rec.first_seen = now;
        rec.last_seen = now;
        m[sid] = rec;
        saveRotation(m);
      }
    }
    resetTurn();
    longRunArmed = false;
    nudgesThisPrompt = 0;
    judgeCallsThisPrompt = 0;
    noBoardTools = 0;
    noBoardNudged = false;
    pendingSubagents.clear();
    pendingSubagentNudged = false;
    toolCalls.clear();
    currentProject = "";
    // 从当前分支回放：既要恢复目标，也要恢复“已改未验收/已验收”状态，
    // 否则重启后可以不经重跑验收就 DONE（复审 P1）。
    const branch = safeBranch(ctx);
    for (const entry of branch) {
      const message = entry?.message;
      if (!message) continue;
      if (message.role === "user" && !message.synthetic) {
        const text = textOf(message);
        const kind = taskInputKind(text);
        if (kind === "ignore") continue;
        userGoal = mergeTaskGoal(userGoal, text);
        pacingStop = mergePacingStop(pacingStop, text);
        todoRefreshRequested = detectTodoRefreshRequest(text);
        if (kind === "replace" || kind === "supplement") todoRequestNudged = false;
        if (kind === "replace") { requestTools = 0; closeoutWritten = false; dirty = false; verified = false; verifyCalls.clear(); verifyCommands.clear(); lastVerify = null; changedPaths.clear(); shellEditedUnknown = false; }
        if (kind === "supplement") verified = false;
        continue;
      }
      if (message.role === "toolResult") {
        const callId = String(message.toolCallId ?? "");
        trackSubagentResult({ toolName: message.toolName, result: message, isError: message.isError }, toolCalls.get(callId));
        toolCalls.delete(callId);
        // 回放 todo：恢复真实未完成数与“上一波完成时”的基线，否则重启后波次回执与陈旧判定都会失真。
        if (message.toolName === "todo" && Array.isArray(message?.details?.tasks)) {
          const pending = message.details.tasks.filter(
            (task: any) => task?.status === "pending" || task?.status === "in_progress",
          ).length;
          if (lastPending >= 0 && pending < lastPending) waveStartPending = pending;
          lastPending = pending;
        }
        continue;
      }
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block?.type !== "toolCall") continue;
        const name = String(block.name ?? "").toLowerCase();
        const args = block.arguments ?? {};
        toolCalls.set(String(block.id ?? ""), { name: String(block.name ?? ""), args });
        if (EDIT_TOOLS.has(name)) {
          editVersion += 1;
          dirty = true;
          verified = false;
          const p = String(args?.path ?? args?.file_path ?? args?.filePath ?? "");
          if (p) changedPaths.add(p);
        } else if (name === "bash" && isShellEdit(String(args?.command ?? ""))) {
          editVersion += 1;
          dirty = true;
          verified = false;
          shellEditedUnknown = true;
        } else if (
          dirty &&
          VERIFY_COMMAND.test(name === "bash" ? String(args?.command ?? "") : JSON.stringify(args)) &&
          isVerificationRelevant(
            name === "bash" ? String(args?.command ?? "") : JSON.stringify(args),
            changedPaths,
            shellEditedUnknown,
          )
        ) {
          verifyCalls.set(String(block.id ?? ""), editVersion);
          verifyCommands.set(String(block.id ?? ""), name === "bash" ? String(args?.command ?? "") : JSON.stringify(args).slice(0, 300));
        }
      }
    }
    // 回放 toolResult：只有和当前代次匹配的成功验收才算已验证。
    for (const entry of branch) {
      const message = entry?.message;
      if (message?.role !== "toolResult") continue;
      const id = String(message.toolCallId ?? "");
      if (!verifyCalls.has(id)) continue;
      const version = verifyCalls.get(id);
      verifyCalls.delete(id);
      recordVerify(id, toolSucceeded({ result: message, isError: message.isError }), version);
    }
    refreshStatus(ctx);
  });

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    if (event?.messageType === "user") {
      const prompt = String(event?.prompt ?? "");
      const kind = taskInputKind(prompt);
      if (kind === "ignore" || event?.synthetic) return;
      const priorGoal = userGoal;
      const priorPacingStop = pacingStop;
      const priorDirty = dirty;
      const priorVerified = verified;
      const priorScope = stopLatch?.scope ?? null;
      const resume = kind !== "replace";
      resetTurn();
      // 每条用户消息（含"继续"）重开提醒预算；board 提醒仍按任务算。
      nudgesThisPrompt = 0;
    judgeCallsThisPrompt = 0;
      if (kind === "replace" || kind === "supplement") {
        noBoardTools = 0;
        noBoardNudged = false;
        todoRequestNudged = false;
      }
      todoRefreshRequested = detectTodoRefreshRequest(prompt);
      if (resume) { dirty = priorDirty; verified = kind === "supplement" ? false : priorVerified; }
      applyStopLatch(prompt, "before_agent_start");
      // 2026-11-20（现场：browser 作用域的锁把 FXpeek 四方会审整段冻住，owner 必须手动说「继续」）：
      // 锁只对「裸续跑/状态提问」保持；用户发来实质新任务（replace）说明禁令已经过去了，
      // 自动解除，不必让人记住口令。显式禁令仍会在 applyStopLatch 里重新上锁。
      if (stopLatch?.active === true && kind === "replace" && !detectStandingBan(prompt) && !LATCH_RELEASE.test(prompt)) {
        stopLatch = null;
        saveStopLatch(null);
        pi.appendEntry("auto_continue", { at: new Date().toISOString(), event: "stop_latch_implicit_release", source: "before_agent_start", scope: priorScope, reason: prompt.slice(0, 80) });
      }
      // 2026-12-19：长跑意图跨轮粘住。显式长跑要求 → 上膛；长跑中的授权/续接短语 → 继承；
      // 显式停顿/禁令 → 解除；其它新指令 → 解除（普通轮 DONE 仍收口）。
      {
        const explicit = detectLongRunRequest(prompt);
        const implicit = !explicit && kind !== "resume" && detectImplicitLongRun(prompt);
        const requested = explicit || implicit;
        const stopping = detectPacingStop(prompt) || detectStandingBan(prompt) || stopLatch?.active === true;
        const grant = isLongRunGrant(prompt);
        const inherited = !requested && !stopping && longRunArmed && grant;
        if (stopping) longRunArmed = false;
        else if (requested) longRunArmed = true;
        else if (!grant) longRunArmed = false;
        longRunRequested = longRunArmed && !stopLatch?.active;
        applyRunUntil(prompt, stopping);
        if (requested && longRunRequested)
          receipt({ event: "long_run_detected", source: explicit ? "explicit" : "implicit" });
        else if (inherited && longRunRequested) receipt({ event: "long_run_inherited", source: "before_agent_start" });
      }
      // research_skipped：新任务按本条消息重判；补充/续跑沿用（「继续」不抹掉上一条的搜索要求）。
      {
        const ask = detectResearchAsk(prompt);
        if (kind === "replace") { researchAsked = ask; researchUsed = false; }
        else if (ask) { researchAsked = true; researchUsed = false; }
      }
      userGoal = mergeTaskGoal(priorGoal, prompt);
      // 2026-12-18: 停止锁不再注入 pacingStop。旧写法 || stopLatch?.active === true 让
      // browser 窄作用域锁把 pacingStop 置真，decideContinuation 里 pacing_stop 先于
      // stop_latched 判定 → 窄作用域保护被绕开（7d 实测 366 次 pacing_stop 全是
      // stop_latch_scope=browser 且 browser_touched=false）。锁只走 stopLatched 分支。
      pacingStop = mergePacingStop(priorPacingStop, prompt);
      refreshStatus(ctx);
    }
  });

  // 用户中途插话（steering）同样重开预算；本轮意图以最后一条真实用户消息为准。
  pi.on("message_end", async (event: any) => {
    const message = event?.message;
    if (message?.role !== "user" || message?.synthetic) return;
    const text = textOf(message);
    if (!text) return;
    // 防止把自动续跑注入的 custom_message 当作用户新指令而重置预算/纠正标记。
    const kind = taskInputKind(text);
    if (kind === "ignore") return;
    used = 0;
    startedAt = 0;
    applyStopLatch(text, "message_end");
    {
      const explicit = detectLongRunRequest(text);
      const implicit = !explicit && kind !== "resume" && detectImplicitLongRun(text);
      const requested = explicit || implicit;
      const stopping = detectPacingStop(text) || detectStandingBan(text) || stopLatch?.active === true;
      const grant = isLongRunGrant(text);
      const inherited = !requested && !stopping && longRunArmed && grant;
      if (stopping) longRunArmed = false;
      else if (requested) longRunArmed = true;
      else if (!grant) longRunArmed = false;
      longRunRequested = longRunArmed && !stopLatch?.active;
      applyRunUntil(text, stopping);
      if (requested && longRunRequested)
        receipt({ event: "long_run_detected", source: explicit ? "explicit" : "implicit" });
      else if (inherited && longRunRequested) receipt({ event: "long_run_inherited", source: "message_end" });
    }
    userGoal = mergeTaskGoal(userGoal, text);
    pacingStop = mergePacingStop(pacingStop, text);
    todoRefreshRequested = detectTodoRefreshRequest(text);
    if (kind === "replace" || kind === "supplement") todoRequestNudged = false;
    noProgress = 0;
    waveNoneStreak = 0;
    limitNotified = false;
    questionNudged = false;
    errorNudged = false;
    errorNudges = 0;
    rateLimitWaits = 0;
    completionVerifyNudged = false;
    completionVerifyState = null;
    blockerNudges = 0;
    blockerStandingNudges = 0;
    waitRegisterNudged = false;
    doneRunningNudged = false;
    researchNudged = false;
    doneLongRunContinues = 0;
    subagentWorkContinues = 0;
    doneContradictionNudged = false;
    doneResidualNudged = false;
    bgParallelNudged = false;
    gateTriageNudged = false;
    closeoutNudged = false;
    doneWithPendingNudged = false;
    lastContinueReason = "";
    sameContinueReasonRun = 0;
    if (kind === "replace") { requestTools = 0; closeoutWritten = false; dirty = false; verified = false; changedPaths.clear(); shellEditedUnknown = false; }
    if (kind === "supplement") verified = false;
    verifyNudged = false;
    segmentTools = 0;
    verifyCalls.clear(); verifyCommands.clear(); lastVerify = null;
  });

  pi.on("tool_execution_start", async (event: any) => {
    const name = String(event?.toolName ?? "").toLowerCase();
    const args = event?.args ?? {};
    if (event?.toolCallId) toolCalls.set(String(event.toolCallId), { name: String(event.toolName), args });
    requestTools += 1;
    if (!closeoutWritten && isCloseoutCall(String(event?.toolName ?? ""), args)) closeoutWritten = true;
    if (researchAsked && !researchUsed && isResearchCall(String(event?.toolName ?? ""), args)) researchUsed = true;
    // browser 锁只在真碰过浏览器动作时挡（见 touchesBrowser 注释）。
    if (touchesBrowser(String(event?.toolName ?? ""), args)) browserTouched = true;
    // 项目归属：按工具自己的工作目录/路径推；推不出就沿用最近一次（同一会话通常在同一项目里干活）。
    const where = projectOf(event);
    if (where) currentProject = where;
    if (EDIT_TOOLS.has(name)) {
      editVersion += 1;
      dirty = true;
      verified = false;
      const p = String(args?.path ?? args?.file_path ?? args?.filePath ?? "");
      if (p) changedPaths.add(p);
    } else if (name === "bash") {
      const command = String(args?.command ?? "");
      // 先记改动代次再挂验收：`sed -i … && npm test` 这种同一条命令内先改后测是合法的。
      if (isShellEdit(command)) {
        editVersion += 1;
        dirty = true;
        verified = false;
        shellEditedUnknown = true;
      }
      if (
        dirty &&
        VERIFY_COMMAND.test(command) &&
        isVerificationRelevant(command, changedPaths, shellEditedUnknown)
      ) {
        verifyCalls.set(String(event?.toolCallId ?? ""), editVersion);
        verifyCommands.set(String(event?.toolCallId ?? ""), command);
      }
    } else if (name === "ctx_execute" || name === "ctx_batch_execute" || name === "ctx_execute_file") {
      if (isShellEdit(String(args?.code ?? ""))) {
        editVersion += 1;
        dirty = true;
        verified = false;
        shellEditedUnknown = true;
      }
      const cmd = JSON.stringify(args ?? {});
      if (dirty && VERIFY_COMMAND.test(cmd) && isVerificationRelevant(cmd, changedPaths, shellEditedUnknown)) {
        verifyCalls.set(String(event?.toolCallId ?? ""), editVersion);
        verifyCommands.set(String(event?.toolCallId ?? ""), cmd.slice(0, 300));
      }
    }
  });

  pi.on("tool_execution_end", async (event: any) => {
    // 失败调用不能给长跑无限续命；成功工具仍是进展代理，不等于任务验收。
    if (event?.toolName) {
      // list/get/同值 update 不能仅凭成功调用给长跑续命；todo 进展在 settle 按语义比较。
      if (event.toolName !== "todo" && toolSucceeded(event)) { toolProgress = true; segmentTools += 1; }
    }
    // 2026-11-07：todo 快照就地同步 lastPending。此前 lastPending 只在 settle / 回合内 todo 写后更新，
    // 长回合里从未写过 todo 的会话 lastPending 一直停在 -1 → turn_end 的 in-turn 提醒永不触发
    // （实测 2026-11-04T23-49-30 会话 963 行后 pending=1、同指纹 113 次工具，全程无 settle 也无提醒）。
    if (event?.toolName === "todo" && toolSucceeded(event) && !event?.details?.error) {
      const tasks = event?.details?.tasks;
      if (Array.isArray(tasks) && tasks.length > 0) {
        lastPending = tasks.filter((t: any) => t?.status === "pending" || t?.status === "in_progress").length;
      }
    }
    const id = String(event?.toolCallId ?? "");
    trackSubagentResult(event, toolCalls.get(id));
    toolCalls.delete(id);
    if (id && verifyCalls.has(id)) {
      const version = verifyCalls.get(id);
      verifyCalls.delete(id);
      recordVerify(id, toolSucceeded(event), version);
    }
  });

  // 2026-11-06 回合内 todo 提醒（补结构性盲区）：turn_end 每个 assistant turn 都触发，
  // 含带 toolCall 的回合 —— settle 只看纯文本收尾，长回合里门原本全程失明。
  // 这里只做轻量计数提醒（不经过 decideContinuation，不占续跑预算）：
  // pending>0 且同指纹非 todo 工具积满 TODO_TAIL_TOOLS → 注入一条短提醒并 continue 一个请求；
  // todo 语义刷新（任意成功快照）即归零重置，每轮最多提醒一次，避免变成心跳打卡。
  pi.on("turn_end", async (event: any) => {
    if (!enabled) return;
    const message = event?.message;
    // turn_end 对 user/toolResult turn 也会触发吗？只处理 assistant turn。
    if (message?.role !== "assistant") return;
    if (message?.stopReason === "aborted") return;
    const toolResults: any[] = Array.isArray(event?.toolResults) ? event.toolResults : [];
    for (const result of toolResults) {
      if (result?.toolName === "todo") {
        // 语义刷新（指纹变化）归零；同值写/读不算，让债务继续积累。
        const tasks = result?.details?.tasks;
        if (Array.isArray(tasks) && toolSucceeded({ result, isError: result.isError }) && !result?.details?.error) {
          const fp = todoFingerprint(tasks);
          if (fp === lastTodoFingerprint) {
            // 同指纹再写 = 空写（为了凑数/为了续跑）：不计刷新、不归零债务，只留回执供审计。
            const now = Date.now();
            if (lastTodoWriteAt > 0 && now - lastTodoWriteAt <= TODO_NOOP_WINDOW_MS) {
              noopTodoWrites += 1;
              receipt({
                event: "continuation",
                reason: "todo_noop_write",
                turn_index: event?.turnIndex,
                noop_since_last_ms: now - lastTodoWriteAt,
                todo_noop_total: noopTodoWrites,
              });
            }
            lastTodoWriteAt = now;
          } else {
            inTurnTodoDebt = 0;
            inTurnTodoNudged = false;
            lastTodoFingerprint = fp;
            lastTodoWriteAt = Date.now();
            lastPending = tasks.filter((t: any) => t?.status === "pending" || t?.status === "in_progress").length;
          }
        }
        continue;
      }
      if (lastPending > 0 && toolSucceeded({ result, isError: result.isError })) inTurnTodoDebt += 1;
      if (lastPending < 0 && toolSucceeded({ result, isError: result.isError })) noBoardTools += 1;
    }
    const latchActive = stopLatch?.active === true && !latchExpired(stopLatch);
    const todoResultOk = toolResults.some(
      (result: any) =>
        result?.toolName === "todo" &&
        toolSucceeded({ result, isError: result.isError }) &&
        !result?.details?.error &&
        Array.isArray(result?.details?.tasks) &&
        result.details.tasks.length > 0,
    );
    // 2026-12-15 owner 显式要求刷新 todo（实测「要刷新 to do」等到 15 次工具才建板）：
    // 当轮首个有工具结果的回合立即提醒一次；若该回合已成功调用 todo 则视为满足，不补提醒。
    if (todoRefreshRequested && !todoRequestNudged && toolResults.length > 0 && !latchActive && !pacingStop) {
      todoRequestNudged = true;
      if (todoResultOk) {
        receipt({
          event: "continuation",
          reason: "todo_refresh_requested_satisfied",
          turn_index: event?.turnIndex,
          pending_todos: lastPending,
        });
      } else {
        if (lastPending < 0) noBoardNudged = true;
        receipt({
          event: "continuation",
          reason: "todo_refresh_requested_nudge",
          turn_index: event?.turnIndex,
          pending_todos: lastPending,
          no_board_tools: noBoardTools,
          todo_project: currentProject,
        });
        return {
          entries: [{
            type: "custom_message" as const,
            customType: "auto-continue",
            content: `[todo 刷新提醒] 用户本轮明确要求刷新 todo：现在先调用 todo 工具——没有板就建板（≤8 条，当前项 in_progress），已有板就按真实进度更新（做完的 completed、半成的改 description、无变化不重写）；把未完成项对齐后再继续执行，不要为此停下或回复。`,
            display: true,
          }],
          continue: true,
        };
      }
    }
    // 2026-11-22 建板软提醒：只在本回合仍在调工具时插入（纯文本收尾回合不为建板多拉一轮）。
    if (
      lastPending < 0 && !noBoardNudged && noBoardTools >= TODO_NO_BOARD_TOOLS && toolResults.length > 0 &&
      !latchActive && !pacingStop
    ) {
      noBoardNudged = true;
      receipt({
        event: "continuation",
        reason: "todo_no_board_nudge",
        turn_index: event?.turnIndex,
        no_board_tools: noBoardTools,
        todo_project: currentProject,
      });
      return {
        entries: [{
          type: "custom_message" as const,
          customType: "auto-continue",
          content: `[todo 建板提醒] 本任务已 ${noBoardTools} 次工具仍未建 todo 板。还剩 ≥3 个可验收单元的多步任务：现在建板（≤8 条，当前项 in_progress），之后按里程碑刷新；单步/只读查询或即将收尾：忽略本提醒，直接继续，不要为此停下或回复。`,
          display: TODO_NUDGE_DISPLAY,   // 2026-12-19 MVP-3：只给模型看，不刷 owner 的 CLI（对齐 Claude system-reminder）
        }],
        continue: true,
      };
    }
    if (lastPending <= 0 || inTurnTodoDebt < TODO_TAIL_TOOLS || inTurnTodoNudged) return;
    // 2026-11-06 口径对齐 no_progress：单条 in_progress 正在推进时不算停滞，提醒是噪音；
    // 未完成 ≥2 或同指纹工具数 ≥ TODO_NO_PROGRESS_TOOLS 才提醒（与 todo_no_progress 同源）。
    if (lastPending < 2 && inTurnTodoDebt < TODO_IN_TURN_SINGLE_TOOLS) return;
    // 有未回收子代理 / 停止锁时不管：子代理等待本身不产生 todo 写，不该在这类轮里逼刷。
    if (stopLatch?.active === true && !latchExpired(stopLatch)) return;
    if (pacingStop) return;
    // 2026-11-29 四方会审（claude/gemini）：同一任务只给首次 + 一次重试，之后不再注入。
    // 实测 7 天 360 条注入，提醒后局部 todo 刷新率接近 0；继续发只是烧 token。
    if (nudgesThisPrompt >= 3) {
      inTurnTodoNudged = true;
      receipt({
        event: "continuation",
        reason: "todo_in_turn_nudge_suppressed",
        injected: false,
        pending_todos: lastPending,
        todo_in_turn_debt: inTurnTodoDebt,
        todo_project: currentProject,
      });
      return;
    }
    nudgesThisPrompt += 1;
    inTurnTodoNudged = true;
    receipt({
      event: "continuation",
      reason: "todo_in_turn_nudge",
      turn_index: event?.turnIndex,
      pending_todos: lastPending,
      todo_in_turn_debt: inTurnTodoDebt,
      todo_project: currentProject,
    });
    return {
      entries: [{
        type: "custom_message" as const,
        customType: "auto-continue",
        content: `[todo 回合内提醒] 本回合已连续 ${inTurnTodoDebt} 次非 todo 工具未动 todo（未完成 ${lastPending} 条）。\n- 只在真有里程碑变化时刷（做完的 completed、半成的改 description），没有变化就别刷——同值重写会算空写；有变化就同轮继续发下一条工具调用。`,
        display: TODO_NUDGE_DISPLAY,   // 2026-12-19 MVP-3：只给模型看，不刷 owner 的 CLI（对齐 Claude system-reminder）
      }],
      continue: true,
    };
  });

  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    // 2026-11-20：settle 门一旦给出判定，agent_settled 的 aborted 兜底就不再接手（避免双续跑）。
    settleReceipted = true;
    const messages: any[] = event?.context?.contextMessages ?? [];
    const assistant = lastAssistant(messages);
    if (!assistant || hasToolCall(assistant)) return;
    // 注意：event.context.canContinue 由「已提出的 entries」算出，此刻最后一条是 assistant
    // 必然为 false；canContinue 由 Pi 在提交我们追加的 custom_message 之后再校验。

    const text = textOf(assistant);
    // 2026-12-24：新发布等待热加载时，续跑门主动让路（不再续跑），让本轮真正进入 idle，
    // hot-reload 命令才能 reload；标记补 resume=true，重载后自动接回任务。
    // 否则长任务每轮都被续跑占住，hot-reload 的 waitForIdle 永远等不到，旧代码一直跑。
    {
      const rsid = sessionIdOf(ctx);
      if (rsid && hotReloadPendingMark(rsid)) {
        const armed = markHotReloadResume(rsid);
        receipt({ event: "hot_reload_yield", reason: "hot_reload_pending", sid: rsid, armed, used });
        return;
      }
    }
    if (PSEUDO_TOOLCALL.test(text)) {
      lastSettle = { action: "stop", reason: "pseudo_toolcall_guard", at: Date.now() };
      receipt({
        event: "decision_stop",
        reason: "pseudo_toolcall_guard",
        outcome: String(event?.outcome ?? "completed"),
        used,
      });
      return;
    }
    const fingerprint = createHash("sha1").update(text).digest("hex").slice(0, 12);
    // 分支是完整回放源；contextMessages 可能被压缩而遗漏 todo/工具。测试/旧 API 无分支时回退上下文。
    const branchMessages = safeBranch(ctx).map((entry: any) => entry?.message).filter(Boolean);
    const todoState = todoStaleness(branchMessages.length ? branchMessages : messages, currentProject);
    const pendingTodos = todoState.pending;
    const semanticUpdate = !!todoState.fingerprint && todoState.fingerprint !== lastTodoFingerprint;
    if (semanticUpdate) {
      staleNudged = false;
      // 任何语义刷新都清三连门的纠正标记，否则下一次真陈旧就白送一次纠正。
      todoStartedNudged = false;
      todoProgressNudged = false;
      todoTailNudged = false;
    }
    lastTodoFingerprint = todoState.fingerprint;
    lastStale = { stale: todoState.stale, toolsSinceUpdate: todoState.toolsSinceUpdate };
    const progressed = !todoState.stale && (toolProgress || semanticUpdate);
    // 未完成数下降才算真实波次推进；只改描述/新增条目不算，所以“干着不刷新”门不被空刷绕过。
    if (todoState.pendingDecreased) todoProgressNudged = false;
    const todoNoProgress =
      pendingTodos > 0 &&
      !todoState.stale &&
      (todoState.toolsSameFingerprint ?? 0) >= TODO_NO_PROGRESS_TOOLS &&
      !todoState.pendingDecreased;
    const todoTailUnrefreshed = pendingTodos > 0 && todoState.toolsSinceUpdate >= TODO_TAIL_TOOLS;
    // 「刷新过但没降」与「压根没刷」分开：尾部门只对后者生效（见 decideContinuation 注释）。
    const todoProgressed =
      Boolean(todoState.pendingDecreased) ||
      (todoState.toolsSinceUpdate ?? 0) < TODO_TAIL_TOOLS;

    // 完成通知丢失/记录被驱逐时，别让一个僵尸 id 把父会话钉在 subagent_pending_work。
    const expiredPending = prunePendingSubagents(pendingSubagents, pendingSince, Date.now());
    if (expiredPending.length) receipt({ event: "pending_subagent_expired", ids: expiredPending });

    let bgRunning = 0;
    try { bgRunning = runningForSession(sessionIdOf(ctx)).length; } catch { bgRunning = 0; }
    if (envOffOverridden()) {
      enabled = true;
      receipt({ event: "env_off_overridden", source: ENV_OVERRIDE });
    }
    // 2026-12-24：可选外部完成校验（配置了命令且本轮以 DONE 收尾时实跑一次；只认 exit 0）。
    const cvCmd = DONE.test(closingMarkerText(text)) && String(event?.outcome ?? "completed") === "completed"
      ? completionVerifyCommand(sessionIdOf(ctx))
      : "";
    if (cvCmd) {
      const res = runCompletionVerify(cvCmd, String(ctx?.cwd ?? process.cwd()));
      completionVerifyState = { ok: res.ok, command: cvCmd, output: res.output };
      receipt({ event: "completion_verify", command: cvCmd, ok: res.ok, code: res.code, ms: res.ms, output: res.output.slice(0, 300) });
    } else {
      completionVerifyState = null;
    }
    const cv = completionVerifyState;
    const decision = decideContinuation({
      rateLimitWaits,
      completionVerifyConfigured: Boolean(cv),
      completionVerifyOk: Boolean(cv?.ok),
      completionVerifyNudged,
      completionVerifyCommand: cv?.command,
      completionVerifyOutput: cv?.output,
      runUntilWrapupNudged,
      authAskNudged,
      blockerNudged,
      bgRunning,
      waitRegisterNudged,
      doneRunningNudged,
      researchAsked,
      researchUsed,
      researchNudged,
      enabled,
      outcome: String(event?.outcome ?? "completed"),
      errorMessage: String(assistant?.errorMessage ?? ""),
      used,
      budget,
      elapsedMs: startedAt ? Date.now() - startedAt : 0,
      maxWallMs,
      lastText: text,
      pendingTodos,
      longRunRequested,
      ownerQuestion: detectOwnerQuestion(text),
      authorizationAsk: detectAuthorizationAsk(text),
      errorNudged,
      pacingStop,
      stopLatched: stopLatch?.active === true && !latchExpired(stopLatch),
      latchScope: stopLatch?.scope ?? "global",
      browserTouched,
      questionNudged,
      dirty,
      verified,
      verifyNudged,
      verifyFailed: Boolean(dirty && lastVerify && !lastVerify.ok && lastVerify.editVersion === editVersion),
      segmentTools,
      waveNoneStreak,
      staleTodo: todoState.stale,
      staleNudged,
      todoNeverStarted: Boolean(todoState.neverStarted),
      todoNoProgress,
      todoTailUnrefreshed,
      todoProgressed,
      todoToolsSameFingerprint: todoState.toolsSameFingerprint,
      todoToolsSinceUpdate: todoState.toolsSinceUpdate,
      todoRefreshNudged,
      todoUnknownNudged,
      todoStartedNudged,
      todoProgressNudged,
      todoTailNudged,
      doneWithPendingNudged,
      pendingSubagents: pendingSubagents.size,
      subagentNudged: pendingSubagentNudged,
      subagentWorkContinues,
      blockerNudges,
      blockerRepeat: (() => { const l = lastProtocolLine(text); return !!l && blockerSeen(blockerHistory, l); })(),
      blockerStandingNudges,
      doneLongRunContinues,
      errorNudges,
      doneContradictionNudged,
      doneResidualNudged,
      runUntilMs,
      nowMs: Date.now(),
      gateTriageNudged,
      closeoutNudged,
      closeoutWritten,
      requestTools,
      checkpointMax,
      noProgress,
      noProgressFuse: NO_PROGRESS_FUSE,
    });

    // 连续同理由续跑：≥3 次升级提示，≥5 次熔断（2026-11-01 实测最长 8 次同理由空转）。
    if (decision.action === "continue") {
      // 2026-12-24：有界长跑理由（用户明确要求做到 DONE/时间盒）不计入同理由熔断；
      // 之前只豁免 long_run/run_until/run_until_next，done_long_run 续 4 次后被 same_reason_loop 打断。
      if (isBoundedLongRunReason(decision.reason)) {
        lastContinueReason = "";
        sameContinueReasonRun = 0;
      } else {
        const streak = nextReasonStreak(lastContinueReason, decision.reason, sameContinueReasonRun);
        lastContinueReason = decision.reason;
        sameContinueReasonRun = streak.run;
        if (streak.cap) {
          decision.action = "stop";
          decision.reason = "same_reason_loop";
        }
      }
    } else {
      lastContinueReason = "";
      sameContinueReasonRun = 0;
    }

    // 2026-12-20 停/续裁判（Claude Code Stop 钩子 prompt 式）：规则要停时让当前模型按目标复核一次。
    if (decision.action === "stop" && enabled && judgeCallsThisPrompt < JUDGE_MAX && judgeOn()
        && judgeEligible(decision.reason, text, detectAuthorizationAsk(text)) && ctx?.modelRegistry && ctx?.model) {
      judgeCallsThisPrompt += 1;
      let verdict: ReturnType<typeof parseJudgeVerdict> = null;
      const t0 = Date.now();
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(new Error("judge timeout")), envNumber("PI_AUTO_CONTINUE_JUDGE_TIMEOUT_MS", 120000, 1000, 300000));
        const resp: any = await ctx.modelRegistry.complete(ctx.model,
          { systemPrompt: JUDGE_SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: buildJudgePrompt(userGoal, text) }], timestamp: Date.now() }] } as never,
          { maxTokens: 200, signal: ctrl.signal, cacheRetention: "none" } as never);
        clearTimeout(timer);
        const out = (resp?.content ?? []).map((b: any) => b?.text ?? "").join("");
        verdict = parseJudgeVerdict(out);
      } catch { verdict = null; }
      receipt({ event: "judge_verdict", rule_reason: decision.reason, verdict: verdict?.verdict ?? "error",
                next: verdict?.next ?? "", why: verdict?.why ?? "", ms: Date.now() - t0 });
      if (verdict?.verdict === "continue") {
        decision.action = "continue";
        decision.reason = "judge_continue";
        judgeNext = verdict.next || verdict.why;
      }
    }

    // 2026-12-16（A）：会话轮转。只在「本来要继续」时转（自然收口不另开新会话），
    // 且必须交接文件写成功才停（写不出 → 保持原续跑，宁可不转不可丢活）。
    let rotateHandoff = "";
    // GF-D-20261224-07 F8：上一轮是传输类中断（error/aborted 且 classifyAbort=transport）→ 本轮与 error_retry 同口径走
    // waitForLane 后跑一次 lane_recover，且不得走 rotate_session/decision_stop；classifyAbort=user（真按 Esc）不复活。
    const lastAssistantMsg = lastAssistant(branchMessages) ?? lastAssistant(messages);
    const lastStopKind = String(lastAssistantMsg?.stopReason ?? "");
    const lastErrText = String(lastAssistantMsg?.errorMessage ?? "");
    let laneRecover = false;
    let laneRecoverBase = "";
    if (decision.action === "stop" && decision.reason === `outcome:${String(event?.outcome ?? "completed")}`) {
      const outcome = String(event?.outcome ?? "completed");
      if ((lastStopKind === "error" || lastStopKind === "aborted") && (outcome === "error" || outcome === "aborted")) {
        const base = String(ctx?.model?.baseUrl ?? "");
        let laneHealthy = false;
        if (!TRANSPORT_ERROR.test(lastErrText) && /^(request )?aborted\.?$/i.test(lastErrText.trim())) {
          // GF-D-20261224-07 F8：裸 "Aborted" 需先探一次 health 才能区分用户 Esc 与车道挂了。
          try { laneHealthy = (await waitForLane(base, 0, 1))?.healthy === true; } catch { laneHealthy = false; }
        }
        if (classifyAbort(lastErrText, laneHealthy) === "transport") {
          laneRecover = true;
          laneRecoverBase = base;
          decision.action = "continue";
          decision.reason = "lane_recover";
        }
      }
    }
    // Claude 复核 12-24：12-22 实测 ERR Aborted 后走了 rotate_session/decision_stop——只要上一轮是传输类中断，
    // 不论本轮判成什么都不轮转（轮转=停下等人开新会话）。
    let lastTransport = laneRecover;
    if (!lastTransport && (lastStopKind === "error" || lastStopKind === "aborted")) {
      let healthy = true;
      if (!TRANSPORT_ERROR.test(lastErrText) && /^(request )?aborted\.?$/i.test(lastErrText.trim())) {
        try { healthy = (await waitForLane(String(ctx?.model?.baseUrl ?? ""), 0, 1))?.healthy === true; } catch { healthy = false; }
      }
      lastTransport = classifyAbort(lastErrText, healthy) === "transport";
    }
    if (decision.action === "continue" && !laneRecover && !lastTransport) {
      const sid = sessionIdOf(ctx);
      if (sid) {
        const rec = loadRotation()[sid];
        const first = Number(rec?.first_seen || Date.now());
        const ageMs = Math.max(0, Date.now() - first);
        const compactions = Number(rec?.compactions || 0);
        const runActive = runUntilMs > Date.now();
        // 2026-12-24：已落过交接文件就永不再轮转——会话轮转状态只保留最近 40 条，
        // 活跃老会话会被新会话挤出导致记录丢失、再次每步 stop(rotate_session)（实测 session-rotation 里 5 个活跃会话记录全丢）。
        const alreadyHandedOff = Boolean(rec?.rotated_at) || hasHandoffForSession(sid);
        // 2026-12-24：无 UI（pi -p / bg 唤醒）开不了新会话，判 rotate_session 只会停在那等 owner
        // （Mac 12-23 旧会话被 bg 唤醒后又停 4 次）。无头时不轮转，接着在本会话跑；轮转留给有窗口的那一轮。
        if (uiOk(ctx) && shouldRotateSession({ compactions, ageMs, dirty, verified, pendingSubagents: pendingSubagents.size, alreadyRotated: alreadyHandedOff, longRun: runActive || longRunRequested, pendingTodos })) {
          const md = renderHandoff({
            sessionId: sid,
            goal: userGoal,
            decisionReason: decision.reason,
            pendingTodos,
            pendingItems: lastPendingTodoItems(branchMessages),
            lastText: text,
            dirty,
            verified,
            editVersion,
            verifyCalls: verifyCalls.size,
            compactions,
            ageMs,
          });
          const wrote = writeHandoffAtomic(handoffDir(), sid, md);
          if (wrote) {
            rotateHandoff = wrote;
            decision.action = "stop";
            decision.reason = "rotate_session";
            // 2026-12-24：一次性轮转——落盘 rotated_at，旧会话后续「继续」不再重复停/覆盖交接。
            try {
              const rm = loadRotation();
              const prev = rm[sid] ?? { compactions, first_seen: first, last_seen: Date.now() };
              rm[sid] = { ...prev, last_seen: Date.now(), rotated_at: Date.now(), rotated_handoff: wrote };
              saveRotation(rm);
            } catch { /* 写状态失败不阻断交接 */ }
          }
        }
      }
    }

    { const bl = lastProtocolLine(text); if (bl) { blockerHistory.push(bl); if (blockerHistory.length > 12) blockerHistory.shift(); } }
    lastSettle = { action: decision.action, reason: decision.reason, at: Date.now() };
    refreshStatus(ctx);
    // 每一次判定都留回执（含停）：否则"为什么停"无法事后审计（2026-10-27 二审缺口）。
    receipt({
      event: decision.action === "continue" ? "continuation" : "decision_stop",
      reason: decision.reason,
      outcome: String(event?.outcome ?? "completed"),
      used: decision.action === "continue" ? used + 1 : used,
      pending_todos: pendingTodos,
      segment_tools: segmentTools,
      long_run: longRunRequested,
      done_long_run_continues: doneLongRunContinues,
      todo_stale: todoState.stale,
      pending_subagents: [...pendingSubagents],
      todo_fingerprint: todoState.fingerprint,
      todo_tools_since_update: todoState.toolsSinceUpdate,
      todo_project_tools: todoState.projectTools ?? 0,
      todo_project: currentProject,
      todo_stale_tools: STALE_TODO_TOOLS,
      todo_never_started: Boolean(todoState.neverStarted),
      todo_tools_same_fingerprint: todoState.toolsSameFingerprint ?? 0,
      todo_pending_decreased: Boolean(todoState.pendingDecreased),
      todo_no_progress: todoNoProgress,
      todo_tail_unrefreshed: todoTailUnrefreshed,
      wave_start_pending: waveStartPending,
      stop_latch_scope: stopLatch?.active ? stopLatch.scope ?? "global" : null,
      browser_touched: browserTouched,
      handoff: rotateHandoff || undefined,
    });
    segmentTools = 0;

    if (decision.action === "stop") {
      // GF-D-20261224-07 F8：lane_recover 轮不得走 decision_stop/rotate_session。
      if (decision.reason === "stop_latched") {
        // 锁在起作用就说清楚：谁、什么时候、原话、怎么解除。不给出口的静默关闭=假死。
        const at = String(stopLatch?.at ?? "?");
        if (latchNotified !== at) {
          latchNotified = at;
          notifyCtx(
            ctx,
            `自动续跑被停止锁挡住（${at} 起，作用域 ${stopLatch?.scope ?? "global"}）：` +
              `${String(stopLatch?.reason ?? "").slice(0, 80)} —— 要恢复请明确说「继续」或运行 /autocontinue on；` +
              `browser 作用域的锁只挡浏览器/窗口动作，不影响其它工作。`,
            "warning",
          );
        }
      }
      if (decision.reason === "authorization_ask" && ctx?.hasUI) {
        notifyCtx(ctx, "助手在等你授权/提供输入：已停止续跑（不自动越过 D4 门）", "warning");
      }
      if (decision.reason === "no_progress" || decision.reason === "budget" || decision.reason === "wall_clock") {
        if (!limitNotified) {
          limitNotified = true;
          if (uiOk(ctx)) {
            const label =
              decision.reason === "budget"
                ? `已达续跑预算 ${used}/${budget}`
                : decision.reason === "wall_clock"
                  ? "已达续跑墙钟上限"
                  : `连续 ${NO_PROGRESS_FUSE} 次无实质进展`;
            notifyCtx(ctx, `自动续跑停止：${label}`, "warning");
          }
        }
      }
      if (decision.reason === "same_reason_loop" && ctx?.hasUI) {
        notifyCtx(ctx, `自动续跑停止：同一理由连续 ${sameContinueReasonRun} 次，已要求换路或写 BLOCKED`, "warning");
      }
      if (decision.reason === "done_unverified" && ctx?.hasUI) {
        notifyCtx(ctx, "DONE 但改过文件未通过验收，按未验证收口", "warning");
      }
      if (decision.reason === "rotate_session" && uiOk(ctx)) {
        // 2026-12-22：12-21 Mac 47 次 rotate_session 停——旧做法要 owner 手开新会话读交接，owner 实际在旧会话打「继续」，
        // 旧会话已过阈值 → 每次续跑判定又转成停，长任务从此一步一停。改为自己开新会话并带交接续跑（命令里才有 newSession）。
        let auto = false;
        if (process.env.PI_AUTO_ROTATE !== "0") {
          try {
            pi.sendUserMessage(`/pi-rotate ${rotateHandoff}`, { expandPromptTemplates: true } as any);
            auto = true;
            receipt({ event: "auto_rotate_request", handoff: rotateHandoff });
          } catch { auto = false; }
        }
        notifyCtx(ctx, auto ? `会话自动轮转：交接 ${rotateHandoff}，新会话接着跑` : `会话已轮转：交接写入 ${rotateHandoff}；请开新会话读该文件继续（本会话停止自动续跑）`, "info");
      }
      if ((decision.reason === "subagent_pending" || decision.reason === "done_with_pending_subagent") && ctx?.hasUI) {
        notifyCtx(ctx, `子代理未回收：${[...pendingSubagents].join(", ")}`, "warning");
      }
      return;
    }

    // 续跑前更新进度基线。
    const repeated = fingerprint === lastFingerprint;
    noProgress = progressed ? 0 : noProgress + 1;
    // 波次回执（用户 2026-10-28「先刷 todo 再完成再下一波」）：
    // 只有 todo 未完成数下降时，才把这次续跑标成一次真实波次推进。
    // 2026-11-06 口径修正：wave_none 只在 pending>=0 已知且 >0 时才记——
    // pending=-1（上下文里没有 todo 快照，46%）和 pending=0（已清零，18%）
    // 不是「续跑没推动 todo」，把它们记成 wave_none 会污染熔断与审计口径。
    const wave = lastPending >= 0 && pendingTodos >= 0 && pendingTodos < lastPending;
    if (wave) waveStartPending = pendingTodos;
    const waveKnown = pendingTodos > 0;
    // wave_none 熔断：todo 有 pending 却没降 = 空转；todo 已清零不算空转（任务真的收口了）。
    // 2026-11-05：todo 语义已刷新（或未完成数曾下降）时不计入 streak——按指令刷了还判空转，
    // 等于让「先刷再干」硬门和熔断互相打架（实测 8 次 tail 门刷完后紧接 wave_none）。
    const todoMoved =
      decision.reason === "todo_refresh_first" ||
      decision.reason === "todo_tail_unrefreshed" ||
      decision.reason === "stale_todo" ||
      decision.reason === "todo_no_progress" ||
      decision.reason === "todo_force_refresh" ||
      Boolean(todoState.pendingDecreased) ||
      semanticUpdate;
    waveNoneStreak = waveKnown && !wave && !todoMoved ? waveNoneStreak + 1 : 0;
    receipt({
      event: wave ? "wave_done" : waveKnown ? "wave_none" : "wave_unknown",
      reason: decision.reason,
      from: lastPending,
      to: pendingTodos,
      streak: waveNoneStreak,
    });
    toolProgress = false;
    lastFingerprint = fingerprint;
    lastPending = pendingTodos;
    used += 1;
    if (!startedAt) startedAt = Date.now();
    if (decision.reason === "owner_question") questionNudged = true;
    if (decision.reason === "authorization_ask_nudge") authAskNudged = true;
    if (decision.reason === "blocker_nudge") blockerNudged = true;
    if (decision.reason === "wait_register") waitRegisterNudged = true;
    if (decision.reason === "done_still_running") doneRunningNudged = true;
    if (decision.reason === "research_skipped") researchNudged = true;
    if (decision.reason.startsWith("blocker_nudge")) blockerNudges += 1;
    if (decision.reason === "blocker_standing") blockerStandingNudges += 1;
    if (decision.reason === "error_retry") errorNudged = true;
    if (decision.reason.startsWith("error_retry")) errorNudges += 1;
    // GF-D-20261224-07 F8：lane_recover 同样计入 error 恢复额度，防止无限重试。
    if (decision.reason === "lane_recover") { errorNudged = true; errorNudges += 1; }
    if (decision.reason === "error_rate_limit_wait") rateLimitWaits += 1;
    if (decision.reason === "completion_verify_failed") completionVerifyNudged = true;
    if (decision.reason === "run_until_wrapup") runUntilWrapupNudged = true;
    if (decision.reason === "subagent_pending_work") subagentWorkContinues += 1;
    if (decision.reason === "done_contradiction") doneContradictionNudged = true;
    if (decision.reason === "done_residual") doneResidualNudged = true;
    if (decision.reason === "bg_wait_parallel") bgParallelNudged = true;
    if (decision.reason.startsWith("gate_triage")) gateTriageNudged = true;
    if (decision.reason === "done_closeout") closeoutNudged = true;
    if (decision.reason === "verify_first") verifyNudged = true;
    if (decision.reason === "stale_todo") staleNudged = true;
    if (decision.reason === "todo_never_started") todoStartedNudged = true;
    if (decision.reason === "todo_no_progress") todoProgressNudged = true;
    if (decision.reason === "todo_tail_unrefreshed") todoTailNudged = true;
    if (decision.reason === "done_pending_todos") doneWithPendingNudged = true;
    if (decision.reason === "done_long_run") doneLongRunContinues += 1;
    if (decision.reason === "todo_refresh_first") todoRefreshNudged = true;
    if (decision.reason === "todo_unknown_long_run") todoUnknownNudged = true;
    if (decision.reason === "subagent_pending") pendingSubagentNudged = true;

    if (used === 1 && ctx?.hasUI) {
      const label =
        decision.reason === "owner_question"
          ? "已拦截一次问 owner 的技术选择，要求自行决策"
          : decision.reason === "verify_first"
            ? "已要求先验收再收口"
            : `长任务自动续跑已启用（上限 ${budget} 次，检查点上限 ${checkpointMax}，/autocontinue off 可关）`;
      notifyCtx(ctx, label, "info");
    }

    // 2026-11-01：传输类错误（Spark 重启/宕机：Connection error / terminated / 流中断）集中出现在
    // 车道重启的那几个小时（Mac 48h：179 次里 162 次落在 5 个重启小时）。GLM 重启要 2.5–4 分钟，
    // 运行时重试只扛约 64s，立刻续跑会再撞一次错误、把唯一一次恢复机会用掉。先等车道恢复再续跑。
    if (decision.reason === "lane_recover") {
      // GF-D-20261224-07 F8：传输类中断先等车道恢复再续跑一次；车道不回则停（lane_down）。
      const waited = await waitForLane(laneRecoverBase, LANE_WAIT_MAX_MS, LANE_WAIT_STEP_MS);
      receipt({ event: "lane_wait", reason: decision.reason, error: lastErrText.slice(0, 60), base: laneRecoverBase, ...waited });
      if (!waited.healthy) {
        ctx?.ui?.notify?.(`车道 ${laneRecoverBase} 等了 ${Math.round(waited.waitedMs / 1000)}s 仍未恢复，自动续跑停止（lane_down）`, "warning");
        return undefined;
      }
    }
    if (decision.reason === "error_retry") {
      const errText = String(assistant?.errorMessage ?? "");
      if (TRANSPORT_ERROR.test(errText)) {
        const base = String(ctx?.model?.baseUrl ?? "");
        const waited = await waitForLane(base, LANE_WAIT_MAX_MS, LANE_WAIT_STEP_MS);
        receipt({ event: "lane_wait", reason: decision.reason, error: errText.slice(0, 60), base, ...waited });
        if (!waited.healthy) {
          ctx?.ui?.notify?.(`车道 ${base} 等了 ${Math.round(waited.waitedMs / 1000)}s 仍未恢复，自动续跑停止（lane_down）`, "warning");
          return undefined;
        }
      }
    }

    if (decision.reason === "error_rate_limit_wait") {
      const errText = String(assistant?.errorMessage ?? "");
      const waitMs = rateLimitWaitMs(errText, rateLimitWaits);
      receipt({ event: "rate_limit_wait", reason: decision.reason, error: errText.slice(0, 160), wait_ms: waitMs, attempt: rateLimitWaits });
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    }

    const includeGoal = used === 1 || used % 8 === 0 || userGoal !== lastAnchoredGoal;
    if (includeGoal) lastAnchoredGoal = userGoal;
    return {
      entries: [
        ...(event?.entries ?? []),
        {
          type: "custom_message" as const,
          customType: "auto-continue",
          content: nudge(used, budget, decision.reason, {
            includeGoal,
            includeProtocol: includeGoal,
            goal: userGoal,
            pending: pendingTodos,
            repeated,
            staleTodo: todoState.stale,
            sameReasonRun: sameContinueReasonRun,
            verifyFailedCommand: lastVerify && !lastVerify.ok && lastVerify.editVersion === editVersion ? lastVerify.command : undefined,
            completionVerifyCommand: decision.reason === "completion_verify_failed" ? completionVerifyState?.command : undefined,
            completionVerifyOutput: decision.reason === "completion_verify_failed" ? completionVerifyState?.output : undefined,
            rateLimitError: decision.reason === "error_rate_limit_wait" ? String(assistant?.errorMessage ?? "").slice(0, 300) : undefined,
            judgeNext: decision.reason === "judge_continue" ? judgeNext : undefined,
            runUntilMs: runUntilMs || undefined,
          }),
          display: true,
        },
      ],
      continue: true,
    };
  });

  // 2026-11-20（实测第二大泄漏，4 天 85 次人工「继续」里 56 次紧邻 compaction）：
  // 压缩会把 mid-turn 的 toolCall/todo 快照从上下文里拿掉，之后 settle 门读到的 todo 变成 -1、
  // dirty/verified 也会失真 → 判定退化成 settled。压缩后从分支回放重建状态，并把 abort 兜底重新武装。
  pi.on("agent_start", async () => {
    lastSettle = null;
  });

  pi.on("session_compact", async (event: any, ctx: any) => {
    // 2026-12-16（A）：每次压缩给该 sessionId 计数 +1（持久化）。
    {
      const sid = (sessionIdOf(ctx) || String(event?.sessionId ?? ""));
      if (sid) {
        const m = loadRotation();
        const now = Date.now();
        const rec = m[sid] ?? { compactions: 0, first_seen: now, last_seen: now };
        rec.compactions = Number(rec.compactions || 0) + 1;
        rec.last_seen = now;
        m[sid] = rec;
        saveRotation(m);
      }
    }
    const compactAt = Date.now();
    const settleBefore = lastSettle ? { action: lastSettle.action, reason: lastSettle.reason } : null;
    const capMark = (globalThis as any).__piContextCapCompact as { at: number } | undefined;
    const byContextCap = !!capMark && compactAt - capMark.at < 15 * 60_000;
    if (byContextCap) (globalThis as any).__piContextCapCompact = undefined;
    abortRecovered = false;
    settleReceipted = false;
    // overflow 恢复会重试同一轮，此时不该再补一次续跑（Pi 自己会重发请求）。
    if (event?.willRetry === true) abortRecovered = true;
    const branchMessages = safeBranch(ctx).map((entry: any) => entry?.message).filter(Boolean);
    const todoState = todoStaleness(branchMessages, currentProject);
    if (todoState.pending >= 0) lastPending = todoState.pending;
    if (todoState.fingerprint) lastTodoFingerprint = todoState.fingerprint;
    lastStale = { stale: todoState.stale, toolsSinceUpdate: todoState.toolsSinceUpdate };
    receipt({
      event: "compaction_state_rebuild",
      reason: String(event?.reason ?? ""),
      will_retry: Boolean(event?.willRetry),
      pending_todos: lastPending,
      todo_stale: todoState.stale,
      segment_tools: segmentTools,
    });
    if (event?.willRetry === true) return;
    const compactReason = String(event?.reason ?? (byContextCap ? "manual" : ""));
    const segToolsAtCompact = segmentTools;
    // 压缩可能发生在 run 中途（threshold-before-next-response，Pi 会自己接着跑）或 run 结束后；
    // 轮询到空闲再判，最多 POST_COMPACT_WAIT_MS。
    void (async () => {
      const deadline = Date.now() + POST_COMPACT_WAIT_MS;
      let idle = false;
      let pendingMsgs = false;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, POST_COMPACT_STEP_MS));
        try {
          idle = Boolean(ctx?.isIdle?.());
          pendingMsgs = Boolean(ctx?.hasPendingMessages?.());
        } catch {
          return; // ctx 已失效（reload/换会话）
        }
        if (lastSettle && lastSettle.at > compactAt) break;
        if (idle && !pendingMsgs) break;
      }
      const msgs = safeBranch(ctx).map((entry: any) => entry?.message).filter(Boolean);
      const assistant = lastAssistant(msgs);
      const lastStop = String(assistant?.stopReason ?? "");
      const d = decidePostCompaction({
        enabled,
        mode: String(ctx?.mode ?? ""),
        willRetry: false,
        compactReason,
        byContextCap,
        stopLatched: stopLatch?.active === true && !latchExpired(stopLatch),
        pacingStop,
        used,
        budget,
        wallExceeded: !!startedAt && Date.now() - startedAt > maxWallMs,
        idle,
        hasPendingMessages: pendingMsgs,
        settledAfterCompaction: !!lastSettle && lastSettle.at > compactAt,
        settleBeforeCompaction: settleBefore,
        lastText: assistant ? textOf(assistant) : "",
        lastStop,
        lastHasTool: assistant ? hasToolCall(assistant) : false,
        pendingTodos: lastPending,
        longRun: longRunRequested,
        segmentTools: segToolsAtCompact,
      });
      receipt({ event: d.resume ? "continuation" : "post_compaction_skip", reason: d.reason, source: "session_compact",
        compact_reason: compactReason, by_context_cap: byContextCap, last_stop: lastStop, pending_todos: lastPending, used });
      if (!d.resume) return;
      // 车道错误后的压缩：先等车道恢复，再续（与 error_retry 同口径）。
      if (lastStop === "error" && TRANSPORT_ERROR.test(String(assistant?.errorMessage ?? ""))) {
        const base = String(ctx?.model?.baseUrl ?? "");
        const waited = await waitForLane(base, LANE_WAIT_MAX_MS, LANE_WAIT_STEP_MS);
        receipt({ event: "lane_wait", reason: "post_compaction_resume", base, ...waited });
        if (!waited.healthy) return;
      }
      used += 1;
      if (!startedAt) startedAt = Date.now();
      abortRecovered = true; // agent_settled 兜底别再补一次
      const includeGoal = used === 1 || used % 8 === 0 || userGoal !== lastAnchoredGoal;
      if (includeGoal) lastAnchoredGoal = userGoal;
      try {
        pi.sendMessage(
          {
            customType: "auto-continue",
            content: nudge(used, budget, "post_compaction_resume", {
              includeGoal,
              includeProtocol: includeGoal,
              goal: userGoal,
              pending: lastPending,
            }),
            display: true,
          },
          { deliverAs: "followUp", triggerTurn: true },
        );
      } catch {
        // 发送失败不影响主流程
      }
    })();
  });

  // 2026-11-20（实测根因，4 天 85 次人工「继续」里 47 次根本没走到续跑门）：
  // aborted run 按 Pi 规范从 agent_end 直接跳 agent_settled、不经过 agent_before_settle，
  // 而工具被中断（bash `Command aborted`/超时/输出过大）正是最常见的 abort 来源。
  // 这里做一次有界的兜底：settle 边界没给过判定、本轮不是用户主动打断、还有预算，
  // 就用 followUp 消息把 run 接回来。不扩权：仍受停止锁/pacing/D4/预算/墙钟约束。
  pi.on("agent_settled", async (event: any, ctx: any) => {
    if (!enabled) return;
    if (settleReceipted) return;
    // 用户按 Esc 主动打断（aborted）不是故障，不复活。
    if (event?.aborted === true) return;
    if (pacingStop || (stopLatch?.active === true && !latchExpired(stopLatch))) return;
    if (used >= budget) return;
    if (startedAt && Date.now() - startedAt > maxWallMs) return;
    if (abortRecovered) return;

    const branchMessages = safeBranch(ctx).map((entry: any) => entry?.message).filter(Boolean);
    const assistant = lastAssistant(branchMessages);
    if (!assistant) return;
    const text = textOf(assistant);
    // 有 toolCall 的 assistant 不会 settle 到这里；空文本 turn 才是典型 aborted 现场。
    if (hasToolCall(assistant)) return;
    if (text && (BLOCKER.test(closingMarkerText(text)) || DONE.test(closingMarkerText(text)))) {
      // 已有明确收尾语义：交给 settle 门判断（若 settle 没跑，就是它自己写了收尾）。
      return;
    }
    const pendingTodos = lastPending;
    // 用户没要求长跑、todo 也未知且这一段没真跑过工具：纯文本闲聊式收尾，不强行接回。
    if (!longRunRequested && pendingTodos < 0 && segmentTools === 0) return;

    abortRecovered = true;
    used += 1;
    if (!startedAt) startedAt = Date.now();
    receipt({
      event: "continuation",
      reason: "tool_abort_recover",
      source: "agent_settled",
      used,
      pending_todos: pendingTodos,
      segment_tools: segmentTools,
      long_run: longRunRequested,
      aborted: Boolean(event?.aborted),
      last_text_len: text.length,
    });
    segmentTools = 0;
    const includeGoal = used === 1 || used % 8 === 0 || userGoal !== lastAnchoredGoal;
    if (includeGoal) lastAnchoredGoal = userGoal;
    try {
      pi.sendMessage(
        {
          customType: "auto-continue",
          content: nudge(used, budget, "tool_abort_recover", {
            includeGoal,
            includeProtocol: includeGoal,
            goal: userGoal,
            pending: pendingTodos,
          }),
          display: true,
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
    } catch {
      // 发送失败不影响主流程；下一次 settle 仍会正常判定。
    }
  });

  pi.registerCommand("pi-rotate", {
    description: "Rotate to a fresh session carrying a handoff file and continue (used automatically by auto-continue)",
    handler: async (args: string, ctx: any) => {
      const path = String(args ?? "").trim();
      let md = "";
      try { md = readFileSync(path, "utf8"); } catch { notifyCtx(ctx, `轮转失败：读不到交接 ${path}`, "warning"); return; }
      let parent = "";
      try { parent = String(ctx?.sessionManager?.getSessionFile?.() ?? ""); } catch {}
      // 2026-12-24：通知 background-tasks 把旧会话未通知的后台任务搬到新会话（见 adoptTasks）。
      if (parent) (globalThis as any).__piRotateParent = parent;
      await ctx.waitForIdle();
      const prompt = rotateResumePrompt(md, path) + (runUntilMs > Date.now() ? `\n\nRUN_UNTIL: ${new Date(runUntilMs).toISOString()}（时间盒沿用，到点前不收工）` : "");
      await ctx.newSession({
        ...(parent ? { parentSession: parent } : {}),
        withSession: async (n: any) => {
          await n.sendUserMessage(prompt);
        },
      });
    },
  });

  pi.registerCommand("autocontinue", {
    description: "Long-run auto continuation: /autocontinue [on|off|status|max N|reset]",
    handler: async (args: string, ctx: any) => {
      const [head, tail] = String(args ?? "").trim().split(/\s+/, 2);
      const cmd = (head ?? "status").toLowerCase();
      if (cmd === "on") { enabled = true; userToggled = true; }
      else if (cmd === "off") { enabled = false; userToggled = true; }
      else if (cmd === "reset") resetTurn();
      else if (cmd === "max") {
        const next = Number(tail);
        if (Number.isFinite(next) && next >= 1) budget = Math.min(200, Math.floor(next));
      }
      const state = enabled
        ? longRunRequested
          ? "已启用（长跑已上膛：做到 DONE/熔断才停）"
          : "已启用（按 todo/下一步/检查点信号）"
        : "已关闭（PI_AUTO_CONTINUE=off 或 /autocontinue off）";
      const stopNote =
        lastSettle?.action === "stop"
          ? `；上次收口 ${lastSettle.reason} @ ${new Date(lastSettle.at).toLocaleTimeString("zh-CN", { hour12: false })}`
          : lastSettle?.action === "continue"
            ? `；上次续跑 ${lastSettle.reason}`
            : "";
      const latchNote =
        stopLatch?.active === true && !latchExpired(stopLatch)
          ? `；停止锁生效中（${stopLatch.at}，${stopLatch.scope ?? "global"}，原话「${String(stopLatch.reason ?? "").slice(0, 40)}」→ 说「继续」解除）`
          : "";
      const todoNote =
        lastPending < 0
          ? "todo 未知"
          : lastStale.stale
            ? `todo 陈旧（语义未更新期间 ${lastStale.toolsSinceUpdate} 次非 todo 工具，未完成 ${lastPending}）`
            : `todo 未完成 ${lastPending}`;
      ctx?.ui?.notify(
        `自动续跑：${state}；本轮 ${used}/${budget}（检查点上限 ${checkpointMax}）；最长 ${Math.round(maxWallMs / 60000)} 分钟；${todoNote}${stopNote}${latchNote}`,
        "info",
      );
      refreshStatus(ctx);
    },
  });
}
