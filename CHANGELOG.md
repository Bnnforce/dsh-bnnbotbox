# Changelog

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.0.0/)。

---

## [3.26.0] - 2026-12-10

### 一句话：删掉自我进化/锚点/止损这一组死模块 + 遗留备份目录

### 删除（6 个，零引用、零 export）

`lib/persona/r4/` 下：
`anchor.js`（外部锚点 R10）、`circuit-breaker.js`（硬止损 R10）、
`evolution-auto.js`（自我进化 C 档）、`evolution-feedback.js`（Feedback Agent）、
`evolution-proposal.js`（自我进化 B 档）、`feedback-evolve.js`（评测器共同进化）

这 6 个互相引用成环，但**没有任何外部入口引用它们**（`r4/index.js` 不 export、`persona/index.js` 不提）。
属于 R8–R10 的"自动改自己"实验，已不在运行链上。

### 另删

`.bak-dataroot/`（273 KB）—— 旧数据根备份，非运行时代码。

### 验证

- `node --check lib/index.js` 通过
- 全量回归 12/12
- 需重启 DSH 生效

---

## [3.25.0] - 2026-12-10

### 一句话：自治链路（autopilot）整体删除 —— 含日报/自检/上游检查

主人 2026-12-10 定：`plugin-autopilot-daily` 已关，链路代码不留。

### 删了什么

- `lib/autopilot/` 整个目录（main / paths / repo-sync / report / restart / schedule / selfcheck / upstream）
- `lib/index.js` 里那段「自治链路（从 dsh-bnnrealme 迁入）」的 import + registerAutopilot IIFE
- 数据侧 `{pluginDataRoot}/schedule.json`（autopilot 的调度状态）

### 说明

这段链路被删前**已经没有任何产出**：
- `Bot/维护/autopilot/日报/` 目录从未创建过（日报一次没写）
- 任务 `plugin-autopilot-daily` 已停用

它不是单纯的空转模块 —— 里面确实写着日报/自检/上游升级检查的**能力**，
但既然主任务停了、日报目录从来没生成过，留着就是死代码。

要恢复需从 git 历史取回 `lib/autopilot/` + index.js 的注册段。

### 验证

- `node --check lib/index.js` 通过
- 需重启 DSH 生效

---

## [3.24.0] - 2026-12-10

### 一句话：llm 全局桥改成惰性 getter —— 修掉「日记一个月写不出一个字」

### 问题

日记任务连续一个月失败，`diary-diag.log` 里 180 次 `no-llm`：

```
[diary] no-llm ctx存在 hasGet=undefined bridge=absent
```

`bridge=absent` 说明扩展包读不到 llm 全局桥 —— 而桥本该由本插件挂上。

### 根因（不是"拿不到服务"，是"挂桥的时机错了"）

原实现：

```js
const llmSvc = ctx.llm ?? ctx.get?.('llm') ?? null;
if (llmSvc && typeof llmSvc.stream === 'function') {
  globalThis[KEY] = { llm: llmSvc, at: Date.now() };
} else {
  logger.warn?.('llm 服务不可用，未挂桥');
}
```

**apply 时取一次，取到就挂、取不到就不挂。**

而 `llm` 由 `dsh-llm` 在另一条 fiber 分支提供，与本插件的装载顺序**不保证**。
apply 早于 llm 就绪 ⇒ 永久性没挂桥（这次没挂，后面也不会重试）。

证据链：

| 日期 | 探针 `llmProbe` | 编年史 narrative | 日记 |
|---|---|---|---|
| 12-08 | `{ctxLlm:"object"}` 挂上了 | 三次 `narrative-generated` 成功 | 仍失败（另一条路径） |
| 12-09 起 | 无新记录 | 全部 `narrative-skip` | 全部 `bridge=absent` |

同一进程里 bnnbotbox 的其它任务（memory-callback / life-stream）都正常 ——
**插件在跑，只是那一刻 llm 还没就绪。**

### 修法

挂一个**带 getter 的对象**，每次读取时现取：

```js
const resolveLlm = () => {
  try {
    const s = ctx.llm ?? ctx.get?.('llm') ?? null;
    return (s && typeof s.stream === 'function') ? s : null;
  } catch { return null; }
};
globalThis[KEY] = {
  get llm() { return resolveLlm(); },
  at: Date.now(),
};
```

- 装载顺序不再重要（什么时候读，什么时候取）
- 热重载换了 llm 实例自动跟随
- **外部契约不变**：仍是 `globalThis[Symbol.for('bnnbotbox.llm.v1')].llm`
- 启动日志不再报"未挂桥"（桥一直在，只是可能暂时无服务）

### 附带

日记侧补了 `routeFromModelDefault()` 兜底路由（编年史早就有了，日记漏了）——
`resolveDefaultRoute()` 走远程 typert 调用，实测会返回空；
原来日记因此报 46 次 `no-route`。

### 验证

- `node --check` 通过
- 需重启 DSH 生效（插件代码不热重载）

---

## [3.23.0] - 2026-12-09

### 一句话：`qqbot:people-memo` 也进剔除名单 —— 上游那份不看时间，留给扩展自己那份

### 背景

小传（`qqbot:people-memo`）在 2026-12-08 被整个禁用，原因和 `qqbot:self-memo` 一模一样：
上游 `recallLines()` **只按条数截断、完全不看条目日期**，
实测 43 天前的「近期在改 XX」被当成现状每轮注入。

2026-12-09 主人要求拉回来。恢复方案带**时效分层**：
超 `maxAgeDays` 丢弃、超过 `stalePrefixDays` 加「（N 天前）」前缀 ——
由 bnn-custom 的 `hooks/people-memo-inject.mjs` 实现，注入 kind 是 `qqbot:people-memo-ext`。

### 改了什么

`DROP_KINDS` 加一项 `qqbot:people-memo`：

```js
const DROP_KINDS = new Set([
  'runtime-context', 'time-context',
  'qqbot:self-memo',
  'qqbot:people-memo',   // ← 新增
]);
```

**不加 `qqbot:people-memo-ext`** —— 那是扩展新写的、看时间的那份，要留着。

### 为什么两道保险都留

| 层 | 位置 | 作用 |
|---|---|---|
| 本扩展 | `lib/index.js` pre-step | 上游若改了注入时机/条件，这里照样兜住 |
| bnn-custom | `hooks/people-memo-inject.mjs` | 主动摘掉上游块，不依赖本扩展是否装载 |

两层做的是同一件事，但失效条件不同：前者依赖 bnnbotbox 装着，后者依赖 bnn-custom 装着。
装哪个都在。

### 验证

- `node --check lib/index.js` 通过
- 确认未误把 `qqbot:people-memo-ext` 加进名单

---

## [3.22.0] - 2026-12-09

### 新增：记忆面板多选 + 批量删除

- 「记忆数据」面板文件列表加复选框、全选、已选计数
- 「删除选中」按钮：一次删多个文件，先点一次变「再点一次确认删除」，防误触
- 删除是**软删除**：原文件移进 `state/memory-trash/<时间戳>/<来源>/<相对路径>`，可找回
- 越界路径 / 目录 / 不存在的文件一律拒绝，不产生垃圾
- 后端 `POST /bnnbotbox/memory` 支持 `{action:'delete', paths:[...]}`

---
## [3.21.0] - 2026-12-09

### 新增：记忆数据统一管理系统（WebUI）

### 盘点结果：她的记忆散在 13 个来源、365 个文件

