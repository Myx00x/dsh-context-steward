// dsh-context-steward — browser half.
//
// One job: put a «速查·强制» switch in the composer's left tool row
// (`conversation.input.left`), so the user can turn "must read the quick-ref
// before touching anything" on and off **from the page**, without typing.
//
// Division of labour (deliberate):
//   - The **Host** half owns the switch: a file on disk, the `/quickref` slash
//     command, and a tiny JSON route (`/dsh-context-steward-quickref/...`).
//   - This half is only a remote control: it asks that route for the current
//     state and posts the flip. It never guesses state and never writes files.
//
// Why a JSON route instead of calling `/quickref`: a command invocation gets
// written into the conversation as a message (the user saw exactly that:
// rows of `quickref · 【状态】…` in the chat). The chip must only change colour,
// so it needs a channel that leaves no trace in the transcript.
//
// Why not a settings card: this plugin is mounted *inside an agent preset*,
// and preset-mounted plugins cannot register a settings namespace at all
// (documented in the Host half's root-store comment). A composer chip has no
// such restriction.
//
// Failure posture: everything here is optional. Missing React, missing
// `slots`, an old Host without the route — each of those simply means
// "no chip" or "chip can't talk", never a broken chat page.

/** Slot this chip occupies: compact controls at the left of the composer tool row. */
const SLOT = 'conversation.input.left'

/** Chip id, chosen so it never collides with a shipped entry (colliding replaces it). */
const CHIP_ID = 'hard-constraints-quickref'

/**
 * 消息末尾「轮记」按钮的打开回调。
 *
 * 注入器和面板是各自独立挂载的：面板可能晚于注入器出现、也可能压根没渲染。
 * 用一个模块级槽把两者接起来 —— 注入器只管调用，面板在时能开面板，
 * 面板不在时退回发事件（任何监听方都能接），按钮**永远有反应**。
 */
let ROUND_NOTE_OPEN = null;

/** 行内条点「改」时记下要编辑哪一轮，面板打开后读它并选中（读完即清）。 */
let ROUND_NOTE_EDIT_KEY = null;

/**
 * 面板不可用时的兜底编辑：直接弹两个输入框，填完就存。
 *
 * 为什么需要：面板挂在 dock 的 slot 上，宿主某些版本里那个 slot 不渲染，
 * 于是「＋ 轮记」点了毫无反应（用户实测）。宁可弹个朴素的输入框，
 * 也不能让入口变成死按钮。
 */
