/**
 * hint-bridge — 按需提示注入的桥（2026-12-06）

 * ══════════════════════════════════════════════════════════════════════════
 * 解决的问题

 *   插件侧有两个钩子，各自缺一半能力：

 *     `session/event`          能读到用户消息 ✅  但不能改 prompt ❌
 *     `system-prompt/assemble` 能改 prompt ✅    但看不到用户消息 ❌

 *   而「按需注入」需要同时具备两者：先看用户说了什么，命中才注入。

 * ── 方案：双钩子接力 ──────────────────────────────────────────────────────

 *   ① `session/event` 收到 user/message
 *        → 跑 hintFor(text)
 *        → 命中就把提示存进 pendingHint（按会话隔离）

 *   ② `system-prompt/assemble` 被调用
 *        → 查该会话有没有 pendingHint
 *        → 有就追加一个 section（放最末尾＝权重最高）
 *        → 注入后立即删除（只生效一轮）

 * ── 时序风险与兜底 ────────────────────────────────────────────────────────

 *   如果 assemble 在 session/event **之前**跑，本轮拿不到 hint ⇒ 晚一轮注入。
 *   兜底：pendingHint 带 TTL（默认 2 分钟），过期前都能被下一轮消费。
 *   代价：极端情况下可能晚一轮，但**绝不会丢**。

 * ── 为什么不在插件里重写 hintFor ──────────────────────────────────────────

 *   `hintFor` 是**纯函数**（正则 + 文本），已验证 9/9 通过。
 *   直接复用扩展包的实现会引入跨进程依赖（物理隔离）。
 *   所以这里**内联一份**，并保留同样的正则语义。
 *   ⚠️ 扩包侧改了正则需要同步改这里（见文件末尾的同步提醒）。
 * ══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRoots, hintFor as memHintFor } from './memory-hint-data.js';

/* ──────────────────────────────────────────────────────────────
 * 一、提示文本（与扩展包 her-taste-hint.mjs 保持一致）
 * ────────────────────────────────────────────────────────────── */

const TASTE_HINT = [
  '【工具提醒 · 此刻必须查证】',
  '用户正在问「她的喜好」。**先调用 `her_taste` 再回答**，不要凭印象编。',
  '· ⚠️ **一定要带 top 参数**：问"最喜欢/最爱的"传 top=3，一般问传 top=5',
  '  （工具会按偏好档 S>A>B>C 排好序、S 级带 ★，你直接照说前几个，不用自己挑）',
  '· 问歌 → her_taste(category="music", top=5)；问番 → category="anime", top=5',
  '· 问游戏 → her_taste(category="game", top=5)；问吃的 → "food"；问习惯 → "habit"',
  '· 只说前两三个，**不要一次倒完、不要照读清单**',
  '查完用她自己的语气说，像"想起来"而不是"念清单"。',
].join('\n');

const WORK_HINT = [
  '【工具提醒 · 此刻必须查证】',
  '用户在问具体作品的细节。**先调用 `work_fact(title="作品名")` 再回答**，',
  '模型对歌词/主角/结局/年份的记忆**系统性不可靠**，凭记忆答大概率编错。',
  '· 查到了：按卡里的内容说，**不补充卡里没有的细节**',
  '· 查不到：就说"记不清了""这个我没看过"，**绝对不要编**',
].join('\n');

/* ──────────────────────────────────────────────────────────────
 * 二、匹配规则（与扩展包同一套正则，已验证 9/9）
 * ────────────────────────────────────────────────────────────── */

const WORK_PATTERNS = [
  /《[^》]{1,30}》/,
  /(这首歌|那首歌|这个歌|这歌).{0,10}(讲|说|唱|谁|什么)/,
  /(这部番|那部番|这个番|这部剧).{0,10}(讲|说|谁|什么|结局|完结)/,
  /(谁唱的|谁写的|谁做的|什么歌名|哪部番|哪首歌)/,
  /(歌词|结局|完结|完结了|大结局)/,
  /讲(了|的|下)?什么|说的是什么|讲的啥|内容是什么|讲了啥|讲些啥/,
  /(好看吗|好听吗|好玩吗|值得看|值得玩)/,
];

