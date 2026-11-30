/**
 * self-store — Bot/自我/ 目录读取（R9，2026-11-27）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 定位
 *
 *   她自己的「自我」目录（不是被设定，是长出来的）：
 *     {WORKSPACE}/Bot/自我/
 *       ├── 我是谁.md      自我认知
 *       ├── 我想要什么.md   目标
 *       ├── 我怎么想事.md   思考方式
 *       ├── 我的反思.md     反思记忆
 *       ├── 我的变化记录.md  成长史
 *       ├── 我的规则.md     她给自己定的规则
 *       ├── 我知道的.md     真实发生的事
 *       ├── 我猜想的.md     推测（明确标注）
 *       ├── .snapshot/      删除快照
 *       └── .archive/       归档
 *
 * ── 设计铁律 ───────────────────────────────────────────────────────────────
 *
 *   ① 本模块**只读**，绝不写（写入由 reflection-store / goal-store / 自治调度负责）
 *   ② 任何文件读失败 → 静默跳过，绝不抛到主链
 *   ③ 字数上限 2000 字/文件（防 token 爆炸）
 *   ④ 路径走 resolveQqbotDataRoot() 推导，不硬编码
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { resolveQqbotDataRoot } from '../../shared/paths.js';

/** 单文件字数上限。 */
export const SELF_FILE_CHAR_LIMIT = 2000;

/** 读入顺序（也是注入顺序，前面的更重要）。 */
export const SELF_FILE_ORDER = Object.freeze([
  '我是谁.md',
  '我想要什么.md',
  '我怎么想事.md',
  '我的规则.md',
  '我知道的.md',
  '我猜想的.md',
  // ★ 2026-11-28 新增（研究 P0/P1）：
  //   我的好奇  —— 自主动机的来源（不用人催就知道该干什么）
  //   我的技能  —— 从失败里提炼的可复用做法
  '我的好奇.md',
  '我的技能.md',
]);

/**
 * ★★ 2026-11-28 分级预算（主人选方案 C）。
 *
 * ── 为什么需要（实测）──────────────────────────────────────────────────────
 *
 *   原来是一刀切 400 字，按顺序塞。实测结果：
 *
 *     ✅ 我是谁.md        167 字（累计 168）
 *     ✅ 我想要什么.md    124 字（累计 293）
 *     ✅ 我怎么想事.md     81 字（累计 375）
 *     ✂️ 我的规则.md       52 字 —— 只剩 25，装不下
 *
 *   ⇒ 她改了「我的规则」，下次说话**根本看不到自己写的规则**。
 *     闭环是断的：改了生效，但看不到。
 *
 * ── 怎么分 ─────────────────────────────────────────────────────────────────
 *
 *   核心三件（她最该知道的）给足：
 *     我是谁        200 字
 *     我想要什么    150 字
 *     我怎么想事    120 字
 *
 *   其余每个保底，保证都能露一面：
 *     我的规则       80 字
 *     我知道的       80 字
 *     我猜想的       80 字
 *
 *   总上限 710 字（原来是 400）。
 */
export const TIERED_BUDGET = Object.freeze({
  '我是谁.md': 200,
  '我想要什么.md': 150,
  '我怎么想事.md': 120,
  '我的规则.md': 80,
  '我知道的.md': 80,
  '我猜想的.md': 80,
  // ★ 2026-11-28 新增
  '我的好奇.md': 100,
  '我的技能.md': 120,
  '我拿不准的事.md': 100,
});

/** 分级预算总和。 */
export const TIERED_TOTAL = Object.freeze(
  Object.values(TIERED_BUDGET).reduce((a, b) => a + b, 0),
);
/** 要跳过的目录（不是 .md 文件）。 */
const SKIP_DIRS = new Set(['.snapshot', '.archive']);

/**
 * 要跳过的文件（不注入人格）。
 *
 * 为什么排除造物规范：它是给「造物时刻」读的操作手册（1500+ 字），
 * 塞进人格会挤掉真正的自我认知，而且不该影响日常说话。
 */