| 来源 | 文件 | 大小 | 是什么 |
|---|---|---|---|
| 事实库 | 199 | 477 KB | 作品事实（音乐/番剧/游戏），防编造 |
| 群记忆 | 43 | 16 KB | 群成员卡 + 生日档 |
| 上网记录 | 39 | 35 KB | B站浏览记录 |
| 生活流 | 17 | 12 KB | 她自己的日常 |
| 积分 | 15 | 17 KB | 每个群友的积分 |
| 自我认知 | 15 | 44 KB | 她写给自己看的东西 |
| 消息存档 | 14 | 176 KB | 群聊长期存档 |
| 日记 | 12 | 1 KB | 按人格/群 |
| 关系 | 4 | 13 KB | 关系三维 |
| 黑话本 | 3 | 2 KB | 本群自造的词 |
| 群史 | 2 | 2 KB | 群共同经历 |
| 人生清单 / 成长指标 | 各 1 | — | 喜好 / 风格变化 |

**想看一眼「她记住我什么了」要翻十几个目录。**

### 新端点 `/bnnbotbox/memory`

| 方法 | 用途 |
|---|---|
| `GET`（无参） | 概览：13 个来源各多少文件多大 |
| `GET?source=facts` | 该来源的文件清单 |
| `GET?source=facts&file=xxx` | 文件内容 |
| `POST` `{path, content}` | 写入（写前自动备份） |

### 新面板「记忆数据」

设置页第 4 页：**左侧来源 → 中间文件列表 → 右侧内容编辑**。

- 点来源切换，显示该来源所有文件（按修改时间倒序）
- 点文件展开内容，可直接编辑
- 「保存修改」才启用（没改动时按钮是灰的）
- 大文件只显示前 2MB（提示已截断）

### 安全设计

| 措施 | 说明 |
|---|---|
| **路径白名单** | 必须落在 13 个记忆根目录内，实测 `/etc/passwd` 被拦截 |
| **后缀白名单** | 只允许 `.md/.txt/.json/.jsonl`，其它只读 |
| **单文件上限** | 读 2MB / 写 2MB |
| **写前备份** | 备份到 `{DSH_HOME}/data/dsh-bnnbotbox/state/memory-backup/` |
| **不支持删除** | 记忆是她的东西，删了找不回来 |

### 实测

```
GET  概览          200  | 13 来源 / 365 文件
GET  文件清单       200  | 事实库 199 个
GET  文件内容       200  | 573 字，可写
POST 记忆根外路径   400  | outside-memory-roots  ✅ 拦截
POST 只读后缀       400  | readonly-ext  ✅ 拦截
POST 正常写入       200  | 内容正确，测试后已清理
```

### 验证

- 主插件测试 **18 通过 / 0 失败**
- 扩展包 268 语法 / 57 冒烟 全过

---


## [3.20.0] - 2026-12-09

### 一句话：接管 dsh-bnnrealme 唯一在产出的部分（日报/自检/上游/重启），那个插件整体下线

### 为什么迁

主人要砍掉空转的自主链路。盘查 dsh-bnnrealme 后发现它**不是全无用处**：

| 模块 | 实测 |
|---|---|
| `report.mjs` 日报 | ✅ **12-03 → 12-09 每天都有产出** |
| `selfcheck.mjs` 自检 | ✅ 日报里在用（qqbot-preflight / check-release） |
| `upstream.mjs` 上游检查 | ✅ 输出 1.13.48 → 1.13.50 |
| `repo-sync.mjs` 版本同步 | ✅ upstream 依赖 |
| `restart.mjs` 安全重启 | ✅ 保留（preflight + 备份 + 重启） |
| `schedule.mjs` 调度 | ✅ 补跑 / 漂移感知 |
| `autonomy.mjs` 自主编排 | ❌ 12-05 后无产出 |

### 迁了什么

新建 `lib/autopilot/`（8 个文件）：

```
paths.mjs      路径解析（数据目录改为 data/dsh-bnnbotbox）
schedule.mjs   自适应调度
report.mjs     日报生成
selfcheck.mjs  自检
upstream.mjs   上游升级检查
repo-sync.mjs  版本声明同步
restart.mjs    安全重启
main.mjs       ★ 新写：串起上面几个 + 迁移旧数据
```

### 行为差异（相对旧实现）

**① 只查不升**

旧实现配置 `autoUpgrade=true` 时会**自动执行升级**。现在只写进日报，
由主人决定 —— 「主人不在场时不能改用户插件目录」。

**② 去掉 group-insight**

那条链路在扩展包里已经没人消费，属于死代码。

**③ 数据目录改名**

`data/dsh-bnnrealme` → `data/dsh-bnnbotbox`。
`migrateLegacyData()` 首次启动时自动搬 `schedule.json`（幂等）。

### 实测

```
dailyRun() 真实执行：
  耗时 12990 ms
  自检: ❌ 失败（qqbot-preflight ✅ / check-release ❌）
  上游: 1.13.48 → 1.13.50，决策 upgrade(patch)
  日报: ✅ 已写
```

自检那个失败是真问题（`造物.mjs` 加载失败），已在下一版修掉。

### 验证

- 主插件可加载：`Config, apply, default, inject, name, resolveConfig`
- autopilot 可加载，数据迁移幂等
- `node test/run-all.mjs` **18 通过 / 0 失败**

---

## [3.19.0] - 2026-12-08

### 一句话：拿到「建独立会话」的能力，并把 DSH 的运行时上下文注进去掉

### ① inject 加 `sessionController` —— 之前误判为「要改上游」

**背景**：扩展包要「不占用群聊会话地跑后台任务」（写日记/写群史/自主维护/造物）。
这需要 `sessionController.createSession()`。

**此前的错误判断**：探针显示 `ctx.get('sessionController')` 恒 `undefined`，
一度以为 hooks 拿不到这个服务、必须让上游加能力（还为此提了个 PR）。

**真相**（读 `dsh-cordis-host-runner/lib/index.js:627` 的 `denyRead`）：

```js
if (ctx.get(prop) !== void 0)
  return rejectGuard(reportFailure,
    \`service "\${prop}" is not injected. Declare it: inject: ['\${prop}', …]\`);
```

**沙箱 ctx 只暴露声明过 `inject` 的服务。** 这是 cordis 的依赖契约，不是权限限制。

加声明后探针立刻翻转：

| 服务 | 加 inject 前 | 加之后 |
|---|---|---|
| `sessionController` | undefined | **OK + createSession** |
| `workspaceRegistry` | undefined | **OK** |
| `agents` | undefined | **OK** |

### ② 挂 `sessionController` 全局桥

扩展包是 hook，**没有 inject 概念**，拿不到这个服务。
所以和 llm 桥同款做法，挂到 `globalThis[Symbol.for('bnnbotbox.sessionController.v1')]`。

拿不到就跳过（扩展会自动回落 `wakeTo`，不影响现有功能）。

### ③ 关闭 DSH 的 runtime context 注入

**问题**：每次请求都注入一大块 `runtime-context`（含 `AGENTS.md`、`skill-catalog`、
环境信息）。对「在 QQ 群里聊天的人格」是纯噪音——AGENTS.md 讲的是
「改文件要备份、提交前跑测试」，她聊天用不上，反而容易用开发者口吻说话。

**做法**：调框架自带的 `SystemPrompt.suppressRuntimeContext()`
（见 `dsh-system-prompt/lib/index.js:291`）。

**为什么用这个而不是拦消息**：
- 拦消息是「生成了再删」——token 照算；suppress 是**根本不生成**
- 不依赖 `agent/pre-step` 的注册顺序（那条路踩了很久：waterfall 按注册序从前往后，
  qqbot 先注册包在外层，它在自己的 `next()` 之后才注入，内层钩子看不到）

