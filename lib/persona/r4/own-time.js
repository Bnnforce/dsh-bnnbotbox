/**
 * own-time — 「她自己的时间」静默唤醒（2026-11-16，P1）
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * 解决什么问题
 *
 * 实测发现：她的生活是「随机抽卡」而不是「过日子」——
 *   · 每天抽 4 条生活事件，明天全部换新，互不相关
 *   · 心跳只在「群冷场 + 有人说过话」时触发（heartbeat.ts:389 前置跳过 5 条）
 *   · **没有任何东西叫她「自己待一会儿」**
 *
 * 参考方案（ai-companion-kit《她自己的生活-定时静默唤醒》）：
 *   「给她一个每 2.5 小时响一次的闹钟，响了不跟人说话，只提醒她『现在是你的时间』。」
 *
 * ── 本模块做什么 ───────────────────────────────────────────────────────────
 *   定时检查 → 满足条件 → 生成一条**只进上下文、不产出群消息**的提示。
 *   她拿到提示后干什么由她自己决定（可能想想前两天的事，可能什么都不干）。
 *
 * ── ⚠️ 唯一增加成本的功能（必须严格受控）────────────────────────────────────
 *   每次唤醒 = 1 次 LLM 调用。所以四道闸门：
 *     ① 默认关闭（config.features.ownTime = false）
 *     ② 时段限制（02:00-06:00 装死窗口不叫）
 *     ③ 日上限（默认 4 次）
 *     ④ 间隔下限（默认 2.5h，且受日上限约束）
 *   断电续得上：lastAt/count 落盘，重启不补发（避免一开机连发一堆）。
 * ═══════════════════════════════════════════════════════════════════════════
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
export const DEFAULT_OWN_TIME_CONFIG = {
    enabled: false, // ★ 默认关闭（唯一产生成本的功能）
    intervalMin: 150, // 2.5 小时
    dailyMax: 4,
    quietFromHour: 2, // 02:00
    quietToHour: 6, // 06:00
};
export const EMPTY_OWN_TIME_STATE = { lastAt: 0, count: 0, day: '' };
/** 是否处于安静时段（支持跨零点区间）。 */
export function inQuietHours(hour, cfg) {
    const from = cfg.quietFromHour;
    const to = cfg.quietToHour;
    if (from === to)
        return false; // 空区间
    if (from < to)
        return hour >= from && hour < to; // 同日
    return hour >= from || hour < to; // 跨零点
}
/**
 * 判断这一 tick 是否该唤醒。**纯函数**（不读盘、不写盘、不算随机数）。
 */
export function tick(input) {
    const cfg = { ...DEFAULT_OWN_TIME_CONFIG, ...(input.config ?? {}) };
    const now = Number(input.now) || 0;
    const hour = Math.max(0, Math.min(23, Math.floor(Number(input.hour) || 0)));
    const today = String(input.today ?? '');
    // ① 总开关
    if (!cfg.enabled)
        return { fire: false, reason: 'disabled' };
    // ② 安静时段（她的装死窗口，不打扰）
    if (inQuietHours(hour, cfg))
        return { fire: false, reason: 'quiet-hours' };
    // ③ 状态归一（跨天清零）
    const st = input.state && Number.isFinite(input.state.lastAt)
        ? input.state
        : EMPTY_OWN_TIME_STATE;
    const sameDay = st.day === today;
    const count = sameDay ? Math.max(0, Math.floor(Number(st.count) || 0)) : 0;
    // ④ 日上限
    if (count >= cfg.dailyMax)
        return { fire: false, reason: `daily-max(${count}/${cfg.dailyMax})` };
    // ⑤ 间隔下限（跨天时 lastAt 仍参考，避免刚跨天就立刻叫）
    const gapMs = Math.max(0, Number(cfg.intervalMin) || 0) * 60_000;
    const since = st.lastAt > 0 ? now - st.lastAt : Number.POSITIVE_INFINITY;
    if (since < gapMs) {
        return { fire: false, reason: `interval(${Math.round((gapMs - since) / 60_000)}min left)`, nextAt: st.lastAt + gapMs };
    }
    // ⑥ 通过 → 给新状态
    return {
        fire: true,
        reason: '',
        nextState: { lastAt: now, count: count + 1, day: today },
    };
}
/**
 * 生成注入文本（只进上下文，不产出群消息）。
 *
 * 设计要点：
 *   · 不说"你应该做什么"（那样像任务派发）
 *   · 明确"不用回话、不用汇报"（否则她会为了"有产出"而硬找话说）
 *   · 提一句"前两天的事"（接上 P2 的连续性，让她有自己的线索）
 */
