# dsh-bnnbotbox

![version](https://img.shields.io/badge/version-3.16.0-blue)
![license](https://img.shields.io/badge/license-MIT-green)
![platform](https://img.shields.io/badge/platform-Android%20%7C%20Linux-lightgrey)


QQ 机器人的人格与记忆一体化插件，为 [DeepSeek Harness](https://github.com/deepseek-ai) 设计。

**她住在你的 QQ 群里**：有稳定人格、记得住人、会主动说话、表情包和贴纸都看得懂。

<p align="center">
  <img src="docs/screenshots/03-chat.jpg" width="46%" alt="群聊对话：@她之后的自然回复">
  <img src="docs/screenshots/04-status.jpg" width="46%" alt="~ 命令查看她的当前情绪状态">
</p>

> 左：@ 她之后的自然回复（会引用你上一条）。右：`/状态` 看她的八维情绪。

---

## 30 秒跑起来

如果你已经把 DSH 装好了，一条命令：

```bash
dsh plugin --profile web add dsh-bnnbotbox
```

然后在 DSH 设置 → **BnnBot 记忆与人格** 里配 8 项常用开关（记忆、自动记人、主动说话…）。

> 还没装 DSH？先看 [BnnBot-Suite](https://github.com/Bnnforce/BnnBot-Suite) ——
> 那里有从零开始的一键安装，包含 QQ 机器人申请步骤。

---

## 它能做什么

| 能力 | 说明 |
|---|---|
| **稳定人格** | 角色卡 + 规则，换群可以换人格，每个群互不干扰 |
| **记得住人** | 人物卡自动建档，越聊越熟；语义召回按"相关度 × 时间 × 重要度"选记忆 |
| **主动说话** | 按时间窗自己开口（一天最多 3 次），不会刷屏 |
| **看得懂** | 表情、贴纸、图片、引用回复都能理解 |
| **有边界** | 8 个安全标记强制在规则里，做不到不让装 |

---

## 为什么是纯 Markdown

她的人格卡、记忆、素材**全是 `.md` 文件**，在 `人格/` 目录下：

```
人格/
├── 角色卡/      她是谁
├── 规则/        什么能做、什么不能
├── 事实库/      她认识的作品（每部一个 md）
├── 人生清单/    想做的事
└── 黑话本/      群里的梗
```

**好处**：你能直接打开改，能用 git 管理，能备份，也能看明白她为什么这么说话。
不用数据库、不用跑迁移、不用怕"导不出来"。


> 由 `dsh-anti-ai-persona`（v2.6.0）与 `dsh-qq-memory`（v0.1.4）合并而来。

> 🔒 **这个插件会处理个人数据**（群友昵称、openid、生日、人物画像、聊天内容）。
> **装之前请先读 [`PRIVACY.md`](PRIVACY.md)** —— 存哪、谁能看、会不会上传、怎么关、怎么删，都写在那里。
>
> 🚀 **机器上什么都没有也能跑**：人格卡、配置、数据目录全缺时，插件照常启动并降级
> （缺什么打 warn，后台心跳自动关闭）。验证方法：`node test/install/fresh-env.mjs`

---

## 功能

### 人格（persona）

| 能力 | 说明 |
|---|---|
| **四维心理状态** | 心情 / 精力 / 联系感 / 从容度，随对话缓慢漂移 |
| **生活联动** | 时段基线（早/午/晚/深夜）+ 生活素材 + 外部状态（心跳/独处）|
| **心跳主动开口** | 静默一段时间后自己找话聊 |
| **关系与新知** | 关系等级、新人识别、小脾气状态机 |
| **画像抽取** | 从对话中沉淀用户偏好，写入画像文件 |
| **Prompt 注入** | 16 个注入源 + 1000 字熔断预算 |
| **情绪恢复** | 日级恢复 + 时间驱动回归（见下）|

### 情绪会自己恢复（2026-12-02 新增）

八维数值不是只降不升的。恢复分三层，对应人的三种节律：

| 层 | 时长 | 驱动 | 涉及维度 |
|---|---|---|---|
| 短期情绪 | 分钟~小时 | 对话信号 + 回归 | 心情 / 联结 |
| **日节律** | **天** | **睡眠/时间** | **精力 / 从容** |
| 长期漂移 | 周~月 | 关系数据 | 亲近 / 耐心 / 自信 |

**关键认知**：人的「体力」是睡一觉就满，不是靠聊天攒出来的。
所以 `energy` 必须有日级恢复，否则一天下来必然崩。

### 记忆（memory）

| 能力 | 说明 |
|---|---|
| **群记忆隔离** | 按群物理隔离，物理目录不互串 |
| **人物卡 / 事件卡** | 自动建档 + 手动沉淀 |
| **单一工具入口** | `qq_memory` 多 action（search/read/list/remember/update/forget）|
| **跨群通用** | 全局卡 + 群内卡两级 |

---

## 安装

### 前置要求

| 项 | 版本 |
|---|---|
| DSH | >= 0.2.2 |
| Node.js | >= 20 |

### 1. 放入插件目录

```bash
{DSH_HOME}/plugins/dsh-bnnbotbox/
├── lib/
│   ├── index.js          主入口
│   ├── config.js         合并配置（persona + memory 单一 schema）
│   ├── persona/          人格模块
│   ├── memory/           记忆模块
│   └── shared/           公共层（atomic / paths / bootstrap-persona）
├── assets/
│   └── default-persona/  ★ 内置的最小默认人格（小忆）
│       ├── 角色卡/小忆.md
│       └── persona-config.json
├── node_modules/         依赖（pnpm 安装）
├── cordis.patch.yml      加载声明
└── package.json
```

> ⭐ **本仓库自带一个人格**：`assets/default-persona/` 里的「小忆」。
>
> 它是一个**最小可用的人格**（一个名字 + 基本说话方式 + 硬规则），
> 目的是让全新安装**开箱就有身份**，而不是空着。
>
> **首次启动时**会自动复制到 `{workspace}/Bot/人格/`（**只在缺失时复制，绝不覆盖已有文件**）。
> 想换成自己的角色：把卡放进 `人格/角色卡/<名字>.md`，
> 再把 `人格/persona-config.json` 的 `defaultPersona` 改成那个名字即可。
>
> ⚠️ 它只是占位符，**不是**某个二次元角色。有版权顾虑就自己写一份。

### 2. 挂到 profile

```bash
dsh plugin add /path/to/dsh-bnnbotbox
```

或在 `{PROFILE}/package.json` 的 `dependencies` 里加：

```json
"dsh-bnnbotbox": "link:/path/to/dsh-bnnbotbox"
```

---

## 配置

有两种方式，**优先用设置面板**：

### 设置面板（推荐）

DSH → 设置 → **BnnBot 记忆与人格**。页面按分组展示 **54 项**可调配置（全部字段 57 个）：

| 分组 | 大致内容 |
|---|---|
| 基础 | 总开关、自动建档、记忆召回、记忆沉淀、主动说话、写操作仅主人 |
| 路径 | 记忆目录、QQ 数据根 |
| 主动说话 | 每天次数、最小间隔、时间窗、跨链总配额 |
| 记忆 | 召回预算、沉淀条数、维护间隔（**可读单位**）|
| 心跳 | 节律、抖动、冷却、静默阈值 |

> 保存会让插件重启一次（这些字段不是 volatile），页面会提示。

### 时间配置用可读单位（2026-12-02）

时间项不再显示裸毫秒数，而是「数字 + 单位下拉」：

| 内部值 | 界面显示 |
|---|---|
| `21600000` | **6 小时** |
| `86400000` | **1 天** |
| `5400000` | **90 分钟** |

自动选最大可整除的单位，右侧灰字补充 `= 21600000 ms` 和 `默认 6 小时`。

为什么保留 `= N ms`：排查问题时看日志是毫秒，对得上。

### 直接改配置（高级）

其余字段改 `cordis.patch.yml` 里 `id: bnnbotbox` 那一行的 `config`：

```yaml
- id: bnnbotbox
  config:
    enabled: true
    qqbotDataRoot: "/sdcard/DSH/Bot/dshqqbot"
    memorySubdir: .qqbot-extensions/data/group-memory
```

改完整份配置文件要重启 DSH 才生效。常用冷门项的说明见 `lib/memory/config.js` 的注释。


全部字段可留空，运行时自动解析。

| 字段 | 说明 | 默认 |
|---|---|---|
| `enabled` | 总开关 | `true` |
| `qqbotDataRoot` | qqbot 数据根 | 自动探测 |
| `dataRoot` | 插件数据根 | `{DSH_HOME}/data/bnn-botbox` |
| `eventsDir` | 生活素材目录 | `{WORKSPACE}/Bot/事件库` |
| `moodTemplate` 等 | 见 `lib/persona/r4/config.js` | 内置默认 |

### 环境变量

| 变量 | 作用 |
|---|---|
| `QQBOT_DATA_ROOT` | 覆盖 qqbot 数据根（测试隔离用）|
| `PERSONA_DATA_ROOT` | 覆盖插件数据根 |
| `BOT_DATA_ROOT` | 兜底数据根（无配置时）|
| `PERSONA_EVENTS_DIR` | 覆盖生活素材目录 |

### 数据根解析顺序

```
qqbotDataRoot:
  ① 配置 explicit
  ② QQBOT_DATA_ROOT
  ③ DSH_HOME/qqbot
  ④ 从 cwd 向上探测（含 .qqbot/msg-history 即命中）
  ⑤ ~/.dsh-qqbot

dataRoot:
  ① 配置 explicit
  ② PERSONA_DATA_ROOT
  ③ DSH_HOME/data/bnn-botbox
  ④ 兼容：DSH_HOME/data/dsh-anti-ai-persona（旧目录存在则沿用）
```

---

## 数据目录

```
{dataRoot}/                      默认 {DSH_HOME}/data/bnn-botbox
├── state/
│   ├── mood-axes.json           四维心理状态
│   ├── daily-mood.json          今日生活素材
│   ├── life-stream.json         碎片生活流
│   └── heartbeat/<gid>.json     心跳状态
├── elysia/
│   └── profiles/*.md            用户画像
└── persona-configs/
    └── elysia.json              人格配置

{qqbotDataRoot}/.qqbot-extensions/data/group-memory/
└── groups/<gid>/
    ├── entities/people/*.md     人物卡
    └── events/*.md              事件卡
```

**所有数据都在本地，不上传任何服务器。**

---

## 从旧版迁移

### 数据：自动沿用

若 `{DSH_HOME}/data/dsh-anti-ai-persona` 存在，会自动沿用它作为 `dataRoot`，
**无需手动迁移数据**。

### 配置：改一处

原 `cordis.patch.yml` 里的两条：

```yaml
- id: anti-ai-persona
- id: qq-memory
```

改为一条：

```yaml
- id: bnnbotbox
  name: 'dsh-bnnbotbox'
  config:
    enabled: true
```

### 回滚

保留旧插件目录，配置改回去即可。两套互不干扰。

---

## 架构

```
lib/index.js
├── 解析数据根（shared/paths）
├── 推导事件库目录
├── ① apply persona  → 提供 PersonaService
└── ② apply memory   → 直接用 PersonaService 实例
```

**关键设计**：两个模块各自独立 `apply`，互不阻塞。
- persona 失败 → memory 降级运行（scope 解析返回空）
- memory 失败 → persona 不受影响

相比合并前的 `inject: ['persona']`，消除了启动时序依赖。

---

## 源码结构

本包由两个插件（dsh-anti-ai-persona + dsh-qq-memory）合并而来，**运行时只用 `lib/*.js`**，全部带完整中文注释、可直接阅读与修改。

| 目录 | 内容 | 状态 |
|---|---|---|
| `lib/` | **实际运行的代码**（99 个 `.js`） | ✅ 唯一源码，无构建 |
| `assets/` | 内置的最小默认人格 | ✅ |
| `test/` | 测试（`.mjs`，直接跑，无构建） | ✅ |

> 2026-11-25 起，早期 TypeScript 迁移残留的 `src/` 目录已删除——它无 tsconfig、无 build、
> 不在 npm `files` 里、且内部 18 处断链不可编译，是纯负担。想改代码直接改 `lib/*.js`。

`lib/` 里有两类文件（历史沿革，不影响现在使用）：

1. **persona 侧**：早期有 TS 迁移蓝图，已删；现在 `.js` 就是源码
2. **memory 侧**（17 个）：合并前 `dsh-qq-memory v0.1.4` 就是纯 JS，`.js` 带完整中文注释

没有独立 TS 源的 17 个文件：

```
lib/memory/                    11 个（整个记忆模块）
  auto-card.js  bridge.js  card-audit.js  distill.js  distiller.js
  scope.js  service.js  tasks.js  store/guard.js  store/index.js
  tools/qq-memory.js
lib/persona/r4/                 4 个（情绪轴）
  mood-axis.js  mood-life.js  mood-official.js  mood-store.js
lib/shared/                     2 个（公共工具）
  atomic.js  paths.js
```

> **为什么**：合并前 `dsh-qq-memory v0.1.4` 是纯 JS；合并时只把 persona 侧转成了 TS，
> 记忆侧的 `.ts` 源码没有一并带过来（原仓库已不可考）。
> 它的 `.js` 带完整中文注释、可直接阅读与修改，只是不是 TS。

> 本目录的 `README.md` 已标注：`lib/memory/` 是**个人数据区**，改动前先读 [`PRIVACY.md`](PRIVACY.md)。

---

## 开发

### 检查

```bash
# 语法（应 0 错误）
for f in $(find lib -name '*.js'); do node --check "$f"; done

# 零硬编码（应只剩注释）
grep -rnE "'(/Users/|/home/|/storage/|/data/)" lib/ | grep -v 'process\.env'
```

### 测试

```bash
node test/run-all.mjs
```

---

## 已知限制

| # | 限制 | 说明 |
|---|---|---|
| 1 | 素材需自备 | `Bot/事件库/`、曲库、语音样本不在仓库中 |
| 2 | 依赖 cordis | 需要 DSH 宿主提供 |
| 3 | 仅 Android 验证 | 路径推导跨平台，但未在其他平台测试 |

---


## 开发文档

| 文档 | 讲什么 |
|---|---|
| [插件开发规范](docs/插件开发规范.md) | 目录结构 / 入口 / 配置 / 面板 / 测试 |
| [插件开关规范](docs/插件开关规范.md) | 三层开关模型与血案录 |
## 许可

[MIT](LICENSE)

角色相关素材（《崩坏3》及爱莉希雅）版权归 miHoYo 所有，本仓库不含任何素材。