### ④ 兜底：`agent/pre-step` 过滤几个 inject 源

`suppressRuntimeContext` 管不到 qqbot 自己注入的块，所以还留了一道 kind 过滤：

```js
const DROP_KINDS = new Set(['runtime-context', 'time-context', 'qqbot:self-memo']);
```

> `time-context` 是独立包 `@deepseek-ai/dsh-time-context` 提供的，
> 内容与 qqbot 每条消息自带的时间戳重复，且「Browser time zone: unavailable」
> 那句会让她在群里问「你在哪个时区」。实测 suppress 管不到它（它是 sessionProjection），
> 只能靠这道 kind 过滤；但因它在 qqbot 注入之后，效果有限——**已知问题**。

### ⑤ 探针默认关闭

排查期间加的探针（`applyEnter` / `preStep` / `suppressProbe` / `llmProbe` /
`sessionControllerProbe`）全部保留但**默认不写文件**：

```bash
DSH_BNNBOTBOX_DEBUG=1   # 只有设了这个才真的落盘
```

### 验证

- 插件模块可正常加载（`inject` / `apply` / `resolveConfig` 均导出）
- `node test/run-all.mjs` **18 通过 / 0 失败**
- 重启后实测：`runtime-context` 已从会话中消失

---

## [3.18.1] - 2026-12-07

### 修复 — 路径管理器残留已下线的小店条目

**症状**：设置页「路径管理」里仍能看到「小店」一行，指向 `{RUNTIME}/Bot/人格/小店` ——
但那个目录**已经不存在了**，点进去只会看到「不存在」。

**根因**：小店功能 2026-12-06 已彻底删除（代码 34 个文件 + 8 群数据），
但 `lib/path-map.js` 的 `DEFAULT_MAP` 里还留着一条。

**修复**：

- 删除 `{ key: 'shop', ... }` 这一项（**24 项 → 23 项**）
- 「人生清单」的说明从「小店菜单会读」改成「她的口味与偏好」——
  原来的说明引用了一个已不存在的功能

**验证**：

```bash
node -e "import('./lib/path-map.js').then(m=>{
  const keys = m.DEFAULT_MAP.map(x=>x.key);
  console.log('条目数:', keys.length);      // 23
  console.log('含 shop:', keys.includes('shop'));  // false
})"
```

全库扫描确认无其它残留：插件 js/json、前端 client/、任务中心 tasks.json
都搜不到「小店」；目录本身也不存在。

---

## [3.18.0] - 2026-12-06

### 新增 — 路径管理器

设置页新增独立一页 **「路径管理」**，以**功能**为主键列出「哪个功能存在哪个路径」。

**24 项功能，分 4 组：**

| 分组 | 项数 | 内容 |
|---|---|---|
| 人格 | 7 | 角色卡 / 规则 / 人格配置 / 事实库 / 人生清单 / 黑话本 / 模板 |
| 数据 | 6 | 日记 / 积分 / 小店 / 关系 / 群记忆 / 任务中心 |
| 素材 | 5 | 事件库 / 场景 / 美图库 / 输出 / 归档 |
| 系统 | 6 | 工作区根 / 运行时 / Bot 目录 / qqbot 数据根 / 扩展数据 / 扩展包（只读） |

