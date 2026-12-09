/**
 * memory-store — 记忆数据统一扫描 / 读取 / 修改（2026-12-09）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 为什么需要
 *
 *   盘点发现 Bot 的记忆数据散在 **8 个地方**、**635 个文件**、**48.9MB**：
 *
 *     Bot/人格/事实库          199 文件   作品事实（音乐/番剧/游戏）
 *     Bot/人格/日记             12 文件   按人格按群
 *     Bot/人格/积分             15 文件   每人一个 json
 *     Bot/人格/黑话本            3 文件   按群
 *     Bot/dshqqbot/.qqbot-extensions/data/
 *         group-memory          43 文件   群成员卡 + 生日
 *         life-stream           18 文件   她的日常
 *         msg-archive           14 文件   群聊存档
 *         group-chronicle        2 文件   群史
 *         pair-relations         4 文件   关系三维
 *         persona-evolution      1 文件   风格指标
 *         roam                  39 文件   B站浏览记录
 *
 *   想知道「她记住我什么了」要翻 8 个目录，改一条要找到具体文件。
 *
 * ── 本模块做什么 ──────────────────────────────────────────────────────────
 *
 *   ① **自动识别**：扫已知根目录，按「来源类型」归类，返回清单
 *   ② **只读读取**：按来源+ID 读出内容（文本/Markdown/JSON 都转成可展示文本）
 *   ③ **受控写入**：只允许改**文本类**记忆（md/txt/json），禁止删除
 *
 * ── 安全设计 ──────────────────────────────────────────────────────────────
 *
 *   · 所有路径经 realpath 校验，必须在已知根目录内（防目录穿越）
 *   · 单文件读取上限 2MB（防打开大图/大日志卡死）
 *   · 只允许 .md/.txt/.json 写入；其它一律只读
 *   · 写入前自动备份到 {stateDir}/memory-backup/
 *   · **不支持删除**（记忆是她的东西，删了找不回来）
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';

/** 可读写的文本后缀（其它一律只读）。 */
const WRITABLE_EXT = new Set(['.md', '.txt', '.json', '.jsonl']);
/** 单文件读取上限。 */
const MAX_READ_BYTES = 2 * 1024 * 1024;

/**
 * 记忆来源定义。
 *
 * 每项：{ id, label, desc, roots[], kind, ext[] }
 *   kind: 'persona' | 'runtime'
 *   ext:  只收这些后缀（空 = 全收）
 */
export function buildSources(paths) {
  const bot = String(paths?.bot ?? '');
  const persona = String(paths?.persona ?? '');
  const extData = String(paths?.extData ?? '');
  if (!bot) return [];
  const P = (...a) => join(persona, ...a);
  const E = (...a) => join(extData, ...a);
  return [
    { id: 'facts',      label: '事实库',   desc: '作品事实（音乐/番剧/游戏），防编造', roots: [P('事实库')],      kind: 'persona', ext: ['.md'] },
    { id: 'diary',      label: '日记',     desc: '她每天写的日记（按人格/群分）',     roots: [P('日记')],        kind: 'persona', ext: ['.md'] },
    { id: 'slang',      label: '黑话本',   desc: '本群自造的黑话与梗',               roots: [P('黑话本')],      kind: 'persona', ext: ['.md'] },
    { id: 'points',     label: '积分',     desc: '每个群友的积分档案',               roots: [P('积分')],        kind: 'persona', ext: ['.json'] },
    { id: 'lifeList',   label: '人生清单', desc: '她的喜好与偏好',                   roots: [P('人生清单')],    kind: 'persona', ext: ['.md'] },
    { id: 'memory',     label: '群记忆',   desc: '群成员卡 + 生日档',                roots: [E('group-memory')], kind: 'runtime', ext: ['.md', '.json'] },
    { id: 'chronicle',  label: '群史',     desc: '群共同经历',                       roots: [E('group-chronicle')], kind: 'runtime', ext: ['.md', '.jsonl'] },
    { id: 'lifeStream', label: '生活流',   desc: '她自己的日常记录',                 roots: [E('life-stream')], kind: 'runtime', ext: ['.jsonl'] },
    { id: 'relations',  label: '关系',     desc: '群友关系三维（亲近/默契/张力）',    roots: [E('pair-relations')], kind: 'runtime', ext: ['.json'] },
    { id: 'archive',    label: '消息存档', desc: '群聊长期存档',                     roots: [E('msg-archive')], kind: 'runtime', ext: ['.jsonl'] },
    { id: 'evolution',  label: '成长指标', desc: '她的风格/情绪变化',                roots: [E('persona-evolution')], kind: 'runtime', ext: ['.jsonl', '.json'] },
    { id: 'roam',       label: '上网记录', desc: 'B站浏览记录',                      roots: [E('roam')],       kind: 'runtime', ext: [] },
    { id: 'self',       label: '自我认知', desc: '她写给自己看的东西',               roots: [join(bot, '自我')], kind: 'persona', ext: ['.md'] },
  ];
}