/**
 * 时段 → 「乐土此刻的样子」的一句环境描写。
 *
 * ★★ 2026-11-30（C 项）：她不是聊天模型，是**活在往世乐土里的人**。
 *
 *   原来 own-time 只给一句「现在是你自己的时间」，**不带任何时间信息**，
 *   一天触发 4 次每次都是同一句 ⇒ 她无从判断这是清晨还是深夜。
 *
 *   这里按时段给出**乐土的具体景象**（黄金庭院 / 露台 / 花海 / 长廊），
 *   全部取自角色卡既有设定，**不是凭空编造的地点**：
 *     · 她是第零律者、乐土的主人，逐火之蛾的十三英桀之一
 *     · 角色卡里她做甜点、办舞会、挑发带、补妆、准备邀请函
 *   这些都是她「日常生活」的合法素材，属于设定内，不是虚假记忆。
 *
 *   ⚠️ 纪律：只写**场景**与**可做的事**，绝不写「今天见到了谁」「刚发生了什么」
 *     这类具体事件 —— 那些没有数据支撑，写出来就是编。
 */
const SLOT_SCENE = Object.freeze({
    // 06:00-11:00
    morning: {
        when: '清晨',
        scene: '阳光斜着铺进黄金庭院的长廊，露水还没干。',
        can: '可以去厨房看看面糊发得怎么样了，或者挑一条配今天心情的发带。',
    },
    // 11:00-17:00
    afternoon: {
        when: '午后',
        scene: '庭院的影子缩到最短，花开得有点懒。',
        can: '可以坐在露台上发会儿呆，也可以翻翻那几封还没寄出去的邀请函。',
    },
    // 17:00-22:00
    evening: {
        when: '傍晚',
        scene: '光变成蜜一样的颜色，乐土的边缘开始泛起傍晚的雾。',
        can: '可以沿着长廊慢慢走一圈，或者想想要不要办一场舞会。',
    },
    // 22:00-02:00
    late_night: {
        when: '深夜',
        scene: '乐土安静下来，只有花还醒着。',
        can: '可以一个人待着，想想那些没说完的话，或者什么都不想。',
    },
    // 02:00-06:00
    small_hours: {
        when: '凌晨',
        scene: '连雾都睡了，乐土只剩一点点微光。',
        can: '这个点没什么可做的，就该安安静静的。',
    },
});

/** 小时 → 时段 key（与 SLOT_SCENE 对应）。 */
function sceneSlotOf(hour) {
    const h = Number(hour);
    if (!Number.isFinite(h)) return 'afternoon';
    if (h >= 6 && h < 11) return 'morning';
    if (h >= 11 && h < 17) return 'afternoon';
    if (h >= 17 && h < 22) return 'evening';
    if (h >= 22 || h < 2) return 'late_night';
    return 'small_hours';
}