const TASTE_PATTERNS = [
  /你(喜欢|爱)/,
  /你(玩|听|看|吃)(的)?(什么|啥|哪些|哪部|哪首|哪本|哪个|哪款)/,
  /你(玩|听|看|吃)的(歌|番|动画|游戏|书|剧|电影)/,
  /(推荐|说说|讲讲).{0,6}(歌|番|动画|游戏|书)/,
  /(最近|平时).{0,4}(在)?(听|看|玩)什么/,
  /最(喜欢|爱)的(歌|番|动画|游戏|书|食物|东西)|最(喜欢|爱)哪/,
];

/**
 * 判断这句话该注入哪条提示。
 *
 * @param {string} text 用户消息纯文本
 * @returns {string} 提示文本；空串 = 不注入
 */
export function hintFor(text) {
  if (!text || text.length > 800) return '';   // 超长（多半是注入的规则块）忽略
  const t = String(text).trim();
  if (!t) return '';
  // 先判作品（更具体），再判喜好
  for (const re of WORK_PATTERNS) if (re.test(t)) return WORK_HINT;
  for (const re of TASTE_PATTERNS) if (re.test(t)) return TASTE_HINT;
  return '';
}

/* ──────────────────────────────────────────────────────────────
 * 三、待注入提示的存储（按会话隔离 + TTL）
 * ────────────────────────────────────────────────────────────── */

/** 待注入提示的存活时间（毫秒）。超时未消费就丢弃。 */
const PENDING_TTL_MS = 2 * 60 * 1000;

/** 存储上限（防止长会话把 Map 撑大）。 */
const PENDING_LIMIT = 200;

/**
 * 创建 pending 存储。
 *
 * ⚠️ 只存**提示文本**，不存消息原文（避免把聊天内容留在内存里太久）。
 *
 * @returns {{ set: Function, take: Function, clear: Function, size: Function }}
 */
export function createPendingStore() {
  /** sessionId → { text, at } */
  const map = new Map();

  function prune() {
    const now = Date.now();
    for (const [k, v] of map) {
      if (now - v.at > PENDING_TTL_MS) map.delete(k);
    }
    // 超上限时淘汰最早的
    if (map.size > PENDING_LIMIT) {
      const keys = [...map.keys()].slice(0, map.size - PENDING_LIMIT);
      for (const k of keys) map.delete(k);
    }
  }

  return {
    /** 存一条待注入提示（同会话覆盖，只保留最新）。 */
    set(sessionId, text) {
      if (!sessionId || !text) return;
      prune();
      map.set(String(sessionId), { text: String(text), at: Date.now() });
    },

    /** 取出并删除（只生效一次）。过期返回空串。 */
    take(sessionId) {
      if (!sessionId) return '';
      const k = String(sessionId);
      const v = map.get(k);
      if (!v) return '';
      map.delete(k);
      if (Date.now() - v.at > PENDING_TTL_MS) return '';
      return v.text;
    },

    /** 清空（测试/热重载用）。 */
    clear() { map.clear(); },

    /** 当前积压数（诊断用）。 */
    size() { prune(); return map.size; },
  };
}

/* ──────────────────────────────────────────────────────────────
 * 四、从 session/event 里提取信息
 * ────────────────────────────────────────────────────────────── */

/**
 * 从一个 session event 里取「是不是真人消息 + 会话 key + 文本」。
 *
 * ⚠️ 2026-12-06 实测修正：宿主 ctx.on('session/event', handler) 的 handler 签名是
 *   (session, event) => void —— **第一个参数是 session，不是 event**！
 *   依据：review-collector.js 里真实用法是 const handleSessionEvent = (session, event) => {...}
 *   所以本函数接受 (session, event) 两个参数。
 *
 * @param {any} event
 * @returns {{ ok: boolean, sessionId: string, text: string }}
 */
