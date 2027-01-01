window.__ModuleLoader__.load({ id: "dsh-context-steward", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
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

/** 宿主客户端模型选择服务；用来实时跟随当前会话选中的模型（未就绪时为 null）。 */
let HOST_MODEL_DIRECTORIES = null;

function hostModelDirectoryFor(sid) {
  const resolver = HOST_MODEL_DIRECTORIES;
  if (!resolver || typeof resolver.directoryFor !== 'function') return null;
  const raw = typeof sid === 'string' ? sid.trim() : '';
  if (raw === '') return null;
  const candidates = raw.startsWith('session-') ? [raw, raw.slice(8)] : [raw, 'session-' + raw];
  for (const id of candidates) {
    try {
      const dir = resolver.directoryFor(id);
      if (dir && dir.store) return dir;
    } catch {
      /* 不是当前宿主会话 id 就试下一个形态 */
    }
  }
  return null;
}

/** 注入器的运行状况（面板里显示，用来定位"看不到"卡在哪一步）。 */
const NOTE_DEBUG = { rows: 0, notes: 0, injected: 0, at: 0 };

/**
 * `useSessions` 的桩：宿主的 `GlobalStandardProps` 正常都会给，
 * 但**hook 必须无条件调用**（React 规则），拿不到时喂这个，返回 undefined。
 * 放模块级是为了它身份稳定 —— 每次渲染新建一个函数会破坏 hook 的依赖比较。
 */
const NO_SESSIONS_HOOK = () => undefined;

/**
 * 在多个「mainView 正在显示」的会话里挑一个更该算作"当前"的。
 *
 * 为什么要比：`useSessions` 给的 `byId` 是个字典，`Object.values` 的顺序取决于键序。
 * 一旦有多个会话同时满足 `retainedBy.mainView > 0`（多窗口、或宿主切标签时的中间态），
 * "遍历到第一个就返回"会让身份随键序漂移 —— 同一个对话刷新两次可能拿到不同 id，
 * 表现出来就是设置页里的东西时对时错（即用户说的"经常串对话"）。
 *
 * 判据按可靠性降序：最近活跃时间 → 创建时间 → id 字典序（兜底，只求确定）。
 * 刻意**不**信任何"后端以为的活跃会话"字段：那正是串对话的源头。
 */
function betterSession(a, b) {
  const t = (s) => {
    for (const k of ['lastActiveAt', 'updatedAt', 'activeAt', 'createdAt']) {
      const v = s?.[k]
      if (typeof v === 'number' && Number.isFinite(v)) return v
      if (typeof v === 'string' && v !== '') {
        const n = Date.parse(v)
        if (Number.isFinite(n)) return n
      }
    }
    return -Infinity
  }
  const ta = t(a)
  const tb = t(b)
  if (ta !== tb) return ta > tb
  // 时间相同（常见于同一批创建）：按 id 稳定排序，保证两次结果一致
  return String(a?.id ?? '') > String(b?.id ?? '')
}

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

/**
 * 隐藏宿主「新版本」更新入口（2026-12-17 用户要求）。
 *
 * 背景：宿主 @deepseek-ai/dsh-client-ui-settings-general 的 DesktopUpdateIndicator 渲染成
 * `button[class~="<hash>_indicator"]`（侧栏红点是 `span.<hash>_badge`），aria-label 是
 * 文案（zh=「新版本」；en=「Update」）。我们希望界面别老催着下载新版本 ——
 * 不是重要更新就不升，等适配。
 *
 * 做法：往 document.head 塞一条 <style>。CSS Modules 的 hash 跟文件内容走、会随宿主版本变，
 * 所以两种选择器都写：class 片段（*="_indicator" / *="_badge"）+ aria-label 兜底。
 * 只藏入口：检查仍在跑（autoDownload=false，不点不下载）；强制更新弹窗
 * （dshMandatoryUpdatePolicy）走另一条通道、不带这些类，不受影响，也不该去藏它。
 * 任何异常都吞掉 —— 不能让“藏个按钮”把页面弄坏。
 */
function installHideUpdateEntryStyle() {
  try {
    if (typeof document === 'undefined' || document === null) return
    if (typeof document.getElementById === 'function'
      && document.getElementById('hard-constraints-hide-update-entry') !== null) return
    if (typeof document.createElement !== 'function') return
    const style = document.createElement('style')
    style.id = 'hard-constraints-hide-update-entry'
    style.textContent = [
      'button[class*="_indicator"][aria-label="新版本"],',
      'button[class*="_indicator"][aria-label="Update"],',
      'span[class*="_badge"][aria-label="新版本"],',
      'span[class*="_badge"][aria-label="Update"] { display: none !important; }',
    ].join('\n')
    const root = document.head || document.documentElement
    if (root !== null && root !== undefined && typeof root.appendChild === 'function') {
      root.appendChild(style)
    }
  } catch (error) {
    /* 藏入口失败绝不影响页面 */
  }
}

/**
 * 任务结束提示音（2026-12-17 用户要求：从 dsh-whale-widget 只并入音效）。
 *
 * 音效本身在 `assets/task-end.wav`（whale 当前 taskEnd 选的 `frag:cost_a` = cost-default.wav），
 * 由 Host 路由 `/dsh-context-steward-sound/clip` 下发；本函数每秒轮询 `/last` 的 seq：
 *   - 第一次拿到的 seq 只当基线（打开页面/刷新时不补响旧的一轮）；
 *   - 之后 seq 变大 ⇒ 播一次；变小（Host 重启 seq 归零）⇒ 基线跟着降，不响。
 * 什么时候涨 seq 由 Host 判：主会话 turn/end 且**没有登记中的重启**（whale 的问题就是重启那次也响）。
 * 2026-12-20：同一份轮询也带 `askSeq`（宿主真的在等待用户回答）。它单独计基线、单独播提问音，
 * 不共用完成 seq——否则响一声用户会误以为活干完了；askSeq 与 turn/end 完全无关。
 * 2026-12-21：宿主接管发声（audioOwner='host'）时只维护基线，绝不再播一遍。DSH Desktop
 * 托盘隐藏/最小化会节流页面定时器；声音改由宿主的原生播放器出，页面轮询只作兼容回退。
 * Host 没开/路由不可达时静默：不重试爆炸、不影响页面。
 * 不依赖 React / slots，放在 apply 最前面和隐藏更新入口一起装。
 */
function installTaskEndSound() {
  try {
    if (typeof window === 'undefined' || window === null) return
    if (window.__dhcTaskEndSoundInstalled === true) return
    if (typeof fetch !== 'function' || typeof setInterval !== 'function') return
    window.__dhcTaskEndSoundInstalled = true
    var base = '/dsh-context-steward-sound'
    var lastSeq = null
    var lastAskSeq = null
    var inFlight = false
    var play = function (route) {
      try {
        var Ctor = typeof Audio === 'function' ? Audio : (typeof window.Audio === 'function' ? window.Audio : null)
        if (Ctor === null) return
        var audio = new Ctor(base + route)
        try { audio.volume = 1 } catch (error) { /* 音量设不上不影响播放 */ }
        var started = audio.play()
        if (started && typeof started.then === 'function') started.then(function () {}, function () {})
        else if (started && typeof started.catch === 'function') started.catch(function () {})
      } catch (error) {
        /* 自动播放被拦等：静默，不打扰 */
      }
    }
    var poll = function () {
      if (inFlight) return
      inFlight = true
      var request
      try {
        request = fetch(base + '/last', { method: 'GET', cache: 'no-store' })
      } catch (error) {
        inFlight = false
        return
      }
      if (!request || typeof request.then !== 'function') {
        inFlight = false
        return
      }
      request
        .then(function (response) {
          if (!response || response.ok !== true) return null
          return response.json()
        })
        .then(function (data) {
          inFlight = false
          if (!data || data.ok !== true || typeof data.seq !== 'number' || !isFinite(data.seq)) return
          var incomingAsk = typeof data.askSeq === 'number' && isFinite(data.askSeq) ? data.askSeq : 0
          if (lastSeq === null || lastAskSeq === null) { lastSeq = data.seq; lastAskSeq = incomingAsk; return }
          var taskRaised = data.seq > lastSeq
          var askRaised = incomingAsk > lastAskSeq
          if (taskRaised || data.seq < lastSeq) lastSeq = data.seq
          if (askRaised || incomingAsk < lastAskSeq) lastAskSeq = incomingAsk
          // 宿主自己播了（winmm SoundPlayer，不受页面后台节流影响），这里只推进基线。
          // 缺字段＝旧宿主，仍按原来的页面播放；显式回退时宿主会发 audioOwner='client'。
          if (data.audioOwner === 'host') return
          // 一次轮询若同时跨过两种事件，只播较新的那一种；不把两种音叠在一起或先播已过时的提示。
          if (taskRaised && askRaised) {
            var askAt = typeof data.askAt === 'number' && isFinite(data.askAt) ? data.askAt : 0
            var doneAt = typeof data.at === 'number' && isFinite(data.at) ? data.at : 0
            play(askAt > doneAt ? '/ask-clip' : '/clip')
          } else if (taskRaised) play('/clip')
          else if (askRaised) play('/ask-clip')
        }, function () { inFlight = false })
        .catch(function () { inFlight = false })
    }
    poll()
    // ⚠️ 别直接写那个定时器名字带括号的调用语法：roundnote-no-flicker 回归取源码里**第一个**
    // 带括号的名字来找轮记的 6 秒轮询，我们排在它前面会被误认。改用变量调用避开那段字面。
    var every = typeof window.setInterval === 'function' ? window.setInterval : (typeof setInterval === 'function' ? setInterval : null)
    if (every !== null) every.call(window, poll, 1000)
  } catch (error) {
    /* 提示音失败绝不影响页面 */
  }
}

// 历史会话空闲预加载（2026-12-21）：页面只报告「左侧栏真实显示了什么」和当前选中项。
// 顺序与 CPU 闸门都在 Host；页面不自己解码、不切换会话、不创建隐藏 React 视图。
// 2026-12-21 加固：只读属性判可见性、不调用任何会强制 layout 的 DOM API；侧栏改动走
// MutationObserver，心跳才做一次快照；切会话先报 pageReady:false 并等新页静默 900ms。
function installHistoryPrewarm() {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    if (typeof fetch !== 'function' || typeof document.querySelectorAll !== 'function') return
    if (window.__dhcHistoryPrewarmInstalled === true) return
    window.__dhcHistoryPrewarmInstalled = true
    var BASE = '/dsh-context-steward-prewarm'
    var startedAt = Date.now()
    var ready = false
    var activeSid = ''
    var stableKey = ''
    var stableSince = 0
    var lastSentKey = ''
    var lastSentAt = 0
    var lastAttemptAt = 0
    var lastAttemptFailed = false
    var inFlight = false
    var planRequestId = 0
    var generation = 0
    var lastReadyRows = null
    var lastSnap = null
    var lastScanAt = 0
    var snapshotDirty = true
    var scannedRoot = null
    var observer = null
    var observedRoot = null
    var pendingSelectedSid = ''
    var pendingSelectedAt = 0
    var pendingDomBaseline = ''
    var MutationObs = typeof window.MutationObserver === 'function' ? window.MutationObserver : null

    var isHiddenRow = function (el) {
      try {
        if (el.hidden === true) return true
        if (el.getAttribute('aria-hidden') === 'true') return true
        if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"]')) return true
      } catch (error) { /* 属性不可读按可见处理 */ }
      return false
    }

    // DOM 顺序就是屏幕从上到下的顺序；折叠组本身有 aria-expanded="false"，其会话通常不渲染。
    // 显式上报 expanded，Host 不信任「出现了 session 就等于展开」这个更弱的推断。
    // ⚠️ 这里绝不能 getComputedStyle/getClientRects/getBoundingClientRect：大历史页面每拍强排一次布局极贵。
    var snapshot = function () {
      var rows = []
      var selected = ''
      var hasWorkspace = false
      var elems = []
      var nodes = document.querySelectorAll('[data-row-key]')
      for (var i = 0; i < nodes.length && rows.length < 2000; i += 1) {
        var el = nodes[i]
        if (!el || isHiddenRow(el)) continue
        var key = el.getAttribute('data-row-key') || ''
        if (key.indexOf('workspace:') === 0) {
          hasWorkspace = true
          rows.push({ kind: 'workspace', key: key.slice(10), expanded: el.getAttribute('aria-expanded') === 'true' })
          elems.push(el)
        } else if (key.indexOf('session:') === 0) {
          rows.push({ kind: 'session', id: key.slice(8) })
          elems.push(el)
          if (selected === '' && el.getAttribute('aria-selected') === 'true') selected = key.slice(8)
        }
      }
      var root = null
      if (elems.length > 0) {
        root = elems[0]
        try {
          // 找包含全部侧栏行的最低公共祖先；爬到 body/html 会把主对话流也纳入观察，白白每帧标脏。
          var containsAll = function (node) {
            if (!node || typeof node.contains !== 'function') return elems.length === 1
            for (var j = 0; j < elems.length; j += 1) {
              if (!node.contains(elems[j])) return false
            }
            return true
          }
          while (root && !containsAll(root)) {
            var parent = root.parentElement
            if (!parent || parent === document.body || parent === document.documentElement) break
            root = parent
          }
          if (root && typeof root.getAttribute === 'function' && root.getAttribute('data-row-key') && root.parentElement) {
            root = root.parentElement
          }
        } catch (error) { root = elems[0] }
      }
      scannedRoot = root
      // 侧栏点击后 React/AnimatedRows 可能短暂保留旧行的 aria-selected；
      // 浏览器捕获到用户确实点了某条 session 时，先把这条当成当前项上报，避免因为
      // 旧 aria-selected 仍排在前面而完全漏报切换。等真实属性追上后自动清掉。
      if (pendingSelectedSid !== '') {
        var pendingVisible = false
        for (var p = 0; p < rows.length; p += 1) {
          if (rows[p].kind === 'session' && rows[p].id === pendingSelectedSid) { pendingVisible = true; break }
        }
        if (!pendingVisible) {
          pendingSelectedSid = ''
          pendingSelectedAt = 0
          pendingDomBaseline = ''
        } else if (selected === pendingSelectedSid) {
          pendingSelectedSid = ''
          pendingSelectedAt = 0
          pendingDomBaseline = ''
        } else if (selected === '' || selected === pendingDomBaseline) {
          selected = pendingSelectedSid
        } else {
          // aria-selected 已经跳到第三个会话（键盘/程序切换）：以真实 DOM 为准。
          pendingSelectedSid = ''
          pendingSelectedAt = 0
          pendingDomBaseline = ''
        }
      }
      return { rows: rows, selected: selected, hasWorkspace: hasWorkspace }
    }

    var ensureObserver = function (root) {
      if (MutationObs === null) return
      if (observer !== null && observedRoot === root) return
      try { if (observer !== null) observer.disconnect() } catch (error) { /* ignore */ }
      observer = null
      observedRoot = null
      if (!root || typeof root !== 'object') return
      try {
        var instance = new MutationObs(function () { snapshotDirty = true })
        instance.observe(root, {
          subtree: true, childList: true, attributes: true,
          attributeFilter: ['aria-selected', 'aria-expanded', 'data-row-key', 'hidden', 'aria-hidden'],
        })
        observer = instance
        observedRoot = root
      } catch (error) { observer = null; observedRoot = null }
    }

    var postPlan = function (snap, key) {
      if (inFlight) return
      inFlight = true
      planRequestId += 1
      var rid = planRequestId
      lastAttemptAt = Date.now()
      var gen = generation
      try {
        fetch(BASE + '/plan', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ pageReady: true, currentSid: snap.selected, rows: snap.rows }),
          keepalive: true,
        }).then(function (response) {
          if (gen !== generation || !ready) return
          if (response && response.ok) {
            lastSentKey = key
            lastSentAt = Date.now()
            lastAttemptFailed = false
          } else {
            lastSentKey = ''
            lastAttemptFailed = true
          }
        }).catch(function () {
          if (gen !== generation || !ready) return
          lastSentKey = ''
          lastAttemptFailed = true
        }).then(function () { if (rid === planRequestId) inFlight = false })
      } catch (error) {
        if (gen === generation) lastAttemptFailed = true
        inFlight = false
      }
    }

    // 让 Host 立即中止正在加载项并保持暂停；带上一份已确认的稳定侧栏行，Host 才能
    // 只释放离开计划/变成当前的项，而不是把其它仍可复用的热缓存全清掉。
    var postPause = function (sid) {
      var rows = lastReadyRows || (lastSnap && lastSnap.rows) || []
      try {
        fetch(BASE + '/plan', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({ pageReady: false, currentSid: sid || '', rows: rows }),
          keepalive: true,
        }).catch(function () {})
      } catch (error) { /* 暂停上报失败不碰页面 */ }
    }

    var scan = function (now) {
      var snap = snapshot()
      snapshotDirty = false
      lastScanAt = now
      lastSnap = snap
      if (!snap.hasWorkspace || snap.selected === '' || scannedRoot === null) snapshotDirty = true
      ensureObserver(scannedRoot)
      return snap
    }

    var flowCount = function () {
      return document.querySelectorAll('[data-chat-flow-key]').length
    }

    var step = function () {
      var now = Date.now()
      var snap = null
      if (!ready) {
        snap = scan(now)
        var flows = flowCount()
        // 当前页先装好：行数/选中项稳定一段时间才放行；空白新会话没有 flow 行，超时后也允许。
        var sig = String(flows) + '|' + snap.selected + '|' + snap.rows.length
        if (sig !== stableKey) {
          stableKey = sig
          stableSince = now
        }
        var quiet = now - stableSince
        var loaded = flows > 0 ? quiet >= 900 : now - startedAt >= 3500 && quiet >= 900
        if (!(document.readyState !== 'loading' && snap.selected !== '' && snap.hasWorkspace && loaded)) return
        ready = true
        activeSid = snap.selected
        lastReadyRows = snap.rows
        lastSentKey = ''
        lastSentAt = 0
        lastAttemptAt = 0
        lastAttemptFailed = false
        inFlight = false
        generation += 1
      } else if (snapshotDirty || lastSnap === null || MutationObs === null || now - lastScanAt >= 5000) {
        snap = scan(now)
        if (snap.selected !== activeSid || snap.selected === '' || !snap.hasWorkspace || snap.rows.length === 0) {
          generation += 1
          inFlight = false
          ready = false
          activeSid = snap.selected
          postPause(snap.selected)
          lastReadyRows = null
          lastSentKey = ''
          lastSentAt = 0
          lastAttemptAt = 0
          lastAttemptFailed = false
          stableKey = String(flowCount()) + '|' + snap.selected + '|' + snap.rows.length
          stableSince = now
          return
        }
        lastReadyRows = snap.rows
      } else {
        snap = lastSnap
      }
      if (!ready || snap === null) return
      var key = JSON.stringify([snap.selected, snap.rows])
      var changed = key !== lastSentKey
      var retryDue = changed && lastAttemptAt > 0 && now - lastAttemptAt >= 1000
      var sendChanged = changed && (lastAttemptAt === 0 || !lastAttemptFailed || retryDue)
      var heartbeat = !changed && now - lastSentAt >= 5000
      if (!inFlight && (sendChanged || heartbeat)) postPlan(snap, key)
    }

    var poll = function () {
      try { step() } catch (error) {
        /* 预加载报告失败绝不影响页面；下一拍重试 */
      }
      try { window.setTimeout(poll, 250) } catch (error) { /* 卸载中 */ }
    }

    var wake = function (delay) {
      var run = function () {
        snapshotDirty = true
        try { step() } catch (error) { /* 预加载只是旁路 */ }
      }
      try {
        if (delay > 0) window.setTimeout(run, delay)
        else run()
      } catch (error) { /* ignore */ }
    }

    var rememberClickedRow = function (target) {
      if (!ready || !target || typeof target.closest !== 'function') return
      try {
        // 行内菜单/重命名/归档等按钮不改变当前会话，别拿它们当切换。
        if (target.closest('button,a,input,textarea,select,[role="button"],[role="menuitem"]')) return
        var row = target.closest('[data-row-key^="session:"]')
        if (!row) return
        if (row.getAttribute('aria-disabled') === 'true') return
        var key = row.getAttribute('data-row-key') || ''
        if (key.indexOf('session:') !== 0) return
        var sid = key.slice(8)
        if (sid === '' || sid === activeSid) return
        pendingSelectedSid = sid
        pendingSelectedAt = Date.now()
        pendingDomBaseline = activeSid
        snapshotDirty = true
        wake(0)
        wake(80)
        wake(300)
      } catch (error) { /* 旁路失败不碰点击 */ }
    }

    var rememberKeyboardRow = function (event) {
      if (!ready || !event || (event.key !== 'Enter' && event.key !== ' ')) return
      try {
        var active = document.activeElement
        if (!active || typeof active.closest !== 'function') return
        if (active.closest('button,a,input,textarea,select')) return
        var row = active.closest('[data-row-key^="session:"]')
        if (!row) return
        var key = row.getAttribute('data-row-key') || ''
        var sid = key.slice(8)
        if (sid === '' || sid === activeSid) return
        pendingSelectedSid = sid
        pendingSelectedAt = Date.now()
        pendingDomBaseline = activeSid
        snapshotDirty = true
        wake(0)
        wake(80)
        wake(300)
      } catch (error) { /* 旁路失败不碰键盘 */ }
    }

    // 用户真在操作时让 Host 暂停预加载，停止操作 1.6 秒后再继续；被动到点不算操作。
    // 只旁听捕获阶段，不 preventDefault / stopPropagation，绝不改变 DSH 的手势。
    var lastActivitySentAt = 0
    var reportActivity = function (event) {
      if (event && event.type === 'keydown') rememberKeyboardRow(event)
      if (!ready) return
      var at = Date.now()
      if (at - lastActivitySentAt < 120) return
      lastActivitySentAt = at
      try {
        fetch(BASE + '/activity', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          cache: 'no-store', body: JSON.stringify({ at: at }), keepalive: true,
        }).catch(function () {})
      } catch (error) { /* 旁路失败不碰输入 */ }
    }
    var gestures = ['pointerdown', 'keydown', 'wheel', 'touchstart']
    for (var g = 0; g < gestures.length; g += 1) {
      try {
        document.addEventListener(gestures[g], reportActivity, { capture: true, passive: true })
      } catch (error) { /* 旧环境不支持 options 时忽略这一种手势 */ }
    }
    // 点击选会话后立刻给 Host 一个暂停信号，不等 250ms 轮询或 5 秒兜底；
    // bubble 阶段不会抢 DSH 自己的点击，只读取真正的行点击结果。
    try { document.addEventListener('click', function (event) { rememberClickedRow(event && event.target) }, { capture: false, passive: true }) } catch (error) { /* ignore */ }
    // 2026-12-30：指针停在侧栏某条会话上就先让 Host 预热它（80ms 去抖）。
    // 还没被预加载好的会话一点就弹「载入历史…」（Host 要整份冷读，几秒）；
    // 悬停先起跑，等真点下去时多半已 prepared 命中（几毫秒）。失败静默。
    var hintedAt = {}
    var hintTimer = 0
    var hintSid = ''
    var sendHint = function (sid) {
      if (!sid || sid === activeSid) return
      var now = Date.now()
      if (hintedAt[sid] !== undefined && now - hintedAt[sid] < 30000) return
      hintedAt[sid] = now
      try {
        fetch(BASE + '/hint', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          cache: 'no-store', body: JSON.stringify({ sid: sid }), keepalive: true,
        }).catch(function () {})
      } catch (error) { /* 旁路失败不碰页面 */ }
    }
    try {
      document.addEventListener('pointerover', function (event) {
        try {
          if (!ready) return
          var target = event && event.target
          if (!target || typeof target.closest !== 'function') return
          var row = target.closest('[data-row-key^="session:"]')
          if (!row) return
          var key = row.getAttribute('data-row-key') || ''
          var sid = key.slice(8)
          if (sid === '' || sid === activeSid || sid === hintSid) return
          hintSid = sid
          if (hintTimer) { try { window.clearTimeout(hintTimer) } catch (error) { /* ignore */ } }
          hintTimer = window.setTimeout(function () {
            hintTimer = 0
            if (hintSid === sid) sendHint(sid)
          }, 80)
        } catch (error) { /* 旁路失败不碰指针事件 */ }
      }, { capture: true, passive: true })
    } catch (error) { /* 旧环境不支持 options 时忽略 */ }
    try { document.addEventListener('visibilitychange', function () { wake(0) }, { passive: true }) } catch (error) { /* ignore */ }
    try { window.addEventListener('focus', function () { wake(0) }, { passive: true }) } catch (error) { /* ignore */ }
    try { window.addEventListener('pageshow', function () { wake(0) }, { passive: true }) } catch (error) { /* ignore */ }
    window.setTimeout(poll, 250)
  } catch (error) {
    /* 预加载只是优化，初始化任何异常都静默放弃 */
  }
}