/**
 * 不注入人格的文件（它们不是「自我认知」）。
 *
 * ★★ 2026-11-28 补：原来只排除两本手册，实测发现另外三个文件也在注入里
 *    而且**没有长度上限**（合计 3327 字），把分级预算整个撑爆：
 *      · 我的反思.md              2000 字（反思记录，属于「过程」不是「我是谁」）
 *      · 我的变化记录.md           279 字（成长史，同上）
 *      · 无人维护时我怎么活.md     1048 字（运维手册，不该注入）
 *
 *    这些文件她照样能读能写（造物时刻用），只是不进日常人格注入。
 */
const SKIP_FILES = new Set([
  // 手册类（给她看的操作指南）
  '我的造物规范.md',
  '我的造物手册.md',
  // 记录类（过程/历史，不是「我是谁」）
  '我的反思.md',
  '我的变化记录.md',
  // 运维手册
  '无人维护时我怎么活.md',
  // ★ 2026-11-29：主人留给她的信，是她单独看的，不进日常注入
  '主人留给我的话.md',
]);

/**
 * 解析「自我」目录绝对路径。
 *
 * @returns {string} .../Bot/自我
 */
export function selfDir() {
  try {
    const qqbotRoot = resolveQqbotDataRoot();
    // qqbotRoot = .../Bot/dshqqbot → dirname = .../Bot → join 自我
    return join(dirname(qqbotRoot), '自我');
  } catch {
    return '';
  }
}

/** 按字节数近似字数（中文 1 字 = 3 字节，这里用字符数）。 */
function charLen(s) {
  return [...String(s ?? '')].length;
}

/** 截断到字数上限。 */
function clip(s, limit = SELF_FILE_CHAR_LIMIT) {
  const t = String(s ?? '');
  const chars = [...t];
  return chars.length <= limit ? t : chars.slice(0, limit).join('');
}

/**
 * 超预算时**跳过前置导言**再截断（2026-11-30）。
 *
 * 自我文件普遍写成「标题 → 引用块说明 → --- → 真正的条目」，
 * 而旧的从头截断会把预算全花在说明上，条目一条都进不了注入。
 * 这里只做一件很保守的事：**如果存在二级标题（## ），就从它开始切**。
 *
 * 边界（全部退回「从头切」）：
 *   · 没有 `## ` 标题
 *   · 第一个 `## ` 出现在文件极靠后的位置（切了也剩不下多少，不值得冒险）
 *   · 切完为空
 *
 * @param {string} body 已读入的正文
 * @param {number} budget 字数预算
 * @returns {string} 不超过 budget 的片段（含省略号）
 */
function clipBodySkippingPreamble(body, budget) {
  const t = String(body ?? '');
  const limit = Math.max(0, Number(budget) || 0);
  if (!t) return '';

  /**
   * 找一个「正文起点」候选：第 k 个 `## ` 标题。
   * 从后往前试 —— 优先跳过更多导言，但必须**留下足够内容**才有意义。
   */
  const startOfNthSection = (n) => {
    let idx = -1;
    let count = 0;
    for (let i = 0; i < t.length; i += 1) {
      if (t.startsWith('## ', i) && (i === 0 || t[i - 1] === '\n')) {
        count += 1;
        if (count === n) { idx = i; break; }
      }
    }
    return idx;
  };

  try {
    // 统计有几个 ## 小节
    let total = 0;
    for (let i = 0; i < t.length; i += 1) {
      if (t.startsWith('## ', i) && (i === 0 || t[i - 1] === '\n')) total += 1;
    }
    /**
     * 选哪个小节当起点？
     *
     * 不能「第一个够长的」——因为导言本身也可能是多个 ## 小节
     * （实测 `我拿不准的事.md`：## 为什么需要这个 / ## 怎么用 / ## 现在我拿不准的）。
     * 也不能「最后一个」——最后往往是「## 一句话」这种收尾金句。
     *
     * 判据：**跳过「元信息型」小节**。这些标题是在讲这个文件自己怎么用，
     * 对 injected prompt 没有信息价值。命中表就继续往后跳，直到第一个非元信息小节。
     *
     * 该表宁缺勿滥：只收「明确在讲文件自身」的标题词；不确定的一律当正文保留。
     */
    const META_SECTION_RE = /^##\s*(为什么需要|怎么用|用法|说明|关于这个文件|记法|写给|目录|导航|模板)/;
    let start = -1;
    for (let n = 1; n <= total; n += 1) {
      const idx = startOfNthSection(n);
      if (idx <= 0) continue;
      // 取这个标题行本身，判断是不是元信息小节
      const lineEnd = t.indexOf('\n', idx);
      const heading = (lineEnd > 0 ? t.slice(idx, lineEnd) : t.slice(idx)).trim();
      if (META_SECTION_RE.test(heading)) continue;
      // 第一个非元信息小节 = 正文起点
      // 但要保证从这里开始确实还有内容
      const tail = t.slice(idx).trim();
      if (charLen(tail) < Math.min(20, limit / 2)) continue;
      start = idx;
      break;
    }
    if (start > 0) {
      const tail = t.slice(start).trim();
      const chars = [...tail];
      const out = chars.length <= limit ? tail : chars.slice(0, limit).join('') + '…';
      if (charLen(out) >= limit * 0.5) return out;
    }
  } catch { /* 任何异常 → 退回从头切 */ }

  const chars = [...t];
  return chars.length <= limit ? t : chars.slice(0, limit).join('') + '…';
}