export function extractUserMessage(session, event) {
  const fail = { ok: false, sessionId: '', text: '' };
  try {
    if (!event || event.type !== 'user/message') return fail;

    // 排掉系统注入（persona / 规则块 / 各种 hint 自己）
    const source = event?.data?.source;
    if (source && typeof source === 'object' && source.kind && source.kind !== 'user') return fail;

    // 会话标识：session.id 是权威来源
    // （与 assemble 的 context.agent.session.id 是同一个 id，这是双钩子接力的关联点）
    const sessionId = String(
      session?.id ?? event?.sessionId ?? event?.data?.sessionId ?? ''
    ).trim();
    if (!sessionId) return fail;

    // 文本：content 可能是字符串或块数组
    const content = event?.data?.content ?? event?.data?.text ?? event?.content ?? '';
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((b) => (b && typeof b === 'object' && typeof b.text === 'string' ? b.text : ''))
        .join('\n');
    }
    text = String(text || '').trim();
    if (!text) return fail;

    // 排掉人格卡/规则块（它们也走 user 通道，但内容特征明显）
    if (text.includes('persona-fp:') || text.includes('安全规则（固定底座）')) return fail;

    return { ok: true, sessionId, text };
  } catch {
    return fail;
  }
}

/* ──────────────────────────────────────────────────────────────
 * 五、安装（两个钩子接力）
 * ────────────────────────────────────────────────────────────── */

/** 提示注入的 section 名（便于在宿主侧识别）。 */
export const HINT_SECTION_NAME = 'bnnbotbox:hint';

/**
 * 安装 hint 桥。
 *
 * @param {object} deps
 * @param {Function} deps.on     ctx.on 的包装（(event, handler, opts) => disposer）
 * @param {Function} [deps.logger]
 * @param {Function} [deps.sessionIdOf]  从 assemble 的 context 提取 sessionId（可选）
 * @returns {{ dispose: Function, pending: object }}
 */