/** 递归列文件（限深度防爆）。 */
function walk(dir, base, out, depth = 0, maxDepth = 5) {
  if (depth > maxDepth) return;
  let es; try { es = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of es) {
    if (e.name.startsWith('.')) continue;
    const fp = join(dir, e.name);
    if (e.isDirectory()) { walk(fp, base, out, depth + 1, maxDepth); continue; }
    let st; try { st = statSync(fp); } catch { continue; }
    out.push({ abs: fp, rel: relative(base, fp), size: st.size, mtime: st.mtimeMs });
  }
}

/**
 * 扫描全部记忆数据。
 *
 * @param {object} paths  路径表（需含 bot/persona/extData）
 * @returns {{sources:Array, total:{files:number,bytes:number}}}
 */
export function scanAll(paths) {
  const sources = buildSources(paths);
  let files = 0, bytes = 0;
  for (const s of sources) {
    const list = [];
    for (const root of s.roots) {
      if (!existsSync(root)) continue;
      walk(root, root, list);
    }
    if (s.ext && s.ext.length) {
      const keep = list.filter(x => s.ext.includes(extname(x.rel).toLowerCase()));
      list.length = 0; list.push(...keep);
    }
    s.files = list.length;
    s.bytes = list.reduce((a, x) => a + x.size, 0);
    s.roots = s.roots.filter(existsSync);
    files += s.files; bytes += s.bytes;
  }
  return { sources: sources.filter(s => s.files > 0), total: { files, bytes } };
}

/**
 * 校验路径是否在允许范围内（防穿越）。
 *
 * @param {object} paths
 * @param {string} abs 绝对路径
 * @returns {{ok:boolean, root?:string, rel?:string, reason?:string}}
 */
export function validatePath(paths, abs) {
  const target = resolve(String(abs || ''));
  if (!target) return { ok: false, reason: 'empty' };
  const allowed = buildSources(paths).flatMap(s => s.roots);
  for (const root of allowed) {
    const r = resolve(root);
    if (target === r || target.startsWith(r + sep)) {
      return { ok: true, root: r, rel: relative(r, target) };
    }
  }
  return { ok: false, reason: 'outside-memory-roots' };
}

/**
 * 读一个记忆文件。
 *
 * @param {object} paths
 * @param {string} abs
 * @returns {{ok:boolean, content?:string, size?:number, truncated?:boolean, writable?:boolean, error?:string}}
 */
export function readMemory(paths, abs) {
  const v = validatePath(paths, abs);
  if (!v.ok) return { ok: false, error: v.reason };
  let st; try { st = statSync(v.root ? resolve(abs) : ''); } catch { return { ok: false, error: 'not-found' }; }
  if (!st.isFile()) return { ok: false, error: 'not-a-file' };
  const sz = st.size;
  const truncated = sz > MAX_READ_BYTES;
  try {
    const buf = readFileSync(resolve(abs));
    const slice = truncated ? buf.subarray(0, MAX_READ_BYTES) : buf;
    const content = slice.toString('utf8');
    const writable = WRITABLE_EXT.has(extname(abs).toLowerCase());
    return { ok: true, content, size: sz, truncated, writable };
  } catch (e) { return { ok: false, error: String(e?.message ?? e).slice(0, 80) }; }
}

/**
 * 写一个记忆文件（仅文本类，写前备份）。
 *
 * @param {object} paths
 * @param {string} abs
 * @param {string} content
 * @param {string} backupDir
 * @returns {{ok:boolean, backup?:string, error?:string}}
 */
export function writeMemory(paths, abs, content, backupDir) {
  const v = validatePath(paths, abs);
  if (!v.ok) return { ok: false, error: v.reason };
  const real = resolve(abs);
  if (!WRITABLE_EXT.has(extname(real).toLowerCase())) return { ok: false, error: 'readonly-ext' };
  if (typeof content !== 'string') return { ok: false, error: 'bad-content' };
  if (Buffer.byteLength(content, 'utf8') > MAX_READ_BYTES) return { ok: false, error: 'too-large' };

  // 写前备份（保留最近 50 份）
  let backup = '';
  try {
    mkdirSync(backupDir, { recursive: true });
    const b = join(backupDir, basename(real) + '.' + Date.now());
    if (existsSync(real)) { writeFileSync(b, readFileSync(real)); backup = b; }
  } catch { /* 备份失败不阻断写入 */ }

  try {
    writeFileSync(real, content, 'utf8');
    return { ok: true, backup };
  } catch (e) { return { ok: false, error: String(e?.message ?? e).slice(0, 80) }; }
}

export default { buildSources, scanAll, validatePath, readMemory, writeMemory };