/**
 * 会话驻留（2026-12-22）：Host 把预加载会话晋升 live 后，在 renderer 侧也用 DSH 自己的
 * `sessions.retain(..., { facets: { conversation: true } })` 打开一次事件流并保留 conversation
 * facet。这样会话对象、尾页事件窗口和 ConversationNodeAssembler 的装配结果都留在内存里，
 * 切回来只做视图挂载，不再重新 follow / 显示“载入历史”。不抢当前会话、不抢 DSH 的 mainView、
 * 不回答请求；只读旁路，服务缺失/异常全部静默降级。
 */
function installHistoryRetention(ctx) {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    if (typeof fetch !== 'function' || !ctx || typeof ctx.inject !== 'function') return
    if (window.__dhcHistoryRetentionInstalled === true) return
    window.__dhcHistoryRetentionInstalled = true
    var BASE = '/dsh-context-steward-prewarm'
    var sessions = null
    var owned = new Map()
    var retryAt = new Map()
    var timer = null
    var retaining = false
    var stopped = false
    var lastGestureAt = 0
    var maxRetain = 12
    var stateInFlight = false
    var unsubscribeList = null
    var noteRetain = function (payload) {
      try {
        fetch(BASE + '/activity', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          cache: 'no-store', body: JSON.stringify({ retainEvent: payload }), keepalive: true,
        }).catch(function () {})
      } catch (error) { /* ignore */ }
    }

    var isHiddenRow = function (el) {
      try {
        if (el && el.hidden === true) return true
        if (el && el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true
        if (el && typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"]')) return true
      } catch (error) { /* 属性不可读按可见处理 */ }
      return false
    }
    var selectedSessionId = function () {
      try {
        var nodes = document.querySelectorAll('[data-row-key^="session:"]')
        for (var i = 0; i < nodes.length; i += 1) {
          var el = nodes[i]
          if (!el || isHiddenRow(el)) continue
          if (el.getAttribute && el.getAttribute('aria-selected') === 'true') {
            var key = el.getAttribute('data-row-key') || ''
            if (key.indexOf('session:') === 0) return key.slice(8)
          }
        }
      } catch (error) { /* ignore */ }
      return ''
    }
    var schedule = function (delay) {
      if (stopped) return
      if (timer !== null) { try { window.clearTimeout(timer) } catch (error) { /* ignore */ } }
      try { timer = window.setTimeout(step, Math.max(0, delay || 0)) } catch (error) { timer = null }
    }
    var releaseOne = function (sid) {
      var ref = owned.get(sid)
      if (!ref) return
      owned.delete(sid)
      try { ref.release() } catch (error) { /* ignore */ }
    }
    var releaseGone = function () {
      if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== 'function') return
      try {
        var snap = sessions.list.getSnapshot()
        if (!snap || snap.phase !== 'ready' || !snap.byId) return
        for (var sid of [...owned.keys()]) {
          if (!Object.prototype.hasOwnProperty.call(snap.byId, sid)) releaseOne(sid)
        }
      } catch (error) { /* ignore */ }
    }
    var retainOne = function (sid) {
      if (!sessions || typeof sessions.retain !== 'function') return
      retaining = true
      var startedAt = Date.now()
      var target = sid
      try {
        if (typeof sessions.subagentAddress === 'function') {
          var address = sessions.subagentAddress(sid)
          if (address) target = address
        }
      } catch (error) { /* ignore */ }
      try {
        var ref = sessions.retain(target, { source: 'historyPrewarm', facets: { conversation: true } })
        if (!ref || typeof ref.release !== 'function') throw new Error('history retention returned no reference')
        owned.set(sid, ref)
        var settled = false
        var finish = function (ok) {
          if (settled) return
          settled = true
          retaining = false
          if (!ok) {
            if (owned.get(sid) === ref) releaseOne(sid)
            retryAt.set(sid, Date.now() + 60000)
          }
          noteRetain({ sid: sid.slice(-8), ok: ok === true, ms: Date.now() - startedAt, owned: owned.size })
          schedule(ok ? 500 : 1500)
        }
        Promise.resolve(ref.ready).then(function () { finish(true) }, function () { finish(false) })
        // 流打开卡住不能把整个驻留队列永久占死；超时后释放并冷却，之后用户点开会正常走 DSH 路径。
        window.setTimeout(function () { if (!settled) finish(false) }, 15000)
      } catch (error) {
        retryAt.set(sid, Date.now() + 60000)
        retaining = false
        noteRetain({ sid: sid.slice(-8), ok: false, ms: Date.now() - startedAt, code: String(error && error.code || 'RETAIN_FAILED').slice(0, 40), owned: owned.size })
        schedule(1500)
      }
    }
    var step = function () {
      timer = null
      if (stopped || !sessions || stateInFlight || retaining) return
      try {
        if (document.visibilityState === 'hidden' || document.hidden === true) { schedule(1500); return }
      } catch (error) { /* ignore */ }
      var now = Date.now()
      if (now - lastGestureAt < 1200) { schedule(500); return }
      stateInFlight = true
      fetch(BASE + '/state', { method: 'GET', cache: 'no-store' })
        .then(function (response) { return response && response.ok ? response.json() : null })
        .then(function (state) {
          stateInFlight = false
          if (stopped) return
          if (!state || state.ok !== true || state.ready !== true) { schedule(2000); return }
          releaseGone()
          var current = selectedSessionId()
          if (current === '') { schedule(700); return }
          var ordered = Array.isArray(state.ordered) ? state.ordered : []
          var states = state.states && typeof state.states === 'object' ? state.states : {}
          var at = Date.now()
          var next = ''
          for (var i = 0; i < ordered.length; i += 1) {
            var sid = ordered[i]
            if (typeof sid !== 'string' || sid === '' || sid === current) continue
            if (owned.has(sid)) continue
            if (owned.size >= maxRetain) break
            if ((retryAt.get(sid) || 0) > at) continue
            if (states[sid] !== 'live') continue
            next = sid
            break
          }
          if (next === '') { schedule(3000); return }
          retainOne(next)
        })
        .catch(function () { stateInFlight = false; schedule(2500) })
    }
    var touchGesture = function () { lastGestureAt = Date.now() }
    var gestures = ['pointerdown', 'keydown', 'wheel', 'touchstart']
    for (var g = 0; g < gestures.length; g += 1) {
      try { document.addEventListener(gestures[g], touchGesture, { capture: true, passive: true }) } catch (error) { /* ignore */ }
    }
    try { document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') schedule(200) }, { passive: true }) } catch (error) { /* ignore */ }
    try { window.addEventListener('focus', function () { schedule(200) }, { passive: true }) } catch (error) { /* ignore */ }
    try {
      ctx.inject(['sessions'], function (owner) {
        try {
          sessions = serviceAt(owner, 'sessions')
          if (!sessions || typeof sessions.retain !== 'function') return
          noteRetain({ phase: 'service-ready' })
          if (sessions.list && typeof sessions.list.subscribe === 'function') {
            try { unsubscribeList = sessions.list.subscribe(releaseGone) } catch (error) { unsubscribeList = null }
          }
          if (typeof owner.effect === 'function') {
            owner.effect(function () {
              return function () {
                stopped = true
                if (timer !== null) { try { window.clearTimeout(timer) } catch (error) { /* ignore */ } timer = null }
                if (typeof unsubscribeList === 'function') { try { unsubscribeList() } catch (error) { /* ignore */ } }
                for (var sid of [...owned.keys()]) releaseOne(sid)
                try { window.__dhcHistoryRetentionInstalled = false } catch (error) { /* ignore */ }
              }
            })
          }
          schedule(1200)
        } catch (error) { /* fail-open */ }
      })
    } catch (error) { /* ctx.inject 不可用时只少驻留 */ }
  } catch (error) {
    /* 驻留只是优化，任何异常都静默放弃 */
  }
}

