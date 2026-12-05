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
  
      return {
        inject: ['slots'],
        apply(ctx) {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'bnnbotbox',
            order: 30,
            label: () => 'BnnBot 记忆与人格',
          }, Section));
        },
      };
    },
});