function roundNotePromptEdit(key, turn, route) {
  if (typeof document === 'undefined') return;
  // ⚠️ 不能用 window.prompt：Electron 渲染进程里它是禁用的（直接返回 null），
  // 用户点了会"毫无反应"。这里自绘一个最简浮层。
  // turn 有效就用 `turn:N`（按轮次精确对齐）；拿不到 turn 才用 `manual:`。
  // 绝不能把时间戳当成轮次号 —— 那样永远匹配不上任何一轮（真机旧数据里已有两条）。
  const validTurn = Number.isFinite(turn) && turn > 0 && turn <= 999999;
  const editSessionId = ROUND_NOTE_SESSION_ID;
  let saveSessionId = '';
  let saveReady = false;
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  const useKey = typeof key === 'string' && key !== ''
    ? key
    : (validTurn ? `turn:${turn}` : `manual:${Date.now()}`);

  const mask = document.createElement('div');
  mask.setAttribute('data-hc-note-editor', '1');
  mask.style.cssText = [
    'position:fixed', 'inset:0', 'z-index:9999',
    'background:rgba(0,0,0,0.45)', 'display:flex',
    'align-items:center', 'justify-content:center',
  ].join(';');

  const box = document.createElement('div');
  box.style.cssText = [
    'width:420px', 'maxWidth:calc(100vw - 40px)',
    'background:rgba(28,28,30,0.99)', 'color:#eee',
    'border:1px solid rgba(128,128,128,0.4)', 'border-radius:12px',
    'padding:16px', 'font-size:13px', 'font-family:inherit',
    'box-shadow:0 10px 40px rgba(0,0,0,0.5)',
  ].join(';');

  const title = document.createElement('div');
  // 标题带上轮号：用户一眼能看出自己在改哪一轮，而不是"又一个空框"
  title.textContent = validTurn ? `第 ${turn} 轮的轮记` : '写这一轮的轮记';
  title.style.cssText = 'font-size:14px;font-weight:600;margin-bottom:12px;';
  box.appendChild(title);

  const mk = (labelText, value) => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'margin-bottom:10px;';
    const label = document.createElement('div');
    label.textContent = labelText;
    label.style.cssText = 'font-size:12px;opacity:0.6;margin-bottom:4px;';
    const input = document.createElement('textarea');
    input.value = value;
    input.rows = 2;
    input.style.cssText = [
      'width:100%', 'box-sizing:border-box', 'resize:vertical',
      'font-size:13px', 'line-height:1.5', 'padding:6px 8px',
      'border-radius:8px', 'border:1px solid rgba(128,128,128,0.4)',
      'background:rgba(255,255,255,0.06)', 'color:inherit', 'font-family:inherit',
    ].join(';');
    wrap.appendChild(label);
    wrap.appendChild(input);
    box.appendChild(wrap);
    return input;
  };
  const userInput = mk('用户要什么', '');
  const doneInput = mk('结论：做了什么', '');

  // ⚠️ 2026-11-23 第四修：这个兜底浮层**必须自己取数**。
  // 原来它只开两个空框、保存时按 `useKey` 覆盖 —— 但 `useKey` 是调用方给的，
  // 而用户看到的是"点『改』进去还是空框、保存后像新建的"，因为浮层从不 load。
  // 面板（`RoundNotesBadge`）会 load，可它只在宿主 slot 渲染出来时才存在；
  // 浮层是主路径时必须和面板等价：先拉一次、把这一轮已有的 user/done 填进去。
  try {
    const q = editSessionId === ''
      ? ''
      : `?session=${encodeURIComponent(editSessionId)}`;
    fetch(`${route}/roundnotes/list${q}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((v) => {
        if (v?.ok !== true || !Array.isArray(v.notes)) return;
        saveSessionId = typeof v.sessionId === 'string' ? v.sessionId : editSessionId;
        saveReady = saveSessionId !== '';
        const hit = v.notes.find((n) => n !== null && typeof n === 'object' && n.key === useKey);
        if (hit === undefined) return;
        const u = String(hit.user ?? '');
        const d = String(hit.done ?? '');
        // 只在用户还没动手时填，避免把刚敲的字冲掉
        if (userInput.value === '') userInput.value = u;
        if (doneInput.value === '') doneInput.value = d;
      })
      .catch(() => {});
  } catch {
    /* 取不到就保持空框，保存仍按 useKey 覆盖 */
  }

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;justify-content:flex-end;margin-top:6px;';
  const btn = (labelText, primary, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = labelText;
    b.style.cssText = [
      'font-size:12px', 'padding:5px 14px', 'border-radius:8px', 'cursor:pointer',
      'font-family:inherit', 'color:inherit',
      `border:1px solid rgba(128,128,128,${primary ? '0.6' : '0.35'})`,
      `background:rgba(128,128,128,${primary ? '0.28' : '0.10'})`,
    ].join(';');
    b.addEventListener('click', onClick);
    return b;
  };
  const close = () => { try { mask.remove(); } catch { /* 忽略 */ } };
  box.appendChild(status);
  row.appendChild(btn('取消', false, close));
  row.appendChild(btn('保存', true, () => {
    if (!saveReady) {
      status.textContent = '正在读取当前会话，请稍后再保存';
      status.style.cssText = 'color:#b42318;font-size:12px;margin-top:6px;';
      return;
    }
    const user = userInput.value.trim();
    const done = doneInput.value.trim();
    if (user === '' && done === '') { close(); return; }
    try {
      fetch(`${route}/roundnotes/save`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: saveSessionId || editSessionId, key: useKey, user, done }),
      }).then((r) => r.json()).then((v) => {
        if (v?.ok !== true) throw new Error('save failed');
        close();
        try { window.dispatchEvent(new CustomEvent('hc-round-note-saved')); } catch { /* 忽略 */ }
      }).catch(() => {
        status.textContent = '保存失败，请重试';
        status.style.cssText = 'color:#b42318;font-size:12px;margin-top:6px;';
      });
    } catch {
      status.textContent = '保存失败，请重试';
      status.style.cssText = 'color:#b42318;font-size:12px;margin-top:6px;';
    }
  }));
  box.appendChild(row);
  mask.appendChild(box);
  // 点遮罩空白处关闭
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  try {
    document.body.appendChild(mask);
    userInput.focus();
  } catch {
    /* 挂不上就只能放弃 */
  }
}

/**
 * 当前页面的会话 id。
 *
 * 注入器不是 React 组件，拿不到 slot 给的 `props.sessionId`；但拉轮记必须知道是哪个会话。
 * 由面板组件在挂载时写进来，注入器读它。
 *
 * **必须持久化**：面板没挂载时它就是空字符串，请求不带 `session` 后端只能合并全部会话，
 * 于是 A 会话的 `turn:43` 可能被 B 会话按同一轮号取走 —— 这就是"轮记串会话"。
 * 所以这里从 localStorage 恢复上次的会话 id，面板每次挂载再刷新一次。
 */
let ROUND_NOTE_SESSION_ID = (() => {
  try {
    const v = window.localStorage.getItem('hc-round-note-sid');
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
})();

/** 注入器的运行状况（面板里显示，用来定位"看不到"卡在哪一步）。 */
const NOTE_DEBUG = { rows: 0, notes: 0, injected: 0, at: 0 };

/**
 * 在对话里滚到某一条消息。
 *
 * `data-chat-flow-key` 是宿主给每个消息行的键；轮记的 key 取的是消息 id，
 * 两者能对上时就能精确跳过去。对不上（老消息没 id、或宿主换属性）就静默返回 ——
 * 定位是锦上添花，不能因为它抛错把面板带崩。
 */
function jumpToMessage(key) {
  if (typeof document === 'undefined' || typeof key !== 'string' || key === '') return;
  try {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(key)
      : key.replace(/["\\]/g, '\\$&');
    // 宿主给行挂了三个键：flow-key（流键）、node-key（节点键）、anchor-key（锚点）。
    // 轮记的 key 是消息 id，和哪一个对得上不确定，所以三个都试。
    let row = null;
    for (const attr of ['data-chat-node-key', 'data-chat-flow-key', 'data-chat-anchor-key']) {
      row = document.querySelector(`[${attr}="${escaped}"]`);
      if (row !== null) break;
    }
    if (row === null) return;
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    // 闪一下边框，让人看清落到哪了
    const prev = row.style.outline;
    row.style.outline = '2px solid rgba(120,160,255,0.85)';
    row.style.outlineOffset = '2px';
    setTimeout(() => {
      row.style.outline = prev;
      row.style.outlineOffset = '';
    }, 1200);
  } catch {
    /* 忽略 */
  }
}


/** Read a service off the injected owner: `owner.get(name)` first, then a plain property. */
function serviceAt(owner, name) {
  try {
    if (owner !== null && owner !== undefined && typeof owner.get === 'function') {
      const value = owner.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch (error) {
    // A global-store miss is the expected miss; the property may still answer.
  }
  try {
    return owner === null || owner === undefined ? undefined : owner[name]
  } catch (error) {
    return undefined
  }
}

/**
 * 状态是走 JSON 路由拿的（`{ ok, on, available }`），不再解析中文文本 ——
 * 之前那套【状态】/【可用】文本来回解析就是为了从命令回执里捞信息，
 * 现在路由直接给字段，那两个解析函数已删除（2026-10-25）。
 */

exports.apply = function apply(ctx) {
  try {
    let React = null
    try {
      React = require('react')
    } catch (error) {
      React = null
    }
    if (React === null || typeof React.createElement !== 'function') {
      console.warn('hard-constraints: react not available, quick-ref chip skipped')
      return
    }
    if (ctx === undefined || ctx === null || typeof ctx.inject !== 'function') {
      console.warn('hard-constraints: no ctx.inject, quick-ref chip skipped')
      return
    }

    // 自检开关：地址栏加 `?dshhc=1` 就能在控制台看到每一步落在哪（哪一步没到，一眼看出来）。
    // 安静成功是好事，但“安静”和“根本没跑”长得一模一样 —— 这条留给人排查用。
    const DIAG = typeof location !== 'undefined' && String(location.search).indexOf('dshhc=1') >= 0
    const diag = function (message, extra) {
      if (!DIAG) return
      if (extra === undefined) console.info('[hard-constraints] ' + message)
      else console.info('[hard-constraints] ' + message, extra)
    }
    // 一行无条件的痕迹：证明“这一半被加载并执行了”。只在每次页面加载时出现一次，不吵。
    console.info('[hard-constraints] client half loaded; add ?dshhc=1 for step-by-step diagnostics')

    // ⚠️ 只等 `slots`（2026-10-25 第二次真机教训）：
    // 原来等 `['slots', 'remote']` 两个服务——**任何一个不到，回调就永远不触发，而且一声不响**，
    // 症状正是“页面上什么都没有”。按钮的存在只依赖 `slots`。
    //
    // 状态与切换走**插件自己的小路由**（本文件和 Host 的 `QUICKREF_ROUTE` 是同一个值），
    // 不再走 `/quickref` 命令：命令调用会被写进对话（用户截图里那几条 `quickref ·【状态】…`），
    // 而他只要“点一下按钮变色”，不要在会话里留字。
    const ROUTE = '/dsh-context-steward-quickref'

    ctx.inject(['slots'], (owner) => {
      try {
        const slots = serviceAt(owner, 'slots')
        diag('services', { slots: slots !== undefined })
        if (slots === undefined || slots === null || typeof slots.inject !== 'function') {
          console.warn('hard-constraints: slots service unavailable, quick-ref chip skipped')
          return
        }

        const hasFetch = typeof fetch === 'function'

        /**
         * 问一次状态：`{ on, available }`；问不到就 `undefined`（＝还不知道）。
         *
         * `on` 决定白/金，`available` 决定能不能点（会话里没有速查文件时不可用）。
         */
        const request = async (path, init) => {
          const response = await fetch(ROUTE + path, init)
          if (!response.ok) {
            // 404/409 都走这里：把它说出来，否则“点了没反应”又变成猜谜。
            console.warn('hard-constraints: 速查开关路由回应 ' + String(response.status) + '（' + path + '）')
            return undefined
          }
          const data = await response.json()
          if (data === null || typeof data !== 'object' || data.ok !== true) {
            console.warn('hard-constraints: 速查开关路由回了看不懂的内容', data)
            return undefined
          }
          return { on: data.on === true, available: data.available === true, disabled: data.disabled === true }
        }

        const queryStatus = async (sessionId) => {
          if (!hasFetch) return undefined
          return request('/state?session=' + encodeURIComponent(sessionId), { method: 'GET', cache: 'no-store' })
        }

        /** 反过来；返回新状态（问不到就是 undefined，按钮保持不变）。 */
        const toggle = async (sessionId) => {
          if (!hasFetch) return undefined
          return request('/set', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: sessionId, toggle: true }),
          })
        }

        const QuickRefChip = function QuickRefChip(props) {
          // 同 `RoundNotesBadge`：props 可能是 undefined，取属性会崩整棵组件。
          const sessionId = props?.sessionId
          // 三个值都是 undefined 时等于“还不知道”：首帧、或命令服务还没连上。
          // 关键：**连上服务之后要重新问一次**，否则会一直停在首帧那次失败的白色上
          //（2026-10-25 真机：点了能切换，但按钮颜色永远不变，就是这个原因）。
          const [on, setOn] = React.useState(undefined)
          const [available, setAvailable] = React.useState(undefined)
          // 2026-11-23 用户定：这颗按钮默认**停用**（服务端报 disabled:true）。
          // 停用就整颗不渲染 —— 用户原话「时亮时不亮、来回切两次才认，感觉没啥用」。
          // 它想干的事改由设置页「速查前置」档位表达（按会话，且与闸门同源）。
          const [forceOff, setForceOff] = React.useState(true)
          const [busy, setBusy] = React.useState(false)
          // 当前在编辑哪一轮。空串 = 跟最新一轮（新轮记来了自动跟上）。
          // 轮次一多，全摊开根本找不到要改的那条 —— 用户原话"没法自主定位某一轮"。
          const [selectedKey, setSelectedKey] = React.useState('')
          const mounted = React.useRef(true)

          React.useEffect(() => {
            mounted.current = true
            if (typeof sessionId !== 'string' || sessionId === '') return undefined
            queryStatus(sessionId).then((value) => {
              if (!mounted.current || value === undefined) return
              setForceOff(value.disabled === true)
              setOn(value.on)
              setAvailable(value.available)
            }).catch(() => {
              // 问不到就当不可用：留个亮着的按钮比灰着更误导人。
              if (mounted.current) setAvailable(false)
            })
            return () => {
              mounted.current = false
            }
          }, [sessionId])

          // 服务端说停用 ⇒ 整颗不渲染（返回 null 必须放在所有 hook 之后，顺序才稳定）。
          if (forceOff) return null

          // 只有明确「可用」才算能点。unknown（首帧 / 还没问到 / 查询失败）先灰着，
          // 否则会出现「按钮亮着但点不动」，或者更糟——在没文件的会话里亮着。
          const usable = available === true
          const disabled = busy || typeof sessionId !== 'string' || sessionId === '' || !usable

          const title = available === false
            ? '“强制读速查”在本会话不可用：这个会话没有速查记忆文件，没有东西可读。'
            : available !== true
              ? '“强制读速查”：正在确认本会话有没有速查文件…'
              : on === true
                ? '速查·强制：开 —— 没读速查之前，写文件／执行命令都会被拦下。点一下关掉。'
                : '速查·强制：关 —— 只提醒、不拦。点一下打开，打开后没读速查就不许动手。'

          // 32px 圆形按钮 + 内联 SVG 放大镜（不引图标库——bundle 里 require 不到它们）。
          // 「开」＝金色实心；「关」＝白色描边空心；「不可用」＝灰色描边 + 灰色图标。
          // 注意：不可用必须换**颜色**，只压 opacity 会留下一个淡金色的按钮，看着仍是亮的。
          const GOLD = '#f0b450'
          const DIM = 'rgba(255, 255, 255, 0.28)'
          const lit = usable && on === true
          const ICON = 18
          const magnifier = React.createElement('svg', {
            width: ICON,
            height: ICON,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: '2',
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            focusable: 'false',
          },
          React.createElement('circle', { cx: '10.5', cy: '10.5', r: '6.5' }),
          React.createElement('line', { x1: '15.5', y1: '15.5', x2: '21', y2: '21' }))

          return React.createElement('button', {
            type: 'button',
            className: 'dsh-hc-quickref-chip',
            title,
            'aria-label': title,
            'aria-pressed': lit ? 'true' : 'false',
            'data-state': lit ? 'on' : on === false && usable ? 'off' : 'unknown',
            'data-available': available === true ? 'yes' : available === false ? 'no' : 'unknown',
            disabled,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '32px',
              height: '32px',
              padding: '0',
              marginLeft: '6px',
              borderRadius: '50%',
              border: `1px solid ${lit ? GOLD : usable ? 'rgba(255, 255, 255, 0.45)' : DIM}`,
              background: lit ? GOLD : usable ? 'rgba(255, 255, 255, 0.06)' : 'transparent',
              color: lit ? '#2a1d05' : usable ? 'inherit' : DIM,
              cursor: disabled ? (usable ? 'progress' : 'not-allowed') : 'pointer',
              opacity: usable ? (busy ? '0.6' : '1') : '0.55',
              transition: 'background 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease',
            },
            onClick: (event) => {
              if (event !== undefined && typeof event.preventDefault === 'function') event.preventDefault()
              if (disabled) return
              setBusy(true)
              toggle(sessionId).then((value) => {
                if (!mounted.current || value === undefined) return
                setOn(value.on)
                setAvailable(value.available)
              }).catch((error) => {
                console.warn('hard-constraints: 切换速查开关失败（%s）', String(error))
              }).then(() => {
                if (mounted.current) setBusy(false)
              })
            },
          }, magnifier)
        }

        // `sessionId` 是宿主给这个槽位的标准属性（见 slots 契约的 standardProps），
        // 所以不需要自己 `inject` 传参；这里只声明自己的 id / 顺序 / 无障碍标签。
        //
        // ⚠️ 注册要包在 `owner.effect(...)` 里（2026-10-25 真机教训，两处都试过才知道）：
        // 直接调 `slots.inject` 时，这次注册不属于任何 effect 作用域，卸载/重建时没人管它 ——
        // 工作正常的第三方客户端插件（如 dsh-context）都是 `effect(() => [slots.inject(...)])` 这个形状。
        const contribute = function () {
          diag('registering chip into ' + SLOT)
          return slots.inject(SLOT, () => slots.register({
            name: SLOT,
            id: CHIP_ID,
            order: 60,
            label: '速查·强制',
          }, QuickRefChip))
        }
        if (typeof owner.effect === 'function') owner.effect(contribute, 'hard-constraints: quick-ref chip')
        else contribute()

        // ── 设置页「对话设置」一栏 ──
        //
        // 用宿主自带的设置页（`settings.section` 是官方扩展点），不自己画浮层：
        // 外观交给 DSH 的页框架，换肤时自动跟着变，不会跟别页画风割裂。
        //
        // 数据在插件自己的 JSON 里（按 sessionId 存），不走 `configForms` ——
        // 那是**全局**设置文档，表达不了"每个对话各有一套"。
        const SETTINGS_ID = 'conversation-controls'
        const SETTINGS_ROUTE = '/dsh-context-steward-settings'

        const MODE_ROWS = [
          { value: 'standard', label: '标准', hint: '九条全开' },
          { value: 'minimal', label: '极简', hint: '只留「删除进回收站」和「说中文」' },
          { value: 'off', label: '关闭', hint: '全部不生效' },
        ]
        const ENFORCE_ROWS = [
          { value: 'full', label: '强制', hint: '违规就拦下来' },
          { value: 'basic', label: '部分强制', hint: '只拦最关键的两条，其余只提示' },
          { value: 'off', label: '关闭', hint: '连提示都不发' },
        ]

        const call = async (path, init) => {
          if (!hasFetch) return undefined
          try {
            const res = await fetch(SETTINGS_ROUTE + path, { cache: 'no-store', ...init })
            return await res.json()
          } catch {
            return undefined
          }
        }

        /**
         * 每条助手消息末尾追加一个「轮记」入口。
         *
         * 为什么用 DOM 注入：DSH 只有 `conversation.composer.dock` 这类"整块"的槽，
         * 没有"每条消息内部"的追加点；`conversation.chat.node` 是**接管渲染**（带 fallback），
         * 注册进去等于把聊天渲染全抢过来，不能碰。
         *
         * 做法上刻意保守：只追加自己的标记节点，不改动宿主节点。
         * 官方槽位存在时整体让位；槽位不在时才用这一层兜底。
         * 宿主重渲染把条冲掉后，MutationObserver 会按 DOM 标记补回来。
         */
        const attachRoundNoteEntries = function attachRoundNoteEntries() {
          if (typeof document === 'undefined') return () => {}
          /**
           * **全局单例**（2026-11-23 修「同一轮出现两个轮记 UI」）。
           *
           * 插件 apply 会跑多次（本机实测 7 次），每次都会走到这里；每份实例各挂一个
           * MutationObserver + 5 秒轮询，各自 `decorate()` 一遍 ⇒ 同一行被插两个框。
           * 重启后只有最先挂上的那份还能见到 DOM，于是又只剩一个 —— 正好对上
           * 用户"新轮次两个、重启后一个"的描述。
           *
           * 用 window 上的句柄做幂等：后来者只让前一份"再扫一次"，自己不再挂监听。
           */
          const SINGLETON = '__hcRoundNoteEntries'
          try {
            const live = window?.[SINGLETON]
            if (live !== undefined && typeof live.refresh === 'function') {
              live.refresh()
              return live.dispose
            }
          } catch { /* 忽略 */ }
          // 用 DOM 标记判断幂等，宿主重渲染后也能自愈。
          // 每个会话的轮记（key = 用户消息 id）。注入器是 DOM 层，自己拉一份。
          let notes = []
          let loadNotesSeq = 0
          const loadNotes = () => {
            if (!hasFetch) return Promise.resolve()
            const seq = ++loadNotesSeq
            const sid = ROUND_NOTE_SESSION_ID
            const q = typeof sid === 'string' && sid !== '' ? `?session=${encodeURIComponent(sid)}` : ''
            return fetch(`${SETTINGS_ROUTE}/roundnotes/list${q}`, { cache: 'no-store' })
              .then((r) => r.json())
              .then((v) => {
                // 2026-11-24：请求发出后用户可能已切会话。旧响应回来时必须丢弃，
                // 否则 A 会话的 notes 会覆盖 B 会话（异步乱序串会话）。
                if (seq !== loadNotesSeq || sid !== ROUND_NOTE_SESSION_ID) return
                if (v?.ok === true && Array.isArray(v.notes)) notes = v.notes
              })
              .catch(() => {})
          }

          /** 这一行是不是助手正文（宿主重渲染会换节点，所以每次都要重新判）。 */
          const isReplyRow = (row) => {
            const kind = row.getAttribute('data-chat-flow-kind') ?? ''
            // **只排除明确不是回复的两类**：过程行（工具/思考的流水）和用户消息。
            // 其余一律当成回复 —— 早先白名单只认 text/assistant，
            // 宿主一改 kind 名字（比如 assistant-text）整条注入就静默消失，
            // 用户连着三次"看不到"。宁可多插一条，也不能一条都没有。
            return kind !== 'turn-process' && kind !== 'user'
          }

          /** 点「改」：打开面板并选中这一轮；面板不在就弹输入框。 */
          const edit = (key, hintTurn) => {
            ROUND_NOTE_EDIT_KEY = key
            // 面板**已经打开**时再点另一行的「改」：`open` 不变 ⇒ 上面那个 effect 不重跑
            // ⇒ 面板停在上一条上（用户会以为"点错了/没反应"）。用一个事件补一次切换。
            try {
              window.dispatchEvent(new CustomEvent('hc-edit-round-note', { detail: key }))
            } catch {
              /* 没有 window 就算了 */
            }
            if (typeof ROUND_NOTE_OPEN === 'function') {
              try {
                ROUND_NOTE_OPEN()
                return
              } catch {
                /* 落到下面的兜底 */
              }
            }
            // 面板没挂载（宿主 slot 没渲染出来）时，至少要让用户能输入
            roundNotePromptEdit(key, hintTurn, SETTINGS_ROUTE)
          }

          /**
           * 往一条助手消息下面插「轮记条」。
           *
           * 为什么不只放个按钮：用户原话"和 oc 那边一样，放在每个轮次下面那一栏"。
           * 条里直接显示这一轮的两行摘要，不用点开面板才能看见内容。
           */
          /** 轮记框的内容指纹：同 key 但内容变化时必须重画（早先只比 key 会一直显示旧值）。 */
          const noteSig = (note) => [
            String(note?.key ?? ''), String(note?.turn ?? ''),
            String(note?.user ?? ''), String(note?.done ?? ''), String(note?.ask ?? ''),
          ].join('\u0001')

          const inject = (host, note) => {
            const box = document.createElement('div')
            box.setAttribute('data-hc-round-note', '1')
            // 记下这条框是哪一条轮记：重扫时靠它判断"内容变了要重画"还是"原样留着"。
            // 没有它就只能靠"框存在就跳过"，于是错的内容会一直赖在那一行上。
            box.setAttribute('data-hc-note-key', String(note?.key ?? ''))
            box.setAttribute('data-hc-note-sig', noteSig(note))
            box.style.cssText = [
              // flexBasis/width/order 三条都是为了**在 flex 父行里强制换行**：
              // 宿主把消息行做成 flex，子元素默认横排，条会被挤到边上看不见。
              'display:flex', 'alignItems:flex-start', 'gap:8px',
              'flex:1 0 100%', 'width:100%', 'boxSizing:border-box', 'order:99',
              'margin:4px 0 10px', 'padding:6px 10px',
              'border-left:2px solid rgba(128,128,128,0.35)',
              'background:rgba(128,128,128,0.06)',
              'border-radius:0 6px 6px 0',
              'font-size:12px', 'lineHeight:1.6', 'color:inherit',
            ].join(';')

            const body = document.createElement('div')
            body.style.cssText = 'flex:1 1 auto;min-width:0;'

            const head = document.createElement('div')
            head.style.cssText = 'opacity:0.55;font-size:11px;margin-bottom:2px;'
            // 轮号只在**真的确认**时才显示。存盘里的历史轮号有系统性 +1 偏差，
            // 所以条上一律不写号（`aligned`），免得把"第几轮"写错还看不出来。
            const headTurn = Number(note?.turn)
            head.textContent = note?.aligned === false && Number.isInteger(headTurn) && headTurn > 0
              ? `第 ${headTurn} 轮 · 轮记`
              : '轮记'
            body.appendChild(head)

            const line = (label, text) => {
              if (typeof text !== 'string' || text === '') return
              const el = document.createElement('div')
              el.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
              el.title = text
              el.textContent = `${label}：${text}`
              body.appendChild(el)
            }
            if (note !== undefined) {
              line('用户', note.user)
              line('结论', note.done)
            } else {
              line('', '这一轮还没有轮记')
            }
            // 用户原话（面板里已经加了，条上也给一行，方便确认是哪一轮）
            if (note !== undefined && typeof note.ask === 'string' && note.ask !== '') {
              const ask = document.createElement('div')
              ask.style.cssText = 'opacity:0.45;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
              ask.title = note.ask
              ask.textContent = `原话：${note.ask}`
              body.appendChild(ask)
            }
            box.appendChild(body)

            const btn = document.createElement('button')
            btn.type = 'button'
            btn.textContent = '改这一轮'
            btn.title = '编辑这一轮的轮记'
            btn.style.cssText = [
              'flex:0 0 auto', 'padding:2px 10px', 'font-size:11px', 'line-height:18px',
              'border-radius:9px', 'border:1px solid rgba(128,128,128,0.45)',
              'background:rgba(128,128,128,0.14)', 'color:inherit',
              'opacity:0.9', 'cursor:pointer', 'font-family:inherit',
            ].join(';')
            const openEditor = (ev) => {
              try {
                ev?.stopPropagation?.()
              } catch {
                /* 忽略 */
              }
              edit(note?.key ?? '', note?.turn ?? -1)
            }
            btn.addEventListener('click', openEditor)
            btn.addEventListener('mouseenter', () => { btn.style.opacity = '1' })
            btn.addEventListener('mouseleave', () => { btn.style.opacity = '0.9' })
            box.appendChild(btn)
            // 整条都能点开编辑：只靠一个小按钮时，用户会直接说"找不到修改方法"
            //（2026-11-23 用户实测反馈）。点正文或标题都能进编辑器。
            box.style.cursor = 'pointer'
            box.title = '点这一条编辑本轮轮记'
            box.addEventListener('click', openEditor)

            host.appendChild(box)
          }

          const decorate = () => {
            // 轮记 UI **只有这一套**（DOM 兜底条）。官方槽位已放弃注册，
            // 所以这里不需要再跟槽位抢或互斥。见 `contributeNoteActions` 的注释。
            let rows;
            try {
              rows = [...document.querySelectorAll('[data-chat-flow-key]')]
            } catch {
              return
            }
            // 只认**最内层**的行：外层 turn 容器也带 `data-chat-flow-key`，
            // 父子都匹配的话同一轮会被插两条（用户截图里就是两条并排）。
            //
            // ⚠️ 为什么**不能**拿 `[data-turn-tail]` 当锚（2026-11-23 最后一次返工结论）：
            //   宿主 asar 原文是
            //     if (closing === null) return tail === null ? null
            //       : jsx('div', { 'data-turn-tail': data.turn, children: tail })
            //   它只在 `closing === null` 这个分支里渲染 —— **正常收尾的轮次根本没有
            //   这个节点**。以它为锚 ⇒ 一条都插不出来（用户原话：「很好，又消失了」）。
            //
            // 对齐方式：宿主 DOM 的顺序是「用户行 → 本轮所有助手行 → 用户行 …」，
            // 所以**按用户行切段**、每段取最后一个助手行当轮尾 —— 段与轮一一对应，
            // 同一轮有多个步骤/多段正文也不会错位（以前按"行数"对齐正是这里错的）。
            const items = rows.filter((row) => row.querySelector('[data-chat-flow-key]') === null)

            const segments = []
            const askOf = []
            const turnOf = []
            for (const item of items) {
              const kind = item.getAttribute('data-chat-flow-kind') ?? ''
              // 轮号：宿主**每一行**都带 `data-chat-turn`（asar 原文
              // `"data-chat-flow-kind":routedNode.kind,"data-chat-turn":turn`）。
              // 2026-11-23 的旧结论"`data-chat-turn` 不存在"是错的 —— 那是在错的行上找。
              // 现在顺手读下来当参考值（尚未参与配对，先让日志能自证）。
              const rowTurn = Number(item.getAttribute('data-chat-turn'))
              if (kind === 'user') {
                segments.push([])
                // 记下这一轮用户原话的开头：**这是最可靠的对齐键**
                //（轮号有 off-by-one 历史，原话不会骗人）。
                let text = ''
                try {
                  // ⚠️ 2026-11-25 修（用户实测"内联轮记条几轮不显示"）：整行
                  //    `textContent` 会带上时间戳（`[data-clock="start"]`）、附件名、引用摘要，
                  //    而存盘 ask 是 messages 里的纯原话 ⇒ 全文精确相等永远失败。
                  //    只取气泡内文字（`[data-message-bubble]`），拿不到再退回"整行减时钟"。
                  const bubble = item.querySelector('[data-message-bubble]')
                  if (bubble !== null && bubble !== undefined) {
                    text = String(bubble.textContent ?? '')
                  } else {
                    const clone = item.cloneNode(true)
                    for (const clock of clone.querySelectorAll('[data-clock]')) clock.remove()
                    text = String(clone.textContent ?? '')
                  }
                  text = text.replace(/\s+/g, ' ').trim()
                } catch {
                  text = ''
                }
                askOf.push(text)
                turnOf.push(Number.isInteger(rowTurn) && rowTurn > 0 ? rowTurn : -1)
                continue
              }
              if (kind === 'turn-process') continue
              if (segments.length === 0) segments.push([])
              // `steering` = 用户在**本轮中途**插的指引（宿主 CSS 实证有这个 kind），
              // 它不是助手回复。旧写法把它当普通行收下，于是"段尾"可能落到它头上，
              // 轮记条就挂到了用户自己的引导消息下面（审计指出、此处修）。
              if (kind === 'steering') continue
              segments[segments.length - 1].push(item)
            }
            // 每段最后一个助手行 = 该轮的落点（带上这一段的用户原话，用来认轮）
            const anchors = []
            for (let i = 0; i < segments.length; i += 1) {
              const list = segments[i]
              // `rows` 带上整段：插框时要靠它保证"一段只有一个框"（见 placeBox）。
              if (list.length > 0) {
                anchors.push({
                  row: list[list.length - 1],
                  ask: askOf[i] ?? '',
                  turn: turnOf[i] ?? -1,
                  rows: list,
                })
              }
            }

            // 参与匹配的条目：**有内容就要**，不再要求有轮号。
            // 新写入的键是 `ask:<hash>`（按用户原话定的），根本没有轮号；
            // 早先这里按 `turn > 0` 过一遍，把新条目全滤掉了 —— 这正是
            // "最近两轮没有轮记"的直接原因。
            const ordered = [...notes].filter((n) => {
              const hasUser = typeof n?.user === 'string' && n.user.trim() !== ''
              const hasDone = typeof n?.done === 'string' && n.done.trim() !== ''
              return hasUser || hasDone
            })

            NOTE_DEBUG.rows = anchors.length
            NOTE_DEBUG.notes = notes.length
            NOTE_DEBUG.at = Date.now()
            let filled = 0

            // ── 认轮只有一条判据：用户原话 ──
            //
            // 这段历史教训够长了：`data-chat-turn` 不存在、`[data-turn-tail]` 只在
            // 一个分支里渲染、`turn/start` 的号时而 +1 时而 +2 —— 凡是拿轮号算的，
            // 隔几轮必错一次（用户实测"只有最近这两轮错"）。
            //
            // 而 DOM 里每一段都带着**它自己的用户原话**，轮记里也存着同一句。
            // 所以这里只做一件事：按原话配对。配不上就**不显示**，绝不猜、
            // 绝不按顺序推、绝不末尾对齐 —— 任何"猜"都会把别的轮记塞进来。
            const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
            /** 原话必须按规范化后的全文精确相等，前缀匹配会把不同请求串在一起。 */
            const sameAsk = (a, b) => {
              const x = norm(a)
              const y = norm(b)
              return x !== '' && y !== '' && x === y
            }

            const usedKeys = new Set()
            /**
             * 每轮只允许**一个**轮记框（2026-11-23 修「重启前出现两个轮记 UI」）。
             *
             * 起因：锚点是"本段最后一行业务行"。流式输出时每追加一行，锚点就换到新行，
             * 而旧行上那个框**还挂在 DOM 里**（它不再是锚点，所以守卫 `row.querySelector`
             * 看不见它）⇒ 再插一次就变成两个。重启后页面重排、只扫一遍，于是又只剩一个 ——
             * 这正好对上用户"新轮次两个、重启后一个"的描述。
             *
             * 做法：插之前先把**整段**里除目标行以外的框全清掉；目标行已有同内容的框就留着。
             */
            const placeBox = (segmentRows, targetRow, note) => {
              for (const other of segmentRows) {
                if (other === targetRow) continue;
                try {
                  other.querySelector('[data-hc-round-note]')?.remove()
                } catch { /* 忽略 */ }
              }
              const box = targetRow.querySelector('[data-hc-round-note]')
              if (box !== null) {
                // 同 key 且内容没变才留着；内容变了（其他端更新/用户改过）必须重画，
                // 否则 6 秒轮询只会 decorate，旧正文永久挂着。
                if (box.getAttribute('data-hc-note-key') === String(note.key)
                  && box.getAttribute('data-hc-note-sig') === noteSig(note)) return false
                box.remove()
              }
              if (targetRow.querySelector('[data-hc-note-action]') !== null) return false
              inject(targetRow, note)
              return true
            }

            for (const { row, ask, turn, rows: segmentRows } of anchors) {
              const box = row.querySelector('[data-hc-round-note]')
              let note
              // ① 轮号精确命中优先（前提：条目自己带轮号）。
              //    审计结论：文本配对有两个方向都会错 —— 两轮都只说「继续」时会
              //    互相抢（前一段先到先得），而两轮前 12 字相同又会判成同一条。
              //    宿主每行都有 `data-chat-turn`，所以"有轮号就按轮号配"永远更准。
              //
              // ⚠️ 2026-11-25 修（用户实测：全局面板看得到、每轮下面的内联条几轮不显示）：
              //    `turn` = 我们按用户消息数的轮号（服务端写入时算的 `hostTurn - 2`）；
              //    `hostTurn` = 宿主自己的轮次号。而这里局部变量 `turn` 取的是宿主 DOM 的
              //    `data-chat-turn`，是宿主轮号。原来只比 `cand.turn === turn` ⇒ 95 比 97，
              //    **永远差 2 不命中**，只能退回 ② 的原话全文精确相等；原话取自渲染后的
              //    textContent，一旦有渲染差异整条就不显示。
              //
              // ⚠️ 但**绝不能**把两个轮号并列成 `A || B` 交给一次 find：
              //    两者恒差 2 ⇒ A 条的 `turn` 恰好等于 B 条的 `hostTurn`，命中谁取决于
              //    数组顺序，换个排序就会给第 X 轮挂上第 X+2 轮的轮记。
              //    （速查「两个都认会串轮」已记此坑。）逐级短路：先只认 hostTurn，
              //    找不到才给「没记 hostTurn 的老条目」按 turn 兜底。
              if (Number.isInteger(turn) && turn > 0) {
                note = ordered.find((cand) => !usedKeys.has(cand.key)
                  && Number.isInteger(cand.hostTurn) && cand.hostTurn === turn)
                if (note === undefined) {
                  note = ordered.find((cand) => !usedKeys.has(cand.key)
                    && !(Number.isInteger(cand.hostTurn) && cand.hostTurn > 0)
                    && Number.isInteger(cand.turn) && cand.turn === turn)
                }
              }
              // ② 没有轮号才退回内容配对
              if (note === undefined && norm(ask) !== '') {
                for (const cand of ordered) {
                  if (usedKeys.has(cand.key)) continue
                  // 优先比 `ask`（该轮原话）；老数据没有 ask 时退回 `user`
                  //（那批条目的 user 存的就是原话）。
                  // 老数据（`turn:*` 键）的 `ask` 是后来补写进去的、可能张冠李戴，
                  // 只有 `ask:*` 键的 `ask` 才是"写的时候从 messages 直接取的"。
                  // 所以按内容匹配时：`ask:*` 用 ask+user，`turn:*` 只认 user。
                  const byContent = String(cand.key ?? '').startsWith('ask:')
                  if (byContent ? (!sameAsk(cand.ask, ask) && !sameAsk(cand.user, ask)) : !sameAsk(cand.user, ask)) continue
                  note = cand
                  break
                }
              }
              // 段里任何一行有框都算"这一轮已经有框了"：以它为准，别在别处再插一条。
              // ⚠️ 2026-11-23（独立审计抓到的"同一轮两个框"残留路径）：
              // 原写法用 `.find()` 只删**第一个**残留框 —— 同段有两个残留时要两次扫描
              // 才清干净，而扫描一旦因为异常停了，就永远剩一个。改成把本段所有框删光。
              const cleanSegment = () => {
                for (const r of segmentRows) {
                  for (const el of r.querySelectorAll('[data-hc-round-note]')) el.remove()
                }
                if (box !== null) box.remove()
              }
              if (note === undefined) {
                // 这一轮没有轮记（或原话对不上）⇒ **把可能残留的旧框全删掉**。
                // 不删的话：上一轮按错号插进去的框会一直挂着，用户看到的
                // 就是"这一轮下面是上一轮的内容"，重扫还会再插一个 ⇒ 两个框。
                cleanSegment()
                continue
              }
              usedKeys.add(note.key)
              if (placeBox(segmentRows, row, note)) filled += 1
            }

            // ③ 收尾清扫：整页里凡是**不在任何锚点段内**的框一律删掉。
            //    审计指出的残留路径：某一轮的助手行全被过滤掉时该轮没有锚点，
            //    于是"这一轮既不清也不插"，旧框永久挂着（同时表现为条目消失）。
            try {
              const live = new Set()
              for (const anchor of anchors) for (const r of anchor.rows) live.add(r)
              for (const el of document.querySelectorAll('[data-hc-round-note]')) {
                const hostRow = el.parentElement
                if (hostRow !== null && live.has(hostRow)) continue
                el.remove()
              }
            } catch { /* 清扫失败不影响已插的框 */ }

            // ⚠️ 轮次串位的根因与最终修法（2026-11-23 第 N 次返工）：
            //
            // 以前一切对齐都建立在"从 reply 行读出轮号"上。但 DOM 里
            // `data-chat-turn` **根本不存在**（asar 只有 `data-chat-turn-spacer`），
            // reply 行深处也拿不到 `[data-turn-tail]`（它是兄弟节点，不在祖先链上）
            // ⇒ 轮号恒为 NaN ⇒ 全部退回"末尾对齐" ⇒ 只要某轮有多条正文行或
            // 有一条轮记缺口，**整体错位**，于是用户看到"这一轮的不是这一轮的"。
            // 现在的做法见上面：按用户行切段拿段尾当锚，段与轮一一对应，不再靠行数。
            try {
              NOTE_DEBUG.injected = document.querySelectorAll('[data-hc-round-note]').length
              NOTE_DEBUG.filled = filled
            } catch {
              /* 忽略 */
            }
          }
          /**
           * 轮记内容指纹：判断"这次拉到的和上次是否同一份"。
           *
           * ⚠️ 2026-11-25 修（用户实测"轮记 UI 回归了，但会每隔几秒消失一瞬间"）：
           *    `refresh()` 是"先摘掉所有框再重插"，而 6 秒轮询每次都调它
           *    ⇒ 每 6 秒整片轮记条消失一瞬再出现 = 闪烁。
           *    轮询改走 `pollRefresh()`：指纹没变就完全不碰 DOM。
           */
          let lastNoteSig = ''
          const notesSig = () => notes
            .map((n) => `${n?.key ?? ''}\u0001${n?.user ?? ''}\u0001${n?.done ?? ''}`)
            .join('\u0002')

          /** 强制刷新：清空 + 重拉 + 重建（内容确实变了时用）。 */
          const refresh = () => {
            try {
              for (const old of document.querySelectorAll('[data-hc-round-note]')) old.remove()
            } catch {
              /* 忽略 */
            }
            return loadNotes()
              .then(() => { lastNoteSig = notesSig(); return decorate() })
              .catch(() => decorate())
          }

          /** 轮询用：内容没变就不碰 DOM，避免"每隔几秒闪一下"。 */
          const pollRefresh = () => loadNotes()
            .then(() => {
              if (notesSig() === lastNoteSig) return undefined
              return refresh()
            })
            .catch(() => undefined)

          // 面板保存成功后通知这里重拉（同一个页面内两个组件，用事件解耦）
          const onSaved = () => { refresh() }
          try { window.addEventListener('hc-round-note-saved', onSaved) } catch { /* 忽略 */ }

          // 先拉一份轮记，拿到内容再装饰；拿不到也照常装饰（显示空条）
          refresh()
          // ⚠️ 还要**定时补拉**（2026-11-23）：轮记是"这一轮说完了"才写进来的，
          // 而工具写盘不会广播 `hc-round-note-saved`。只靠挂载/保存事件的话，
          // 当前这一轮永远停在"还没有轮记"，用户会以为工具没生效。
          // 6 秒一次足够（写盘只在收尾时发生），且只在页面可见时跑。
          let notePoll
          try {
            notePoll = setInterval(() => {
              try {
                if (document.visibilityState === 'hidden') return
                // 2026-11-24：早先这里只 `loadNotes().then(decorate)`，
                // 同 key 的框因为"已存在"被保留，轮记在其他端更新后正文永久旧值。
                // 2026-11-25：改走 pollRefresh() —— 内容没变不碰 DOM，
                //   否则每次轮询都"全摘再重插"，用户看到每 6 秒闪一下。
                pollRefresh().catch(() => {})
              } catch {
                /* 忽略 */
              }
            }, 6000)
          } catch { /* 没有定时器就算了 */ }
          let observer
          let timer
          try {
            // body 上的 subtree 观察会非常密集（流式输出每帧都在变）。
            // 合并到 60ms 一次重扫，避免长会话里每帧都跑一遍选择器。
            observer = new MutationObserver(() => {
              if (timer !== undefined) return
              timer = setTimeout(() => {
                timer = undefined
                decorate()
              }, 60)
            })
            // 用 documentElement 而不是 body：插件可能在 <body> 还不存在时就执行，
            // 那时 observe(body) 会抛错被吞掉 ⇒ 只做一次空扫，**之后永远不再补**
            //（这就是"注入器明明在跑却一条都看不到"的原因）。
            const target = document.body ?? document.documentElement
            if (target === null || target === undefined) {
              // 极端情况：连根节点都没有，稍后再试
              setTimeout(() => {
                try { observer.observe(document.documentElement, { childList: true, subtree: true }) } catch { /* 忽略 */ }
              }, 200)
            } else {
              observer.observe(target, { childList: true, subtree: true })
            }
          } catch {
            /* 观察不了就只做一次性注入 */
          }
          const dispose = () => {
            try { window.removeEventListener('hc-round-note-saved', onSaved) } catch { /* 忽略 */ }
            try { observer?.disconnect() } catch { /* 忽略 */ }
            try { if (timer !== undefined) clearTimeout(timer) } catch { /* 忽略 */ }
            try { if (notePoll !== undefined) clearInterval(notePoll) } catch { /* 忽略 */ }
            try { if (window?.[SINGLETON]?.dispose === dispose) delete window[SINGLETON] } catch { /* 忽略 */ }
          }
          // 登记成单例：后来者据此判断"已经有人在管这一摊了"
          try {
            window[SINGLETON] = { refresh, dispose }
          } catch { /* 忽略 */ }
          return dispose
        }

        /**
         * 「轮记」：输入框下方一个小按钮，点开列出本会话每一轮的摘要，可以直接改。
         *
         * 为什么放 dock 不放消息列表：DSH 没有"每条消息底部"的扩展点，
         * 而 dock 就在眼前、和上下文徽标挨着，改动轮记不用翻历史。
         */
        const RoundNotesBadge = function RoundNotesBadge(props) {
          // ⚠️ `props` 可能是 undefined（宿主在不同时机传法不一样），直接取属性会
          // TypeError → 组件整棵崩掉 → 宿主的 slot occupant 变成 `active: false`
          //（真机验证：`conversation.composer.dock` 里 `hard-constraints-round-notes`
          // 就是 inactive，于是"下面那一栏少了一个按钮"）。一律可选链。
          const sessionId = props?.sessionId
          const [open, setOpen] = React.useState(false)
          const [notes, setNotes] = React.useState([])
          const [draft, setDraft] = React.useState({})
          const [draftSession, setDraftSession] = React.useState(typeof sessionId === 'string' ? sessionId : '')
          const sessionRef = React.useRef(sessionId)
          sessionRef.current = sessionId
          const [busy, setBusy] = React.useState(false)
          // 当前在编辑哪一轮。空串 = 跟最新一轮（新轮记来了自动跟上）。
          // ⚠️ 这个 state 必须**在本组件里**声明：早先它只声明在 `QuickRefChip`
          // 里面，本组件同名的 `setSelectedKey(...)` 直接 ReferenceError，
          // effect 一跑就崩（详见上面 props 那段注释）。
          const [selectedKey, setSelectedKey] = React.useState('')

          /**
           * 新建/补一条轮记。
           *
           * ⚠️ 不能用 `manual:时间戳` 当 key（2026-11-23 验收实测）：
           * 那种键**没有轮号**，前端按轮匹配时被 filter 掉，内容写进去也永远
           * 显示不到任何一轮下面 —— 用户看到的就是"我写了，但哪都没有"。
           * 服务端现在也直接 400 拒收。
           *
           * 正确语义是"一轮一条"，所以这里**只用最新的那个真实轮号**
           *（`maxTurn`，绝不用 `maxTurn + 1` 造超前轮号 —— 那会让"按 turn 回推"
           * 的所有格子整体差 1，又变成串位）。
           */
          const addNew = () => {
            const maxTurn = notes.reduce((max, n) => {
              const t = Number(n?.turn)
              return Number.isInteger(t) && t > max ? t : max
            }, 0)
            if (maxTurn === 0) return
            const key = `turn:${maxTurn}`
            if (notes.some((n) => n.key === key)) {
              // 已经有这一轮的轮记了：直接切过去改，不再造重复项
              setSelectedKey(key)
              return
            }
            const item = {
              key,
              turn: maxTurn,
              index: notes.length,
              user: '',
              done: '',
              ask: '',
              required: false,
            }
            setNotes((prev) => [...prev, item])
            setDraft((prev) => ({ ...prev, [key]: { user: '', done: '' } }))
            setSelectedKey(key)
          }

          // 面板的异步 load：切会话时旧响应不能覆盖新会话（2026-11-24）。
          const loadSeq = React.useRef(0)
          const load = React.useCallback(() => {
            if (!hasFetch) return
            const seq = ++loadSeq.current
            setDraftSession(null)
            // ⚠️ 2026-11-23 第三修：这里原来写的是
            //     `if (!hasFetch || sessionId === undefined) return`
            // —— dock 槽位在某些宿主版本下**不传 `sessionId`**，于是面板一次都不 load，
            // `draft` 永远是 `{}`：外面行内的轮记条能显示（它走 `ROUND_NOTE_SESSION_ID`
            // 为空时由服务端回退到 lastActive），点「改」进来的面板却是**空的**，
            // 保存时再落成 `manual:时间戳` 新建一条。用户看到的就是"这不是改，是新建"。
            // 结论：会话 id 只是**可选提示**，缺了就交给服务端的 lastActive 兜底，不能早退。
            const sid = typeof sessionId === 'string' ? sessionId : ''
            const q = sid === '' ? '' : `?session=${encodeURIComponent(sid)}`
            fetch(`${SETTINGS_ROUTE}/roundnotes/list${q}`, { cache: 'no-store' })
              .then((r) => r.json())
              .then((v) => {
                if (seq !== loadSeq.current || sid !== (typeof sessionRef.current === 'string' ? sessionRef.current : '')) return
                if (v?.ok !== true || !Array.isArray(v.notes)) return
                setNotes(v.notes)
                const d = {}
                for (const n of v.notes) d[n.key] = { user: n.user, done: n.done }
                setDraft(d)
                setDraftSession(typeof v.sessionId === 'string' ? v.sessionId : sid)
              })
              .catch(() => {})
          }, [sessionId])

          // 把会话 id 交给注入器（它不是 React 组件，拿不到 props）
          React.useEffect(() => {
            ROUND_NOTE_SESSION_ID = typeof sessionId === 'string' ? sessionId : ''
            // 持久化：注入器在面板没挂载时也要知道是哪个会话，否则后端只能合并全部会话，
            // 不同会话的同一个 `turn:43` 会互相顶替（"轮记串会话"）。
            if (ROUND_NOTE_SESSION_ID !== '') {
              try { window.localStorage.setItem('hc-round-note-sid', ROUND_NOTE_SESSION_ID) } catch { /* 忽略 */ }
            }
            // 注入器可能在我们挂载前就拉过一次（那时还不知道会话）——
            // 这里补一次刷新，让它按正确的会话重拉。
            try { window.dispatchEvent(new CustomEvent('hc-round-note-saved')) } catch { /* 忽略 */ }
          }, [sessionId])

          // 挂上就先拉一次：按钮上要显示"有几轮轮记"，一直不打开也要有数
          React.useEffect(() => {
            setNotes([])
            setDraft({})
            setDraftSession(null)
            setSelectedKey('')
            load()
          }, [load])
          React.useEffect(() => {
            if (open) load()
          }, [open, load])

          // 行内条点了「改」→ 面板打开并直接落到那一轮
          React.useEffect(() => {
            if (open !== true) return
            if (typeof ROUND_NOTE_EDIT_KEY !== 'string' || ROUND_NOTE_EDIT_KEY === '') return
            setSelectedKey(ROUND_NOTE_EDIT_KEY)
            ROUND_NOTE_EDIT_KEY = null
          }, [open, notes])

          // 面板已开着时又点别的行的「改」：上面那个 effect 不会重跑（`open` 没变），
          // 所以单独听一个事件来切过去。切过去之后必须**重新 load()** ——
          // 否则 draft 里还是打开那一刻的快照，用户看到的就是空白框（"这不是改是新建"）。
          React.useEffect(() => {
            const onEdit = (ev) => {
              const key = ev?.detail
              if (typeof key !== 'string' || key === '') return
              setSelectedKey(key)
              load()
            }
            try { window.addEventListener('hc-edit-round-note', onEdit) } catch { /* 忽略 */ }
            return () => {
              try { window.removeEventListener('hc-edit-round-note', onEdit) } catch { /* 忽略 */ }
            }
          }, [load])

          // 消息末尾那些「轮记」入口点一下也打开这个面板。
          // 注册到模块级槽（不依赖 React 事件系统），面板卸载时注销，
          // 免得注入器点到已经销毁的组件。
          React.useEffect(() => {
            const onOpen = () => setOpen(true)
            const prev = ROUND_NOTE_OPEN
            ROUND_NOTE_OPEN = onOpen
            try { window.addEventListener('hc-open-round-notes', onOpen) } catch { /* 忽略 */ }
            return () => {
              if (ROUND_NOTE_OPEN === onOpen) ROUND_NOTE_OPEN = prev ?? null
              try { window.removeEventListener('hc-open-round-notes', onOpen) } catch { /* 忽略 */ }
            }
          }, [])

          // 消息末尾的轮记入口**不在这里启动**。
          // 它原先挂在面板的 effect 上，结果是：dock 面板因任何原因没渲染
          // （宿主版本差异 / slot 冲突 / 上面的白屏），消息里的入口也一起消失。
          // 现在由 apply 那一层的 effect 独立启动（见 attachRoundNoteEntries 的调用点）。

          if (!hasFetch) return null

          const save = (key) => {
            const cur = draft[key]
            const sid = typeof sessionId === 'string' && sessionId !== ''
              ? sessionId
              : (typeof draftSession === 'string' ? draftSession : '')
            if (cur === undefined || sid === '' || draftSession !== sid) return
            setBusy(true)
            fetch(`${SETTINGS_ROUTE}/roundnotes/save`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ session: sid, key, user: cur.user, done: cur.done }),
            }).then((r) => r.json()).then((v) => {
              if (v?.ok === true) {
                load()
                // 让消息下面的轮记条跟着更新
                try { window.dispatchEvent(new CustomEvent('hc-round-note-saved')) } catch { /* 忽略 */ }
              }
            }).catch(() => {}).then(() => setBusy(false))
          }

          const field = (key, which, n) => React.createElement('textarea', {
            key: which,
            value: draft[key]?.[which] ?? '',
            rows: 2,
            placeholder: which === 'user' ? '这一轮他要什么' : '做到哪、关键结论',
            onChange: (ev) => setDraft({
              ...draft,
              [key]: { ...(draft[key] ?? { user: '', done: '' }), [which]: ev.target.value },
            }),
            style: {
              width: '100%', boxSizing: 'border-box', resize: 'vertical',
              fontSize: '13px', lineHeight: '1.5', fontFamily: 'inherit',
              padding: '6px 8px', borderRadius: '6px',
              border: '1px solid rgba(128,128,128,0.35)',
              background: 'rgba(128,128,128,0.08)', color: 'inherit',
            },
          })

          // 弹层必须 fixed：dock 那一行只有几十像素宽，
          // 用 absolute + left/right 会被父容器宽度夹成一条竖缝（用户："窗口还是太小"）。
          // 当前编辑哪一轮：没选过就跟着最新一轮（新轮记进来时自动跟到新的）
          const currentKey = selectedKey !== ''
            ? selectedKey
            : (notes.length > 0 ? notes[notes.length - 1].key : '')

          const panel = open === true ? React.createElement('div', {
            style: {
              position: 'fixed', bottom: '150px', right: '28px', zIndex: 60,
              width: '440px', maxWidth: 'calc(100vw - 56px)',
              maxHeight: '60vh', overflowY: 'auto',
              background: 'rgba(24,24,26,0.98)', border: '1px solid rgba(128,128,128,0.3)',
              borderRadius: '12px', padding: '14px 16px',
              boxShadow: '0 8px 28px rgba(0,0,0,0.45)', color: 'inherit',
            },
          }, [
            React.createElement('div', {
              key: 'h',
              style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' },
            }, [
              React.createElement('span', { key: 't', style: { fontSize: '14px', fontWeight: '600' } }, `轮记（${notes.length} 轮）`),
              // 会话尾号：一眼确认这份列表属于当前对话，不是串过来的
              React.createElement('span', {
                key: 'sid',
                title: typeof sessionId === 'string' ? sessionId : '',
                style: { fontSize: '11px', opacity: '0.45', fontVariantNumeric: 'tabular-nums' },
              }, typeof sessionId === 'string' && sessionId !== '' ? `· 会话 ${sessionId.slice(-6)}` : '· 无会话'),
              React.createElement('button', {
                key: 'c', type: 'button',
                onClick: () => setOpen(false),
                style: {
                  marginLeft: 'auto', border: 'none', background: 'transparent',
                  color: 'inherit', opacity: '0.6', cursor: 'pointer', fontSize: '16px',
                },
              }, '×'),
            ]),
            // 诊断行：定位"每轮下面看不到条"到底卡在哪一步
            React.createElement('div', {
              key: 'dbg',
              style: { fontSize: '11px', opacity: '0.4', marginBottom: '8px' },
            }, `诊断：识别到 ${NOTE_DEBUG.rows} 行回复 · 数据 ${NOTE_DEBUG.notes} 条 · 已插入 ${NOTE_DEBUG.injected} 条`),
            notes.length > 0
              ? React.createElement('div', { key: 'newrow', style: { marginBottom: '10px' } },
                React.createElement('button', {
                  type: 'button',
                  onClick: addNew,
                  style: {
                    fontSize: '12px', padding: '4px 12px', borderRadius: '8px',
                    border: '1px solid rgba(128,128,128,0.4)',
                    background: 'rgba(128,128,128,0.12)', color: 'inherit',
                    cursor: 'pointer', fontFamily: 'inherit',
                  },
                }, '＋ 新建一条'))
              : null,
            notes.length > 1
              ? React.createElement('div', {
                key: 'sel',
                style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' },
              }, [
                React.createElement('span', { key: 'l', style: { fontSize: '12px', opacity: '0.6', flexShrink: 0 } }, '定位到'),
                React.createElement('select', {
                  key: 's',
                  value: currentKey,
                  onChange: (e) => setSelectedKey(e.target.value),
                  style: {
                    flex: '1 1 auto', minWidth: '0',
                    fontSize: '12px', padding: '4px 6px', borderRadius: '6px',
                    border: '1px solid rgba(128,128,128,0.35)',
                    background: 'rgba(128,128,128,0.12)', color: 'inherit',
                    fontFamily: 'inherit',
                  },
                }, notes.map((n) => React.createElement('option', {
                  key: n.key,
                  value: n.key,
                  style: { color: '#111' },
                }, `第 ${n.index + 1} 轮 · ${(n.ask ?? '').slice(0, 24) || (n.user ?? '').slice(0, 24) || '（空）'}`))),
              ])
              : null,
            notes.length === 0
              ? React.createElement('div', { key: 'e' }, [
                React.createElement('div', {
                  key: 't',
                  style: { fontSize: '13px', opacity: '0.6', marginBottom: '10px' },
                }, '这个会话还没有轮记。可以让模型写，也可以自己写一条：'),
                React.createElement('button', {
                  key: 'b',
                  type: 'button',
                  onClick: addNew,
                  style: {
                    fontSize: '12px', padding: '5px 14px', borderRadius: '8px',
                    border: '1px solid rgba(128,128,128,0.4)',
                    background: 'rgba(128,128,128,0.14)', color: 'inherit',
                    cursor: 'pointer', fontFamily: 'inherit',
                  },
                }, '＋ 新建一条'),
              ])
              : notes.filter((n) => n.key === currentKey).map((n) => React.createElement('div', {
                key: n.key,
                style: {
                  borderTop: '1px solid rgba(128,128,128,0.18)',
                  padding: '10px 0 12px',
                },
              }, [
                React.createElement('div', {
                  key: 't',
                  style: { fontSize: '12px', opacity: '0.55', marginBottom: '6px' },
                }, `第 ${n.index + 1} 轮${n.required === true && n.user === '' && n.done === '' ? ' · 缺轮记' : ''}`),
                // 跳到对话里那一轮：key 就是消息 id 时能直接滚过去。
                // 认不出（老消息没有 id、或宿主换了属性名）就什么都不做，别弹错误框。
                React.createElement('button', {
                  key: 'j',
                  type: 'button',
                  title: '在对话里定位到这一轮',
                  onClick: () => jumpToMessage(n.key),
                  style: {
                    marginLeft: '8px', border: 'none', background: 'transparent',
                    color: 'inherit', opacity: '0.5', cursor: 'pointer',
                    fontSize: '11px', padding: '0 4px', fontFamily: 'inherit',
                  },
                }, '定位'),
                // 这一轮用户的原话开头：只有"第 N 轮"根本认不出是哪件事。
                // 灰色一行放在标题下，长了就省略，不跟下面的编辑框抢空间。
                n.ask !== undefined && n.ask !== ''
                  ? React.createElement('div', {
                    key: 'a',
                    title: n.ask,
                    style: {
                      fontSize: '12px', opacity: '0.75', marginBottom: '8px',
                      paddingLeft: '8px', borderLeft: '2px solid rgba(128,128,128,0.35)',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    },
                  }, n.ask)
                  : null,
                React.createElement('div', { key: 'u', style: { display: 'flex', gap: '8px', marginBottom: '6px' } }, [
                  React.createElement('span', { key: 'l', style: { fontSize: '12px', opacity: '0.6', width: '30px', flexShrink: 0, paddingTop: '7px' } }, '用户'),
                  field(n.key, 'user', n),
                ]),
                React.createElement('div', { key: 'd', style: { display: 'flex', gap: '8px' } }, [
                  React.createElement('span', { key: 'l', style: { fontSize: '12px', opacity: '0.6', width: '30px', flexShrink: 0, paddingTop: '7px' } }, '结论'),
                  field(n.key, 'done', n),
                ]),
                React.createElement('div', { key: 'b', style: { textAlign: 'right', marginTop: '6px' } },
                  React.createElement('button', {
                    type: 'button',
                    disabled: busy || (() => {
                      const sid = typeof sessionId === 'string' && sessionId !== ''
                        ? sessionId
                        : (typeof draftSession === 'string' ? draftSession : '')
                      return sid === '' || draftSession !== sid
                    })(),
                    onClick: () => save(n.key),
                    style: {
                      fontSize: '12px', padding: '4px 12px', borderRadius: '6px',
                      border: '1px solid rgba(128,128,128,0.4)',
                      background: 'rgba(128,128,128,0.16)', color: 'inherit',
                      cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit',
                    },
                  }, '保存')),
              ])),
          ]) : null

          return React.createElement('div', {
            // dock 那一行是 flex，空间紧张。不加这几条会被压成竖排单字
            //（实测：宽度掉到 20px，文字一个字一行，看起来像个紫色小竖条）。
            style: {
              position: 'relative', padding: '0 4px',
              flex: '0 0 auto', flexShrink: 0, minWidth: '52px',
              whiteSpace: 'nowrap', wordBreak: 'keep-all',
              writingMode: 'horizontal-tb', display: 'inline-flex',
              alignItems: 'center', justifyContent: 'center',
            },
          }, [
            panel,
            React.createElement('button', {
              key: 'b',
              type: 'button',
              onClick: () => setOpen(!open),
              title: '轮记：每轮的两行摘要（用户 / 结论），可以改',
              style: {
                fontSize: '12px', lineHeight: '20px', color: 'inherit',
                opacity: open ? '1' : '0.72',
                background: open ? 'rgba(128,128,128,0.22)' : 'rgba(128,128,128,0.10)',
                border: '1px solid rgba(128,128,128,0.35)',
                borderRadius: '10px', padding: '0 8px',
                cursor: 'pointer', fontFamily: 'inherit',
                whiteSpace: 'nowrap', wordBreak: 'keep-all',
                display: 'inline-block', flexShrink: 0,
              },
            }, `轮记${notes.length > 0 ? ` ${notes.length}` : ''}`),
          ])
        }

        /**
         * 「优化后上下文」小标：贴在输入框下方那条 dock 上，紧挨宿主自己的上下文表。
         *
         * 宿主显示的是上游报的 usage（精确值，正是折完之后发出去的那份）；
         * 这里在它旁边再列一份「原始」，两个数并排看才知道折叠省了多少。
         * 原始那格是反推的，口径跟 usage 对齐，详情看 tooltip。
         */
        const ContextBadge = function ContextBadge() {
          const [st, setSt] = React.useState(null)

          React.useEffect(() => {
            let alive = true
            const tick = () => {
              call('/context').then((v) => {
                if (alive && v !== undefined && v.ok === true && v.tokens > 0) setSt(v)
              })
            }
            tick()
            const id = setInterval(tick, 2000)
            return () => {
              alive = false
              clearInterval(id)
            }
          }, [])

          if (st === null) return null
          const k = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))
          const src = st.exact === true ? '上游实际用量' : '估算（上游没回 usage）'
          // 原始数 = 精确 usage + 折叠省下的字符数（同口径相加）；
          // 早先写"按同一比例反推"是错的，那个比例会把中文估算放大十倍。
          const rawSrc = st.exact === true ? '实际用量 + 省下的字符' : '估算'
          // 标出采样时刻：这一格记的是「最近一次请求」，两次看到的值不同
          // 可能只是中间又发了一轮，而不是同一轮里数字自己变了。
          const sampledAt = typeof st.at === 'number' && st.at > 0
            ? new Date(st.at).toLocaleTimeString('zh-CN', { hour12: false }) : '未知'
          // 缓存命中率：折叠有没有伤缓存，看这个数最实在
          const cacheTotal = (st.cacheHit ?? 0) + (st.cacheMiss ?? 0)
          const cacheLine = cacheTotal > 0
            ? `\n缓存命中 ${(st.cacheHit / cacheTotal * 100).toFixed(1)}%（${st.cacheHit}/${cacheTotal}）`
            : '\n缓存命中 无（上游没报）'
          const tip = `优化后 ${k(st.tokens)}（${src}）\n原始 ${k(st.rawTokens)}（${rawSrc}）`
            + (st.folded > 0 ? `\n折了 ${st.folded} 段、省 ${st.saved} 字符` : '\n这一轮没有可折的内容')
            + cacheLine
            + `\n采样于 ${sampledAt}`
          return React.createElement('div', {
            title: tip,
            style: {
              fontSize: '12px',
              color: 'inherit',
              opacity: st.folded > 0 ? '0.85' : '0.5',
              padding: '0 10px',
              marginLeft: 'auto',   // dock 是 flex 的话会被推到最右，紧挨宿主那个上下文表
              whiteSpace: 'nowrap',
              fontVariantNumeric: 'tabular-nums',
              cursor: 'default',
            },
          }, `优化后 ${st.exact === true ? '' : '≈'}${k(st.tokens)}`)
        }

        /** 设置页那一栏：只改「当前会话」，另有按钮把它提升为新会话默认。 */
        const ConversationSection = function ConversationSection() {
          const [state, setState] = React.useState(undefined)
          const [busy, setBusy] = React.useState(false)
          const [note, setNote] = React.useState('')
          const [models, setModels] = React.useState([])
          // enabled 一定要放进来：少一个字段，"关"那一档就永远读不到 false、也永远不会亮
          const [fb, setFb] = React.useState({ enabled: true, provider: '', model: '', effort: '' })

          // state 初值是 undefined —— 直接 `state.sessionId` 会在首帧抛 TypeError，
          // 整个设置面板就白屏了（2026-11-22 用户截图报"对话设置打开啥也没有"）。
          // 用 ref 存当前会话 id：既能安全读，又不用把 load 的依赖改成 state（否则会自激重载）。
          const sidRef = React.useRef(undefined)
          sidRef.current = state?.sessionId

          const load = React.useCallback(() => {
            // 带上会话：不带就由后端猜 lastActive，而它可能是压缩临时会话
            const sid = sidRef.current
            const q = typeof sid === 'string' && sid !== ''
              ? `?session=${encodeURIComponent(sid)}`
              : ''
            call('/state' + q).then((v) => {
              if (v !== undefined) setState(v)
            })
            call('/fallback').then((v) => {
              if (v !== undefined && v.ok === true) {
                setFb({
                  enabled: v.enabled !== false,
                  provider: v.provider ?? '',
                  model: v.model ?? '',
                  effort: v.effort ?? '',
                })
              }
            })
          }, [])

          React.useEffect(() => {
            load()
            call('/models').then((v) => {
              if (v !== undefined && Array.isArray(v.models)) setModels(v.models)
            })
          }, [load])

          const saveFallback = (patch) => {
            if (busy) return
            setBusy(true)
            setNote('')
            call('/fallback', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(patch),
            }).then((v) => {
              if (v?.ok === true) {
                setFb({
                  enabled: v.enabled !== false,
                  provider: v.provider ?? '',
                  model: v.model ?? '',
                  effort: v.effort ?? '',
                })
                setNote('已保存')
              } else {
                setNote('没保存成功')
              }
            }).then(() => setBusy(false))
          }

          const save = (patch) => {
            if (busy) return
            setBusy(true)
            setNote('')
            call('/set', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              // **必须带上当前会话**：不带就由后端猜 lastActive，
              // 猜错了会写进别的会话（实测写进了压缩临时会话，改了等于没改）。
              body: JSON.stringify({ ...patch, session: state?.sessionId }),
            }).then((v) => {
              if (v?.ok === true) {
                setNote('已保存')
                load()
              } else {
                setNote(v?.error === '还没有活跃会话，先发一条消息' ? '还没有活跃会话：先随便发一条消息，再回来设置' : '没保存成功')
              }
            }).then(() => {
              setBusy(false)
            })
          }

          const promote = () => {
            if (busy) return
            setBusy(true)
            setNote('')
            // 同样必须点名会话：不带就由后端猜 lastActive（会写错对象）
            call('/promote', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ session: state?.sessionId }),
            }).then((v) => {
              // 后端对"没带会话 / 坏 JSON"会回 400 并写清原因，这里原样露出来，
              // 别把"还没读到设置"这种可恢复状态糊成一句"没设置成功"。
              setNote(v?.ok === true ? '已设为新对话默认'
                : (v?.error === 'need {"session":"<id>"}' ? '还没读到当前会话，稍后再点一次' : (v?.error ?? '没设置成功')))
              load()
            }).then(() => {
              setBusy(false)
            })
          }

          // 只用中性灰：深浅主题都不刺眼，也不跟皮肤抢颜色。
          const TEXT = 'inherit'
          const DIM = 'rgba(128, 128, 128, 0.95)'
          const LINE = 'rgba(128, 128, 128, 0.18)'
          const FILL = 'rgba(128, 128, 128, 0.06)'
          const SEL = 'rgba(128, 128, 128, 0.18)'
          const SEL_LINE = 'rgba(128, 128, 128, 0.5)'

          const S = {
            title: { fontSize: '22px', fontWeight: '600', letterSpacing: '0.01em', color: TEXT },
            sub: { fontSize: '14px', color: TEXT, opacity: '0.62', margin: '6px 0 22px', lineHeight: '1.65' },
            card: { background: 'rgba(0, 0, 0, 0.2)', border: `1px solid ${LINE}`, borderRadius: '14px', padding: '20px 24px', marginBottom: '16px' },
            cardTitle: { fontSize: '20px', fontWeight: '600', color: TEXT, marginBottom: '8px', letterSpacing: '0.01em' },
            groupTitle: { fontSize: '12.5px', fontWeight: '600', color: TEXT, opacity: '0.5', letterSpacing: '0.08em', marginTop: '16px' },
            row: { display: 'flex', alignItems: 'center', gap: '18px', padding: '13px 0' },
            rowFirst: { display: 'flex', alignItems: 'center', gap: '18px', padding: '13px 0', borderTop: `1px solid ${LINE}` },
            name: { fontSize: '18px', color: TEXT, lineHeight: '1.4' },
            desc: { fontSize: '13.5px', color: TEXT, opacity: '0.62', marginTop: '3px', lineHeight: '1.55' },
            group: { display: 'flex', gap: '7px', flex: '0 0 auto' },
            btn: {
              padding: '6px 13px', borderRadius: '9px', border: `1px solid ${LINE}`,
              background: 'transparent', color: TEXT, opacity: '0.55', fontSize: '14px',
              cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit', transition: 'all .15s',
            },
            btnOn: {
              padding: '6px 13px', borderRadius: '9px', border: `1px solid ${SEL_LINE}`,
              background: SEL, color: TEXT, opacity: '1', fontSize: '14px', fontWeight: '600',
              cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit', transition: 'all .15s',
            },
            big: {
              width: '100%', padding: '14px', borderRadius: '11px', border: `1px solid ${LINE}`,
              background: 'rgba(0, 0, 0, 0.14)', color: TEXT, fontSize: '16px', fontWeight: '500',
              cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit',
              opacity: busy ? '0.6' : '1', transition: 'all .15s',
            },
            pick: {
              display: 'block', width: '100%', textAlign: 'left',
              padding: '7px 12px', borderRadius: '8px', border: `1px solid transparent`,
              background: 'transparent', color: TEXT, opacity: '0.72',
              fontSize: '15px', cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit',
            },
            pickOn: {
              display: 'block', width: '100%', textAlign: 'left',
              padding: '7px 12px', borderRadius: '8px', border: `1px solid ${SEL_LINE}`,
              background: SEL, color: TEXT, opacity: '1',
              fontSize: '15px', fontWeight: '600', cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit',
            },
            foot: { fontSize: '13px', color: TEXT, opacity: '0.55', lineHeight: '1.8', marginTop: '14px' },
          }

          /** 一组分段按钮：比 <select> 可靠（宿主设置面板会压住原生弹层），也更像同一套 UI。 */
          const Seg = (key, value, levels, labels, onPick, disabled) => React.createElement('div', { key, style: S.group },
            levels.map((lv) => React.createElement('button', {
              key: lv,
              type: 'button',
              disabled,
              style: value === lv ? S.btnOn : S.btn,
              onClick: () => onPick(lv),
            }, labels[lv] ?? lv)))

          /**
           * 胶囊开关：比两段文字按钮更像"开关"，也跟 DSH 自己设置页里那些一致。
           * 只用中性灰（开=深、关=浅），深浅主题都不刺眼。
           */
          const Toggle = (key, on, onPick, disabled) => React.createElement('button', {
            key,
            type: 'button',
            disabled,
            'aria-checked': on === true,
            role: 'switch',
            onClick: () => { if (!disabled) onPick(on !== true) },
            style: {
              width: '44px', height: '24px', borderRadius: '12px', border: 'none', padding: '0',
              position: 'relative', flexShrink: 0,
              background: on === true ? 'rgba(128,128,128,0.78)' : 'rgba(128,128,128,0.24)',
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? '0.5' : '1',
              transition: 'background 160ms ease',
            },
          }, React.createElement('span', {
            style: {
              position: 'absolute', top: '3px', left: on === true ? '23px' : '3px',
              width: '18px', height: '18px', borderRadius: '50%',
              background: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,0.35)',
              transition: 'left 160ms ease',
            },
          }))

          const Row = (key, name, desc, control, first) => React.createElement('div', { key, style: first ? S.rowFirst : S.row }, [
            React.createElement('div', { key: 't', style: { flex: '1 1 auto', minWidth: '0' } }, [
              React.createElement('div', { key: 'n', style: S.name }, name),
              desc === '' ? null : React.createElement('div', { key: 'd', style: S.desc }, desc),
            ]),
            control,
          ])

          /** 按 group 分块；空名表示不分组。保持原顺序，不排序。 */
          const grouped = (list) => {
            const out = []
            for (const it of list) {
              const g = typeof it.group === 'string' ? it.group : ''
              let bucket = out.find((x) => x.name === g)
              if (bucket === undefined) {
                bucket = { name: g, items: [] }
                out.push(bucket)
              }
              bucket.items.push(it)
            }
            return out
          }

          if (state === undefined) {
            return React.createElement('div', { style: { padding: '8px 2px', color: DIM, fontSize: '13px' } },
              '正在读取当前对话的设置…')
          }
          if (state?.ok !== true) {
            return React.createElement('div', { style: { padding: '8px 2px', color: DIM, fontSize: '13px' } },
              '没读到设置，稍后再打开这一栏试试。')
          }

          // state 初值是 undefined（还没拉到 /state）—— 这里全部用可选链，
          // 少一处就是整页白屏，而 React 的异常会被宿主吞掉、界面上什么都看不到。
          const sidNow = state?.sessionId
          const noSession = typeof sidNow !== 'string' || sidNow === ''
          const shortId = noSession ? '（还没有活跃会话）' : `${sidNow.slice(0, 18)}…`
          const modeLabel = { standard: '标准', minimal: '极简', off: '关闭' }
          const enforceLabel = { full: '强制', basic: '部分强制', off: '关闭' }
          const levelLabel = { off: '关', notice: '提示', block: '拦' }
          const flags = state?.flags ?? {}
          const rawItems = state?.items
          const items = Array.isArray(rawItems) ? rawItems : []

          return React.createElement('div', null, [
            React.createElement('div', { key: 't', style: S.title }, '对话设置'),
            React.createElement('div', { key: 's', style: S.sub }, '只作用于当前这个对话。设好之后可以一键抄成新对话的默认值。'),

            // ① 逐条（按组分块，别堆成一长串）
            React.createElement('div', { key: 'c2', style: S.card }, [
              React.createElement('div', { key: 'h', style: S.cardTitle }, '逐条细调'),
              ...grouped(items).map((g) => React.createElement('div', { key: 'g' + g.name }, [
                g.name === '' ? null : React.createElement('div', { key: 't', style: S.groupTitle }, g.name),
                ...g.items.map((it, i) => Row(
                  'f' + it.id,
                  it.name,
                  it.desc,
                  Seg(it.id, flags[it.id], it.levels, it.labels ?? levelLabel,
                    (v) => save({ flags: { [it.id]: v } }), busy || noSession),
                  i > 0)),
              ])),
            ]),

            // ② 预备模型（全局，不分会话）
            React.createElement('div', { key: 'c3', style: S.card }, [
              React.createElement('div', {
                key: 'h',
                style: { ...S.cardTitle, display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' },
              }, [
                React.createElement('span', { key: 't' }, '预备模型'),
                React.createElement('span', { key: 'g', style: { marginLeft: 'auto' } },
                  Toggle('fben', fb.enabled !== false, (next) => saveFallback({ enabled: next }), busy)),
              ]),
              React.createElement('div', { key: 'd', style: { ...S.desc, marginBottom: '10px' } },
                '当前模型连续失败（限流 / 额度耗尽 / 服务故障）时自动换成它重发，宿主无感。'
                + (fb.enabled === false ? '（已关闭，不会自动换模型）' : '')),
              models.length === 0
                ? React.createElement('div', { key: 'e', style: { ...S.desc, opacity: '0.5' } }, '没读到模型清单（代理没起或网关不通）')
                : React.createElement('div', {
                  key: 'l',
                  // 关掉时整列变灰：一眼能看出"选是选了，但没启用"
                  style: {
                    maxHeight: '210px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '3px',
                    opacity: fb.enabled === false ? '0.45' : '1',
                  },
                }, models.map((m) => {
                  const on = fb.model === m.id && (fb.provider === '' || fb.provider === m.provider)
                  const label = m.name === m.id ? m.id : `${m.name}（${m.id}）`
                  return React.createElement('button', {
                    key: `${m.provider}/${m.id}`,
                    type: 'button',
                    disabled: busy,
                    style: on ? S.pickOn : S.pick,
                    onClick: () => saveFallback({ provider: m.provider, model: m.id }),
                  }, m.provider === '' ? label : `${label}  ·  ${m.provider}`)
                })),
              // 思考强度：只有选中的模型声明了档位才显示
              (() => {
                const cur = models.find((m) => m.id === fb.model)
                const efforts = Array.isArray(cur?.efforts) ? cur.efforts : []
                if (efforts.length === 0) return null
                const label = { low: '低', medium: '中', high: '高', max: '最大', xhigh: '很高' }
                return Row('fe', '思考强度', '换到预备模型后用它这一档',
                  Seg('fe', fb.effort === '' ? efforts[0] : fb.effort, efforts, label, (v) => saveFallback({ effort: v }), busy), true)
              })(),
            ]),

            // ③ 一键抄成默认
            React.createElement('div', { key: 'p', style: { marginTop: '16px' } },
              React.createElement('button', {
                type: 'button',
                style: S.big,
                disabled: busy || noSession,
                onClick: promote,
              }, '把当前设置设为新对话默认')),

            React.createElement('div', { key: 'f', style: S.foot }, [
              React.createElement('div', { key: 'a' }, `当前对话：${shortId}${state?.overridden ? ' · 有自己的设置' : ' · 跟随默认'}`),
              React.createElement('div', { key: 'c2' }, `预备模型：${fb.model === '' ? '未设置' : (fb.provider === '' ? '' : fb.provider + ' / ') + fb.model}${fb.effort === '' ? '' : ' · ' + fb.effort}`),
              note === '' ? null : React.createElement('div', { key: 'c', style: { marginTop: '6px', opacity: '0.9' } }, note),
            ]),
          ])
        }

        /** 导航图标：两道滑杆，跟"档位"这件事对得上，也不抢眼。 */
        const SectionIcon = function SectionIcon(props) {
          const size = typeof props?.size === 'number' ? props.size : 16
          return React.createElement('svg', {
            width: size, height: size, viewBox: '0 0 24 24',
            fill: 'none', stroke: 'currentColor', strokeWidth: '1.8',
            strokeLinecap: 'round', 'aria-hidden': 'true', focusable: 'false',
          },
          React.createElement('line', { x1: '4', y1: '8', x2: '20', y2: '8' }),
          React.createElement('circle', { cx: '9', cy: '8', r: '2.2', fill: 'currentColor', stroke: 'none' }),
          React.createElement('line', { x1: '4', y1: '16', x2: '20', y2: '16' }),
          React.createElement('circle', { cx: '15', cy: '16', r: '2.2', fill: 'currentColor', stroke: 'none' }))
        }

        // ⚠️ `register` 必须包在 `inject(槽位名, …)` 里 —— 跟上面那个 chip 同一个形状。
        // 直接调 slots.register 不会挂到任何槽位上（异常还会被外层 catch 吞掉，表现就是"什么都没出现"）。
        const contributeSettings = function () {
          diag('registering settings section')
          return slots.inject('settings.section', () => slots.register({
            name: 'settings.section',
            id: SETTINGS_ID,
            order: 55,
            label: () => '对话设置',
          }, ConversationSection))
        }
        const contributeIcon = function () {
          return slots.inject('settings.section.icon', () => slots.register({
            name: 'settings.section.icon',
            id: SETTINGS_ID,
          }, SectionIcon))
        }
        // 两个 dock 贡献函数必须在 if **外面**定义：
        // 放在 if 块里的话，else 分支（宿主没有 owner.effect）引用它们会直接
        // ReferenceError，被外层 try 吞成一条 warn —— 所有 UI 静默消失。
        const contributeContext = function () {
          return slots.inject('conversation.composer.dock', () => slots.register({
            name: 'conversation.composer.dock',
            id: 'hard-constraints-context',
            order: 50,
          }, ContextBadge))
        }

        const contributeNotes = function () {
          return slots.inject('conversation.composer.dock', () => slots.register({
            name: 'conversation.composer.dock',
            id: 'hard-constraints-round-notes',
            order: 55,
          }, RoundNotesBadge))
        }

        /**
         * 每轮末尾那一栏的轮记（宿主官方扩展点 `conversation.chat.assistant-actions`）。
         *
         * 之前靠 DOM 注入往消息行里塞节点 —— 宿主换个结构、或者行是 flex 容器，
         * 整条就静默消失（用户连着两次"看不到"）。这个槽位渲染在**每轮末尾**，
         * props 里带 `messageId`（该轮最后一条助手消息），与轮记的 `finalId` 正好对上。
         */
        const RoundNoteAction = function RoundNoteAction(props) {
          const messageId = typeof props?.messageId === 'string' ? props.messageId : ''
          // `conversation.chat.turnTail` 槽位直接给 `turn`（asar 原文
          // `renderSlot('conversation.chat.turnTail', { turn, seq, openFile })`），
          // 有了它就不必再从 DOM 猜轮号。
          const slotTurn = Number(props?.turn)
          const hasSlotTurn = Number.isInteger(slotTurn) && slotTurn > 0
          const [note, setNote] = React.useState(undefined)
          // 宿主的槽位渲染在 `[data-turn-tail]` 里，那上面有 `data-turn`。
          // 模型请求里没有 assistant 消息 ⇒ 轮记没有 finalId，只能靠轮次号对齐。
          const [turn, setTurn] = React.useState(hasSlotTurn ? slotTurn : -1)
          // 保存轮记后要**重新拉一次**，否则官方这条会一直显示旧内容（用户实测"上下不同步"）
          const [nonce, setNonce] = React.useState(0)
          // 轮记是"这一轮说完之后"才写进来的：槽位组件先渲染、几秒后数据才到。
          // 只在挂载时拉一次的话，最后一轮会永久停在"还没有轮记"（2026-11-23 实测）。
          // 没命中就隔 5 秒再拉，最多 3 次 —— 够覆盖"模型收尾那几秒"，又不会无限打接口。
          const retries = React.useRef(0)
          const holder = React.useRef(null)

          React.useEffect(() => {
            const onSaved = () => setNonce((n) => n + 1)
            try { window.addEventListener('hc-round-note-saved', onSaved) } catch { /* 忽略 */ }
            return () => {
              try { window.removeEventListener('hc-round-note-saved', onSaved) } catch { /* 忽略 */ }
            }
          }, [])

          React.useLayoutEffect(() => {
            try {
              const holderEl = holder.current
              // 槽位已经给了轮号就不必猜；只在拿不到时才从 DOM 读。
              // 宿主把轮号打在 `[data-turn-tail]` 的 `data-turn` 上（asar 原文），
              // `data-chat-turn` 在 2026-11-23 的版本里并**不存在**，兜底别指望它。
              const tail = holderEl?.closest?.('[data-turn-tail]')
              const raw = tail?.getAttribute?.('data-turn') ?? null
              if (!hasSlotTurn && raw !== null && raw !== '') {
                const n = Number(raw)
                if (Number.isInteger(n) && n > 0) setTurn(n)
              }
              // 回传一次诊断（服务端写 boot.log）—— 猜了四轮 DOM，让它自己说
              try {
                if (hasFetch) {
                  fetch(`${SETTINGS_ROUTE}/hc/debug`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      where: 'slot',
                      messageId,
                      tailRaw: raw ?? null,
                      hasTail: tail !== null && tail !== undefined,
                      actionsReveal: tail?.getAttribute?.('data-actions-reveal') ?? null,
                      holderCls: String(holderEl?.className ?? '').slice(0, 80),
                      notes: notes.length,
                      firstTurns: notes.slice(0, 6).map((n) => n?.turn ?? null),
                    }),
                  }).catch(() => {})
                }
              } catch { /* 忽略 */ }
            } catch {
              // 读不到就等下一次（`nonce` 变化时会重跑）—— 槽位可能在 DOM 挂好之前就渲染了，
              // 只跑一次的话 `turn` 会永久停在 -1，那一轮就永远匹配不上任何轮记。
            }
          }, [nonce])

          // 注入器可能比我们先跑。官方槽位挂载后清掉已经插进去的兜底条，
          // 之后 decorate() 会按 `[data-hc-note-action]` 标记持续让位。
          React.useEffect(() => {
            try {
              for (const old of document.querySelectorAll('[data-hc-round-note]')) old.remove()
            } catch {
              /* 忽略 */
            }
          }, [])

          React.useEffect(() => {
            // 只要拿得到轮号（槽位直接给的，或从 `[data-turn-tail]` 读的）就该拉。
            // 早先要求 `messageId !== ''` 才拉，而 turnTail 槽位根本不传 messageId
            // ⇒ 一次都不拉 ⇒ 整条不渲染。
            if (!hasFetch) return undefined
            if (turn <= 0 && messageId === '') return undefined
            let alive = true
            const sid = ROUND_NOTE_SESSION_ID
            const q = typeof sid === 'string' && sid !== '' ? `?session=${encodeURIComponent(sid)}` : ''
            fetch(`${SETTINGS_ROUTE}/roundnotes/list${q}`, { cache: 'no-store' })
              .then((r) => r.json())
              .then((v) => {
                if (alive !== true || v?.ok !== true || !Array.isArray(v.notes)) return
                // 匹配优先级（2026-11-24 定案；用户提醒"两个都认容易出 bug"—— 确实会）：
                // `turn` 与 `hostTurn` 实测恒差 2，所以 A 条的 `turn` 会等于 B 条的 `hostTurn`。
                // 若把它们并列成 `A || B` 交给一次 find，命中哪条就取决于数组顺序 ——
                // 眼下没错只是"顺序恰好对"，换个排序就会给这一轮挂上别轮的轮记。
                // 所以逐级短路：最精确的 messageId → DOM 真正在用的宿主轮号 →
                // 最后才给「没记 hostTurn 的老条目」留 turn 兜底（有 hostTurn 的绝不走这一级）。
                const byMessageId = messageId === '' ? undefined : v.notes.find((n) => n.finalId === messageId)
                const byHostTurn = turn > 0 ? v.notes.find((n) => Number(n.hostTurn) === turn) : undefined
                const byLegacyTurn = turn > 0
                  ? v.notes.find((n) => n.turn === turn && !(Number(n.hostTurn) > 0))
                  : undefined
                const hit = byMessageId ?? byHostTurn ?? byLegacyTurn
                // 轮号差一的容错：工具写的是"上一轮"（宿主 turn - 1），
                // 而 tail 上的 `data-turn` 可能已经是本轮号。差一格时按 ±1 再找一次，
                // 否则最后一轮永远挂空（2026-11-23 用户第三次报"点开没内容"）。
                if (hit === undefined && turn > 0) {
                  // ⚠️ 这里**不许**拿 turn±1 的近邻顶上。2026-11-23 实测：相邻两轮
                  // 只要有一轮没写，另一轮的轮记就会被借到邻居身上，用户看到
                  // "这两轮的轮记一样了"——**错比对更糟**。宁可显示"还没有轮记"。
                  setNote(null)
                  if (retries.current < 3) {
                    retries.current += 1
                    window.setTimeout(() => { if (alive === true) setNonce((n) => n + 1) }, 5000)
                  }
                  return
                }
                setNote(hit ?? null)
                if (hit === undefined && retries.current < 3) {
                  retries.current += 1
                  window.setTimeout(() => { if (alive === true) setNonce((n) => n + 1) }, 5000)
                }
              })
              .catch(() => { /* 拉不到就不显示，不打扰 */ })
            return () => { alive = false }
          }, [messageId, turn, nonce])

          // 还没拉到数据：挂隐藏占位保住 ref，并声明"官方槽位已在位"，
          // 让 DOM 兜底立即让位（避免加载期间先插一条、随后变成两套 UI）。
          if (note === undefined) {
            return React.createElement('span', {
              ref: holder,
              'data-hc-note-action': '1',
              style: { display: 'none' },
            })
          }

          // **确定这一轮没有轮记**：也要给一个入口。
          // 用户原话："没有记录轮记，但也应该有一个按钮打开 UI 让我可以自行输入啊。"
          if (note === null) {
            return React.createElement('button', {
              ref: holder,
              'data-hc-note-action': '1',
              type: 'button',
              title: '这一轮还没有轮记，点这里自己写',
              onClick: () => {
                if (typeof ROUND_NOTE_OPEN === 'function') {
                  try {
                    ROUND_NOTE_OPEN()
                    return
                  } catch {
                    /* 落到下面 */
                  }
                }
                // 面板没挂载时也要能写（否则这个按钮就是个死按钮）
                roundNotePromptEdit('', turn, SETTINGS_ROUTE)
              },
              style: {
                display: 'inline-flex', alignItems: 'center', gap: '4px',
                fontSize: '12px', lineHeight: '18px', padding: '1px 8px',
                borderRadius: '9px', border: '1px dashed rgba(128,128,128,0.45)',
                background: 'transparent', color: 'inherit', opacity: '0.55',
                cursor: 'pointer', fontFamily: 'inherit',
              },
            }, '＋ 轮记')
          }

          const text = note.user !== '' || note.done !== ''
            ? `${note.user !== '' ? `用户：${note.user}` : ''}${note.user !== '' && note.done !== '' ? ' · ' : ''}${note.done !== '' ? `结论：${note.done}` : ''}`
            : '这一轮还没写轮记'

          return React.createElement('div', {
            ref: holder,
            // 给 DOM 兜底一个"官方已经显示了"的判据（比全局计数准得多）
            'data-hc-note-action': '1',
            style: {
              display: 'inline-flex', alignItems: 'center', gap: '6px',
              maxWidth: '100%', fontSize: '12px', lineHeight: '18px',
              padding: '1px 8px', borderRadius: '9px',
              border: '1px solid rgba(128,128,128,0.3)',
              background: 'rgba(128,128,128,0.08)', color: 'inherit',
            },
          }, [
            React.createElement('span', { key: 'l', style: { opacity: '0.5', flexShrink: 0 } },
              `轮记 ${(note.index ?? 0) + 1}`),
            React.createElement('span', {
              key: 't',
              title: text,
              style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '320px' },
            }, text),
            React.createElement('button', {
              key: 'b',
              type: 'button',
              onClick: () => {
                ROUND_NOTE_EDIT_KEY = note.key
                if (typeof ROUND_NOTE_OPEN === 'function') {
                  try {
                    ROUND_NOTE_OPEN()
                    return
                  } catch {
                    /* 落到下面 */
                  }
                }
                roundNotePromptEdit(note.key, note.turn ?? -1, SETTINGS_ROUTE)
              },
              style: {
                flexShrink: 0, border: 'none', background: 'transparent',
                color: 'inherit', opacity: '0.6', cursor: 'pointer',
                fontSize: '11px', padding: '0 2px', fontFamily: 'inherit',
              },
            }, '改'),
          ])
        }

        /**
         * 把「每轮末尾的轮记」注册进官方槽位。
         *
         * ⚠️ 槽位要选 `conversation.chat.turnTail`，**不是** `assistant-actions`。
         * 宿主原文（asar）里两个槽位传的 props 完全不同：
         *   `conversation.chat.turnTail`        → `{ turn, seq, openFile }`  ← 有轮号
         *   `conversation.chat.assistant-actions` → `{ messageId }`            ← 没有轮号
         * 而轮记的键是 `turn:N`，且 `finalId` 在模型请求里根本拿不到（sink 提取时留空），
         * 所以挂在 assistant-actions 上永远匹配不上 —— 这就是"每轮都显示还没有轮记"
         * 一直修不掉的原因（2026-11-23 直接读宿主源码才定位）。
         */
        /*
         * ⚠️ 2026-11-23 定论：**不再往官方槽位注册轮记 UI**。
         *
         * 试过两个槽位都不成：
         *   `conversation.chat.assistant-actions` → props 只有 `messageId`，没有轮号；
         *   `conversation.chat.turnTail`         → props 有 `turn`，但实测从未触发渲染
         *                                          （`/hc/debug` 一条上报都没有）。
         * 而 DOM 兜底条（以 `[data-turn-tail]` 为锚、轮号直接取宿主属性）已经稳定工作，
         * 再挂一个槽位只会变成"同一轮两套 UI"。用户为此返工了好几轮，这里直接删掉。
         */
        const contributeNoteActions = function () {
          return undefined
        }

        /*
         * **全部直接调用**，不再用 `owner.effect(...)` 包装。
         *
         * 实测（2026-11-23）：把 contributeX 传进 owner.effect 后，
         * dock 上的「轮记 N」徽标、上下文徽标、设置页**全都没渲染出来** ——
         * 那个 API 是"登记一个 UI 贡献"的槽位机制，不保证会执行传入的回调。
         * 每条 contribute 内部自己 `slots.register`，同一 id 宿主会去重，
         * 所以直接调用既不会重复、也不会漏。
         */
        const runContribute = (fn, label) => {
          try {
            fn()
          } catch (error) {
            // 单个贡献失败不能拖垮其它（设置页没了至少徽标还在）
            try { console.warn?.('[hard-constraints] 贡献失败:', label, error) } catch { /* 忽略 */ }
          }
        }
        runContribute(contributeSettings, 'settings')
        runContribute(contributeIcon, 'settings icon')
        runContribute(contributeContext, 'context badge')
        runContribute(contributeNotes, 'round notes badge')
        runContribute(contributeNoteActions, 'round note action')

        // 轮记优先用官方槽位（assistant-actions）渲染在每轮末尾。
        // 但宿主的槽位在 `messageId === undefined` 时**整个不渲染** ——
        // 所以启动 DOM 注入作为兜底：它检查 `[data-hc-note-action]` 标记，
        // 官方槽位挂载过就整体让位，官方完全不在时才插。
        try {
          attachRoundNoteEntries()
        } catch {
          /* 注入失败不影响设置页与徽标 */
        }
      } catch (error) {
        console.warn('hard-constraints: quick-ref chip not registered', error)
      }
    })
  } catch (error) {
    console.warn('hard-constraints: client half failed', error)
  }
}