exports.apply = function apply(ctx) {
  // 隐藏宿主「新版本」入口：不依赖 React/slots，放最前面（就算下面提前 return 也照藏）。
  installHideUpdateEntryStyle()
  // 任务结束提示音：同样不依赖 React/slots；Host 路由不在/无音频时静默。
  installTaskEndSound()
  // 切对话卡顿：当前页稳定后上报侧栏顺序，让 Host 在空闲时预热旧历史（不依赖 React）。
  installHistoryPrewarm()
  // 预热晋升 live 后，在 renderer 侧也打开并保留会话事件流与 conversation 装配，
  // 让它真正像“进入过一次”一样常驻（不依赖 React，服务缺席静默）。
  installHistoryRetention(ctx)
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

    // 实时模型选择的观察口：托管 client-ui-model-selection 提供每会话的
    // `modelDirectories` 服务（同一 store 同时驱动 composer 触发器与 /model）。
    // 只读、无 effect 时静默缺席，拿不到就退回 context-stats 里上次请求的 model。
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['modelDirectories'], (owner) => {
          try {
            const md = serviceAt(owner, 'modelDirectories')
            if (md && typeof md.directoryFor === 'function') HOST_MODEL_DIRECTORIES = md
          } catch {
            /* 宿主没有这个服务时保持 null */
          }
        })
      }
    } catch {
      /* 服务注入不可用时退回 context-stats */
    }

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
                  // ⚠️ 2026-11-25 修（用户实测"每轮下面的内联轮记条几轮不显示"）：
                  //    原来取的是**整行** `item.textContent` —— 而用户行里除原话还有
                  //    时间戳（`[data-clock="start"]`，当天 `HH:mm`）、有附件时还有
                  //    文件名/大小、有会话引用时还有引用摘要（asar 实证：
                  //    MessageItem.tsx 的 actions 渲染 MessageIconActions，时间戳在气泡**外**）。
                  //    于是 ask 变成 "14:32 我上一句的原话"，而存盘侧的 ask 是
                  //    从 messages 直接取的**纯原话** ⇒ `sameAsk` 全文精确相等永远失败
                  //    ⇒ 原话兜底这条路整条死掉，内联条一个都不显示。
                  //    正确取法：只取气泡内文字（`[data-message-bubble]`），
                  //    拿不到气泡再退回"整行减去时钟块"。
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
              //    条目有两个轮号字段，**语义不同** ——
              //      `turn`     = 我们按用户消息数的轮号（服务端写入时算的 `hostTurn - 2`）
              //      `hostTurn` = 宿主自己的轮次号（`agent/turn-stopping` 的 turn）
              //    而这里 `turn`（局部变量）取的是宿主 DOM 的 `data-chat-turn`，是**宿主轮号**。
              //    原来只比 `cand.turn === turn` ⇒ 95 比 97，**永远差 2 不命中**，
              //    只能退回 ② 的"原话全文精确相等"；而原话取自渲染后的 textContent，
              //    一旦与存盘原话有渲染差异（markdown、空白、注入行），整条就不显示。
              //
              // ⚠️ 但**绝不能**把两个轮号并列成 `A || B` 交给一次 find：
              //    `turn` 与 `hostTurn` 实测恒差 2 ⇒ A 条的 `turn` 恰好等于 B 条的 `hostTurn`，
              //    并列后命中谁取决于数组顺序，换个排序就会给第 X 轮挂上第 X+2 轮的轮记。
              //    （速查「两个都认会串轮」已记此坑。）所以逐级短路：
              //    先只认 hostTurn；找不到才给「没记 hostTurn 的老条目」按 turn 兜底。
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
           * 轮记内容的指纹：用来判断"这次拉到的和上次是不是同一份"。
           *
           * ⚠️ 2026-11-25 修（用户实测："轮记 UI 回归了，但会每隔几秒消失一瞬间"）：
           *    `refresh()` 的语义是**先把所有框摘掉、再按最新 notes 重插**，
           *    而 6 秒轮询每次都调它 ⇒ 每 6 秒整片轮记条消失一瞬再出现，就是闪烁。
           *    现在轮询走 `pollRefresh()`：指纹没变就**完全不碰 DOM**；
           *    只有内容真的变了才重建（那一瞬的替换是可接受的，且只发生一次）。
           */
          let lastNoteSig = ''
          const notesSig = () => notes
            .map((n) => `${n?.key ?? ''}\u0001${n?.user ?? ''}\u0001${n?.done ?? ''}`)
            .join('\u0002')

          /** 强制刷新：清空 + 重拉 + 重建（内容确实变了、或需要修好错位的框时用）。 */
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
                // 2026-11-25：改走 pollRefresh() —— 内容没变不碰 DOM。
                //   直接调 refresh() 每次都会"全摘再重插"，用户看到每 6 秒闪一下。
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
            // 2026-11-27：把"当前对话变了"广播出去。设置页（`settings.section`）拿不到
            // 宿主的 sessionId，以前只能拿 `/state` 回包里的 id 当身份 —— 那可能是别的
            // 对话，于是"设置看着是全局通用的"。设置页现在监听这个事件跟着换代。
            try {
              window.dispatchEvent(new CustomEvent('hc-active-session', {
                detail: { sessionId: ROUND_NOTE_SESSION_ID },
              }))
            } catch { /* 忽略 */ }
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
        const ContextBadge = function ContextBadge(props) {
          // ⚠️ 必须接 props：槽会把当前会话 id 传进来。原来这里写成无参函数、
          // 只读模块级 ROUND_NOTE_SESSION_ID（它仅在面板挂载时刷新一次），
          // 于是切换对话后轮询还在用旧 id —— 表现出「上一个对话的数串到下一个」。
          // 2026-12-08 用户报的就是这个。
          const propSid = typeof props?.sessionId === 'string' ? props.sessionId : ''
          const [st, setSt] = React.useState(null)
          // 防止乱序：旧会话的响应回来得晚，不能盖掉新会话的数。
          const seqRef = React.useRef(0)
          // OpenCode Go 用量徽标：只在当前会话走 opencode-go 时按模型拉。
          // 服务端 60 秒缓存，前端 30 秒轮询；切模型/切会话立即清空旧值。
          const [usage, setUsage] = React.useState(null)
          const [uiSelection, setUiSelection] = React.useState(null)

          // 实时跟随 composer 的当前模型选择：切换模型后不必等下一次请求，
          // 立刻用新模型去算用量；找不到服务/会话则返回 null、回退到 st.model。
          React.useEffect(() => {
            let alive = true
            let unsubscribe = null
            let retry = null
            let attempts = 0
            setUiSelection(null)
            const bind = () => {
              if (!alive) return
              const rawSid = propSid !== '' ? propSid
                : (typeof ROUND_NOTE_SESSION_ID === 'string' ? ROUND_NOTE_SESSION_ID : '')
              const dir = hostModelDirectoryFor(rawSid)
              if (dir === null) {
                if (attempts < 120) {
                  attempts += 1
                  retry = setTimeout(bind, 500)
                }
                return
              }
              const read = () => {
                try {
                  const snap = dir.store.getSnapshot ? dir.store.getSnapshot() : null
                  const cur = snap && snap.current ? snap.current
                    : (snap && snap.pending ? snap.pending : null)
                  const next = cur && typeof cur.model === 'string' && cur.model !== ''
                    ? { provider: typeof cur.provider === 'string' ? cur.provider : '', model: cur.model }
                    : null
                  if (!alive) return
                  setUiSelection((prev) => {
                    if (prev === null && next === null) return prev
                    if (prev && next && prev.provider === next.provider && prev.model === next.model) return prev
                    return next
                  })
                } catch {
                  /* store 读失败就保留上次值 */
                }
              }
              read()
              try {
                if (dir.store && typeof dir.store.subscribe === 'function') {
                  unsubscribe = dir.store.subscribe(read)
                }
              } catch {
                /* 订阅失败时至少这一次 read 已生效 */
              }
            }
            bind()
            return () => {
              alive = false
              if (retry !== null) clearTimeout(retry)
              if (typeof unsubscribe === 'function') {
                try { unsubscribe() } catch { /* 忽略 */ }
              }
            }
          }, [propSid])

          const selectedProvider = uiSelection && typeof uiSelection.provider === 'string'
            ? uiSelection.provider : ''
          const selectedModel = uiSelection && typeof uiSelection.model === 'string'
            ? uiSelection.model : ''
          const effectiveProvider = selectedProvider !== ''
            ? selectedProvider
            : (st && typeof st.provider === 'string' ? st.provider : '')
          const effectiveModel = selectedModel !== ''
            ? selectedModel
            : (st && typeof st.model === 'string' ? st.model : '')
          const usageModel = effectiveProvider === 'opencode-go' && effectiveModel !== ''
            ? effectiveModel : ''

          React.useEffect(() => {
            let alive = true
            // 切换会话时立刻清空：宁可短暂显示「读取中」，也不能留着别的会话的数字。
            setSt(null)
            const sidNow = () => (typeof ROUND_NOTE_SESSION_ID === 'string' ? ROUND_NOTE_SESSION_ID : '')
            // 2026-12-09 真机：后端按 canonical 口径（剥掉 "session-" 前缀）存 id，
            // 前端拿 props 原样比对 ⇒ 带前缀时永不相等 ⇒ 响应被丢弃、dock 永远空白。
            // 表现就是「另一个对话的『优化后』不见了」，而接口本身是好的。
            const canonSid = (x) => String(x ?? '').replace(/^session-/, '')
            const tick = () => {
              const sid = propSid !== '' ? propSid : sidNow()
              if (sid !== '' && sid !== ROUND_NOTE_SESSION_ID) ROUND_NOTE_SESSION_ID = sid
              const mySeq = seqRef.current + 1
              seqRef.current = mySeq
              call('/context' + (sid === '' ? '' : '?session=' + encodeURIComponent(sid))).then((v) => {
                if (!alive || seqRef.current !== mySeq) return
                // 响应里带的 sid 必须与本次请求的 sid 一致，否则丢弃。
                // 比对前先归一化：一边可能是 "session-<uuid>"，另一边是裸 uuid。
                if (typeof v?.sid === 'string' && v.sid !== '' && sid !== '' && canonSid(v.sid) !== canonSid(sid)) return
                if (v !== undefined && v.ok === true && v.tokens > 0) setSt(v)
                else setSt(null)
              })
            }
            tick()
            const id = setInterval(tick, 2000)
            // 切对话时面板立刻换成"这个会话的读数"，不必等下一次请求经过代理。
            const onActive = () => tick()
            window.addEventListener('hc-active-session', onActive)
            return () => {
              alive = false
              clearInterval(id)
              window.removeEventListener('hc-active-session', onActive)
            }
          }, [propSid])

          React.useEffect(() => {
            if (usageModel === '') {
              setUsage(null)
              return undefined
            }
            let alive = true
            setUsage(null)
            const loadUsage = () => {
              const sid = propSid !== '' ? propSid
                : (typeof ROUND_NOTE_SESSION_ID === 'string' ? ROUND_NOTE_SESSION_ID : '')
              const qs = (sid !== '' ? 'session=' + encodeURIComponent(sid) + '&' : '')
                + 'model=' + encodeURIComponent(usageModel)
                + (selectedProvider !== '' ? '&provider=' + encodeURIComponent(selectedProvider) : '')
              call('/opencode-usage?' + qs).then((v) => {
                if (!alive) return
                if (v && v.ok === true && v.model && typeof v.model.id === 'string'
                  && v.model.id.toLowerCase() === usageModel.toLowerCase()) {
                  setUsage(v)
                } else {
                  setUsage(null)
                }
              })
            }
            loadUsage()
            const id = setInterval(loadUsage, 30000)
            return () => {
              alive = false
              clearInterval(id)
            }
          }, [usageModel, selectedProvider, propSid])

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
          // 思考占比：发出去这一份里 reasoning_content 占多少字节。
          // 没有这一格就只能靠猜——而"猜"正是这段历史里反复出问题的地方。
          const thinkLine = typeof st.thinkShare === 'number' && st.bodyBytes > 0
            ? `\n思考 ${st.thinkShare}%${st.thinkShare > 30 ? '（超 30% 上限）' : ''}（${k(st.thinkBytes)} / 共 ${k(st.bodyBytes)} 字节）`
            : ''
          // 分项：轮记与正文**分列** —— 轮记是唯一永久不折的内容，
          // 混在正文里就看不出它自己的代价（2026-12-08 用户问的就是这个）。
          const sh = st.shares ?? {}
          const partLine = sh.reasoning === undefined
            ? ''
            : `\n分项：思考 ${sh.reasoning}%｜正文 ${sh.assistant ?? 0}%｜工具参数 ${sh.toolArgs ?? 0}%｜工具结果 ${sh.tool ?? 0}%｜工具定义 ${sh.tools ?? 0}%｜轮记 ${sh.note ?? 0}%｜用户(真人) ${sh.user ?? 0}%｜压缩摘要 ${sh.checkpoint ?? 0}%｜系统上下文 ${sh.hostContext ?? 0}%｜提醒 ${sh.reminder ?? 0}%｜系统 ${sh.system ?? 0}%`
          const tip = `优化后 ${k(st.tokens)}（${src}）\n原始 ${k(st.rawTokens)}（${rawSrc}）`
            + (st.folded > 0 ? `\n折了 ${st.folded} 段、省 ${st.saved} 字符` : '\n这一轮没有可折的内容')
            + cacheLine
            + thinkLine
            + partLine
            // 读数只在下一次请求经过代理时更新；不标时间会被当成"实时值"（用户 2026-12-08 提的）。
            + (typeof st.at === 'number' && st.at > 0
              ? `\n读数时间 ${new Date(st.at).toLocaleTimeString('zh-CN', { hour12: false })}（下一次请求经代理后才刷新）`
              : '')
            // 待生效：本次运行中刚接管、宿主内存还是旧 baseURL 的分组。
            // 不显示的话，用户会以为"自动适配又没修好"——其实是还差一次重启。
            + (Array.isArray(st.pendingRestart) && st.pendingRestart.length > 0
              ? `\n⚠️ 这些分组已接管但需重启一次才生效：${st.pendingRestart.join('、')}`
              : '')
            + `\n采样于 ${sampledAt}`
          // OpenCode Go 订阅：当前会话模型在本周期折算消耗 ÷ 该模型月上限，
          // 再与“按时间过了多少”的理论平均值相减。显示在“优化后 xK”同一栏。
          const u = usage && usageModel !== ''
            && usage.model && String(usage.model.id).toLowerCase() === usageModel.toLowerCase()
            ? usage : null
          let usageSpan = null
          if (u !== null) {
            const nowMs = Date.now()
            const cycleMs = Number(u.cycleEndMs) - Number(u.cycleStartMs)
            const elapsedMs = Math.min(Math.max(nowMs - Number(u.cycleStartMs), 0), cycleMs)
            const avgNow = cycleMs > 0 ? elapsedMs / cycleMs * 100 : 0
            const usedPct = Number(u.usedPercent) || 0
            const diffNow = avgNow - usedPct // 正数 = 低于理论平均（还有余量）
            const fmtRemain = (ms) => {
              if (!Number.isFinite(ms) || ms <= 0) return '即将重置'
              const totalMin = Math.floor(ms / 60000)
              const d = Math.floor(totalMin / 1440)
              const h = Math.floor((totalMin % 1440) / 60)
              const m = totalMin % 60
              const parts = []
              if (d > 0) parts.push(`${d}天`)
              if (d > 0 || h > 0) parts.push(`${h}小时`)
              parts.push(`${m}分钟`)
              return parts.join(' ')
            }
            const fmtClock = (ms) => {
              if (!Number.isFinite(ms) || ms <= 0) return ''
              try {
                return new Date(ms).toLocaleString('zh-CN', {
                  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
                })
              } catch { return '' }
            }
            const resetLine = (label, w) => {
              if (!w || typeof w !== 'object') return `${label}：无数据`
              const pct = w.percent === null || w.percent === undefined ? '—' : `${w.percent}%`
              const status = w.status ? `（${w.status}）` : ''
              const ms = Number(w.resetsAtMs)
              const remain = Number.isFinite(ms) ? `，重置还剩 ${fmtRemain(ms - nowMs)}（${fmtClock(ms)}）` : ''
              return `${label}：${pct}${status}${remain}`
            }
            const planLabel = u.plan && (u.plan.label || u.plan.key) ? (u.plan.label || u.plan.key) : 'Go'
            const limitUsd = Number(u.plan?.limitUsd)
            const modelName = u.model && u.model.name ? u.model.name : usageModel
            const usedStr = usedPct.toFixed(2)
            const avgStr = avgNow.toFixed(2)
            const diffStr = `${diffNow >= 0 ? '+' : ''}${diffNow.toFixed(2)}`
            const usageTip = [
              `OpenCode Go · 当前模型：${modelName}（${planLabel} 套餐）`,
              `已使用 ${usedStr}%：$${Number(u.usedUsd || 0).toFixed(2)} / $${Number.isFinite(limitUsd) ? limitUsd.toFixed(2) : '?'}（${u.requests ?? 0} 次请求）`,
              `理论平均值 ${avgStr}%（按会话当前时间与周期起点/重置时间计算，精确到分钟）`,
              `相对理论平均：${diffStr} 个百分点${diffNow >= 0 ? '（低于平均，还有余量）' : '（高于平均，用得更快）'}`,
              `套餐还有 ${fmtRemain(Number(u.cycleEndMs) - nowMs)} 重置（${fmtClock(Number(u.cycleEndMs))}）`,
              resetLine('5小时窗口（当天）', u.rolling),
              resetLine('每周窗口', u.weekly),
              resetLine('月窗口（服务端整数）', u.monthly),
              `口径：${u.note || 'Go 付费模型共用同一份额度；模型占比 = 本模型折算美元 ÷ 该模型月上限'}`,
              `读数时间 ${new Date(Number(u.fetchedAt) || nowMs).toLocaleTimeString('zh-CN', { hour12: false })}（服务端60秒缓存）`,
            ].join('\n')
            usageSpan = React.createElement('span', {
              title: usageTip,
              style: {
                marginLeft: '8px',
                opacity: '0.9',
                cursor: 'help',
                borderBottom: '1px dotted currentColor',
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
              },
            }, `当前模型${diffNow >= 0 ? '余量 +' : '超均 '}${Math.abs(diffNow).toFixed(2)}%`)
          }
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
          }, `优化后 ${st.exact === true ? '' : '≈'}${k(st.tokens)}`, usageSpan)
        }

        /**
         * 设置页那一栏：只改「当前会话」，另有按钮把它提升为新会话默认。
         *
         * ⚠️ 2026-11-27 复发修复：这个组件以前**不接 props**，只能拿 `/state` 回包里的
         * `sessionId` 当"当前对话"，于是：首帧 state 是 undefined → 请求不带 session →
         * 后端按 lastActive 兜底 → 回包就是"最后活动的那个对话" → `load` 的 useCallback
         * 依赖又写死 `[]` 永不重跑、`sidRef` 每帧把回包 id 喂回去（自我循环）——
         * 结果切到别的对话打开设置，看到的、改的都是上一个对话，表现即"设置全局通用、
         * 不随对话独立"。现在身份**只认宿主给的 `props.sessionId`**（槽位标准属性）。
         */
        const ConversationSection = function ConversationSection(props) {
          const [state, setState] = React.useState(undefined)
          const [busy, setBusy] = React.useState(false)
          const [note, setNote] = React.useState('')
          const [models, setModels] = React.useState([])
          // enabled 一定要放进来：少一个字段，"关"那一档就永远读不到 false、也永远不会亮
          const [fb, setFb] = React.useState({ enabled: true, provider: '', model: '', effort: '' })
          // 完成邮件提醒：**全局**设置（不分会话）；收件邮箱必填才启用，QQ 邮箱还可选填授权码直发。
          // 授权码只写不读：GET 只回 directConfigured，界面永远不持有/显示已保存的授权码。
          const [mail, setMail] = React.useState({ saved: '', draft: '', codeDraft: '', hasCode: false, route: 'smtp', savedRoute: 'smtp', busy: false, status: '' })
          // 新子代理系统设置（2026-12-27）：两档（capable 能干活 / grunt 纯苦力），
          // 每档独立开关、独立模型/挡位。模型清单仍来自宿主活注册表（/worker 路由现算）。
          const EMPTY_TIER = { enabled: true, llmProvider: '', model: '', effort: '' }
          const emptyWk = () => ({ guide: true, cap: 1500, promptOpt: false, tiers: { capable: { ...EMPTY_TIER }, grunt: { ...EMPTY_TIER } } })
          const [wk, setWk] = React.useState(emptyWk())
          const [wc, setWc] = React.useState({ groups: [], failures: [] })
          const [wkBusy, setWkBusy] = React.useState(false)
          const fromServer = (st) => {
            const src = st !== null && typeof st === 'object' ? st : {}
            const rawTiers = src.tiers !== null && typeof src.tiers === 'object' ? src.tiers : {}
            const readTier = (id) => {
              const t = rawTiers[id] !== null && typeof rawTiers[id] === 'object' ? rawTiers[id] : {}
              return {
                enabled: t.enabled !== false,
                llmProvider: t.llmProvider ?? '',
                model: t.model ?? '',
                effort: t.reasoningEffort ?? '',
              }
            }
            return {
              guide: src.guide !== false,
              cap: typeof src.reportCap === 'number' ? src.reportCap : 1500,
              promptOpt: src.promptOpt === true,
              tiers: { capable: readTier('capable'), grunt: readTier('grunt') },
            }
          }
          const mergeWorkerPatch = (prev, patch) => {
            const p = patch !== null && typeof patch === 'object' ? patch : {}
            const next = {
              ...prev,
              tiers: { capable: { ...prev.tiers.capable }, grunt: { ...prev.tiers.grunt } },
            }
            if ('guide' in p) next.guide = p.guide !== false
            if ('promptOpt' in p) next.promptOpt = p.promptOpt === true
            if ('reportCap' in p && Number.isFinite(Number(p.reportCap))) next.cap = Number(p.reportCap)
            if (p.tiers !== null && typeof p.tiers === 'object') {
              for (const id of ['capable', 'grunt']) {
                const part = p.tiers[id]
                if (part === null || typeof part !== 'object') continue
                const cur = next.tiers[id]
                if ('enabled' in part) cur.enabled = part.enabled !== false
                if ('llmProvider' in part) cur.llmProvider = part.llmProvider ?? ''
                if ('model' in part) cur.model = part.model ?? ''
                if ('reasoningEffort' in part) cur.effort = part.reasoningEffort ?? ''
              }
            }
            return next
          }
          // 项目定义：模型写的「这个项目是干什么的、大致怎么做的」。
          // 草稿（pdDraft）和已保存值（pdText）必须分开：只有点「保存」才落盘，
          // 点取消 / 直接关掉设置页都不写。混成一个 state 就做不到"取消"。
          const [pdText, setPdText] = React.useState('')
          const [pdDraft, setPdDraft] = React.useState('')
          const [pdDirty, setPdDirty] = React.useState(false)
          const [pdBusy, setPdBusy] = React.useState(false)
          const [pdMeta, setPdMeta] = React.useState('')

          const loadWorker = React.useCallback(() => {
            const sid = readActiveSid() || sidRef.current || ''
            const q = typeof sid === 'string' && sid !== '' ? '?session=' + encodeURIComponent(sid) : ''
            call('/worker' + q).then((v) => {
              if (v === undefined || v.ok !== true) return
              setWk(fromServer(v.settings ?? {}))
              const cat = v.catalog ?? {}
              setWc({
                groups: Array.isArray(cat.groups) ? cat.groups : [],
                failures: Array.isArray(cat.failures) ? cat.failures : [],
              })
            })
          }, [])

          // 2026-11-27：勾选框"点了弹回去"是因为**先发请求、等成功才回填**——
          // 路由没注册时请求失败，状态永远是旧值。改成乐观更新：先本地生效，失败再回滚并说原因。
          // 请求体用宿主字段名（reasoningEffort），界面状态用短名（effort）。
          // 直接把 patch 铺进 state 会造成"点完没反应"：键名不同，界面读的 wk.effort 压根没变。
          const saveWorker = (patch) => {
            if (wkBusy) return
            const before = wk
            setWk((prev) => mergeWorkerPatch(prev, patch))
            setWkBusy(true)
            setNote('')
            const sid = readActiveSid() || sidRef.current || ''
            const q = typeof sid === 'string' && sid !== '' ? '?session=' + encodeURIComponent(sid) : ''
            call('/worker' + q, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...patch, session: sid }),
            }).then((v) => {
              setWkBusy(false)
              if (v !== undefined && v.ok === true) {
                // 以服务端回写的为准（它会做夹取与清洗），别拿本地猜测当结果。
                if (v.settings !== undefined) setWk(fromServer(v.settings))
                setNote('子智能体设置已保存（立即生效，不用重启）')
                return
              }
              setWk(before)
              setNote(`子智能体设置保存失败：${v?.error ?? '路由没有响应（检查 boot.log 里 worker-routes 那行）'}`)
            }).catch(() => {
              setWk(before)
              setWkBusy(false)
              setNote('子智能体设置保存失败：请求异常（看 boot.log）')
            })
          }

          // 新子代理系统：一档一个独立的模型/开关区块；两档共用同一份活目录。
          const findModel = (provider, model) => (wc.groups.find((g) => g.id === provider)?.models ?? [])
            .find((m) => m.id === model)
          const renderTierPicker = (id, title, desc) => {
            const t = wk.tiers[id]
            const cur = findModel(t.llmProvider, t.model)
            const patchTier = (tierPatch) => saveWorker({ tiers: { [id]: tierPatch } })
            return [
              React.createElement('div', { key: 'th-' + id, style: { ...WKGROUP, marginTop: '14px' } }, title),
              React.createElement('div', { key: 'td-' + id, style: S.desc }, desc),
              React.createElement('label', { key: 'te-' + id, style: WKROW }, [
                React.createElement('input', {
                  key: 'i', type: 'checkbox', checked: t.enabled,
                  onChange: (ev) => patchTier({ enabled: ev.target.checked }),
                }),
                React.createElement('span', { key: 's' }, t.enabled ? '已开启：可按这一档派活' : '已关闭：该档拒绝派活'),
              ]),
              React.createElement('div', { key: 'tl-' + id, style: WKLABEL }, '这一档使用的模型'),
              React.createElement('div', { key: 'tlist-' + id, style: WKLIST }, [
                React.createElement('label', { key: 'inherit', style: WKITEM }, [
                  React.createElement('input', {
                    key: 'i', type: 'radio', name: 'wk-model-' + id,
                    checked: t.llmProvider === '' && t.model === '',
                    onChange: () => patchTier({ llmProvider: '', model: '', reasoningEffort: '' }),
                  }),
                  React.createElement('span', { key: 'n', style: WKITEMNAME }, '继承父会话模型（不单独指定）'),
                ]),
                ...(wc.groups.length === 0
                  ? [React.createElement('div', { key: 'e', style: WKEMPTY }, wkBusy ? '正在读取模型清单…' : '没有读到模型清单（宿主未提供 llm 服务，或还没有可用 provider）')]
                  : wc.groups.map((g) => React.createElement('div', { key: 'g-' + g.id }, [
                    React.createElement('div', { key: 'gh', style: WKGROUP }, g.name),
                    ...g.models.map((m) => React.createElement('label', {
                      key: 'm-' + g.id + '-' + m.id,
                      style: WKITEM,
                    }, [
                      React.createElement('input', {
                        key: 'i', type: 'radio', name: 'wk-model-' + id,
                        checked: t.llmProvider === g.id && t.model === m.id,
                        onChange: () => patchTier({ llmProvider: g.id, model: m.id, reasoningEffort: '' }),
                      }),
                      React.createElement('span', { key: 'n', style: WKITEMNAME }, m.name),
                      m.id === m.name ? null : React.createElement('span', { key: 'id', style: WKITEMID }, m.id),
                    ])),
                  ]))),
              ]),
              React.createElement('div', { key: 'tef-' + id, style: WKLABEL }, '挡位'),
              React.createElement('select', {
                key: 'tefs-' + id,
                style: WKINPUT,
                value: t.effort,
                disabled: t.model === '',
                onChange: (ev) => patchTier({ reasoningEffort: ev.target.value }),
              }, [
                React.createElement('option', { key: 'auto', value: '' },
                  cur?.defaultEffort ? `自动（沿用模型默认：${cur.defaultEffort}）` : '自动（用该模型的默认挡位）'),
                ...(cur?.efforts ?? [])
                  .map((ef) => React.createElement('option', { key: 'o-' + ef.id, value: ef.id }, ef.name === '' ? ef.id : ef.name + '（' + ef.id + '）')),
              ]),
              React.createElement('div', { key: 'tfx-' + id, style: S.foot },
                `当前：${t.model === '' ? '继承父会话模型' : t.llmProvider + ' / ' + t.model}${t.effort === '' ? '' : ' · ' + t.effort}`),
            ]
          }

          // ── 项目定义：读 / 存 / 取消 ─────────────────────────────────
          // 这三段要**放在身份定义之后**（下面 `readActiveSid` / `sidRef` 才存在），
          // 否则会引用还没初始化的 const（TDZ 报错会被宿主吞成白屏）。
          // 具体实现见下方 `loadPd` / `savePd` / `cancelPd`。


          // state 初值是 undefined —— 直接 `state.sessionId` 会在首帧抛 TypeError，
          // 整个设置面板就白屏了（2026-11-22 用户截图报"对话设置打开啥也没有"）。
          //
          // ===== 当前对话身份：**第一优先用宿主给的 `useSessions`** =====
          //
          // 为什么必须这样（2026-11-28 用户第三次报"串"）：本面板挂 `settings.section`，
          // 该槽位声明是 `scope: 'root'`，宿主渲染只传 `{ close }` —— **永远没有 sessionId**。
          // 于是此前只能靠"轮记面板探到的 id"（上一次活动过的对话）兜底，导致：
          //   在新建对话页打开设置 → 身份其实是上一个对话 → 改什么都写进上一个对话；
          //   新对话又通过 `inheritFromLastSession` 继承它 ⇒ 看起来"一改就全局生效"。
          //
          // 正解：`GlobalStandardProps` 里有 `useSessions`（注释原文 "Session list and
          // current selection"），**root scope 也拿得到**；宿主自己判定"当前会话"的口径是
          // `session.retainedBy.mainView > 0`，用它才能和侧边栏高亮保持一致。
          //
          // 注意：hook 必须**无条件调用**（React 规则）—— 拿不到 `useSessions` 时喂一个
          // 返回 undefined 的桩，而不是把它塞进 if 里。
          const sessionsHook = typeof props?.useSessions === 'function' ? props.useSessions : NO_SESSIONS_HOOK
          const currentSid = sessionsHook((state) => {
            const byId = state?.byId
            if (byId === null || typeof byId !== 'object') return undefined
            // ⚠️ 不能"遍历到第一个 mainView>0 就返回"：多个窗口/多个 mainView 时，
            // 结果会随 byId 的键序漂移 → 同一个对话里刷新两次可能拿到不同身份，
            // 这正是"串对话"的另一种形态（2026-12-06 回归 settings-session-identity 抓到的）。
            // 改成**确定性地挑一个**：优先最近活跃，其次按 id 稳定排序。
            let best
            for (const session of Object.values(byId)) {
              if (!(((session?.retainedBy?.mainView) ?? 0) > 0)) continue
              if (typeof session?.id !== 'string' || session.id === '') continue
              if (best === undefined || betterSession(session, best)) best = session
            }
            return best === undefined ? undefined : best.id
          })
          const hostSidFromSessions = typeof currentSid === 'string' && currentSid !== '' ? currentSid : ''

          // 四级回退（**都不信 `/state` 的回包**，那可能是别的对话）：
          //   ① `useSessions` 现算的当前会话（权威，切对话会自动重渲染）
          //   ② 宿主直接给的 `props.sessionId`（本槽位通常没有，但别的槽位有）
          //   ③ 轮记面板探到的 `ROUND_NOTE_SESSION_ID`
          //   ④ 持久化的 `hc-round-note-sid`（刷新后 ③ 还没被赋值，但它还在）
          //   都没有 → 空串。此时**不允许保存**（见 noSession）：宁可让用户先发一条消息，
          //   也不要把档位静默写进"后端以为的活跃会话"。
          const readActiveSid = React.useCallback(() => {
            if (hostSidFromSessions !== '') return hostSidFromSessions
            if (typeof props?.sessionId === 'string' && props.sessionId !== '') return props.sessionId
            if (typeof ROUND_NOTE_SESSION_ID === 'string' && ROUND_NOTE_SESSION_ID !== '') {
              return ROUND_NOTE_SESSION_ID
            }
            try {
              const v = window.localStorage.getItem('hc-round-note-sid')
              if (typeof v === 'string' && v !== '') return v
            } catch { /* 忽略 */ }
            return ''
          }, [hostSidFromSessions, props?.sessionId])

          // 面板打开期间用户可能切对话：dock 面板每次换代都会广播 `hc-active-session`，
          // 这里跟着更新，别让设置页停在上一个对话上（那正是"设置看着是全局的"的由来）。
          const [activeSid, setActiveSid] = React.useState(readActiveSid)
          React.useEffect(() => {
            const sync = () => {
              const now = readActiveSid()
              setActiveSid((prev) => (prev === now ? prev : now))
            }
            sync()
            try { window.addEventListener('hc-active-session', sync) } catch { /* 忽略 */ }
            return () => {
              try { window.removeEventListener('hc-active-session', sync) } catch { /* 忽略 */ }
            }
          }, [readActiveSid])

          const sidRef = React.useRef(activeSid)
          sidRef.current = activeSid

          // ── 项目定义：读 / 存 / 取消（2026-12-06 修"串对话"）────────────────
          // ⚠️ 病根：这两条请求原来**都不带会话** —— `call('/projectdef')` 与 body 只有 `{ text }`。
          // 后端在缺 session 时退回 `store.lastActive`（"最后活跃的那个对话"），
          // 而用户眼前这个未必是它（切走再切回、另开一个对话都会让它错），
          // 于是**读的是别人的定义、存的也写进别人那儿**。
          // 对照：同文件的 `load()` 调 `/state` 一直是带 `?session=` 的 —— 两条路由分叉才是病根。
          // 现在统一口径：身份一律 `readActiveSid()` 现取，拿不到就不发请求。
          const pdQuery = () => {
            const sid = readActiveSid() || sidRef.current
            return typeof sid === 'string' && sid !== '' ? `?session=${encodeURIComponent(sid)}` : ''
          }

          // 保存成功后**必须**把草稿同步回 pdText，否则下次点「取消」会把刚存的内容撤掉。
          const loadPd = React.useCallback(() => {
            // 身份拿不到（还没探到当前对话）时**不发请求**：
            // 空 query 会被后端当成"我不知道"，转而用 lastActive —— 那正是串对话的入口。
            const q = pdQuery()
            if (q === '') {
              setPdText('')
              setPdDraft('')
              setPdDirty(false)
              setPdMeta('还没识别到当前对话：发一条消息后这里才会显示这个对话的定义')
              return
            }
            call('/projectdef' + q).then((v) => {
              if (v === undefined || v.ok !== true) return
              const text = typeof v.text === 'string' ? v.text : ''
              setPdText(text)
              setPdDraft(text)
              setPdDirty(false)
              const at = typeof v.at === 'string' ? v.at : ''
              if (at !== '') setPdMeta('最后更新 ' + at.slice(0, 16).replace('T', ' '))
              else setPdMeta(text === '' ? '模型还没写过这个对话的定义' : '')
            })
          }, [readActiveSid])

          const savePd = React.useCallback(() => {
            if (pdBusy) return
            // 身份现取：**不许**用渲染时那一份（面板开着期间用户可能已经切了对话）。
            const q = pdQuery()
            if (q === '') {
              setPdMeta('还没识别到当前对话，先发一条消息再保存')
              return
            }
            setPdBusy(true)
            call('/projectdef' + q, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              // body 里也点名（双保险：URL 优先，但少了这一段就退回 lastActive）。
              body: JSON.stringify({ text: pdDraft, session: (readActiveSid() || sidRef.current || '') }),
            }).then((v) => {
              setPdBusy(false)
              if (v === undefined || v.ok !== true) {
                setPdMeta('保存失败：' + String(v?.error ?? '路由没有响应（看 boot.log 里 project-def 那行）'))
                return
              }
              const text = typeof v.text === 'string' ? v.text : pdDraft
              setPdText(text)
              setPdDraft(text)
              setPdDirty(false)
              setPdMeta(text === '' ? '已清空（模型下轮会重新写）' : '已保存')
            }).catch(() => {
              setPdBusy(false)
              setPdMeta('保存失败：请求异常（看 boot.log）')
            })
          }, [pdDraft, pdBusy, readActiveSid])

          const cancelPd = React.useCallback(() => {
            setPdDraft(pdText)
            setPdDirty(false)
            setPdMeta('')
          }, [pdText])

          const saveMail = () => {
            if (mail.busy) return
            setMail((m) => ({ ...m, busy: true, status: '保存中…' }))
            call('/notify', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ email: mail.draft, smtpCode: mail.codeDraft, route: mail.route }),
            }).then((v) => {
              if (v !== undefined && v.ok === true) {
                const saved = typeof v.email === 'string' ? v.email : ''
                const direct = v.directConfigured === true
                const route = v.route === 'formsubmit' ? 'formsubmit' : 'smtp'
                const note = saved === ''
                  ? '已关闭邮件提醒'
                  : route === 'formsubmit'
                    ? '已保存：FormSubmit 手动兜底转发 → ' + saved + '（可能延迟；每次只提交一次、不自动重发）'
                    : direct
                      ? '已保存：QQ邮箱授权码直发已启用 → ' + saved
                      : '已保存：已选 QQ 邮箱 SMTP 直发，但还缺授权码，当前不会发送（不会回退转发）'
                setMail({ saved, draft: saved, codeDraft: '', hasCode: direct, route, savedRoute: route, busy: false, status: note })
                return
              }
              setMail((m) => ({ ...m, busy: false, hasCode: typeof v?.email === 'string' && v.email !== '' ? m.hasCode : false, status: '保存失败：' + String(v?.error ?? '路由没有响应（看 boot.log 里 notify-email 那行）') }))
            }).catch(() => {
              setMail((m) => ({ ...m, busy: false, status: '保存失败：请求异常（看 boot.log）' }))
            })
          }

          const load = React.useCallback(() => {
            // 带上会话：不带就由后端猜 lastActive，而它可能是别的对话/压缩临时会话。
            // **每次现读**（不只用渲染时那一份）：事件没到、面板没重挂时也能自愈。
            const sid = readActiveSid() || sidRef.current
            sidRef.current = sid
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
            call('/notify').then((v) => {
              if (v === undefined || v.ok !== true) return
              const saved = typeof v.email === 'string' ? v.email : ''
              const route = v.route === 'formsubmit' ? 'formsubmit' : 'smtp'
              setMail((m) => ({ ...m, saved, draft: saved, hasCode: v.directConfigured === true, route, savedRoute: route }))
            })
          }, [activeSid, readActiveSid])

          React.useEffect(() => {
            loadWorker()
            loadPd()
            load()
            call('/models').then((v) => {
              if (v !== undefined && Array.isArray(v.models)) setModels(v.models)
            })
          }, [load])

          // 切了对话就得**重读项目定义**（2026-12-06）：原来 `loadPd()` 只在挂载时跑一次，
          // 面板开着切对话还停在上一个对话的内容上 —— 这正是用户说的"显示的经常不一样"。
          // 依赖 `activeSid`：它跟着 `hc-active-session` 事件更新，切对话即触发。
          React.useEffect(() => {
            loadPd()
          }, [activeSid, loadPd])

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
              // 2026-11-27：这里以前是 `state?.sessionId`（回包里的），
              // 那可能就是上一个对话 —— 统一换成 sidRef（＝宿主给的当前对话）。
              // 现读一次再发：万一事件没到、面板没重挂，也不会把档位写进上一个对话。
              body: JSON.stringify({ ...patch, session: readActiveSid() || sidRef.current || '' }),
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
              body: JSON.stringify({ session: readActiveSid() || sidRef.current || '' }),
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

          const WKROW = { display: 'flex', alignItems: 'center', gap: '9px', padding: '9px 0', fontSize: '14px', lineHeight: '1.5', cursor: 'pointer' }
          const WKLABEL = { marginTop: '14px', marginBottom: '6px', fontSize: '12.5px', opacity: 0.55, letterSpacing: '0.04em' }
          const WKGROUP = { padding: '8px 10px 4px', fontSize: '12.5px', opacity: 0.6 }
          const WKITEM = { display: 'flex', alignItems: 'baseline', gap: '8px', padding: '5px 10px', cursor: 'pointer', borderRadius: '7px' }
          const WKITEMNAME = { fontSize: '14px' }
          const WKITEMID = { fontSize: '12px', opacity: 0.5 }
          const WKLIST = { maxHeight: '240px', overflowY: 'auto', border: `1px solid ${LINE}`, borderRadius: '10px', padding: '4px 0', background: 'rgba(0,0,0,0.12)' }
          const WKEMPTY = { padding: '14px 12px', fontSize: '13px', opacity: 0.6 }
          const WKWARN = { marginTop: '8px', fontSize: '12.5px', opacity: 0.7, color: '#e0a' }
          const WKINPUT = { padding: '8px 10px', borderRadius: '8px', border: `1px solid ${LINE}`, background: 'transparent', color: TEXT, fontFamily: 'inherit', fontSize: '14px', width: '100%' }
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
          //
          // ⚠️ 身份判定只认 `activeSid`（宿主/轮记面板给的），**不认回包**（2026-11-27）：
          // 早先这里是 `state?.sessionId`，那是后端按 `lastActive` 兜底猜的 id ——
          // 面板会把"某个对话"显示得像"当前对话"，而且按钮是可点的，一改就写进那个兜底会话。
          // 现在身份为空就禁用按钮并说明原因，宁可多一步也不写错对象。
          const sidNow = activeSid
          const noSession = typeof sidNow !== 'string' || sidNow === ''
          const shortId = noSession ? '（没识别到当前对话）' : `${sidNow.slice(0, 18)}…`
          const modeLabel = { standard: '标准', minimal: '极简', off: '关闭' }
          const enforceLabel = { full: '强制', basic: '部分强制', off: '关闭' }
          const levelLabel = { off: '关', notice: '提示', block: '拦' }
          const flags = state?.flags ?? {}
          const rawItems = state?.items
          const items = Array.isArray(rawItems) ? rawItems : []
          const mailDirty = mail.draft.trim() !== mail.saved || mail.codeDraft.trim() !== '' || mail.route !== mail.savedRoute

          return React.createElement('div', null, [
            React.createElement('div', { key: 't', style: S.title }, '对话设置'),
            React.createElement('div', { key: 's', style: S.sub }, '只作用于当前这个对话。设好之后可以一键抄成新对话的默认值。'),

            // ⓪ 完成邮件提醒（全局，不分会话）
            React.createElement('div', { key: 'mail', style: S.card }, [
              React.createElement('div', { key: 'h', style: S.cardTitle }, '完成邮件提醒（全局）'),
              React.createElement('div', { key: 'd', style: { ...S.desc, marginBottom: '10px' } },
                '主对话自然结束（会响起结束提示音的那一次；登记了重启的收尾不通知）时，给这个邮箱发一封'
                + '「名为…的对话已经完成」。这是所有对话共用的全局设置；留空＝关闭。'
                + '主路是 QQ 邮箱 SMTP 授权码直发：用自己的邮箱经腾讯邮件服务器发出，普通邮件不另收费；需在下方填授权码（不是登录密码）。'
                + '没填授权码时不会发送，也不会偷偷走转发。FormSubmit 只保留为手动选择的兜底：它可能延迟一到几分钟，'
                + '且每次只提交一次、超时也不重发，不要把它当稳定的即时通道。'),
              React.createElement('div', { key: 'rt', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' } }, [
                React.createElement('span', { key: 'l', style: { fontSize: '13px', color: TEXT } }, '投递方式：'),
                React.createElement('button', {
                  key: 'smtp', type: 'button', disabled: mail.busy,
                  onClick: () => setMail((m) => ({ ...m, route: 'smtp', status: '' })),
                  style: { padding: '6px 12px', borderRadius: '8px', border: `1px solid ${mail.route === 'smtp' ? SEL_LINE : LINE}`, background: mail.route === 'smtp' ? SEL : FILL, color: TEXT, cursor: 'pointer', fontSize: '13px', fontFamily: 'inherit' },
                }, mail.route === 'smtp' ? '✓ QQ邮箱SMTP直发（推荐）' : 'QQ邮箱SMTP直发（推荐）'),
                React.createElement('button', {
                  key: 'relay', type: 'button', disabled: mail.busy,
                  onClick: () => setMail((m) => ({ ...m, route: 'formsubmit', status: '' })),
                  style: { padding: '6px 12px', borderRadius: '8px', border: `1px solid ${mail.route === 'formsubmit' ? SEL_LINE : LINE}`, background: mail.route === 'formsubmit' ? SEL : FILL, color: TEXT, cursor: 'pointer', fontSize: '13px', fontFamily: 'inherit' },
                }, mail.route === 'formsubmit' ? '✓ FormSubmit转发（手动兜底）' : 'FormSubmit转发（手动兜底）'),
              ]),
              React.createElement('div', { key: 'r', style: { display: 'flex', alignItems: 'center', gap: '8px' } }, [
                React.createElement('input', {
                  key: 'i',
                  type: 'email',
                  value: mail.draft,
                  placeholder: 'name@example.com（留空＝关闭）',
                  disabled: mail.busy,
                  spellCheck: false,
                  onChange: (ev) => setMail((m) => ({ ...m, draft: ev.target.value, status: '' })),
                  onKeyDown: (ev) => { if (ev.key === 'Enter') saveMail() },
                  style: { ...WKINPUT, flex: '1', minWidth: '0' },
                }),
                React.createElement('button', {
                  key: 'b',
                  type: 'button',
                  disabled: mail.busy || !mailDirty,
                  onClick: saveMail,
                  style: {
                    padding: '7px 16px',
                    borderRadius: '8px',
                    border: `1px solid ${mail.busy || !mailDirty ? LINE : SEL_LINE}`,
                    background: mail.busy || !mailDirty ? FILL : SEL,
                    color: mail.busy || !mailDirty ? DIM : TEXT,
                    cursor: mail.busy || !mailDirty ? 'default' : 'pointer',
                    fontSize: '13px',
                    fontFamily: 'inherit',
                  },
                }, mail.busy ? '保存中…' : '保存'),
              ]),
              React.createElement('div', { key: 'r2', style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px' } }, [
                React.createElement('input', {
                  key: 'c',
                  type: 'password',
                  value: mail.codeDraft,
                  placeholder: mail.hasCode ? 'QQ邮箱授权码已保存（留空保持不变）' : '必填：QQ邮箱 SMTP 授权码（直发用，不是登录密码；没填不会发信）',
                  disabled: mail.busy,
                  spellCheck: false,
                  autoComplete: 'new-password',
                  onChange: (ev) => setMail((m) => ({ ...m, codeDraft: ev.target.value, status: '' })),
                  onKeyDown: (ev) => { if (ev.key === 'Enter') saveMail() },
                  style: { ...WKINPUT, flex: '1', minWidth: '0' },
                }),
              ]),
              React.createElement('div', { key: 'st', style: { fontSize: '12.5px', color: DIM, marginTop: '8px' } },
                mail.status !== '' ? mail.status
                  : (mail.saved === ''
                    ? '当前：未设置（不会发邮件）'
                    : '当前：' + mail.saved + '（全局） · ' + (mail.savedRoute === 'formsubmit'
                      ? '手动兜底：FormSubmit 转发（可能慢，单次提交不重发）'
                      : mail.hasCode
                        ? 'QQ邮箱SMTP直发已启用'
                        : '已选 SMTP 直发但缺授权码，当前不会发送（不会偷偷回退转发）'))) ,
            ]),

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

            // —— 新子代理系统：两档（能干活 / 纯苦力）各自独立开关与模型 ——
            React.createElement('div', { key: 'wk', style: { marginTop: '22px', paddingTop: '18px', borderTop: `1px solid ${LINE}` } }, [
              React.createElement('div', { key: 't', style: { fontSize: '16px', fontWeight: '600', color: TEXT } }, '子代理（新系统）'),
              React.createElement('div', { key: 'd', style: S.desc }, '两档独立开关、独立选模型：能干活＝可交有点难度的任务；纯苦力＝说什么做什么，只接简单、固定的任务。原 DSH 自带子代理工具已停用。'),
              React.createElement('label', { key: 'gd', style: WKROW }, [
                React.createElement('input', { key: 'i', type: 'checkbox', checked: wk.guide, onChange: (ev) => saveWorker({ guide: ev.target.checked }) }),
                React.createElement('span', { key: 's' }, '在系统提示里写清两档派活口径（只提醒已开启的档位）'),
              ]),
              React.createElement('label', { key: 'po', style: WKROW }, [
                React.createElement('input', { key: 'i', type: 'checkbox', checked: wk.promptOpt, onChange: (ev) => saveWorker({ promptOpt: ev.target.checked }) }),
                React.createElement('span', { key: 's' }, '压缩摘要时多要一节「用户原话」（关掉＝用 DSH 原生摘要指令）'),
              ]),
              ...renderTierPicker('capable', '能干活（capable）',
                '可以把有点难度的任务交给它：目标清楚，但需要它自己读资料、分析、做有限判断并推进。'),
              ...renderTierPicker('grunt', '纯苦力（grunt）',
                '说什么做什么：只能交简单、固定的任务；步骤和参数必须写全，需要判断取舍的别派。'),
              wc.failures.length === 0 ? null : React.createElement('div', { key: 'fa', style: WKWARN },
                '读取失败：' + wc.failures.map((f) => (f.name ?? f.id ?? '?') + '（' + (f.message ?? '未知') + '）').join('；')),
              React.createElement('div', { key: 'cp', style: { ...WKROW, gap: '10px' } }, [
                React.createElement('span', { key: 's' }, '汇报字数上限'),
                React.createElement('input', {
                  key: 'i',
                  type: 'number',
                  min: 200,
                  max: 8000,
                  step: 100,
                  defaultValue: wk.cap,
                  style: { ...WKINPUT, width: '110px' },
                  onBlur: (ev) => {
                    const n = Number(ev.target.value)
                    if (Number.isFinite(n) && n !== wk.cap) saveWorker({ reportCap: n })
                  },
                }),
              ]),
              React.createElement('div', { key: 'fx', style: S.foot },
                `共 ${wc.groups.reduce((n, g) => n + (g.models?.length ?? 0), 0)} 个可选模型`
                + ` · 能干活：${wk.tiers.capable.enabled ? (wk.tiers.capable.model === '' ? '继承父会话' : wk.tiers.capable.llmProvider + '/' + wk.tiers.capable.model) : '关闭'}`
                + ` · 纯苦力：${wk.tiers.grunt.enabled ? (wk.tiers.grunt.model === '' ? '继承父会话' : wk.tiers.grunt.llmProvider + '/' + wk.tiers.grunt.model) : '关闭'}`
                + (wkBusy ? ' · 保存中…' : '')),
            ]),
            React.createElement('div', { key: 'pd', style: S.card }, [
              React.createElement('div', { key: 'h', style: S.cardTitle }, '本对话定义'),
              React.createElement('div', { key: 'd', style: { ...S.desc, marginBottom: '10px' } },
                '模型对这个项目的总结：是干什么的、大致怎么做的、有哪些功能。每轮都会随提示带上，'
                + '用来防止它把项目记串。可以直接改，改完必须点「保存」；点取消或直接关掉都不会写入。'),
              React.createElement('textarea', {
                key: 'ta',
                value: pdDraft,
                rows: 9,
                spellCheck: false,
                placeholder: '（还没写）模型会在前几轮自己写；也可以直接在这里手写。',
                onChange: (ev) => { setPdDraft(ev.target.value); setPdDirty(true) },
                style: {
                  width: '100%',
                  boxSizing: 'border-box',
                  display: 'block',
                  fontFamily: 'inherit',
                  fontSize: '13px',
                  lineHeight: '1.65',
                  color: TEXT,
                  background: 'transparent',
                  border: `1px solid ${LINE}`,
                  borderRadius: '8px',
                  padding: '10px 12px',
                  resize: 'vertical',
                },
              }),
              React.createElement('div', { key: 'b', style: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '10px' } }, [
                React.createElement('button', {
                  key: 'save',
                  type: 'button',
                  disabled: pdBusy || !pdDirty,
                  onClick: savePd,
                  style: {
                    padding: '6px 16px',
                    borderRadius: '7px',
                    border: `1px solid ${pdDirty ? SEL_LINE : LINE}`,
                    background: pdDirty ? SEL : FILL,
                    color: pdDirty ? TEXT : DIM,
                    cursor: pdBusy || !pdDirty ? 'default' : 'pointer',
                    fontSize: '13px',
                  },
                }, pdBusy ? '保存中…' : '保存'),
                React.createElement('button', {
                  key: 'cancel',
                  type: 'button',
                  disabled: pdBusy || !pdDirty,
                  onClick: cancelPd,
                  style: {
                    padding: '6px 14px',
                    borderRadius: '7px',
                    border: `1px solid ${LINE}`,
                    background: 'transparent',
                    color: pdDirty ? TEXT : DIM,
                    cursor: pdBusy || !pdDirty ? 'default' : 'pointer',
                    fontSize: '13px',
                  },
                }, '取消'),
                React.createElement('span', { key: 'st', style: { fontSize: '12.5px', color: DIM, marginLeft: 'auto' } },
                  pdDirty ? '有未保存的修改' : pdMeta),
              ]),
            ]),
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

        /**
         * 「开启新内容」分界按钮（2026-12-28 用户定）。
         *
         * 点一下 ＝ 把「此刻之前」标成旧内容：下一请求起，锚之前（hostTurn ≤ 锚）的轮
         * 在代理层按最老档整轮折叠（只留轮记），锚之后照旧。2026-12-30 起按钮**每点一次都是重新以此刻为锚**
         * 并立刻恢复平常样子（不再停在「已切段」）；要取消锚用旁边那个小的「撤销」。
         * 状态在服务端 phase-anchor.json（按会话）；本组件只负责显示 / 提交（同 QuickRefChip 的旧办法）。
         */
        const PhaseAnchorBadge = function PhaseAnchorBadge(props) {
          const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
          // 2026-12-29：当前会话也认宿主的 useSessions（和 ContextBadge 同口径）。
          // dock 槽位常常不给 props.sessionId，只靠 ROUND_NOTE_SESSION_ID 可能还是空 ⇒
          // 以前会拿服务端 lastActive 猜（可能猜错会话），现在优先宿主现算的当前会话。
          const sessionsHook = typeof props?.useSessions === 'function' ? props.useSessions : NO_SESSIONS_HOOK
          const curSid = sessionsHook((state) => {
            const byId = state?.byId
            if (byId === null || typeof byId !== 'object') return undefined
            let best
            for (const s of Object.values(byId)) {
              if (!(((s?.retainedBy?.mainView) ?? 0) > 0)) continue
              if (typeof s?.id !== 'string' || s.id === '') continue
              if (best === undefined || betterSession(s, best)) best = s
            }
            return best === undefined ? undefined : best.id
          })
          const hostSid = typeof curSid === 'string' ? curSid : ''
          const [anchor, setAnchor] = React.useState(undefined)
          const [busy, setBusy] = React.useState(false)
          // 2026-12-29：点击反馈（用户：点了「毫无反馈，不知道有没有生效」）——
          // 成功/失败都直接在按钮旁显示一行字（以前失败只 console.warn，界面一动不动）。
          const [msg, setMsg] = React.useState('')
          const [msgErr, setMsgErr] = React.useState(false)
          const alive = React.useRef(true)
          const msgTimer = React.useRef(undefined)

          const sidNow = () => (hostSid !== ''
            ? hostSid
            : (sessionId !== ''
              ? sessionId
              : (typeof ROUND_NOTE_SESSION_ID === 'string' ? ROUND_NOTE_SESSION_ID : '')))

          const say = (text, isErr) => {
            setMsg(text)
            setMsgErr(isErr === true)
            try { if (msgTimer.current !== undefined) clearTimeout(msgTimer.current) } catch { /* 忽略 */ }
            try {
              msgTimer.current = setTimeout(() => { if (alive.current) setMsg('') }, isErr === true ? 8000 : 6000)
            } catch { /* 忽略 */ }
          }

          const load = React.useCallback(() => {
            if (!hasFetch) return
            const sid = sidNow()
            const q = sid === '' ? '' : '?session=' + encodeURIComponent(sid)
            fetch(`${SETTINGS_ROUTE}/phase-anchor${q}`, { cache: 'no-store' })
              .then((r) => r.json())
              .then((v) => { if (v?.ok === true) setAnchor(v.anchor ?? null) })
              .catch(() => {})
          }, [hostSid, sessionId])

          React.useEffect(() => {
            alive.current = true
            load()
            return () => { alive.current = false }
          }, [load])

          const postAnchor = (action) => fetch(`${SETTINGS_ROUTE}/phase-anchor`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: sidNow(), action }),
          }).then(async (r) => {
            let v
            try { v = await r.json() } catch { v = undefined }
            return { v, status: r.status }
          })

          // 2026-12-30 用户定：按钮每点一次都是「以此刻为新边界」，成功后就回到平常样子——
          // 方便再按一次把锚推到更新的轮，不再是"已切段/未切段"的翻转开关。
          // 锚本身仍在服务端留着：折叠只改发给上游的请求、不写回会话库，每个请求都要靠它把旧轮折掉；
          // 清掉锚的话下一轮旧内容会整批长回来（还会炸前缀缓存）。
          const flip = () => {
            if (busy || !hasFetch) return
            setBusy(true)
            postAnchor('set').then(({ v, status }) => {
              if (!alive.current) return
              if (v?.ok === true) {
                setAnchor(v.anchor ?? null)
                const ht = v.anchor?.hostTurn ?? '?'
                if (v.changed === false) say(`已是最新：锚已在宿主轮 ${ht}（还没有更新的轮次）`, false)
                else say(`已开启：锚在宿主轮 ${ht}，下一请求起该轮及更早按旧内容折叠`, false)
              } else {
                say(`未生效：${v?.error ?? ('HTTP ' + status)}`, true)
              }
            }).catch(() => { if (alive.current) say('未生效：网络错误', true) })
              .then(() => { if (alive.current) setBusy(false) })
          }

          const undoPhase = () => {
            if (busy || !hasFetch) return
            setBusy(true)
            postAnchor('clear').then(({ v, status }) => {
              if (!alive.current) return
              if (v?.ok === true) { setAnchor(null); say('已撤销：恢复按轮龄折叠', false) }
              else say(`撤销失败：${v?.error ?? ('HTTP ' + status)}`, true)
            }).catch(() => { if (alive.current) say('撤销失败：网络错误', true) })
              .then(() => { if (alive.current) setBusy(false) })
          }

          const on = anchor !== null && anchor !== undefined
          const title = on
            ? `已开启新内容（锚在宿主轮 ${anchor?.hostTurn ?? '?'}）：按钮每点一次都把锚推到当前轮；旁边的「撤销」取消分界。`
            : '开启新内容：把此前的轮标成旧内容（下一请求起按最老档整轮折叠，只留轮记）。点一下立即生效。'
          return React.createElement('div', {
            style: {
              position: 'relative', padding: '0 4px',
              flex: '0 0 auto', flexShrink: 0, minWidth: '52px',
              whiteSpace: 'nowrap', wordBreak: 'keep-all',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            },
          }, React.createElement('button', {
            type: 'button',
            onClick: flip,
            title,
            disabled: busy,
            'data-state': 'off',
            style: {
              fontSize: '12px', lineHeight: '20px', color: 'inherit',
              opacity: '0.72',
              background: 'rgba(128,128,128,0.10)',
              border: '1px solid rgba(128,128,128,0.35)',
              borderRadius: '10px', padding: '0 8px',
              cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit',
              whiteSpace: 'nowrap', wordBreak: 'keep-all',
              display: 'inline-block', flexShrink: 0,
            },
          }, busy ? '处理中…' : '开启新内容'),
          on ? React.createElement('button', {
            type: 'button',
            onClick: undoPhase,
            disabled: busy,
            title: `撤销分界（现在锚在宿主轮 ${anchor?.hostTurn ?? '?'}）`,
            'data-action': 'undo',
            style: {
              fontSize: '11px', lineHeight: '20px', color: 'inherit',
              opacity: '0.6', background: 'transparent', border: 'none',
              padding: '0 4px', cursor: busy ? 'progress' : 'pointer', fontFamily: 'inherit',
              whiteSpace: 'nowrap', wordBreak: 'keep-all',
            },
          }, '撤销') : null,
          msg === '' ? null : React.createElement('span', {
            role: 'status',
            'aria-live': 'polite',
            style: {
              fontSize: '11px', lineHeight: '18px', marginLeft: '4px',
              color: msgErr ? '#ff6b6b' : 'rgb(240,180,80)',
              whiteSpace: 'nowrap',
            },
          }, msg))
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

        const contributePhase = function () {
          return slots.inject('conversation.composer.dock', () => slots.register({
            name: 'conversation.composer.dock',
            id: 'hard-constraints-phase-anchor',
            order: 57,
          }, PhaseAnchorBadge))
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
                const hit = v.notes.find((n) => (
                  (turn > 0 && n.turn === turn)
                  || (messageId !== '' && n.finalId === messageId)
                ))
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
        runContribute(contributePhase, 'phase anchor badge')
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

return module.exports; } });