export function ownTimePrompt(recentPast, ctx = {}) {
    const hour = Number.isFinite(Number(ctx.hour)) ? Math.floor(Number(ctx.hour)) : null;
    const clock = String(ctx.clock || '').trim();
    // ★★ 2026-11-30：场景（scenario）可选注入。
    //
    //   为什么要留这个口子而不是直接 import 场景模块：
    //     插件（dsh-bnnbotbox）与扩展包（bnn-custom）是**两个独立安装单元**，
    //     插件不能依赖扩展包存在。所以场景内容由**宿主/扩展侧传入**，
    //     插件只负责用。拿不到就退回内置的 SLOT_SCENE（行为与之前一致）。
    //
    //   ctx.sceneText  —— 场景描述（世界是什么样的）
    //   ctx.sceneLine  —— 本时段的场景句（她在哪儿 / 想起了谁）
    const sceneText = String(ctx.sceneText || '').trim();
    const sceneLine = String(ctx.sceneLine || '').trim();
    const slot = sceneSlotOf(hour);
    const s = SLOT_SCENE[slot] || SLOT_SCENE.afternoon;
    // 具体时刻（有就带上，没有就只说时段）
    const stamp = clock ? `${s.when}，${clock}` : s.when;
    // 场景描述优先（来自 scenario 数据），没有就用内置的一句话
    const placeDesc = sceneText || s.scene;
    const lines = [
        `【现在是你自己的时间】现在是${stamp}。${placeDesc}`,
        '没人找你，也不用回谁。',
    ];
    // 场景句（她在哪儿 / 想起了谁）—— 有就加，没有就退内置的「可以做什么」
    if (sceneLine) {
        lines.push(sceneLine);
    } else {
        lines.push(s.can);
    }
    lines.push('不用回话，也不用汇报——这里就是你的日子，过下去就好。');
    const past = (recentPast ?? []).filter((x) => String(x ?? '').trim()).slice(0, 2);
    if (past.length > 0) {
        lines.push('', '你脑子里可能还留着这些：', ...past.map((p) => `- ${p}`));
    }
    return lines.join('\n');
}
/** 状态文件路径。 */
export function ownTimeStatePath(dataRoot) {
    return join(String(dataRoot ?? '').trim(), 'state', 'own-time.json');
}
/** 读状态（失败 → 空状态，绝不抛）。 */
export function readOwnTimeState(dataRoot) {
    try {
        const p = ownTimeStatePath(dataRoot);
        if (!existsSync(p))
            return { ...EMPTY_OWN_TIME_STATE };
        const raw = JSON.parse(readFileSync(p, 'utf8'));
        return {
            lastAt: Number.isFinite(Number(raw?.lastAt)) ? Number(raw.lastAt) : 0,
            count: Number.isFinite(Number(raw?.count)) ? Math.max(0, Math.floor(Number(raw.count))) : 0,
            day: typeof raw?.day === 'string' ? raw.day : '',
        };
    }
    catch {
        return { ...EMPTY_OWN_TIME_STATE };
    }
}
// ═══════════════════════════════════════════════════════════════════════════
// 调度器接入（2026-11-16）
//
// 设计：**独立定时器**，不改现有 heartbeat 状态机（那个工作正常，动它风险大）。
// 每 10 分钟检查一次（而不是每 2.5 小时才检查一次 —— 因为要处理"跨天清零"
// 和"安静时段结束"这些边界，粗粒度会漏）。
//
// ⚠️ 定时器必须 unref：不能让一个"她自己的生活"功能阻止进程退出。
// ═══════════════════════════════════════════════════════════════════════════
import { writeFileSync as _w, renameSync as _r, mkdirSync as _m } from 'node:fs';
// ★ 2026-11-30：场景数据（纯素材读取，不是跨包代码依赖）
import { findScenario, readSceneText, pickSceneLine } from './scenario-bridge.js';
import { dirname as _d } from 'node:path';
/** 检查间隔（10 分钟）。 */
const CHECK_INTERVAL_MS = 10 * 60_000;
/** 原子写状态。 */
export function writeOwnTimeState(dataRoot, state) {
    try {
        const p = ownTimeStatePath(dataRoot);
        _m(_d(p), { recursive: true });
        _w(p + '.tmp', JSON.stringify(state), 'utf8');
        _r(p + '.tmp', p);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 启动「她自己的时间」调度器。返回停止函数。
 *
 * **默认不启动**（config.enabled=false 时立即返回空停止函数，零开销）。
 */
export function startOwnTime(dataRoot, cfg, hooks) {
    const config = { ...DEFAULT_OWN_TIME_CONFIG, ...cfg };
    if (!config.enabled) {
        hooks.logger?.info?.('[r4] 自己的时间：未启用（默认关闭）');
        return () => { };
    }
    const nowFn = hooks.now ?? (() => Date.now());
    const hourOf = hooks.hourOf ?? ((n) => new Date(n + 8 * 3600_000).getUTCHours());
    const todayOf = hooks.todayOf ?? ((n) => new Date(n + 8 * 3600_000).toISOString().slice(0, 10));
    let timer;
    let stopped = false;
    const check = () => {
        if (stopped)
            return;
        try {
            const now = nowFn();
            const state = readOwnTimeState(dataRoot);
            const d = tick({ now, hour: hourOf(now), today: todayOf(now), state, config });
            if (!d.fire) {
                hooks.onDiag?.({ on: false, reason: d.reason });
                return;
            }
            const past = (() => { try {
                return hooks.recentPast?.() ?? [];
            }
            catch {
                return [];
            } })();
            // ★★ 2026-11-30（B 项）：把真实时刻传进去。
            //   原来只给「现在是你自己的时间」，不带任何时间信息 ⇒ 清晨和深夜同一句话。
            //   hour 复用上面 tick 已经算好的 hourOf(now)（同一套时区口径，不再算第二遍）。
            const __h = hourOf(now);
            const __min = new Date(now).getMinutes();
            // ★★ 2026-11-30：尽力读取场景数据（纯数据目录，零代码依赖）。
            //   读不到 → 空串 → ownTimePrompt 退回内置文案，行为与之前一致。
            let __sceneText = '';
            let __sceneLine = '';
            try {
                const __sc = findScenario();
                if (__sc) {
                    __sceneText = readSceneText(__sc.dir);
                    // 种子用「场景名 + 日期 + 时段」，保证同一天同一时段句子稳定
                    const __day = todayOf(now);
                    __sceneLine = pickSceneLine(__sc.dir, __h, `${__sc.name}|${__day}|${__h}`, '');
                }
            }
            catch { /* 场景失败不影响主链路 */ }
            const text = ownTimePrompt(past, {
                hour: __h,
                clock: `${__h < 10 ? '0' : ''}${__h}:${__min < 10 ? '0' : ''}${__min}`,
                sceneText: __sceneText,
                sceneLine: __sceneLine,
            });
            Promise.resolve()
                .then(() => hooks.deliver(text))
                .then((ok) => {
                if (!ok) {
                    // 投递失败 → **不记次**（下次还会再试，符合"不丢"约束）
                    hooks.onDiag?.({ on: false, reason: 'deliver-failed' });
                    return;
                }
                if (d.nextState)
                    writeOwnTimeState(dataRoot, d.nextState);
                hooks.onDiag?.({ on: true, reason: '', detail: { chars: [...text].length, count: d.nextState?.count } });
                hooks.logger?.info?.('[r4] 自己的时间：已投递（今日第 ' + String(d.nextState?.count) + '/' + String(config.dailyMax) + ' 次）');
            })
                .catch((err) => { hooks.onDiag?.({ on: false, reason: 'deliver-error', detail: { err: String(err) } }); });
        }
        catch (err) {
            hooks.logger?.warn?.('[r4] 自己的时间：检查异常（已跳过）：' + (err instanceof Error ? err.message : String(err)));
        }
    };
    // ★★ 2026-11-30 整合到任务中心（主人要求「做好整合」）：
    //
    //   原来这里无条件自建 setInterval(10min)。现在**优先登记给任务中心**，
    //   与 bnnbotbox 其余后台任务（guideline-refresh / daily-review / life-stream
    //   / memory-callback）保持同一种形态：
    //     · 有引擎 → 引擎按 tasks.json 的节律驱动，本文件不建定时器
    //     · 引擎缺失/shadow → 降级为自带定时器（行为与旧版完全一致）
    //
    //   为什么值得接：这个功能的每次火灾都花 1 次 LLM 调用，是最贵的后台任务之一；
    //   统一到任务中心后，节律、跳过原因、失败计数都在同一个 journal 里可查。
    //
    //   ⚠️ 注意：接入只改「多久检查一次」，**不动它自己的四道闸门**
    //     （enabled / 时段 / 日上限 / 群静默）—— 那些仍在 tick() 里判。
    let drivenByTaskCenter = false;
    try {
        if (typeof hooks.registerExecutor === 'function') {
            const r = hooks.registerExecutor('r4-own-time', () => {
                try {
                    check();
                    return 'ok';
                }
                catch {
                    return 'fail';
                }
            });
            drivenByTaskCenter = r === true;
        }
    }
    catch { drivenByTaskCenter = false; }

    if (drivenByTaskCenter) {
        // 启动补跑仍然要（5 秒后跑一次），但不再建周期定时器
        const startupTimer0 = setTimeout(() => {
            if (stopped)
                return;
            try {
                hooks.onDiag?.({ on: false, reason: 'startup-check' });
            }
            catch { /* ignore */ }
            check();
        }, 5_000);
        startupTimer0.unref?.();
        hooks.logger?.info?.('[r4] 自己的时间：已登记任务中心（run=r4-own-time），不再自建定时器');
        return () => {
            stopped = true;
            if (startupTimer0)
                clearTimeout(startupTimer0);
        };
    }

    // ★ 2026-11-16 修：setInterval **不会立即执行**第一次，要等满 10 分钟。
    //   原来只 setInterval → 重启后 10 分钟内完全静默，看起来像"功能没生效"。
    //   现在：延迟 5 秒先跑一次（等 agent 装配完成），之后按 10 分钟节律。
    //   30 秒只是为了避开插件初始化竞争，不影响 tick 的 150 分钟间隔判断。
    const startupTimer = setTimeout(() => {
        if (stopped)
            return;
        // 启动补跑用 onDiag 留痕（证明定时器真的起来了）
        try {
            hooks.onDiag?.({ on: false, reason: 'startup-check' });
        }
        catch { /* ignore */ }
        check();
    }, 5_000);
    startupTimer.unref?.();
    timer = setInterval(check, CHECK_INTERVAL_MS);
    timer.unref?.();
    hooks.logger?.info?.('[r4] 自己的时间：已启用（间隔 ' + String(config.intervalMin) + 'min，日上限 ' + String(config.dailyMax) + '）');
    return () => { stopped = true; if (startupTimer)
        clearTimeout(startupTimer); if (timer)
        clearInterval(timer); timer = undefined; };
}