**三个端点：**

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/bnnbotbox/paths` | 返回 24 项功能路径 |
| POST | `/bnnbotbox/paths` | 改路径（白名单键） |
| POST | `/bnnbotbox/paths/ensure` | 一键创建缺失目录 |

**三层优先级**：环境变量 > 用户配置（`state/paths.json`）> 自动推导。

**占位符**：`{WS}` 工作区根、`{RUNTIME}` 运行时根、`{gid}` 群号、`{persona}` 人格名。

### 修复 — 工作区分区后的路径推导

工作区从 `{WS}/Bot/` 改成 `{WS}/01-运行时/Bot/` 后，多处路径推导失效：

| 问题 | 修法 |
|---|---|
| `WORKSPACE_ROOT = dirname(dirname(DATA_ROOT))` 算错 | 改成逐层向上找 `Bot` 目录 |
| `~/.dsh-qqbot` 字面量（5 处） | 改成空串走推导链 |
| `process.cwd()` 依赖（进程 cwd ≠ 工作区） | 加「工作区候选」提前 |
| 169 处硬编码 `/sdcard/DSH/Bot` | 批量替换成新路径 |

### 修复 — `token` 类型 bug 导致 paths 端点恒 403

```js
const token = settingsToken();   // 字符串
const expect = String(token() || '').trim();  // ❌ token() 抛 TypeError
catch { return false; }                        // ❌ 异常被吞，永远 403
```

**现在**：`String(token || '')`。

### 修复 — 静默失败治理（5 处高风险守卫）

| 函数 | 问题 |
|---|---|
| `isEngineAlive()` | 决定是否接管调度，异常时静默 false |
| `isEngineDriving()` | 同上 |
| `allowedImagePath()` | 安全守卫，异常时静默拒绝无日志 |
| `isQqAgent()` | 决定是否注入，异常时静默 false |
| `isValidQqbotRoot()` | 路径判定，异常时静默 false |

**改法**：行为不变（仍是保守值），但异常时打 debug 日志。

### 新增 — 开源上架资源

- `locale/zh.json` + `locale/en.json`（插件管理页显示中文标题）
- `icon.svg`（插件图标）
- `package.json` 补 `./locale/*.json` 和 `./icon` 导出

### 文档

- `docs/插件开发规范.md`
- `docs/插件开关规范.md`

---
## [3.15.0] - 2026-12-03

### Added — L1 功能总开关（按《插件开关规范》实现）

`enabled: false` 现在的语义是**停掉一切业务**，只保留设置面板。

之前的行为是「只让 persona/memory 模块不启动」，但**任务中心的 9 个任务配置还在**
⇒ 每 tick 判定到期 ⇒ 每次都写一条 `unknown-run` 跳过日志。

实测证据（关掉 enabled 后的当天）：

| 任务 | 空转次数 |
|---|---|
| `plugin-r4-own-time` | 47 |
| `plugin-life-stream` | 21 |
| `plugin-memory-callback` | 15 |
| `plugin-r4-heartbeat` | 13 |

纯烧 FUSE 写盘，零诊断价值。

### 修法（四件事，缺一不可）

1. **主动摘除任务中心执行器** —— 新增 `unregisterPluginTasks()`，
   从 `globalThis[Symbol.for('dsh.taskcenter.registry.v1')]` 里删掉本插件的 8 个 run 键
2. **设置面板无条件挂载** —— 用模块级 `settingsRouteInstalled` 防重复注册
   （`installSettingsRoute` 内部的 `installed` 是局部变量，两次调用会各自注册 ⇒ duplicate route）
3. **业务逻辑全部在 enabled 之后** —— persona/memory/ensureDefaultPersona 都不执行
4. **路径桥照写** —— 扩展包要靠它定位数据，关掉插件也不能让它们瞎猜

### 验证

新增 `test/r4/r4-master-switch.mjs`（6 条断言）：
- `apply` 返回 `undefined`（cordis 要求，返回对象会被当 effect 抛 TypeError）
- 任务执行器全部摘除
- persona/memory 模块未启动
- `enabled=true` 不走关闭分支

### 相关

- 规范文档：`Bot/文档/开发手册/插件开关规范.md`
- 同批修的 `zz-central-scheduler.mjs`：`unknown-run` 不再写 journal（只 warn 一次）
## [3.14.0] - 2026-12-03

### Fixed — 设置面板五处真 bug（逐字段写测试时全部暴露）

对 54 个设置项逐个做「写入 → 读回 → 比对」测试，暴露出 5 个问题，全部修复：

#### ① memory 字段永远存不进去（最严重）

`save()` 把 `source: 'memory'` 的字段写进 `next.memory = {...}`（嵌套），
但 `config.js` 的 `resolveConfig` 是 `resolvePersona(input)` / `resolveMemory(input)` ——
**两个都只读顶层 input**，根本不看 `input.memory`。

后果：
- 面板显示「保存成功」，patch yml 里也确实写了，但读回来是旧值
- 每保存一次就多一层 `memory:` 嵌套，越滚越脏
- 实测 patch yml 里同时存在顶层 `maintenanceEveryMs: 21600000` 和
  嵌套 `memory: { maintenanceEveryMs: 10800000 }`，读取走顶层 ⇒ 永远读旧值

修法：所有字段**一律写顶层**，并主动 `delete next.memory` 清掉历史污染。
`source: 'memory'` 只表示「这个键归 memory 模块管」，不是「要写到嵌套对象里」。

#### ② 保存后读回旧值（readResolved 用的是启动快照）

`installSettingsRoute(ctx, () => resolveConfigFn(rawConfig ?? {}))` ——
`rawConfig` 是 `apply()` 那一刻的入参快照，`configEditor.edit()` 写盘后它不会更新。

试过但**不可行**的两条路（记下来免得下次再试）：
- `ctx.get('configEditor').read(entry)` —— configEditor **只有 edit()，没有 read()**
- `ctx.fiber.entry.options.config` —— 实测不随 configEditor 写入更新

最终方案：新增 `lib/live-config.js`，**直接读磁盘 `cordis.patch.yml`**（configEditor 写的唯一落盘位置），
用极简 YAML 子集解析器抠出本插件那段 config，合并到快照上。读不到就回退快照。

#### ③ duration 类型字段写不进去

`sanitizePatch` 只认 `boolean` / `number` / 其它一律当 string，
于是 `kind: 'duration'`（`maintenanceEveryMs`，值本来就是毫秒数）落进 string 分支
⇒ 报「维护间隔 必须是字符串」。

修法：`duration` 按毫秒数值处理，与 `number` 同规则（含 min/max 校验）。

#### ④ 数组型字段读出来再存回去必失败

`distillGroupIds` / `autoCardIgnoreNames` 的**存储形态是数组**，
`pickFields` 原样返回 `[]`，前端文本框拿到数组渲染不出来；
写回时 `typeof [] !== 'string'` ⇒ 报「必须是字符串」。

修法：加 `array: true` 标记，`pickFields` 输出逗号字符串、`sanitizePatch` 接受
数组或逗号字符串并统一存成数组，形成闭环。

#### ⑤ 数值上限比 schema 默认值还小

`writeMaxBytesPerEntry` 的 `FIELDS.max` 是 20000，而 config schema 默认值是 **65536**
⇒ 面板显示得出来却存不回去。上限改为 262144。

### Added

- `lib/live-config.js`：磁盘配置读取（含极简 YAML 解析、失败回退）
- 测试从 50 条涨到 **67 条**，新增：duration 类型 / 数组双向转换 / pickFields 渲染 /
  所有 number 字段默认值在范围内 / memory 字段写顶层

### 验证

- 逐字段写测试：**54/54 通过**（修复前 50 通过 4 失败）
- 改值往返测试：**8/8 通过**（修复前 4/8）
- 全量测试：`npm test` 18/18、`test/r4/*` 全绿（settings-route 67/67）
## [3.13.0] - 2026-12-02

### Fixed — 设置页「读不到配置：缺少有效令牌」（真机事故）

**症状**：设置 → BnnBot 页显示「读不到配置：缺少有效令牌」，**刷新页面才好**。
触发条件：**引擎重启之后**（哪怕只是改了个无关插件、或点了保存让插件重启）。

**根因（两个叠加）**：

1. **口令不落盘**。`settingsToken()` 只把 `randomUUID()` 存在 `globalThis` 的 Symbol 上：
   - 插件热重载 → 同一进程，值还在 → 没事
   - **引擎重启 → 新进程，Symbol 没了 → 生成新口令**
   而设置页是浏览器里**已经加载好**的页面，它拿的还是旧口令。

2. **客户端只在口令为空时才握手**。`token()` 优先返回 `window.__DSH_BNNBOTBOX_TOKEN__`，
   只要它有值（哪怕是过期的）就**永远不握手**。403 之后只清 `handshaken`（本来就是空），
   `window` 上的旧值还在 ⇒ 一直用过期口令重试 ⇒ 页面卡死。

**修法（三层）**：

1. **口令落盘**：存到 `{DSH_HOME}/data/dsh-anti-ai-persona/state/settings-token.txt`（0600）。
   同一 DSH_HOME 下永远是同一个口令，引擎重启不再轮换。
   读失败/写失败降级成进程内随机值（安全边界不变，只是退回旧行为）。
2. **客户端以握手值为准**：`token()` 改成「握手值优先」，`window` 全局只当首屏省一次请求的快速路径。
3. **403 自动自愈**：`request()` 收到 403 就强制重新握手、换新口令**重试一次**，
   页面不刷新也能恢复。

**验证**：真机 curl 端到端 —— 旧口令 403 → 握手拿新值 → 新口令 200 且配置正常返回。
回归测试新增 4 条断言（口令落盘 / 磁盘值 == 当前值 / 是合法 UUID / 模拟重启后不变）。

## [3.12.0] - 2026-12-02

### 性能

- **session-map 加短路**（实测提速 1265x）

  `rememberSessionGroup()` 原来每个 pre-step 都「读整份 4.7KB → 合并 → 原子写」，
  而实测 **99.9% 调用 sid→gid 根本没变**（同一会话反复登记同一个群）。
  在 FUSE 上这套要 73.7ms，且每条入站消息都走一次。

  加短路：内存已知 + 磁盘 mtime 未变 → 直接返回。
  修正了两个导致短路失效的实现细节：
  - 写入后 `cache.mtime` 被重置成 -1（永远匹配不上）
  - 写入后没把映射同步进 `cache.map`（下次仍走完整路径）

  实测：首次 16.2ms → 重复 0.01ms。

### 新增

- **`duration` 控件**：设置页的时间项不再显示裸毫秒数

  | 毫秒值 | 显示 |
  |---|---|
  | 21600000 | **6 小时** |
  | 86400000 | **1 天** |
  | 5400000 | **90 分钟** |

  自动选最大可整除单位，右侧灰字补 `= 21600000 ms` 和 `默认 6 小时`。
  自动排序从大到小试（从小到大试会先撞上「分钟」）。

### 修复

- **情绪自强化负反馈**（插件侧早已删除，扩展包副本没跟着改）
  已对齐，energy 不再被无谓扣减。

- **情绪恢复机制**：
  - 日级恢复：跨天把 energy/composure 拉回基准（跨 1 天 0.75，跨 3 天 0.55）
  - 时间驱动回归：按经过小时数朝中性靠（不依赖对话信号）
  - 回归不再依赖信号：心跳出站时也走恢复（长时间无人说话时唯一会跑到的路径）

### 验证

插件测试 21/21 · 语法全通过

---
## [Unreleased]

## [3.10.0] - 2026-11-30

> 时间感知 + 场景接入 + 一处自强化负反馈的修复。

### 修复：energy 自强化负反馈（真 bug）

`mood-life.js` 里有一条 `todayLifeCount > 3 → energy 扣减`（封顶 -0.15）。

实测后果：**四个群的 energy 全部长期固定在 0.10**。

```
生活流产出多 → todayLifeCount 涨 → energy 扣到 0.10
    ↑                                    ↓
    └──── 仍每小时照常产出 ←── energy<0.3 → 判 rest
```

`rest` 本身也算一条产出 ⇒ 闭环：她把自己拖到「没力气」，再因为「没力气」继续产出「在休息」。

**判据本身就不对**：`todayLifeCount` 度量的是系统跑了多久，不是她有多累。
一小时一条是调度器心跳，不是体力消耗。已删除该扣减分支。

### 新增：own-time 注入真实时刻

原来一天触发 4 次，每次都是同一句「现在是你自己的时间」，**不含任何时间信息**。

现在带时段 + 具体钟点：

```
【现在是你自己的时间】现在是清晨，07:20。阳光斜着铺进黄金庭院的长廊，露水还没干。
没人找你，也不用回谁。
可以去厨房看看面糊发得怎么样了，或者挑一条配今天心情的发带。
```

五个时段各有乐土场景（清晨 / 午后 / 傍晚 / 深夜 / 凌晨）。

### 新增：场景数据接入

`own-time` 可读 `{WORKSPACE}/Bot/场景/<name>/` 的场景描述与场所人物。

**关键设计**：插件与扩展包是两个独立安装单元，插件**不能 import 扩展包代码**。
但场景目录是**纯数据**（md + json，零 .mjs），读素材不构成包依赖。

新增 `lib/persona/r4/scenario-bridge.js`（最小读取器，与扩展包 `lib/scenario/` 有意重复）。

无场景数据时**完全退回内置文案**，行为与之前逐字一致。

### 重构：own-time 收编任务中心

`startOwnTime()` 新增可选 `hooks.registerExecutor`：

- 有引擎 → 登记 `r4-own-time`，**不建周期定时器**（只留 5s 启动补跑）
- 引擎缺席 → 降级为原来的 10 分钟定时器（行为逐字不变）

与 `r4-heartbeat` / `r4-extract` 同一种形态。

**只改「多久检查一次」，不动它自己的四道闸门**（enabled / 时段 / 日上限 / 间隔）。

### 同步

部署 R10 到生产（`semantic-recall` 的 memory-tier 冷热记忆重排此前一直在仓库没上线）。

## [3.9.0] - 2026-11-29

### 生存机制四件套（R10）

- 详见仓库提交记录


## [3.5.0] - 2026-11-26

### Added — R8 二跳发散思维 + 自我感知/学习/进化

#### S0 二跳发散思维进人格层（核心诉求）

「不管什么状态，主动注入还是被动注入，都能像人一样发散思维思考」。

- 关键认知：发散必须进**人格层** `getMemoryRecall`（挂载在 `system-prompt/assemble`，所有回合统一注入点），不是扩展包层的 pre-step 钩子
- `semantic-recall.js` 新增 `associateHits()` 纯函数：从第 1 跳命中提取关键词 → 再 search 关联一层 → 排除已命中 id
- 280 字预算不变、输出契约 `{text,used,present}` 不变、跨群隔离不变
- 永不抛错，发散失败自动回落单跳；可配置关闭（`memoryRecallAssoc=false`）

#### S8 自我感知 / 自我学习 / 自我进化（B 档建议式）

三个纯函数，零写文件，决策靠算法不靠 LLM：

- `mood-self-report.js` — 极端状态强化（mood 偏离分级措辞）
- `preference-behavior.js` — 偏好→行为映射
- `evolution-proposal.js` — 进化提案（白名单 5 项 / 黑名单 9 项 / 四道护栏）

白名单：回复长度、表情频率、语气词、口头禅、主动说话频率。
黑名单：名字/身份、核心性格、关系定位、价值观、角色卡。

### 验证

- mock-semantic-assoc 14/14（二跳发散：关联、排除、跨群、契约、预算、回落、开关）
- mock-semantic-recall 23/23（契约回归无破坏）
- mock-r8-evolution 83/83（自我进化）
- 端到端：真实记忆数据下召回 + 二跳关联正常

## [3.4.0] - 2026-11-24

### Fixed — R6.4 情绪向中性回归（真 bug）

#### connection / composure 恒 0

**症状**：八维情绪里 connection 和 composure 长期停在 0（中性应为 0.5）。

**根因**：`drift()` 对「无信号的维度」直接 `continue` 跳过，不做任何回归。
这两个维度只靠对话信号驱动（"想说话/安静"→connection，"紧张/从容"→composure），
信号稀疏，一旦被某次负信号压低（反复 clamp 到 0），就永远停在那里 ——
即使她最近根本不紧张、不安静。

**修法**：给 drift() 加 `REVERT_RATE=0.02` 的向中性回归。
- 有信号的维度：EMA 推进 + 极轻微回归
- 无信号的维度：只朝 0.5 轻轻靠一点
- 远小于 ALPHA(0.25)，不会淹没真实情绪信号

### Added — 情绪历史（R6.4）

新增 `mood-history.js`：每天一份八维快照，保留 30 天。
- `writeAxes()` 写成功后顺带记录（幂等，同一天覆盖写）
- `readHistory()` 读最近 N 天趋势
- `pruneOld()` 自动清理超 30 天的
- 文件：`state/mood-history/YYYY-MM-DD.json`（每个 <1KB）

### 验证

- `mock-r64-mood.mjs`（扩展包侧）：17 条断言
  - 向中性回归（connection/composure 从 0 回升）
  - 情绪历史快照写入/读回/清理
  - 情绪参与接话决策（默认关，moodBias ±0.1）
  - /状态 命令（owner gate + 人话输出）
- 更新 `mock-mood.mjs` 一条断言（无信号从"不改变"改为"轻微回归"）
- 插件测试 18/18，全量回归 **10/10**


## [3.3.1] - 2026-11-24

### Fixed — R6.2 三处「静默失效」

R6.2 的语义召回写完后**从来没真正生效过**。三处接线全断了，而且都不报错。

#### ① 配置没传到 recall host（最严重）

`lib/persona/index.js` 创建 `createMemoryRecallHost` 时，只传了旧实现的那批字段（enabled / budgetChars / …），
**R6.2 新加的 5 个字段一个都没传**。

后果：`cfg.memoryRecallSemantic` 在 host 里永远是 `undefined`，语义召回走默认值——
**改配置根本不生效**，而且没有任何报错。

修法：补传 5 个字段。

#### ② lastUserText 没传 gid

语义召回要「按用户说了什么」检索，但调用是 `deps.lastUserText?.()` —— **空参**。
而数据是按群存的 ⇒ 永远拿到空串 ⇒ 召回退化成「无查询 → 返回空」。

修法：改成 `lastUserText?.(gid)`。

#### ③ 衰退报告没落盘

`onDecayReport` 钩子留了但没实现，决定「不灰度直接上」之后就没有事后回查的依据。

修法：按日期写 `{数据根}/.qqbot-extensions/data/记忆降级/<YYYY-MM-DD>.jsonl`，
一行一条，可 grep / 逐日审计。关掉：`memoryRecallDecayReport=false`。

### Added

- 插件侧 `recentUserTextOf(gid)`：读扩展包写入 globalThis 的「最近一条用户消息」。
  **插件与扩展包是两套加载体系，不能互相 import**，只能走 `globalThis` + Symbol
  （本项目 `recent-media` 已是同一做法）。改 Symbol 字符串时两边必须同时改。

### 验证

- `mock-recall-wiring.mjs`（新增，20 条断言）：
  - 配置 5 个字段都传了
  - `lastUserText` 传了 gid、无残留空参
  - globalThis 通道端到端打通（扩展包写 → 插件读 → 超时失效 → 私聊不记）
  - 衰退报告能落盘（目录 / 钩子 / appendFileSync / jsonl）
  - **ephemeral 会被衰退 / pinned 绝不衰退**（安全线）
- 插件测试 18/18，全量回归 **10/10**


## [3.3.0] - 2026-11-24

### Added — R6.2 语义记忆

**问题**：记忆召回以前是"读文件 + 字符预算（280 字）"。
你说"上次那个下雨天"，它不会去找"下雨"那条，只会找"最近 3 天"的。
聊得越久越觉得「她记是记得，但总记错重点」。

**现在**：本地 BM25 语义召回，三因子加权。

| 模块 | 职责 |
|---|---|
| `semantic-index.js` | SQLite FTS5 索引（建库/写入/BM25 查询/中文切分） |
| `decay.js` | 三档强度衰退（**只作用事件层**） |
| `semantic-recall.js` | 编排：查询 → 加权 → 拼文本（契约与旧实现一致） |

### 三个关键技术点（都是实测踩出来的）

1. **FTS5 的 unicode61 不切中文**
   直接 `MATCH '下雨'` 返回 0 条 —— 看着像功能不可用，其实是没分词。
   现在 `seg()` 把汉字拆单字、英文保整词、**去重**、过滤停用字。

2. **查询式必须先 split 再 join(' OR ')**
   直接拼字符串会因连续空格报 `syntax error near "OR"`（今天踩了两次）。

3. **双字验证降噪**
   单字匹配太宽（查"雨"命中"生日"的"日"）。
   现在要求原文里至少命中一个**双字**，否则直接丢弃（不是降权——降权仍会被选进 topK）。

### ★ 衰退只作用事件层（这条最重要）

记忆库有三层，性质完全不同：

| 层 | 内容 | 有时间属性 | 衰退 |
|---|---|---|---|
| 人物卡 `entities/people/` | 某人的档案 | ❌ 长期事实 | **绝不** |
| 群卡 `entities/groups/` | 群的基本信息 | ❌ 基本不变 | **绝不** |
| 事件 `events/` | 发生过的事 | ✅ 会过时 | **作用在这里** |

证据：`recentEventsOf()` 有 cutoff 按天过滤；`PersonCardIndex.find()` 没有任何时间过滤。

**把"她不吃香菜"降级成概要 = 她开始记错人**，所以绝不能一刀切。

### 三档规则

| 档 | 判据 | 规则 |
|---|---|---|
| `pinned` | 含「不/别/讨厌/喜欢/记住/生日/名字」等 | **永不降级**（十年后 strength 仍为 1） |
| `normal` | 默认 | 30 天开始降，降到 0.4 为止**不清零** |
| `ephemeral` | 短句/闲聊 | 7 天开始降，60 天归零 |

### 四条安全防线（因为决定不灰度直接上）

1. **md 文件永不修改** —— 只读它算强度，不写回
2. 归零后**不删除**，等人工裁决
3. 索引可随时丢弃重建（3000 条实测 <100ms）
4. 每次衰退产出报告，可事后回查

⇒ 最坏情况只是召回质量下降，执行一次重建即恢复。

### 配置（5 个新字段）

| 字段 | 默认 | 说明 |
|---|---|---|
| `memoryRecallSemantic` | `true` | 总开关，**关掉 = 完全走旧实现**（秒级回退） |
| `memoryRecallSemanticTopK` | `5` | 取几条 |
| `memoryRecallSemanticTauDays` | `30` | 时间衰减常数 |
| `memoryRecallDecay` | `true` | 衰退开关 |
| `memoryRecallDecayReport` | `true` | 是否导出降级报告 |

### 输出契约

与旧实现**完全一致**：`{ text, used, present: { person, group, events } }`
⇒ `memory-recall-host.js` 调用方无感，回滚只改配置。

### 验证

- `mock-semantic-recall.mjs`（新增）：**23 条断言**
  - 中文切分 / 查询式 / 停用字
  - **跨群隔离**（G1 查不到 G2，隐私红线）
  - **pinned 十年不降**（安全线）
  - 三档衰退行为 / 输出契约 / 永不抛错
- 插件测试 18/18
- 全量回归 **9/9**，mock 测试 **96/96**


## [3.2.2] - 2026-11-24

### Fixed

- **保存成功但用户看不见提示**（实测反馈：「点保存没反应」，其实已经存上了）。

  三个原因叠在一起：
  1. 提示渲染在**按钮下方** —— 手机上按钮贴着视口底边，提示直接落到屏幕外
  2. 只是普通彩色文字，不像「结果」
  3. 保存会重启插件 ⇒ 客户端模块重新求值、组件重新挂载 ⇒ `useState` 里的提示被清掉

  修法：
  - 提示移到**按钮上方**，做成带左侧色条的横幅（`role="status"` + `aria-live="polite"`）
  - 结果存到**模块级变量**，组件重挂载后仍能恢复（重启不再擦掉提示）
  - 保存成功后按钮文案变成「✓ 已保存」，给一个持续可见的状态

- **保存请求可能永远不返回**（插件重启时路由被拆，响应写不回去）。
  服务端加 6s 回执超时：超时回 `202 { pending: true }`（已提交、正在重启），
  而不是让浏览器干等；客户端 15s 超时后同样按「已提交」处理并提示刷新。

### 验证

- `test/r4/r4-settings-route.mjs` 20 → **29 条断言**，新增：
  - 慢保存（永不 resolve）→ 202 且带 `pending` 标记，等待不超 8s
  - 保存被宿主拒绝 → 500 且**如实回报**错误文本
- 客户端结构自检 8 项：提示在按钮之前、`role="status"`、`aria-live`、
  跨重挂载保留、fetch 超时、202 当成功、ModuleLoader 格式、id=包名


## [3.2.1] - 2026-11-24

### Fixed

- **设置页能打开但读不到配置（HTTP 404）**。3.2.0 的端点用
  `ctx.get("webServer")` 拿服务，而 Cordis 的服务代理在服务**未声明进 inject**
  时会直接抛：

  ```
  cannot get property "webServer" without inject
  ```

  这个异常被 apply 的 try/catch 吞掉了，所以现象是：**设置页正常出现，
  但 `GET /api/bnnbotbox/config` 返回 404**，页面上显示「读不到配置」。

  改为 `ctx.inject(["webServer"], (webCtx) => { ... })` —— 子 fiber 在服务就绪时
  激活，插件卸载时自动清理路由。

- **口令改为跨插件重启存活**（`globalThis` 上的 symbol 槽）。
  原实现每次 apply 重新生成口令，而保存配置会重启插件 ⇒ 存一次之后页面上的
  口令立刻失效，第二次保存必然 403。现在同一宿主进程内口令不变。

### Changed

- 口令注入改用 DSH 的正规机制 `webserver/index-inject` 事件
  （`{ kind: "global", name, value }`），不再用 `tapIndex` 做 HTML 字符串替换。
  宿主侧实现见 `dsh-client-web`：`case "global": globalThis[row.name] = row.value`。
- 端点逻辑拆成 `createHandler({ readResolved, save, token })`，可脱离 Cordis 单测。

### 验证

- `test/r4/r4-settings-route.mjs` 扩到 **25 条断言**，新增：
  - 断言安装走 `ctx.inject(["webServer"])` 而**不是** `ctx.get`（把这次的坑钉死）
  - 断言口令跨调用稳定（模拟插件重启）
  - 断言口令以 `kind: "global"` 注入页面
  - 405 / 坏 JSON / 空补丁 / 未知字段 四条拒绝路径


## [3.2.0] - 2026-11-24

### Added

- **DSH 设置面板里的配置页**（设置 → BnnBot 记忆与人格）。

  之前这个插件在手机上**没有任何界面**：52 项配置只能手改配置文件。
  查清原因后才知道，DSH 的设置条目不是按 Config schema 自动生成的 ——
  每个插件要自己写一个客户端页，注册进 `settings.section` slot
  （QQ 机器人那页是 617 KB 手写客户端 + 约 40 个自定义 API）。

  本次新增：
  - `client/settings.js`：客户端页，注册 `settings.section`（id=bnnbotbox, order=30）
  - `lib/settings-route.js`：宿主端点 `GET/POST /api/bnnbotbox/config`
  - `package.json`：补 `exports["./client"]` 与 `dsh.client`（platform/immediately/inject）

### 设计取舍

- **只暴露 8 项常用配置**（总开关 / 自动建档 / 记忆召回 / 记忆沉淀 / 主动说话 /
  写操作仅主人 / 记忆目录 / QQ 数据根）。其余 44 项是调优旋钮，放出来只会让人不知道填什么。
- **保存走 `configEditor.edit()`**，绝不自己读写 `cordis.patch.yml`
  （那是用户的文件，含别的插件、注释和 `!!js` 表达式）；
  宿主负责校验、串行化、并拒绝被上层覆盖的值。
- **两道鉴权**：口令在 apply 时随机生成、经 `webServer.tapIndex()` 注入 index.html，
  客户端从全局变量取出后放请求头；另加「仅本机回环」检查。缺一即 403。
- **未知字段直接 400**，不静默丢弃 —— 免得用户以为存上了。
- 保存会让插件重启（这些字段不是 `volatile`），页面如实提示，不假装悄悄生效。

### 验证

- `test/r4/r4-settings-route.mjs` 新增 20 条断言：回环/令牌鉴权、字段白名单、
  类型校验、未知字段拒绝、GET 返回当前值、POST 走 configEditor 且保留未改动字段
- 客户端模块结构自检：ModuleLoader 格式、id=包名、react 来自模块表、注册 slot 正确

> 注：3.1.4 把 `Config` 放进 default 导出，让宿主能读到 schema（状态 schema 而非 absent）。
> 但那只解决「配置能被校验」，不解决「配置有界面」—— 界面靠本次新增的客户端页。


## [3.1.4] - 2026-11-24

### Fixed

- **DSH 设置面板里本插件无法配置（状态 absent）**。

  DSH 的 `Loader.unwrapExports()` 是：

  ```js
  exports = exports.default ?? exports;
  ```

  也就是说 **只要模块有 `default` 导出，宿主就只认 `default`**，named 导出完全不看。
  我们的 `default` 原来是 `{ name, inject, apply }` —— 没有 `Config`，于是宿主
  `configOf(plugin)` 拿到 `undefined` ⇒ 该条目状态为 `absent`，**52 个配置项在界面上一个都看不到**，
  而且没有任何报错。

  现在把 `Config` / `resolveConfig` 放进 `default`（named 导出保留，兼容其它调用方式）。
  离线复现宿主的投影逻辑验证过：旧形态 → `absent`；新形态 → `schema`（52 字段）。

### Added

- `test/run-all.mjs` 新增 5 条断言，锁住「default 必须带 Config 且是原生 Schemastery schema」：
  default 存在、default.Config 存在、与 named 同一个、`Symbol.for("schemastery") === true`、
  以及 `isNativeConfigSchema` 的三项条件（symbol / type / meta）。

> 这个坑值得单独记：它**不会报错**，只是让配置在 UI 上凭空消失。


## [3.1.3] - 2026-11-24

### Fixed

- `explicitPersonaForGroup()` 的返回值**没过别名归一化**（P3）。
  状态文件里存的是别名（如「爱莉」）或带 `.md` 的文件名时，
  下游拿到一个「不是任何卡名」的字符串 —— 按名字找卡找不到，且没有任何提示。
  现在用本模块已有的 `catalogFor().aliases`（角色卡 + `persona-aliases.json`）归一：
  精确名 → 别名（大小写不敏感）→ 解析不到返回空串（交给调用方回落默认）。

### 说明

- 与扩展包 1.0.61 的改动配套：两边现在用同一套「解析不到就返回空 / 由调用方回落默认」的语义，
  不再出现「一边静默假装成功、另一边以为没设置」的分歧。

## [3.1.2] - 2026-11-24

### Added

- `assets/default-persona/规则/00-安全规则.md`：内置最小默认人格原本只有角色卡 + 配置，**缺规则文件**。
  而扩展包 `lib/io/persona-store.mjs` 的 `composePrompt()` 要求规则里包含 8 个安全标记
  （`P0 ` / `P0M ` / `P0O ` / `P0C ` / `P0R ` / `P0G ` / `P0T ` / `P1Q `），
  缺了会导致全新安装的「人格切换 → 刷新」直接失败（`规则缺少安全标记 …`）。
  现在随包提供一份**通用最小规则**（883 字，8 个标记齐全，不含任何个人信息），
  由启动自愈一起铺到 `{dirname(qqbotDataRoot)}/人格/规则/`。

- **启动自愈不再往已有配置里塞占位人格**：原实现是「逐个文件缺失就补」，
  导致已经有自己角色卡的用户重启后仍被塞进一张「小忆」，删掉下次还会长回来。
  现改为按「是否已有可用内容」分流：
  · 一张角色卡都没有 → 全量铺（卡 + 配置 + 规则）
  · 已有角色卡 → 只在 `规则/` 完全为空时补一份最小规则，**绝不塞卡**
  · 卡和规则都有 → 什么都不动，返回 `reason: existing-persona`
### 说明

- 内置角色卡「小忆」928 字，满足 `validatePersonaText` 的 ≥300 字要求，验证为有效人格
- 实测全新环境：铺完人格 + 规则后 `composePrompt` 成功（1865 字符 / 人格=小忆）
- 想写自己的规则：往 `人格/规则/` 继续加 `.md`，按文件名顺序合入；但 8 个标记必须保留

## [3.1.0] - 2026-11-21

R5.4 心理状态从 **四维扩展到八维**，并按 v3 方案做了死代码清理。

### Added

- **`lib/persona/r4/mood-official.js`（新）** —— 官方心理数据适配层。
  按铁律「先查官方，别自己造」，八维里的**亲近度 / 耐心 / 自信**不自己算，
  直接读 qqbot 官方数据：
  - `closeness` ← `.qqbot/attitude.json` 的 `a` + `affinity.json` 的 `strength`，
    用官方同一个 `R(F) = 1 + 2F` 归一化（**不硬编码 `a/3`**，不同熟识度范围不同）
  - `patience` ← 官方 `attitude.lastDelta`（负值=态度变差）
  - `confidence` ← 官方 `attitude.level`
  - `focus` ← 派生：`0.5 + (energy−0.5)×0.6 + (0.5−忙度)×0.4`
  - 全部**只读**官方文件，60 秒进程缓存，读不到降级 0.5 不抛

- **八维分三层**：情绪层（mood/energy/connection/composure，自己算）+
  关系层（closeness/patience/confidence，读官方）+ 派生层（focus，不落盘）。

- **注入分层配额**：情绪层最多 2 条、关系层最多 1 条。
  防止关系层偏离持久、永远压过情绪层（否则每轮都说「挺亲近」，单调）。

- **素材分节真值解析**：`mood-life.js` 新增 `parseSectionTruth()`。
  `Bot/事件库/*.md` 的 140 条素材按「## 分节标题」人工分成 8 类，
  **标题就是真值标签**。实测：带标题准确率 **100%**（140/140），
  词表回退 77.9%（旧实现同样场景实测 68.8%~79.6%）。

- **测试 5 个新文件**（维护侧）：`mock-mood-axis`(47)、`mock-mood-life`(24)、
  `mock-mood-official`(25)、`mock-mood-store`(13)、`mock-mood-integration`(13)。

- `lib/persona/r4/mood-axis.js` 新增 `applyRelation()` / `refreshDerived()`；
  `mood-store.js` 新增 `isFullV8()`。

### Changed

- **状态文件切换为八维，不做兼容迁移**（用户要求「不要临时方案」）。
  读到不是完整八维的文件 → 视为空状态重新累积。
  代价：上线后前 3 轮不注入（`MIN_SAMPLES=3`），一次性成本。
  旧文件已备份为 `state/archive/mood-axes.v4.bak.json`。

- **诊断字段扩到八维**（`feature-diag.jsonl` 的 `detail`），
  面板与工具无需改动（只加字段不改结构）。

- 注入文本 3 条 28 字 / 8 条 51 字，稳定在 90 字预算内。

### Removed

- **`lib/persona/r4/mood-tint.js` 删除**（死代码）。
  实测：4 个导出里 `tintOf` / `moodTintText` / `readMoodTint` **全文 0 使用**；
  唯一还在调的 `advanceMoodTint` 挂在心跳 wake 通道，而
  `heartbeat_config.generation_mode` 默认 `'legacy'` ⇒ 那条路实际不跑。
  wake 通道改为内联调用八维 `advanceMood` 逻辑。

- **`mood-store.js` 的两条迁移分支删除**：`LEGACY_FILE` / `migrateLegacy()` /
  `mood-tint.json` 读取。不再永久背着兼容分支。

- **`src/r4/mood-tint.ts` 删除**（对应 lib 侧清理）。
  同时在 `src/r4/index.ts` 顶部加说明：`src/` 不是运行时真相、已与 `lib/` 分叉、
  本插件无 tsconfig 无 build 脚本 ⇒ **不要去同步两者**。

- 测试 `run-mood-tint.mjs` 归档（测的模块已删）；
  `run-inject-integration.mjs` 改用固定文本模拟 `getMoodTint` 返回
  （该测试只验证注入链路，不验证算法）。

### Fixed

- **`focus` 派生公式 bug**（测试抓到的真 bug）：原公式
  `energy×0.6 + (1−忙度)×0.4` 在中性状态（energy=0.5、不忙）算出 **0.7**
  ⇒ 虚假偏离 0.2，导致「全中性也要注入一句『挺专注』」。
  根因：`(1−忙度)` 衡量的是「不忙」不是「专注」。改为围绕中性值的加权偏移。
  同时修：无忙碌数据时按「未知=中性 0.5」，不再假设她不忙。

- **问句信号被短句负信号抵消**：`「你好吗？」` 同时命中「短句 −0.25」和
  「问句 +0.1」⇒ 净 −0.15，问句明明是积极信号。问句加成改为最低 0.25。

### Docs

- 新增 `Bot/维护/01-开发规范/心理状态架构说明.md`
  （八维定义、数据流、官方契约、注入链路、扩展方式、已知限制）。
- 方案文档：`R5.4-八维心理状态-工业化全方案-v3.md`。

### 验收

```
插件测试        45/45 文件通过
维护全检        8/8 项
mock 测试       74/74
素材准确率      100%（140 条真值）
注入预算        ≤90 字（极端状态 29 字）
死代码          0（全库无 mood-tint 引用）
零硬编码        0 处
```

---

## [3.0.0] - 2026-11-20

首个合并版本：`dsh-anti-ai-persona` v2.6.0 + `dsh-qq-memory` v0.1.4 → `dsh-bnnbotbox`。

### Added

- **合并为单包**：人格 + 记忆一体化，部署从 2 个包变 1 个
- **`lib/shared/atomic.js`**：统一原子写（取两套长处：唯一 tmp 名 + fsync）
- **`lib/shared/paths.js`**：统一路径推导（多级兜底，零硬编码）
- **`lib/config.js`**：合并配置（persona 为主，memory 补缺）
- `eventsDir` 配置项：允许显式指定生活素材目录

### Changed

- **消除 `inject: ['persona']`**：memory 不再依赖 persona 服务的启动时序
  - 合并前 memory 的 fiber 因等 persona 而长期 PENDING
  - 现在改为同一进程内直接传实例
- **`inject` 收敛**：`['systemPrompt', 'llm']` + `['persona','tools','llm']` → `['systemPrompt','llm','tools']`
- **数据根解析统一**到 `shared/paths.js`
  - 原两套各自实现，现在一套
- **`dataRoot` 默认改为** `{DSH_HOME}/data/bnn-botbox`
  - 兼容：旧目录 `dsh-anti-ai-persona` 存在时自动沿用（老数据不丢）

### Fixed

- **3 处硬编码作者路径**（开源红线）
  - `persona/paths-runtime.js` 的 `push('{WORKSPACE_ROOT}/Bot/dshqqbot')`
  - `memory/index.js` 的同上
  - `persona/r4/config.js` 的 `events_dir` 默认值
  - 全部改为环境变量兜底 + 运行时推导
- **`events_dir` 不再写死**：由主入口从 `qqbotDataRoot` 反推 `{WORKSPACE}/Bot/事件库`

### Removed

- 两套重复的原子写实现（合并为 shared）
- 两套重复的路径推导实现（合并为 shared）


### Added (重构补充 2026-11-20)

- **`shared/atomic.js` 完整能力**：Buffer 写、mutateJsonAtomic、readJsonSafe/readTextSafe
  - 统一了原本 3 套实现（persona/memory/死代码）
  - 保留所有历史签名（writeJsonAtomic 返回 bool、atomicWriteText 返回 {ok}）
- **`shared/paths.js` 分层解析**：`resolveQqbotRootTiered` / `hasQqbotDir` / `expandHomeSafe`
- r4-bridge 测试（20 个断言，此前 23KB 代码零覆盖）

### Changed (重构补充)

- persona 的 `paths-runtime.js` 改为适配层（96 行 → 84 行），发现逻辑委托 shared
- 16 处 atomic import 改指 `shared/atomic.js`

### Removed (重构补充)

- `lib/persona/r4/atomic.js`（143 行，已并入 shared）
- `lib/memory/store/atomic.js`（48 行，已并入 shared）


### Migration

- 数据：无需迁移（自动沿用旧目录）
- 配置：两条 `- id:` 合并为一条 `- id: bnnbotbox`
- 回滚：保留旧插件目录，配置改回即可

---

## 前身版本

合并前的两个插件各自的历史：

### dsh-anti-ai-persona 2.6.0

- 四维心理状态（R5.4）：mood/energy/connection/composure
- 生活联动：时段基线 + 素材层 + 外部状态层
- 双路信号：情绪词 + 对话特征（长度/问句/省略号/间隔）
- 心跳主动开口、关系等级、新人识别、小脾气
- 画像抽取与注入（16 源 + 1000 字熔断）

### dsh-qq-memory 0.1.4

- 按群物理隔离的长期记忆
- 人物卡 / 事件卡自动建档
- `qq_memory` 单工具多 action