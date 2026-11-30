import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 场景数据的最小读取器（插件侧，零依赖）。
 *
 * ★★ 2026-11-30 为什么插件要自己读一遍场景数据：
 *
 *   插件（dsh-bnnbotbox）与扩展包（bnn-custom）是**两个独立安装单元**：
 *   装了插件不一定装扩展包，所以插件**不能 import 扩展包的代码**。
 *
 *   但场景目录 `{WORKSPACE}/Bot/场景/<name>/` 是**纯数据**（md + json，零 .mjs），
 *   属于「素材」而非「代码」—— 就像一个 txt 或一张图。读素材不构成包依赖。
 *
 *   所以这里只做三件事：找到场景、读出描述、按种子挑一句场景句。
 *   **任何一步失败都返回空**，调用方（own-time）退回自己的内置文案。
 *
 *   注意：本文件与扩展包 `lib/scenario/*.mjs` 是**有意重复**的两个最小实现。
 *   不共享代码是为了让两个包能各自独立安装/升级/开源。
 *   ⇒ 改这里时不需要改扩展包那边（行为差异可接受，都是「尽力而为」）。
 */

/** 场景根目录候选（按优先级）。 */
function scenarioRoots(workspaceRoot) {
    const out = [];
    const ws = String(workspaceRoot || process.env.DSH_WORKSPACE_ROOT || '').trim();
    if (ws) out.push(join(ws, 'Bot', '场景'));
    const fromEnv = String(process.env.BNN_SCENARIO_ROOT || '').trim();
    if (fromEnv) out.push(fromEnv);
    return out;
}

/** 安全读 JSON。 */
function readJson(file) {
    try {
        const j = JSON.parse(readFileSync(file, 'utf8'));
        return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
    }
    catch {
        return null;
    }
}

/** 安全读文本。 */
function readText(file) {
    try {
        return existsSync(file) ? String(readFileSync(file, 'utf8') || '') : '';
    }
    catch {
        return '';
    }
}

/** 确定性 hash（与扩展包同算法，保证两边挑中同一句）。 */
function hashSeed(s) {
    const str = String(s ?? '');
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
}

function mulberry32(a) {
    let t = a >>> 0;
    return function next() {
        t = (t + 0x6D2B79F5) >>> 0;
        let r = Math.imul(t ^ (t >>> 15), 1 | t);
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
}

function pickBySeed(arr, seed) {
    if (!Array.isArray(arr) || !arr.length)
        return undefined;
    const idx = Math.floor(mulberry32(hashSeed(seed))() * arr.length);
    return arr[idx < 0 ? 0 : (idx >= arr.length ? arr.length - 1 : idx)];
}

/**
 * 找到可用的场景（唯一那个，或环境变量指定的）。
 *
 * @param {string} [workspaceRoot]
 * @returns {{name:string, dir:string}|null}
 */
export function findScenario(workspaceRoot) {
    for (const root of scenarioRoots(workspaceRoot)) {
        try {
            if (!existsSync(root) || !statSync(root).isDirectory())
                continue;
            const names = readdirSync(root).filter((f) => {
                try {
                    return statSync(join(root, f)).isDirectory();
                }
                catch {
                    return false;
                }
            });
            const explicit = String(process.env.BNN_SCENARIO || '').trim();
            const pick = explicit && names.includes(explicit) ? explicit : (names.length === 1 ? names[0] : '');
            if (!pick)
                continue;
            const dir = join(root, pick);
            if (!readJson(join(dir, 'scene.json')))
                continue;
            return { name: pick, dir };
        }
        catch { /* 换下一个候选 */ }
    }
    return null;
}

/**
 * 取场景描述正文（供注入）。
 *
 * @param {string} dir 场景目录
 * @returns {string}
 */
export function readSceneText(dir) {
    return readText(join(String(dir || ''), '场景描述.md')).trim();
}

function parsePlaces(text) {
    const out = {};
    let cur = '';
    for (const line of String(text || '').split('\n')) {
        const h = line.match(/^#{1,3}\s+(.+?)\s*$/);
        if (h) {
            cur = h[1].trim();
            continue;
        }
        if (!cur)
            continue;
        const item = line.match(/^\s*[-*]\s+(.+?)\s*$/);
        if (!item)
            continue;
        const v = String(item[1]).trim();
        if (!v)
            continue;
        if (!out[cur])
            out[cur] = [];
        out[cur].push(v);
    }
    return out;
}

/**
 * 按时段挑一句场景描述（地点 + 一个人物的一句）。
 *
 * @param {string} dir 场景目录
 * @param {number} hour 0-23
 * @param {string} seed 稳定种子
 * @param {string} [slotId] 时段 id（不给则按 hour 推断）
 * @returns {string} 空串 = 没素材（调用方退回内置文案）
 */
export function pickSceneLine(dir, hour, seed, slotId) {
    const d = String(dir || '');
    if (!d)
        return '';
    try {
        const meta = readJson(join(d, 'scene.json')) || {};
        const slots = Array.isArray(meta.slots) && meta.slots.length ? meta.slots : null;
        const h = Number(hour);
        let slot = String(slotId || '').trim();
        let label = '';
        if (!slot && Number.isFinite(h)) {
            const table = slots || [
                { id: 'morning', from: 6, to: 11, label: '清晨' },
                { id: 'afternoon', from: 11, to: 17, label: '午后' },
                { id: 'evening', from: 17, to: 22, label: '傍晚' },
                { id: 'late_night', from: 22, to: 2, label: '深夜' },
                { id: 'small_hours', from: 2, to: 6, label: '凌晨' },
            ];
            for (const s of table) {
                const from = Number(s?.from);
                const to = Number(s?.to);
                if (!Number.isFinite(from) || !Number.isFinite(to))
                    continue;
                const hit = from <= to ? (h >= from && h < to) : (h >= from || h < to);
                if (hit) {
                    slot = String(s.id || '');
                    label = String(s.label || '');
                    break;
                }
            }
        }
        if (!slot)
            return '';
        const places = parsePlaces(readText(join(d, '场所.md')));
        const list = Array.isArray(places[slot]) && places[slot].length
            ? places[slot]
            : (Array.isArray(places['默认']) ? places['默认'] : []);
        const place = pickBySeed(list, `${seed}|place`);
        // 人物
        const pdir = join(d, '人物');
        let who = '';
        let line = '';
        try {
            if (existsSync(pdir)) {
                const cards = readdirSync(pdir).filter((f) => f.endsWith('.md'));
                const chosen = pickBySeed(cards, `${seed}|person`);
                if (chosen) {
                    who = chosen.replace(/\.md$/, '');
                    const txt = readText(join(pdir, chosen));
                    const near = txt.match(/##\s*近况([\s\S]*?)(?=\n##\s|$)/);
                    const rela = txt.match(/##\s*关系([\s\S]*?)(?=\n##\s|$)/);
                    const grab = (m) => {
                        if (!m)
                            return '';
                        const it = m[1].match(/^\s*[-*]\s+(.+?)\s*$/m);
                        return it ? String(it[1]).trim() : '';
                    };
                    line = grab(near) || grab(rela);
                }
            }
        }
        catch { /* 人物读失败就当没有 */ }
        const parts = [];
        if (place)
            parts.push(`在${place}。`);
        if (who && line)
            parts.push(`想起了${who}。${line}`);
        return parts.join(' ').trim();
    }
    catch {
        return '';
    }
}

export default { findScenario, readSceneText, pickSceneLine };
