/**
 * 工作台插件 · Client 那一半
 *
 * 干两件事：
 *   ① 左边侧栏加一个「工作台」按钮（sidebar.panellist）
 *   ② 点它 ⇒ 右边主区显示工作台（main 槽，key = 'workbench'）
 *
 * 为什么不套 iframe：
 *   Harness 的规矩明写着「插件页面要在槽里渲染成 React 组件，
 *   不要让 Host 发一个 HTML 页面再塞进 iframe」—— iframe 里的文档
 *   拿不到宿主的 theme token、浅色/深色切换和 ctx.locale。
 *   所以这里把工作台的 DOM 挂进 **shadow root**：
 *     · 工作台的样式不会漏出去污染 DSH 界面，DSH 的样式也进不来；
 *     · theme token（--dsw-alias-*）照常继承（自定义属性穿过 shadow 边界）；
 *     · locale 走不到（工作台目前是纯中文界面，这是已知取舍）。
 */

window.__ModuleLoader__.load({
  id: '@local/workbench',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const MOUNT_PATH = '/workbench';

    let assets = null;

    /** 一次性把工作台的前端资源拉进来（脚本 + 样式）。 */
    function loadAssets() {
      if (assets) return assets;
      assets = (async () => {
        // 先告诉 app.js「别自己启动」—— 启动由插件来掌握
        window.__WB_MANUAL_BOOT = true;

        // 先用 fetch 拉 bundle，好把 HTTP 状态/正文带进错误（script.onerror 只知道「失败」）
        const cssPromise = fetch(MOUNT_PATH + '/embed.css', { cache: 'no-store' }).then(async (r) => {
          if (!r.ok) throw new Error('embed.css HTTP ' + r.status);
          return r.text();
        });
        const scriptPromise = fetch(MOUNT_PATH + '/bundle.js', { cache: 'no-store' }).then(async (r) => {
          const text = await r.text();
          if (!r.ok) {
            throw new Error('bundle.js HTTP ' + r.status + (text ? '：' + text.slice(0, 160) : ''));
          }
          // 用 blob URL 注入，保留经典 script 执行路径，同时能捕获正文异常
          const blob = new Blob([text], { type: 'text/javascript' });
          const url = URL.createObjectURL(blob);
          await new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = url;
            s.onload = () => { URL.revokeObjectURL(url); resolve(); };
            s.onerror = () => { URL.revokeObjectURL(url); reject(new Error('工作台脚本执行失败')); };
            document.head.appendChild(s);
          });
        });
        const [css] = await Promise.all([cssPromise, scriptPromise]);
        return { css };
      })();
      return assets;
    }

    /** 侧栏那个图标（四宫格，跟「工作台 = 一堆面板」对得上）。 */
    function PanelIcon(props) {
      const size = props.size || 18;
      const common = {
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        rx: 1.6,
      };
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block', pointerEvents: 'none' },
      },
        h('rect', Object.assign({ x: 3, y: 3, width: 8, height: 8 }, common)),
        h('rect', Object.assign({ x: 13, y: 3, width: 8, height: 8 }, common)),
        h('rect', Object.assign({ x: 3, y: 13, width: 8, height: 8 }, common)),
        h('rect', Object.assign({ x: 13, y: 13, width: 8, height: 8 }, common, { fill: 'currentColor', opacity: 0.8, stroke: 'none' })));
    }

    /** 终端小图标（>_ 那个）。 */
    function TerminalGlyph(props) {
      var size = props.size || 13;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block', pointerEvents: 'none' },
      },
        h('rect', {
          x: 2.5, y: 4, width: 19, height: 16, rx: 2.5,
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
        }),
        h('path', {
          d: 'M6.5 9.5 L9.5 12 L6.5 14.5 M12 14.5 H17',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.6,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        }));
    }

    /**
     * 会话标题旁的「终端」按钮。
     *
     * 点一下 ⇒ 拉起**真正的 iTerm2**（主人自己的那套终端），并 cd 到本会话的项目目录。
     * 之前的浮动 xterm 终端主人嫌难用 —— 网页里装不下原生 App，所以改成：
     *   客户端只把 sessionId POST 给工作台后端，后端反查 workspace 表拿 cwd
     *   （会话快照里没有 cwd 字段 —— 实测 dsh-client-ui-session 里压根没这个词，
     *   别再从 useSession 里找），再用 osascript 开 iTerm2。
     *
     * sessionId 从哪来：conversation.session.header.actions 是 session 作用域槽位，
     * 标准 props 里有 sessionId（slots 文档明确列出）。
     */
    function FloatTerminalButton(props) {
      var sessionId = String(props.sessionId || '');
      var onClick = React.useCallback(function () {
        fetch(MOUNT_PATH + '/api/terminal/iterm', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: sessionId }),
        })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.ok) throw new Error((j && j.error) || '接口没回 ok');
          })
          .catch(function (err) {
            console.warn('[工作台] 开 iTerm2 失败：', err);
            window.alert('iTerm2 没拉起来：' + (err && err.message ? err.message : err));
          });
      }, [sessionId]);
      return h('button', {
        type: 'button',
        title: '在 iTerm2 里打开本会话目录（真终端）',
        'aria-label': '在 iTerm2 里打开',
        onClick: onClick,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '5px',
          height: '24px',
          padding: '0 8px',
          marginLeft: '4px',
          border: '1px solid var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.28))',
          borderRadius: '6px',
          background: 'transparent',
          color: 'var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.75))',
          font: 'inherit',
          fontSize: '12px',
          cursor: 'pointer',
        },
      }, h(TerminalGlyph), 'iTerm2');
    }

    /** 主区里的工作台。 */
    function WorkbenchPanel() {
      const ref = React.useRef(null);

      React.useEffect(() => {
        let cancelled = false;
        let dispose = null;

        loadAssets().then(({ css }) => {
          if (cancelled || !ref.current) return;
          const host = ref.current;
          const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
          if (!window.WB || typeof window.WB.mount !== 'function') {
            throw new Error('工作台没装载上（window.WB.mount 不存在）');
          }
          // 样式交给 mount 放（mount 会重写 innerHTML，先挂的 style 会被冲掉）
          dispose = window.WB.mount(shadow, { base: MOUNT_PATH, css: css });
        }).catch((err) => {
          if (cancelled || !ref.current) return;
          const shadow = ref.current.shadowRoot || ref.current.attachShadow({ mode: 'open' });
          shadow.innerHTML = '';
          const box = document.createElement('div');
          box.style.cssText = 'padding:16px;color:#e6e8ee;font:13px/1.6 system-ui,sans-serif';
          box.textContent = '工作台装载失败：' + (err && err.message ? err.message : String(err));
          shadow.appendChild(box);
        });

        return () => {
          cancelled = true;
          if (typeof dispose === 'function') dispose();
        };
      }, []);

      return h('div', {
        ref,
        style: {
          height: '100%',
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        },
      });
    }

    return {
      inject: ['slots', 'sidebarRight'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'workbench',
          order: 5,
          label: '工作台',
        }, PanelIcon));

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'workbench',
        }, WorkbenchPanel));

        // 会话标题旁挂一个「终端」按钮：点一下拉起真 iTerm2 并 cd 到本会话的项目目录。
        // session 作用域槽位的标准 props（sessionId 等）由槽位系统注入，这里透传进组件。
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'workbench-float-terminal',
        }, function (p) {
          return h(FloatTerminalButton, { ctx: ctx, sessionId: p && p.sessionId });
        }));
      },
    };
  },
});