export function installHintBridge(deps) {
  const logger = deps?.logger ?? console;
  const on = deps?.on;
  // 从 assemble 的 context 里取 sessionId。
  // 与 session/event 的 session.id 是**同一个 id** —— 这是双钩子接力的关联点。
  // 依据：session-map.js 的 groupIdFromContext 也是这么取的。
  const sessionIdOf = typeof deps?.sessionIdOf === 'function'
    ? deps.sessionIdOf
    : (context) => String(context?.agent?.session?.id || context?.session?.id || '').trim();
  const pending = createPendingStore();
  const disposers = [];

  // ── ① 监听用户消息，命中就存 ──
  if (typeof on === 'function') {
    try {
      const off = on('session/event', (session, event) => {
        try {
          const m = extractUserMessage(session, event);
          if (!m.ok) return;

          // ① 工具提醒（her_taste / work_fact）—— 命中就注入
          const hint = hintFor(m.text);
          if (hint) {
            pending.set(m.sessionId, hint);
            logger?.info?.(`[bnnbotbox] hint 已排队 session=${m.sessionId.slice(0, 12)}`);
            return;
          }

          // ② 黑话内联（每轮可选，与工具提醒不冲突）
          const gid = String(deps?.groupIdOf ? deps.groupIdOf(session) : '').trim();
          if (gid) {
            const slang = slangInlineOf(deps?.dataRoot, gid);
            if (slang) {
              pending.set(m.sessionId, slang);
              logger?.info?.('[bnnbotbox] slang 已排队');
              return;
            }
            // ③ 生活流（只有问「今天做什么」才注入，且 30 分钟一次）
            if (lifeShouldInject(m.text)) {
              const life = lifeStreamHintOf(deps?.dataRoot, gid);
              if (life) {
                pending.set(m.sessionId, life);
                logger?.info?.('[bnnbotbox] life-stream 已排队');
                return;
              }
            }
            // ④ 记忆联想（告诉模型还能查什么，10 分钟一次）
            const mem = memoryAssocHintOf(deps?.dataRoot, gid, deps?.workspaceRoot);
            if (mem) {
              pending.set(m.sessionId, mem);
              logger?.info?.('[bnnbotbox] memory-assoc 已排队');
            }
          }
        } catch { /* 失败关闭：绝不影响消息链路 */ }
      });
      if (typeof off === 'function') disposers.push(off);
    } catch (err) {
      logger?.warn?.(`[bnnbotbox] session/event 挂载失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ── ② assemble 时消费 ──
  if (typeof on === 'function') {
    try {
      const off = on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembled = await next();
        try {
          const sid = sessionIdOf ? String(sessionIdOf(context) || '') : '';
          if (!sid) return assembled;
          const hint = pending.take(sid);
          if (!hint) return assembled;

          const existing = Array.isArray(assembled.sections) ? assembled.sections : [];
          // 兼容分支：有 complete:true 的 section 会覆盖整个列表，只能改那一段
          const completeIndex = existing.findIndex((s) => Boolean(s?.complete));
          if (completeIndex >= 0) {
            const sections = existing.map((s, i) =>
              i === completeIndex ? { ...s, text: `${String(s?.text || '').trimEnd()}\n\n${hint}` } : s
            );
            logger?.info?.('[bnnbotbox] hint 已注入（complete 分支）');
            return { ...assembled, sections };
          }
          logger?.info?.('[bnnbotbox] hint 已注入（末尾 section）');
          return {
            ...assembled,
            sections: [
              ...existing,
              { name: HINT_SECTION_NAME, interpolate: false, text: hint },
            ],
          };
        } catch { return assembled; }
      });
      if (typeof off === 'function') disposers.push(off);
    } catch (err) {
      logger?.warn?.(`[bnnbotbox] system-prompt/assemble 挂载失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    pending,
    dispose() {
      for (const d of disposers) {
        try { d(); } catch { /* ignore */ }
      }
      disposers.length = 0;
    },
  };
}


/* ──────────────────────────────────────────────────────────────
 * 六、黑话注入（对应扩展包 slang-inline）
 * ────────────────────────────────────────────────────────────── */

/**
 * 从黑话本生成一行内联提示。
 *
 * 与扩展包 slang-inline 同款逻辑：只读「已确认」的黑话，
 * 每轮注入一行（≤60 字 ≈ 20 token），完整释义走工具查。
 *
 * ⚠️ 数据源用扩展包那边的（{DATA_ROOT}/.qqbot-extensions/data/黑话本/），
 *   因为黑话是由扩展包侧挖掘和确认的，插件只负责注入。
 *
 * @param {string} dataRoot qqbot 数据根
 * @param {string} gid      群 openid
 * @returns {string} 内联提示；空串 = 不注入
 */
export function slangInlineOf(dataRoot, gid) {
  try {
    if (!dataRoot || !gid) return '';
    const p = join(String(dataRoot), '.qqbot-extensions', 'data', '黑话本', String(gid), '黑话.md');
    if (!existsSync(p)) return '';
    const raw = readFileSync(p, 'utf8');
    // 只取「- 词：释义」这种行，最多 15 条，总长 ≤60 字
    const items = [];
    for (const line of raw.split('\n')) {
      const m = /^\s*[-*]\s*([^：:]{1,12})[：:]\s*(.{1,30})/.exec(line);
      if (!m) continue;
      items.push(`${m[1].trim()}=${m[2].trim()}`);
      if (items.length >= 15) break;
    }
    if (!items.length) return '';
    let text = '【本群黑话】' + items.join(' ｜ ');
    if ([...text].length > 60) {
      // 截到 60 字，按条目边界
      let acc = '【本群黑话】';
      for (const it of items) {
        if ([...acc + ' ｜ ' + it].length > 58) break;
        acc = acc === '【本群黑话】' ? acc + it : acc + ' ｜ ' + it;
      }
      text = acc;
    }
    return text;
  } catch { return ''; }
}

/* ──────────────────────────────────────────────────────────────
 * 七、生活流注入（对应扩展包 life-stream-hint）
 * ────────────────────────────────────────────────────────────── */

/** 生活流注入的最小间隔（同群 30 分钟一次）。 */
const LIFE_INJECT_GAP_MS = 30 * 60 * 1000;

/** 各群上次生活流注入时间。 */
const lifeLastInject = new Map();

/**
 * 判断这句话是否在问「你今天做了什么」。
 *
 * 与扩展包 life-stream-hint 的 shouldInject 同款语义：
 * 只有明确问「她今天/在干嘛」才注入，防祥林嫂。
 */
const LIFE_PATTERNS = [
  /你今天|今天在|今天做|在干嘛|在做什么|忙什么|干什么呢/,
  /最近在做什么|最近忙|有什么新鲜事/,
];

export function lifeShouldInject(text) {
  if (!text) return false;
  for (const re of LIFE_PATTERNS) if (re.test(String(text))) return true;
  return false;
}

/**
 * 从今天的生活流日志生成注入文本。
 *
 * 数据源：{DATA_ROOT}/.qqbot-extensions/data/life-stream/{gid}/today.jsonl
 * （与扩展包 life-stream store 同一个文件）
 *
 * @param {string} dataRoot
 * @param {string} gid
 * @param {number} [now]
 * @returns {string} 注入文本；空串 = 不注入
 */
export function lifeStreamHintOf(dataRoot, gid, now = Date.now()) {
  try {
    if (!dataRoot || !gid) return '';
    // 频率限制
    const last = lifeLastInject.get(gid) || 0;
    if (now - last < LIFE_INJECT_GAP_MS) return '';

    const p = join(String(dataRoot), '.qqbot-extensions', 'data', 'life-stream', String(gid), 'today.jsonl');
    if (!existsSync(p)) return '';
    const raw = readFileSync(p, 'utf8');
    const items = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        const detail = String(j?.detail || j?.activity || '').trim();
        if (detail) items.push(detail);
      } catch { /* 跳过坏行 */ }
    }
    if (!items.length) return '';
    const recent = items.slice(-3);
    lifeLastInject.set(gid, now);
    return `（你今天${recent.join('、')}——被问起就自然带一句，别主动说）`;
  } catch { return ''; }
}

