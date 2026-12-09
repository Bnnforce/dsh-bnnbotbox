/**
 * 设置页（客户端）—— dsh-bnnbotbox-ui
 *
 * 这是要在浏览器里跑的模块，必须按 DSH 的客户端模块格式写：
 *   window.__ModuleLoader__.load({ id, factory(require) { ... } })
 *
 * ⚠️⚠️ id 必须**精确等于包名** `dsh-bnnbotbox-ui`（2026-12-05 踩过）。
 *   本文件是从业务包复制过来的，复制后包名改了但 id 忘了改，
 *   症状是：宿主端点 200、挂载日志 mounted、但设置页**就是不出现**。
 *   因为模块表按包名索引，id 对不上就没人认领这个模块。
 *
 * 做三件事：
 *   ① 向 `settings.section` 注册一页
 *   ② 拉 GET /bnnbotbox/config 拿白名单字段和当前值
 *   ③ 改完 POST 回去
 */
window.__ModuleLoader__.load({
  id: 'dsh-bnnbotbox',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** 从 index.html 注入的全局变量里取口令（见 lib/settings-route.js）。 */
    const TOKEN_GLOBAL = '__DSH_BNNBOTBOX_TOKEN__';
    const API = '/bnnbotbox/config';
    /** 同源握手端点：HTML 注入没生效时用它换口令（2026-11-26）。 */
    const HANDSHAKE = '/bnnbotbox/handshake';

    /** 模块级握手缓存（保存会重启插件、口令轮换，失败时失效重取）。 */
    let handshaken = '';

    /**
     * ★ 2026-12-02 修：注入的全局口令可能**过期**（引擎重启后服务端换值，页面还是旧值）。
     *
     *   旧逻辑：token() 优先返回 window 全局，只要它有值就**永远不握手**。
     *   结果：引擎重启后设置页一直 403「缺少有效令牌」，必须手动刷页面。
     *
     *   现在：一旦握手成功过，就**以握手值为准**（它是服务端当下的真值）；
     *         window 全局只当「首屏省一次请求」的快速路径。
     *   配合 403 时的强制重新握手（见 request()），页面不刷新也能自愈。
     */
    function token() {
      if (handshaken) return handshaken;          // 握手值最新，优先
      if (typeof window !== 'undefined' && window[TOKEN_GLOBAL]) return window[TOKEN_GLOBAL];
      return '';
    }

    /**
     * 上一次保存的结果，**存在模块级**。
     *
     * 因为保存会让宿主重启插件，客户端模块随之重新求值、组件重新挂载 ——
     * 只放在 useState 里的话，提示会在重启那一刻被清掉，
     * 表现为「点了保存，提示一闪就没了」。
     */
    let lastResult = null;

    /**
     * 确保拿到口令：优先已知值，取不到就同源握手换一个。
     *
     * 背景（2026-11-26 真机）：设置页曾显示「读不到配置：缺少有效令牌」——
     * HTML 注入在某些宿主上不生效，但端点本身是好的。加这条兜底后不会再卡住。
     *
     * ★ 2026-12-02 加 `force`：收到 403 时强制重新握手。
     *   注入的全局值可能是**上一次引擎启动时**的旧口令，页面不刷新就一直错。
     *
     * @param {boolean} [force] 忽略已有值，强制向服务端要一个新的
     * @returns {Promise<string>}
     */
    async function ensureToken(force) {
      if (!force) {
        const t = token();
        if (t) return t;
      }
      try {
        const res = await fetch(HANDSHAKE, { method: 'GET', cache: 'no-store' });
        if (!res.ok) return '';
        const data = await res.json();
        if (data && typeof data.token === 'string' && data.token) {
          handshaken = data.token;
          return handshaken;
        }
        return '';
      } catch {
        return '';
      }
    }

    /**
     * 发一次请求（内部函数，不做重试）。
     * @param {string} method
     * @param {object} [patch]
     * @param {string} tk
     * @returns {Promise<{status:number, data:object}>}
     */
    async function fetchOnce(method, patch, tk) {
      /*
       * 保存会让宿主重启插件 ⇒ 响应可能永远回不来。
       * 所以自己带超时：超时也当作「已提交」，而不是让人对着「保存中…」干等。
       */
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 15000) : null;
      let res;
      try {
        res = await fetch(API, {
          method,
          headers: { 'x-bnn-token': tk, 'content-type': 'application/json' },
          body: patch ? JSON.stringify({ patch }) : undefined,
          signal: ctrl ? ctrl.signal : undefined,
        });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          return { status: 202, data: { ok: true, pending: true, saved: patch, note: '已提交，插件正在重启（本地等待超时）' } };
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
      let data;
      try {
        data = await res.json();
      } catch {
        throw new Error(`HTTP ${res.status}（响应不是 JSON）`);
      }
      return { status: res.status, data };
    }

    /**
     * 发请求；**403 时自动重新握手并重试一次**（2026-12-02）。
     *
     * 为什么必须重试而不是只报错：
     *   引擎重启后服务端口令变了，页面里的注入值还是旧的。
     *   旧逻辑收到 403 就清 handshaken（本来就是空的）然后抛错 ——
     *   用户只能刷新页面。现在强制握手一次、换新口令重试，页面不刷新也能自愈。
     */
    async function request(method, patch) {
      let tk = await ensureToken();
      let out = await fetchOnce(method, patch, tk);

      if (out.status === 403) {
        // 口令对不上：强制向服务端要当前值，重试一次
        tk = await ensureToken(true);
        if (tk) out = await fetchOnce(method, patch, tk);
      }

      const { status, data } = out;
      // 202 = 已提交、插件正在重启：这是成功，不是错误
      if (status === 202 && data && data.ok) return data;
      if (status >= 400 || data.ok === false) {
        // 口令可能随插件重启轮换 → 清缓存，下次重新握手
        handshaken = '';
        throw new Error(data.error || `HTTP ${status}`);
      }
      return data;
    }

    // ── 样式（跟随宿主主题变量，不自带配色）────────────────────────────
    const S = {
      wrap: { maxWidth: 720, display: 'flex', flexDirection: 'column', gap: 12 },
      // ── 横向分类标签（2026-11-25）──────────────────────────────────────
      //   为什么用横向 tab 而不是纵向堆 7 个分组：
      //     54 项纵向堆下来要滚很久，找一项得滑半天。横向标签一屏能看全，
      //     点一下就切到那一组，比"滚动找"快得多。
      tabBar: {
        display: 'flex', flexWrap: 'wrap', gap: 6,
        paddingBottom: 10, borderBottom: '1px solid var(--dsw-alias-border-l2)',
      },
      tab: {
        padding: '6px 12px', borderRadius: 999, cursor: 'pointer',
        fontSize: 13, border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        transition: 'all .12s',
      },
      tabActive: {
        padding: '6px 12px', borderRadius: 999, cursor: 'pointer',
        fontSize: 13, fontWeight: 600,
        border: '1px solid var(--dsw-alias-state-success-primary, #0a7)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #0a7) 14%, transparent)',
        color: 'var(--dsw-alias-label-primary)',
      },
      tabBadge: {
        marginLeft: 5, fontSize: 11, opacity: 0.7,
      },
      title: { margin: 0, fontSize: 18, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      intro: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-tertiary)', lineHeight: '20px' },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 10,
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      },
      row: { display: 'flex', alignItems: 'flex-start', gap: 10 },
      label: { flex: 1, display: 'flex', flexDirection: 'column', gap: 2 },
      name: { fontSize: 14, color: 'var(--dsw-alias-label-primary)' },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)', lineHeight: '17px' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        fontSize: 13,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
      },
      bar: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 2 },
      btn: {
        padding: '7px 14px',
        fontSize: 13,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-fill-tsp-secondary, transparent)',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
      },
      msg: { fontSize: 13, lineHeight: '18px' },
      /*
       * 提示横幅：必须放在按钮上方。
       * 放按钮下面时，手机上它会落到视口外 —— 实测用户点了保存、
       * 提示其实出现了但没看见，于是以为「没有提示」。
       */
      notice: {
        padding: '10px 12px',
        borderRadius: 8,
        fontSize: 13,
        lineHeight: '19px',
        borderLeft: '3px solid currentColor',
      },
    };

    function Section() {
      const [state, setState] = React.useState({ loading: true, error: '' });
      const [draft, setDraft] = React.useState({});
      const [saving, setSaving] = React.useState(false);
      const [notice, setNotice] = React.useState(() => lastResult);
      const alive = React.useRef(true);
      // ★ 2026-11-25：分组 tab 的选中态。必须放在组件顶部与其他 hooks 同级——
      //   放到 loading 分支之后会违反 React Hooks 规则（hooks 不能条件调用）。
      const [activeTab, setActiveTab] = React.useState('');

      React.useEffect(() => {
        alive.current = true;
        request('GET')
          .then((data) => {
            if (!alive.current) return;
            setState({ loading: false, error: '', fields: data.fields, groups: data.groups || [], values: data.values });
            setDraft(data.values || {});
          })
          .catch((err) => {
            if (!alive.current) return;
            setState({ loading: false, error: err.message });
          });
        return () => {
          alive.current = false;
        };
      }, []);

      const set = (key, value) => setDraft((d) => ({ ...d, [key]: value }));

      const changed = Object.keys(draft).filter((k) => {
        const base = state.values ? state.values[k] : undefined;
        return JSON.stringify(draft[k]) !== JSON.stringify(base);
      });

      const save = async () => {
        if (!changed.length) return;
        setSaving(true);
        setNotice(null);
        const patch = {};
        for (const k of changed) patch[k] = draft[k];
        try {
          const r = await request('POST', patch);
          setState((s) => ({ ...s, values: { ...s.values, ...patch } }));
          lastResult = {
            ok: true,
            at: Date.now(),
            text: r && r.pending
              ? '已提交，插件正在重启以应用配置。几秒后刷新这个页面即可看到新值。'
              : '已保存。插件会重启一次使配置生效（当前会话可能短暂中断）。',
          };
          setNotice(lastResult);
        } catch (err) {
          lastResult = { ok: false, at: Date.now(), text: `保存失败：${err.message}` };
          setNotice(lastResult);
        } finally {
          setSaving(false);
        }
      };

      if (state.loading) return h('div', { style: S.wrap }, h('p', { style: S.intro }, '读取配置中…'));

      if (state.error) {
        return h('div', { style: S.wrap },
          h('h2', { style: S.title }, 'BnnBot 记忆与人格'),
          h('p', { style: { ...S.intro, color: 'var(--dsw-alias-state-warn-primary, #c60)' } },
            `读不到配置：${state.error}`));
      }

      /**
       * 把毫秒格式化成可读文本（用于「默认 X」提示）。
       *
       * ★ 2026-12-02：配合 duration 控件 —— 主人要求「时间用恰当单位」。
       * @param {number} ms
       * @returns {string}
       */
      const fmtDur = (ms) => {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return '—';
        if (n % 86400000 === 0) return `${n / 86400000} 天`;
        if (n % 3600000 === 0) return `${n / 3600000} 小时`;
        if (n % 60000 === 0) return `${n / 60000} 分钟`;
        if (n % 1000 === 0) return `${n / 1000} 秒`;
        return `${n} ms`;
      };

      /** 单个字段的控件。按 kind 决定用 checkbox / number / duration / text。 */
      const renderControl = (f) => {
        const value = draft[f.key];
        if (f.kind === 'boolean') {
          return h('input', {
            type: 'checkbox',
            checked: value !== false,
            'aria-label': f.label,
            disabled: saving,
            onChange: (e) => set(f.key, e.target.checked),
            style: { marginTop: 3, cursor: 'pointer' },
          });
        }
        if (f.kind === 'number') {
          return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 } },
            h('input', {
              type: 'number',
              value: value == null ? '' : value,
              min: f.min,
              max: f.max,
              step: f.step || 1,
              'aria-label': f.label,
              disabled: saving,
              onChange: (e) => set(f.key, e.target.value === '' ? '' : Number(e.target.value)),
              style: { ...S.input, marginTop: 0, flex: '0 0 140px' },
            }),
            h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' } },
              (f.min !== undefined && f.max !== undefined ? `${f.min} ~ ${f.max}` : '')
              + (f.unit ? ` ${f.unit}` : '')));
        }

        // ★★ 2026-12-02 新增（主人要求「时间用恰当单位，不要全是 ms」）：
        //   duration = 「数字 + 单位下拉」。值仍以 ms 存，界面上显示可读单位。
        //   例：21600000 显示成 `6 小时`，右侧灰字补充 `= 21600000 ms`。
        if (f.kind === 'duration' && Array.isArray(f.units) && f.units.length) {
          const units = f.units;
          const raw = Number(value);
          // ★ 从**大到小**试，选第一个「整除且在范围内」的单位。
          //   21600000 → 6 小时（不是 360 分钟）；86400000 → 1 天（不是 24 小时）。
          //   顺序很重要：从小到大试会先撞上 minute。
          let pick = units[1] || units[0];
          {
            const desc = [...units].sort((a, b) => b.ms - a.ms);
            for (const u of desc) {
              if (!Number.isFinite(raw) || raw <= 0) break;
              const n = raw / u.ms;
              if (raw % u.ms === 0 && n >= (u.min || 1) && n <= (u.max || Infinity)) { pick = u; break; }
            }
          }
          const shown = Number.isFinite(raw) && raw > 0 ? raw / pick.ms : '';
          const setDur = (num, unit) => {
            const n = Number(num);
            if (!Number.isFinite(n) || n <= 0) { set(f.key, f.min || 60000); return; }
            set(f.key, Math.round(n * unit.ms));
          };
          return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 6, flexWrap: 'wrap' } },
            h('input', {
              type: 'number',
              value: shown,
              min: pick.min || 1,
              max: pick.max,
              step: 1,
              'aria-label': f.label,
              disabled: saving,
              onChange: (e) => setDur(e.target.value, pick),
              style: { ...S.input, marginTop: 0, flex: '0 0 100px' },
            }),
            h('select', {
              'aria-label': f.label + ' 单位',
              disabled: saving,
              value: pick.id,
              onChange: (e) => {
                const nu = units.find((u) => u.id === e.target.value) || pick;
                setDur(shown === '' ? (f.default || 6) : shown, nu);
              },
              style: { ...S.input, marginTop: 0, flex: '0 0 90px', cursor: 'pointer' },
            }, units.map((u) => h('option', { key: u.id, value: u.id }, u.label))),
            h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' } },
              (Number.isFinite(raw) && raw > 0 ? `= ${raw} ms` : '')
              + (f.default ? `　默认 ${fmtDur(f.default)}` : '')));
        }
        return h('input', {
          type: 'text',
          value: value == null ? '' : String(value),
          'aria-label': f.label,
          disabled: saving,
          onChange: (e) => set(f.key, e.target.value),
          style: { ...S.input, marginTop: 6 },
        });
      };

      /** 单个字段一行。 */
      const renderField = (f) => {
        const isBool = f.kind === 'boolean';
        return h('div', {
          key: f.key,
          style: { ...S.row, flexDirection: isBool ? 'row' : 'column' },
        },
          h('label', { style: S.label },
            h('span', { style: S.name }, f.label),
            h('span', { style: S.hint }, f.hint)),
          renderControl(f));
      };

      /** 按 group 把字段分组渲染。 */
      /** 当前选中的分组 tab（默认第一个）。 */
      const groups = state.groups || [];
      const fields = state.fields || [];

      /** 各分组的项数（显示在 tab 上的小数字）。 */
      const countOf = (gid) => fields.filter((f) => f.group === gid).length;

      /** 有内容的分组（跳过空组）。 */
      const visibleGroups = groups.filter((g) => countOf(g.id) > 0);

      /** 没归组的字段兜底成一"其它"组，避免未来加字段忘了打 group 就消失。 */
      const orphans = fields.filter((f) => !groups.some((g) => g.id === f.group));
      if (orphans.length) visibleGroups.push({ id: '__other', label: '其它', desc: '未归组的配置项' });

      /** 实际生效的 tab：用户点过就用它，没点过或失效了就用第一个。 */
      const curTab = visibleGroups.some((g) => g.id === activeTab)
        ? activeTab
        : (visibleGroups[0] ? visibleGroups[0].id : '');

      const curGroup = visibleGroups.find((g) => g.id === curTab);
      const curFields = curTab === '__other'
        ? orphans
        : fields.filter((f) => f.group === curTab);

      /** 横向分类标签栏。 */
      const tabBar = visibleGroups.length > 1
        ? h('div', { style: S.tabBar },
            visibleGroups.map((g) => {
              const active = g.id === curTab;
              const n = g.id === '__other' ? orphans.length : countOf(g.id);
              return h('button', {
                key: 'tab-' + g.id,
                type: 'button',
                style: active ? S.tabActive : S.tab,
                onClick: () => setActiveTab(g.id),
              },
                g.label,
                h('span', { style: S.tabBadge }, String(n)));
            }))
        : null;

      return h('div', { style: S.wrap },
        h('h2', { style: S.title }, 'BnnBot 记忆与人格'),
        h('p', { style: S.intro },
          '按功能分类。改完点保存，插件会重启一次使配置生效（当前会话可能短暂中断）。'),
        tabBar,
        curGroup && curGroup.desc
          ? h('p', { style: { ...S.intro, marginTop: 2 } }, curGroup.desc)
          : null,
        h('div', { style: S.card }, curFields.map(renderField)),
        notice ? h('div', {
          style: {
            ...S.notice,
            color: notice.ok
              ? 'var(--dsw-alias-state-success-primary, #0a7)'
              : 'var(--dsw-alias-state-error-primary, #c00)',
            background: notice.ok
              ? 'color-mix(in srgb, currentColor 10%, transparent)'
              : 'color-mix(in srgb, currentColor 12%, transparent)',
          },
          role: 'status',
          'aria-live': 'polite',
        }, notice.text) : null,

        h('div', { style: S.bar },
          h('button', {
            type: 'button',
            style: { ...S.btn, opacity: saving || !changed.length ? 0.55 : 1, cursor: saving || !changed.length ? 'default' : 'pointer' },
            disabled: saving || !changed.length,
            onClick: save,
          }, saving ? '保存中…' : changed.length ? `保存 ${changed.length} 项` : (notice && notice.ok ? '✓ 已保存' : '没有改动')),
          changed.length ? h('button', {
            type: 'button',
            style: S.btn,
            disabled: saving,
            onClick: () => setDraft(state.values || {}),
          }, '撤销') : null),
        );
      }
  

    /* ──────────────────────────────────────────────────────────────
     * 路径管理面板（2026-12-06 重做）
     *
     * 按用户需求改成「功能 → 路径」映射：
     *   · 主键是**功能名**（人格卡 / 任务中心 / 黑话本…），不是裸路径
     *   · 按 人格 / 数据 / 素材 / 系统 四组折叠显示
     *   · 每项显示：名称、路径、类型、存在状态、说明
     *   · 只有非系统项可编辑；系统项只读
     * ────────────────────────────────────────────────────────────── */
    const PATHS_API = '/bnnbotbox/paths';
    const PATHS_ENSURE = '/bnnbotbox/paths/ensure';

    /**
     * 路径端点的专用请求（复用 token 逻辑，但打不同的 URL）。
     *
     * ★ 2026-12-06 修：原来直接调 request(url, opts) —— 但 request 的签名是
     *   (method, patch) 且 URL 写死为 /bnnbotbox/config，
     *   于是 paths 请求被当成「method=URL」发出 ⇒ 浏览器报
     *   「'/bnnbotbox/paths' is not a valid HTTP method」。
     *
     * @param {string} url
     * @param {object} [opts] { method, body }
     */
    async function pathsFetch(url, opts) {
      const o = opts || {};
      const method = String(o.method || 'GET').toUpperCase();
      let tk = await ensureToken();
      const doFetch = (token) => fetch(url, {
        method,
        headers: { 'x-bnn-token': token, 'content-type': 'application/json' },
        body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      });
      let res = await doFetch(tk);
      if (res.status === 403) {
        tk = await ensureToken(true);
        if (tk) res = await doFetch(tk);
      }
      return res;
    }

    const GROUPS = [
      { id: 'persona', label: '人格', hint: '她是谁、怎么说话' },
      { id: 'data', label: '数据', hint: '群聊积累的用户数据' },
      { id: 'material', label: '素材', hint: '事件库、场景、美图' },
      { id: 'system', label: '系统', hint: '运行必需，只读' },
    ];

    const PS = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 14, padding: '2px 0' },
      group: { display: 'flex', flexDirection: 'column', gap: 2 },
      ghead: { display: 'flex', alignItems: 'baseline', gap: 8, padding: '6px 0 4px', borderBottom: '1px solid rgba(128,128,128,.25)' },
      gtitle: { fontSize: 13, fontWeight: 600 },
      ghint: { fontSize: 10, opacity: .45 },
      row: { display: 'flex', flexDirection: 'column', gap: 3, padding: '7px 0 7px 4px', borderBottom: '1px solid rgba(128,128,128,.08)' },
      line1: { display: 'flex', alignItems: 'center', gap: 6 },
      name: { fontSize: 12, fontWeight: 500, minWidth: 64, flexShrink: 0 },
      badge: (ok) => ({ fontSize: 9, padding: '1px 5px', borderRadius: 3, flexShrink: 0, background: ok === true ? 'rgba(76,175,80,.15)' : ok === false ? 'rgba(244,67,54,.15)' : 'rgba(158,158,158,.15)', color: ok === true ? '#4caf50' : ok === false ? '#f44336' : '#9e9e9e' }),
      kindTag: { fontSize: 9, opacity: .4, flexShrink: 0 },
      input: { fontSize: 11, fontFamily: 'monospace', padding: '3px 6px', border: '1px solid rgba(128,128,128,.25)', borderRadius: 3, background: 'transparent', color: 'inherit', width: '100%', boxSizing: 'border-box' },
      ro: { fontSize: 11, fontFamily: 'monospace', opacity: .55, padding: '3px 0', wordBreak: 'break-all' },
      note: { fontSize: 10, opacity: .45, paddingLeft: 2 },
      btn: { fontSize: 11, padding: '5px 11px', borderRadius: 3, border: '1px solid rgba(128,128,128,.28)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      btnPrimary: { fontSize: 11, padding: '5px 11px', borderRadius: 3, border: 'none', background: '#e91e63', color: '#fff', cursor: 'pointer' },
      hint: { fontSize: 11, opacity: .55, lineHeight: 1.6 },
      warn: { fontSize: 11, padding: 8, borderRadius: 3, background: 'rgba(255,193,7,.12)', color: '#ff9800' },
      ok: { fontSize: 11, padding: 8, borderRadius: 3, background: 'rgba(76,175,80,.12)', color: '#4caf50' },
      err: { fontSize: 11, padding: 8, borderRadius: 3, background: 'rgba(244,67,54,.12)', color: '#f44336' },
    };

    // ══════════════════════════════════════════════════════════════════════════
    // 记忆数据管理面板（2026-12-09）
    //
    //   盘点发现她的记忆散在 13 个来源、365 个文件里（事实库/日记/群记忆/
    //   群史/关系/生活流...）。想看一眼「她记住我什么了」要翻十几个目录。
    //
    //   本面板：左侧列来源，右侧列文件，点文件看内容、可直接改并保存。
    // ══════════════════════════════════════════════════════════════════════════
    const MEMORY_API = '/bnnbotbox/memory';

    const MS = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 10, padding: '2px 0' },
      hint: { fontSize: 11, opacity: .55, lineHeight: 1.6 },
      tabs: { display: 'flex', flexWrap: 'wrap', gap: 6, paddingBottom: 6, borderBottom: '1px solid rgba(128,128,128,.2)' },
      tab: (on) => ({ fontSize: 11, padding: '4px 9px', borderRadius: 3, cursor: 'pointer', border: '1px solid ' + (on ? '#e91e63' : 'rgba(128,128,128,.25)'), background: on ? 'rgba(233,30,99,.12)' : 'transparent', color: 'inherit' }),
      cnt: { fontSize: 9, opacity: .5, marginLeft: 3 },
      listRow: (on) => ({ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 6px', borderRadius: 3, cursor: 'pointer', background: on ? 'rgba(128,128,128,.12)' : 'transparent', borderBottom: '1px solid rgba(128,128,128,.06)' }),
      fname: { fontSize: 11, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      fsize: { fontSize: 9, opacity: .4, flexShrink: 0 },
      area: { width: '100%', minHeight: 260, fontSize: 11, fontFamily: 'monospace', padding: 8, borderRadius: 3, border: '1px solid rgba(128,128,128,.25)', background: 'rgba(0,0,0,.15)', color: 'inherit', boxSizing: 'border-box', lineHeight: 1.6, resize: 'vertical' },
      btn: { fontSize: 11, padding: '5px 11px', borderRadius: 3, border: '1px solid rgba(128,128,128,.28)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      btnPrimary: { fontSize: 11, padding: '5px 11px', borderRadius: 3, border: 'none', background: '#e91e63', color: '#fff', cursor: 'pointer' },
      ok: { fontSize: 11, padding: 8, borderRadius: 3, background: 'rgba(76,175,80,.12)', color: '#4caf50' },
      err: { fontSize: 11, padding: 8, borderRadius: 3, background: 'rgba(244,67,54,.12)', color: '#f44336' },
      warn: { fontSize: 11, padding: 8, borderRadius: 3, background: 'rgba(255,193,7,.12)', color: '#ff9800' },
    };

    function MemoryPanel() {
      const [over, setOver] = React.useState({ loading: true, sources: [], total: null, error: '' });
      const [tab, setTab] = React.useState('');
      const [files, setFiles] = React.useState({ loading: false, list: [], error: '' });
      const [cur, setCur] = React.useState(null);   // { path, rel, content, writable, size, truncated }
      const [draft, setDraft] = React.useState('');
      const [msg, setMsg] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [sel, setSel] = React.useState([]);          // 勾选的绝对路径
      const [confirmDel, setConfirmDel] = React.useState(false); // 删除二次确认

      const loadOver = React.useCallback(async () => {
        setOver((s) => ({ ...s, loading: true, error: '' }));
        try {
          const res = await pathsFetch(MEMORY_API);
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'read-failed');
          setOver({ loading: false, sources: j.sources || [], total: j.total || null, error: '' });
          if (!tab && j.sources && j.sources.length) setTab(j.sources[0].id);
        } catch (e) {
          setOver({ loading: false, sources: [], total: null, error: String((e && e.message) || e) });
        }
      }, [tab]);

      React.useEffect(() => { loadOver(); }, []);
      React.useEffect(() => { if (tab) { setCur(null); setDraft(''); setMsg(null); setSel([]); setConfirmDel(false); loadFiles(tab); } }, [tab]);

      async function loadFiles(id) {
        setSel([]); setConfirmDel(false);
        setFiles({ loading: true, list: [], error: '' });
        try {
          const res = await pathsFetch(MEMORY_API + '?source=' + encodeURIComponent(id));
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'read-failed');
          setFiles({ loading: false, list: j.files || [], error: '' });
        } catch (e) {
          setFiles({ loading: false, list: [], error: String((e && e.message) || e) });
        }
      }

      async function openFile(f) {
        setMsg(null);
        try {
          const res = await pathsFetch(MEMORY_API + '?source=' + encodeURIComponent(tab) + '&file=' + encodeURIComponent(f.path));
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'read-failed');
          setCur(j);
          setDraft(String(j.content || ''));
        } catch (e) { setMsg({ t: 'err', m: '读不到：' + String((e && e.message) || e) }); }
      }

      async function save() {
        if (!cur) return;
        setBusy(true);
        try {
          const res = await pathsFetch(MEMORY_API, { method: 'POST', body: { path: cur.path, content: draft } });
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'save-failed');
          setMsg({ t: 'ok', m: '已保存' + (j.backup ? '（原文件已备份）' : '') });
          setCur({ ...cur, content: draft });
        } catch (e) { setMsg({ t: 'err', m: '保存失败：' + String((e && e.message) || e) }); }
        finally { setBusy(false); }
      }

      function toggleSel(path) {
        setSel((s) => s.includes(path) ? s.filter((x) => x !== path) : [...s, path]);
      }

      async function doDelete() {
        if (!sel.length) return;
        setBusy(true); setConfirmDel(false);
        try {
          const res = await pathsFetch(MEMORY_API, { method: 'POST', body: { action: 'delete', paths: sel } });
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'delete-failed');
          const del = (j.deleted || []).length;
          const fail = (j.failed || []).length;
          setMsg({ t: fail ? 'warn' : 'ok', m: '已删除 ' + del + ' 个文件（原文件在回收站，可找回）' + (fail ? '；失败 ' + fail + ' 个：' + (j.failed || []).map((x) => x.error).join('、') : '') });
          if (cur && sel.includes(cur.path)) { setCur(null); setDraft(''); }
          loadFiles(tab);
        } catch (e) { setMsg({ t: 'err', m: '删除失败：' + String((e && e.message) || e) }); }
        finally { setBusy(false); }
      }

      if (over.loading) return h('div', { style: MS.hint }, '扫描记忆数据中…');
      if (over.error) return h('div', { style: MS.err }, '扫描失败：' + over.error);
      if (!over.sources.length) return h('div', { style: MS.warn }, '没有找到记忆数据。');

      const dirty = cur && draft !== String(cur.content || '');
      const srcInfo = over.sources.find((s) => s.id === tab) || null;

      return h('div', { style: MS.wrap },
        h('div', { style: MS.hint },
          '她记住的所有东西都在这里：' + (over.total ? over.total.files : 0) + ' 个文件，共 ' + (over.total ? (over.total.bytes / 1024 / 1024).toFixed(1) : 0) + ' MB。点来源 → 点文件 → 改；勾选可批量删除（先进回收站，可找回）。'),

        h('div', { style: MS.tabs },
          over.sources.map((s) => h('div', {
            key: s.id, style: MS.tab(s.id === tab), onClick: () => setTab(s.id),
          }, s.label, h('span', { style: MS.cnt }, String(s.files)))),
        ),

        srcInfo && h('div', { style: MS.hint }, srcInfo.desc),

        msg && h('div', { style: msg.t === 'ok' ? MS.ok : msg.t === 'err' ? MS.err : MS.warn }, msg.m),

        files.loading ? h('div', { style: MS.hint }, '读取文件列表…')
          : files.error ? h('div', { style: MS.err }, files.error)
          : !files.list.length ? h('div', { style: MS.hint }, '这个来源暂时没有文件。')
          : h('div', { style: { width: '100%' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '2px 0 4px', fontSize: 10, flexWrap: 'wrap' } },
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer', userSelect: 'none' } },
                  h('input', { type: 'checkbox', checked: sel.length === files.list.length, onChange: (e) => setSel(e.target.checked ? files.list.map((x) => x.path) : []), style: { margin: 0, accentColor: '#e91e63' } }),
                  '全选 ' + files.list.length + ' 个'),
                sel.length > 0 && h('span', { style: { opacity: .6 } }, '已选 ' + sel.length + ' 个'),
                sel.length > 0 && h('button', {
                  style: confirmDel ? { ...MS.btn, borderColor: '#f44336', color: '#f44336', background: 'rgba(244,67,54,.1)' } : MS.btn,
                  disabled: busy,
                  onClick: () => { if (!confirmDel) { setConfirmDel(true); return; } doDelete(); },
                }, confirmDel ? '再点一次确认删除' : '删除选中'),
                confirmDel && h('button', { style: MS.btn, disabled: busy, onClick: () => setConfirmDel(false) }, '取消'),
              ),
              h('div', { style: { display: 'flex', flexDirection: 'column', maxHeight: 220, overflowY: 'auto' } },
                files.list.map((f) => h('div', {
                  key: f.path, style: MS.listRow(cur && cur.path === f.path), onClick: () => openFile(f),
                },
                  h('input', {
                    type: 'checkbox',
                    checked: sel.includes(f.path),
                    onClick: (e) => e.stopPropagation(),
                    onChange: () => toggleSel(f.path),
                    style: { margin: 0, flexShrink: 0, accentColor: '#e91e63' },
                  }),
                  h('span', { style: MS.fname }, f.rel),
                  h('span', { style: MS.fsize }, (f.size / 1024).toFixed(1) + 'KB'))),
              ),
            ),

        cur && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { style: MS.hint }, cur.rel + (cur.truncated ? '（文件过大，只显示前 2MB）' : '') + (cur.writable ? '' : ' · 只读')),
          h('textarea', {
            style: MS.area,
            value: draft,
            readOnly: !cur.writable,
            onChange: (e) => setDraft(e.target.value),
          }),
          h('div', { style: { display: 'flex', gap: 8 } },
            cur.writable && h('button', {
              style: dirty && !busy ? MS.btnPrimary : MS.btn,
              disabled: !dirty || busy,
              onClick: save,
            }, busy ? '保存中…' : (dirty ? '保存修改' : '没有改动')),
            h('button', {
              style: MS.btn,
              onClick: () => { setCur(null); setDraft(''); setMsg(null); },
            }, '关闭'),
          ),
        ),
      );
    }
    function PathsPanel() {
      const [state, setState] = React.useState({ loading: true, items: [], error: '' });
      const [edit, setEdit] = React.useState({});
      const [msg, setMsg] = React.useState(null);
      const [busy, setBusy] = React.useState(false);

      const load = React.useCallback(async () => {
        setState((s) => ({ ...s, loading: true, error: '' }));
        try {
          const res = await pathsFetch(PATHS_API);
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'read-failed');
          setState({ loading: false, items: j.items || [], error: '' });
          setEdit({});
        } catch (e) {
          setState({ loading: false, items: [], error: String((e && e.message) || e) });
        }
      }, []);

      React.useEffect(() => { load(); }, [load]);

      async function save() {
        const patch = {};
        const byKey = {};
        for (const it of state.items) byKey[it.key] = it;
        for (const k of Object.keys(edit)) {
          const cur = (byKey[k] && byKey[k].raw) || '';
          const v = String(edit[k] || '').trim();
          if (v && v !== cur) patch[k] = v;
        }
        if (!Object.keys(patch).length) { setMsg({ t: 'warn', m: '没有改动' }); return; }
        setBusy(true);
        try {
          const res = await pathsFetch(PATHS_API, { method: 'POST', body: patch });
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'save-failed');
          const bad = (j.missing || []).map((x) => x.label || x.key);
          setMsg({
            t: bad.length ? 'warn' : 'ok',
            m: bad.length ? ('已保存，但这些路径不存在：' + bad.join('、')) : '已保存，全部生效',
          });
          await load();
        } catch (e) {
          setMsg({ t: 'err', m: '保存失败：' + String((e && e.message) || e) });
        } finally { setBusy(false); }
      }

      async function ensureDirs() {
        const missing = state.items.filter((x) => x.exists === false).map((x) => x.key);
        if (!missing.length) { setMsg({ t: 'ok', m: '没有缺失的目录' }); return; }
        setBusy(true);
        try {
          const res = await pathsFetch(PATHS_ENSURE, { method: 'POST', body: { keys: missing } });
          const j = await res.json();
          if (!j || !j.ok) throw new Error((j && j.error) || 'ensure-failed');
          setMsg({ t: 'ok', m: '已创建 ' + ((j.created && j.created.length) || 0) + ' 个目录' });
          await load();
        } catch (e) {
          setMsg({ t: 'err', m: '创建失败：' + String((e && e.message) || e) });
        } finally { setBusy(false); }
      }

      if (state.loading) return h('div', { style: PS.hint }, '读取路径中…');
      if (state.error) return h('div', { style: PS.err }, '读不到路径：' + state.error);

      const missingCount = state.items.filter((x) => x.exists === false).length;

      return h('div', { style: PS.wrap },
        h('div', { style: PS.hint },
          '这张表告诉你「哪个功能存在哪个路径」。改完立即生效，不用重启。'),
        missingCount > 0 && h('div', { style: PS.warn },
          '有 ' + missingCount + ' 项路径不存在，点「创建缺失目录」可以一次补上。'),

        GROUPS.map((g) => {
          const items = state.items.filter((x) => x.group === g.id);
          if (!items.length) return null;
          return h('div', { key: g.id, style: PS.group },
            h('div', { style: PS.ghead },
              h('span', { style: PS.gtitle }, g.label),
              h('span', { style: PS.ghint }, g.hint),
            ),
            items.map((it) => h('div', { key: it.key, style: PS.row },
              h('div', { style: PS.line1 },
                h('span', { style: PS.name }, it.label),
                h('span', { style: PS.badge(it.exists) }, it.exists === true ? '存在' : it.exists === false ? '缺失' : '模板'),
                h('span', { style: PS.kindTag }, it.kind === 'file' ? '文件' : it.kind === 'template' ? '模板' : '目录'),
                it.readonly && h('span', { style: PS.kindTag }, '· 只读'),
              ),
              it.readonly
                ? h('div', { style: PS.ro }, it.value)
                : h('input', {
                    style: PS.input,
                    value: edit[it.key] !== undefined ? edit[it.key] : it.raw,
                    onChange: (ev) => setEdit(Object.assign({}, edit, { [it.key]: ev.target.value })),
                    spellCheck: false,
                  }),
              h('div', { style: PS.note }, it.note),
            )),
          );
        }),

        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 } },
          h('button', { style: PS.btnPrimary, onClick: save, disabled: busy }, busy ? '保存中…' : '保存改动'),
          h('button', { style: PS.btn, onClick: ensureDirs, disabled: busy }, '创建缺失目录'),
          h('button', { style: PS.btn, onClick: load, disabled: busy }, '重新读取')),
        msg && h('div', { style: msg.t === 'ok' ? PS.ok : msg.t === 'warn' ? PS.warn : PS.err }, msg.m));
    }

      return {
        inject: ['slots'],
        apply(ctx) {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'bnnbotbox',
            order: 30,
            label: () => 'BnnBot 记忆与人格',
          }, Section));

          // ★ 2026-12-06：路径管理（独立一页）
          //   为什么单独一页：现有页是「行为配置」，错了不会坏；
          //   路径是「基础设施」，改错会导致全系统找不到文件。
          //   分开能让危险操作更醒目，也方便单独回滚。
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'bnnbotbox-paths',
            order: 55,
            label: () => '路径管理',
          }, PathsPanel));

          // 2026-12-09: 记忆数据管理（独立一页）
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'bnnbotbox-memory',
            order: 60,
            label: () => '记忆数据',
          }, MemoryPanel));
        },
      };
    },
});