/**
 * 读一个 .md 文件（失败返回空串）。
 */
function readOne(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * 读所有自我文件（按固定顺序），返回拼接文本 + 文件清单。
 *
 * @returns {{text:string, files:Array<{name:string, chars:number}>}}
 */
export function readSelfFiles() {
  const dir = selfDir();
  const files = [];
  let text = '';

  if (!dir || !existsSync(dir)) {
    return { text: '', files: [] };
  }

  // ① 先按固定顺序读（★ 分级预算：每个文件有专属上限，不会被前面的吃光）
  for (const name of SELF_FILE_ORDER) {
    if (SKIP_FILES.has(name)) continue;
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    const raw = readOne(file).trim();
    if (!raw) continue;

    // 分级裁剪：优先用本文件预算，没有就 80 字保底
    const budget = TIERED_BUDGET[name] ?? 80;
    const body = clip(raw);
    const over = charLen(body) > budget;
    // ★★ 2026-11-30 真 bug 修复（截断丢掉正文，只留下文档导言）：
    //
    //   原来直接 `body.slice(0, budget)` —— **按字符从头切**，不认 markdown 结构。
    //   而她的自我文件前面通常有一大段「为什么需要这个 / 怎么用」的说明性导言
    //   （`# 标题` + `> 引用块` + `---` 分隔线），真正的条目在导言之后。
    //
    //   实测后果（`我拿不准的事.md` 781 字 / 预算 100）：
    //     注入进去的 101 字 = 文件的「为什么需要这个」＋「怎么用」开头，
    //     她自己写的 3 条「拿不准」**一条都进不去**，每轮都读不到。
    //   同类：`我想要什么.md` 572→151（三层目标全丢）、`我的好奇.md` 229→101。
    //
    //   修法：**跳过前置导言再截断**。判据很保守 —— 只在「文件明显超预算」时才启用，
    //   并从**第一个二级标题（## ）**开始取；没有二级标题就退回原来的从头切。
    //   这样短文件（本来就在预算内）行为完全不变，长文件才享受「导言让位」。
    const clipped = over ? clipBodySkippingPreamble(body, budget) : body;

    files.push({ name, chars: [...clipped].length, budget, truncated: over });
    text += (text ? '\n\n---\n\n' : '') + clipped;
  }

  // ② 再读目录里其他 .md（不在固定顺序里的，也带上，但排后面）
  try {
    const extra = readdirSync(dir)
      .filter((f) => f.endsWith('.md') && !SELF_FILE_ORDER.includes(f) && !SKIP_DIRS.has(f) && !SKIP_FILES.has(f))
      .sort();
    for (const name of extra) {
      const file = join(dir, name);
      const raw = readOne(file).trim();
      if (!raw) continue;
      // ★ 2026-11-28：其他文件也要按预算裁（不能没上限，否则撑爆注入）
      // ★★ 2026-11-30：与上面主循环同步修复 —— 超预算时跳过元信息导言再截断。
      //   ⚠️ 这里正是 `我拿不准的事.md` 的真实路径：它**不在 SELF_FILE_ORDER** 里，
      //   只出现在 TIERED_BUDGET 中，所以一直走这个「其他文件」分支。
      //   上一轮只改了主循环，漏了这里 ⇒ 修复对 781→101 完全没生效（实测）。
      const budget = TIERED_BUDGET[name] ?? 80;
      const body = clip(raw);
      const over = charLen(body) > budget;
      const clipped = over ? clipBodySkippingPreamble(body, budget) : body;
      files.push({ name, chars: [...clipped].length, budget, truncated: over });
      text += (text ? '\n\n---\n\n' : '') + clipped;
    }
  } catch { /* 目录遍历失败 → 用已读到的 */ }

  return { text, files };
}

/**
 * 分别读「我知道的」和「我猜想的」。
 *
 * @returns {{facts:string, guesses:string}}
 */
export function readFactGuess() {
  const dir = selfDir();
  if (!dir || !existsSync(dir)) return { facts: '', guesses: '' };
  return {
    facts: readOne(join(dir, '我知道的.md')).trim(),
    guesses: readOne(join(dir, '我猜想的.md')).trim(),
  };
}

/** 目录体量（诊断用）。 */
export function selfStats() {
  const dir = selfDir();
  if (!dir || !existsSync(dir)) return { exists: false, files: 0, chars: 0 };
  let files = 0;
  let chars = 0;
  try {
    for (const name of SELF_FILE_ORDER) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      files += 1;
      try { chars += [...readFileSync(file, 'utf8')].length; } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { exists: true, files, chars };
}

/**
 * 安全删除自我文件（先快照，再删）。
 *
 * ★ 2026-11-29 接入 safe-delete（方案 §10.3 #5）：
 *
 *   原来 self-store 没有删除函数 —— 她自己删文件是走 fs 工具直接 rm，
 *   safe-delete 完全没机会拦截（写了等于没写）。
 *
 *   现在给她一个**唯一正确的删除入口**：
 *     · 删除前自动快照到 .snapshot/<ts>/
 *     · 快照失败则拒绝删除（宁可不动，不冒丢数据险）
 *     · 每次删除写 delete-log.jsonl（可审计/可回滚）
 *
 *   ⚠️ 这不是「禁止她删」—— 主人已定「她自己的记忆爱干嘛干嘛」。
 *      快照只是保证「删了也能找回来」。
 *
 * @param {string|string[]} relPaths 相对 selfDir 的路径（如 '我是谁.md'）
 * @returns {{ok:boolean, reason?:string, snapshot?:string, deleted?:string[]}}
 */
export async function deleteSelfFile(relPaths) {
  const list = Array.isArray(relPaths) ? relPaths : [relPaths];
  const clean = list.map((p) => String(p ?? '').trim()).filter(Boolean);
  if (!clean.length) return { ok: false, reason: 'empty-paths' };

  // 红线：只允许删 selfDir 内的文件（防路径穿越）
  const dir = selfDir();
  if (!dir) return { ok: false, reason: 'no-self-dir' };
  const bad = clean.filter((p) => p.includes('..') || p.startsWith('/'));
  if (bad.length) return { ok: false, reason: 'unsafe-path', paths: bad };

  try {
    const SD = await import('./safe-delete.js');
    if (typeof SD.safeDelete === 'function') {
      return SD.safeDelete(clean);
    }
    return { ok: false, reason: 'safe-delete-unavailable' };
  } catch (e) {
    // 加载失败 → 拒绝删除（失败关闭，绝不裸删）
    return { ok: false, reason: 'import-failed: ' + (e instanceof Error ? e.message : String(e)).slice(0, 80) };
  }
}

export default {
  SELF_FILE_CHAR_LIMIT, SELF_FILE_ORDER, selfDir, deleteSelfFile,
  readSelfFiles, readFactGuess, selfStats,
};