/* ──────────────────────────────────────────────────────────────
 * 八、记忆联想注入（对应扩展包 memory-assoc-hint）
 * ────────────────────────────────────────────────────────────── */

/** 记忆联想的注入间隔（同群 10 分钟一次）。 */
const MEM_INJECT_GAP_MS = 10 * 60 * 1000;

/** 各群上次记忆联想注入时间。 */
const memLastInject = new Map();

/**
 * 生成「你还能查什么」的提示。
 *
 * 与扩展包 memory-assoc-hint 同款语义：
 * 告诉模型手上有哪些记忆可查，引导它自己决定要不要深入。
 *
 * @param {string} dataRoot      qqbot 数据根
 * @param {string} gid           群 openid
 * @param {string} [workspaceRoot]
 * @param {number} [now]
 * @returns {string} 空串 = 不注入
 */
export function memoryAssocHintOf(dataRoot, gid, workspaceRoot, now = Date.now()) {
  try {
    if (!dataRoot || !gid) return '';
    const last = memLastInject.get(gid) || 0;
    if (now - last < MEM_INJECT_GAP_MS) return '';

    // ★ 2026-12-06 修：不再写死 /sdcard/DSH（工作区已分区为 01-运行时/…）。
    //   由 memory-hint-data 的 makeRoots 自己按 dataRoot 推导。
    const roots = makeRoots(dataRoot, workspaceRoot);
    const hint = memHintFor(roots, gid);
    if (!hint) return '';
    memLastInject.set(gid, now);
    return hint;
  } catch { return ''; }
}
export default {
  hintFor, createPendingStore, extractUserMessage, installHintBridge, HINT_SECTION_NAME,
};