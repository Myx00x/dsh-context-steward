/**
 * 工具按需披露（progressive tool disclosure）
 *
 * 宿主的工具清单是「一次性全量喂给模型」的：插件装得越多，每次请求的 tool schema
 * 就越大，且模型在几十个工具里挑一个的准确率会掉。做法参考 MiniMax Code 那篇论文：
 * **默认只暴露核心工具，其余按需求取回**。
 *
 * 这里不注入、不改宿主源码，用宿主自带的官方通道：
 *   `agent.ctx.tools.restrict({ allow })`   —— 只保留 allow 里的继承工具
 *   `agent.ctx.tools.names()`               —— 拿到该作用域可继承的工具名
 * 见 `@deepseek-ai/dsh-tools/lib/index.js:571`（restrict 实现）与 `:615`（names）。
 *
 * 四条宿主语义决定了本模块的形状（都是实测读出来的，改动前先回来读一遍）：
 *  1. `restrict` 必须作用在 **scoped ctx（agent.ctx）**，全局 ctx 会直接抛
 *     （`:573`：全局掩码会把每个 agent 一起遮住）。
 *  2. **多次 restrict 是求交集，不是覆盖**（`:561`）。所以「放开新一批工具」必须
 *     先 dispose 旧的 restriction，再设新的，否则越放越窄。
 *  3. `allow` 里的名字**必须是此刻已存在的继承工具名**，写一个不存在的就抛
 *     （`:583-584`）。⇒ 不能靠 allow 预登记未来工具名。
 *  4. `allow` 白名单**无差别对待所有名字**，`run_code` 也会被它拦掉
     （`admits` 见 `:395-397`），而 `run_code` 又不许写进 allow（`:581` 抛）。
 *     ⇒ **披露与 PTC「强制程序通道」互斥**：开着 PTC 就不能用白名单模式。
 *
 * 第 3、4 条合起来推出本模块的关键取舍：
 *  **用 `allow: 核心工具` 作为白名单**。好处是「别的插件之后注册的工具」天然被拦在
 *  白名单外 —— 不用知道对方是谁、不用维护名单，这就是「自动兼容其他插件」。
 *  代价是 run_code 会被遮住，所以调用方必须保证 PTC 不是「开」档（见档位互锁）。
 *
 * ⚠️ 最要紧的一条纪律：**fail-open**。披露是个优化，不是安全边界。
 * 任何一步出错（拿不到名字、load_tools 自己不在可继承集合里、allow 被过滤成空集），
 * 都必须「不施加限制」，让模型看见全部工具 —— 绝不出现「工具全被藏起来、
 * 模型连 load_tools 都没有」的死锁。
 */

/** 无论配置怎么写都必须常驻的工具：没有它，模型就再也取不回别的工具了。 */
export const MUST_KEEP = ['load_tools'];

/**
 * 2026-12-27：新子代理系统接管后，宿主原生子代理/团队工具一律不可见。
 * 这里不仅不进 core，还从可披露池里剔除，免得 load_tools 取回一个被 deny 的名字。
 */
export const ALWAYS_HIDDEN = Object.freeze([
  'subagent', 'subagent_fork', 'list_subagent_models', 'workflow',
  'send_message', 'list_agents',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  // 2026-12-29 用户定：文件内容搜索已融进 quick_ref_read（scope="files"），
  // 原生 grep 从工具清单里拿掉（连 load_tools 也取不回；要搜文件用我们的工具）。
  'grep',
]);

/**
 * 内置常驻集合：宿主自带的读写/执行/检索工具 + **闸门自己强制要求的工具**。
 * 这些是「干活最少必要集」——藏了它们模型连读文件都要先 load，纯属折腾。
 * 名字取不到时会自动被过滤掉（宿主版本不同，工具名可能变），不需要维护精确。
 *
 * ⚠️ 铁律：**凡是被闸门/铁律强制调用的工具都必须常驻**。
 * 一旦把 `quick_ref_read`、`round_note_write`、`delivery_declare` 这类藏起来，
 * 就出现「闸门要求你调，但工具不在清单里」的死锁——比不启用披露还糟。
 * 新增闸门工具时，这里必须同步加（`test/tool-disclosure.mjs` 有断言盯着）。
 */
export const CORE_FALLBACK = [
  // 2026-12-29：原生 `grep` 已从常驻里移除（文件搜索改走 quick_ref_read 的 scope="files"，
  // grep 本身进了 ALWAYS_HIDDEN）。glob 是文件名模式匹配（结构性、非语义），仍留常驻。
  'read', 'write', 'edit', 'apply_patch', 'glob',
  // 2026-12-29：读图（截图/预览）是常用能力。真机事故：模型反复想「用 read_image 看截图」，
  // 但它被披露藏起、又没有调 load_tools ⇒ 只输出一段思考就 stop，轮内连环空转（gate 拦了也没用）。
  // 长尾的第三方工具才该藏；宿主自带的读图不是长尾。
  'read_image',
  'pwsh', 'bash', 'shell', 'todo_write',
  'web_search', 'web_fetch',
  'ask_user_question', 'present',
  // 2026-12-29 用户口径：闸门工具是否要用**由设置页的开关决定** ——
  //   开着（!= off）→ 肯定要用到 ⇒ 直接常驻（留在上下文里，不动工具表就不破缓存）；
  //   关了 → 这轮根本不会用它 ⇒ 不进常驻清单（hide 掉，和 syncGateToolVisibility 的 deny 一致）。
  // 这批名字在 gateCoreNames() 里按 flags 算：quick_ref_read / round_note_* /
  // delivery_declare / recycle_bin_delete / restart_dsh。
  'memory', 'dsh_hard_constraints',
  // 宿主提示段里**写明用法**的工具（goal/jobs/schedule/skill）。
  // 为什么必须常驻：披露藏起它们之后，提示词仍在教模型怎么用这些工具，
  // 于是出现「看得见说明书、清单里没有工具」——模型会反复找不到而白白多想一轮。
  // 披露该省的是长尾（第三方插件、MCP、一次性工具），不是这些每轮都可能用到的。
  // 2026-12-29：早先写的 `schedule` 是死名字（宿主真名是下面四个 schedule_*），已换成真名；
  // 顺手补 get_goal（goal 三件套 create_goal/update_goal/get_goal 缺一不可）。
  'create_goal', 'update_goal', 'get_goal',
  'job_output', 'job_kill', 'job_list',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'skill',
  // 2026-12-27 新子代理系统：派活与汇报工具必须常驻（宿主原生 subagent/workflow
  // 已被 apply 的 syncGateToolVisibility 永久 deny，不再进白名单）。
  'dsh_subagent_run', 'dsh_report_result', 'dsh_report_list',
];

/**
 * 2026-12-29 用户口径：闸门工具跟着**设置页的开关**走。
 *   · 开关开着（quickRef/roundNote/delivery/delete != off，restartTool === on）
 *     ⇒ 这轮肯定要用到 ⇒ 直接常驻（留在上下文里；工具表不动就不破前缀缓存）。
 *   · 关着 ⇒ 不需要它 ⇒ 不进常驻清单（落进可披露池 / 被 deny）。
 * 纯函数，方便测试与调用方按 flags 传（flags 就是 session-modes 的 eff.flags）。
 * @param {Record<string, string>|undefined|null} flags
 * @returns {string[]}
 */
export function gateCoreNames(flags) {
  const f = flags ?? {};
  const on = (id) => f[id] !== undefined && f[id] !== 'off';
  const out = [];
  if (on('quickRef')) out.push('quick_ref_read');
  if (on('roundNote')) out.push('round_note_write', 'round_note_read');
  if (on('delivery')) out.push('delivery_declare');
  if (on('delete')) out.push('recycle_bin_delete');
  if (f.restartTool === 'on') out.push('restart_dsh');
  return out;
}

/**
 * 挑选常驻集合。
 * @param {Iterable<string>} allNames 该作用域可继承的全部工具名
 * @param {string[]} [configured] 配置里显式写的常驻名（可为空）
 * @returns {{ keep: string[], dropped: string[], pool: string[] }}
 *   - keep：真的会出现在 allow 里的名字（已与 allNames 求交）
 *   - dropped：配置里写错/宿主没有的名字（只用于日志，不参与判定）
 */
export function selectCore(allNames, configured) {
  const all = new Set(allNames);
  const wanted = [...CORE_FALLBACK, ...MUST_KEEP, ...(Array.isArray(configured) ? configured : [])]
    .map((n) => (typeof n === 'string' ? n.trim() : ''))
    .filter((n) => n.length > 0);
  const keep = [];
  const dropped = [];
  const seen = new Set();
  for (const name of wanted) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (all.has(name)) keep.push(name);
    else dropped.push(name);
  }
  const pool = [...all].filter((name) => !seen.has(name));
  return { keep, dropped, pool };
}

/**
 * 从工具池里挑出匹配项。
 * @param {Array<{name: string, description?: string}>} pool
 * @param {{ names?: string[], query?: string }} want
 * @returns {string[]} 命中的工具名（去重、按 pool 顺序）
 */
export function matchPool(pool, want) {
  const out = [];
  const add = (name) => { if (!out.includes(name)) out.push(name); };
  const names = Array.isArray(want?.names) ? want.names : [];
  const byName = new Map(pool.map((t) => [t.name.toLowerCase(), t.name]));
  for (const raw of names) {
    if (typeof raw !== 'string') continue;
    const hit = byName.get(raw.trim().toLowerCase());
    if (hit !== undefined) add(hit);
  }
  const query = typeof want?.query === 'string' ? want.query.trim().toLowerCase() : '';
  if (query.length > 0) {
    // 按空白切成词，**每个词都要命中**（名字或描述），这样 "excel 读" 不会把
    // 只命中 "读" 的一堆工具全捞出来。单个词的常见查询照旧能用。
    const words = query.split(/[\s,，、]+/).filter((w) => w.length > 0);
    for (const tool of pool) {
      const hay = `${tool.name} ${tool.description ?? ''}`.toLowerCase();
      if (words.every((w) => hitsWord(hay, w))) add(tool.name);
    }
  }
  return out;
}

/**
 * 单个词是否命中一段文本。
 *
 * 英文按子串；**含中文的词按「单字全命中」**——中文不写空格，
 * `query:"读表格"` 对描述「读取 Excel 表格」做子串匹配是找不到的（中间隔着字）。
 * 拆成单字要求每个字都出现，既能命中，又不会因为一个字就捞出一大片。
 * @param {string} hay 已被小写的「名字 + 描述」
 * @param {string} word 已被小写的查询词
 */
export function hitsWord(hay, word) {
  if (typeof hay !== 'string' || typeof word !== 'string' || word.length === 0) return false;
  if (!/[^\x00-\x7f]/.test(word)) return hay.includes(word);
  const chars = [...word].filter((c) => c.trim().length > 0);
  return chars.length > 0 && chars.every((c) => hay.includes(c));
}

/**
 * 合并出最终 allow 名单。
 * @param {string[]} core 常驻（必须全部保留）
 * @param {Iterable<string>} loaded 本会话已取回的工具名
 * @param {Set<string>} allNames 此刻仍可继承的工具名（用来剔除已被卸载的）
 * @returns {{ allow: string[], stale: string[] }}
 */
export function mergeLoaded(core, loaded, allNames) {
  const all = new Set(allNames);
  const allow = [];
  const stale = [];
  const seen = new Set();
  for (const name of core) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (all.has(name)) allow.push(name);
  }
  for (const name of loaded ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (all.has(name)) allow.push(name);
    else stale.push(name);
  }
  return { allow, stale };
}

/**
 * 把工具目录压成给模型看的一行行清单（**只给名字和首句，不给 schema**——
 * 给 schema 就把省下的 token 又花回去了，而且模型也用不上）。
 * @param {Array<{name: string, description?: string}>} tools
 * @param {number} [max] 最多列几个
 */
export function formatCatalog(tools, max = 60) {
  const lines = [];
  for (const tool of tools.slice(0, max)) {
    const first = (tool.description ?? '').split(/[。\n]/)[0].trim();
    lines.push(first.length > 0 ? `- ${tool.name}：${first}` : `- ${tool.name}`);
  }
  if (tools.length > max) lines.push(`…另有 ${tools.length - max} 个未列出，可用 query 再搜`);
  return lines.join('\n');
}

/**
 * 一条匹配的展示行：`名字：描述首句`（过长截断）；没描述就只有名字。
 * 2026-12-29（学 Anthropic tool_search 的候选清单）：搜索只给候选时要能看出「干嘛用的」。
 */
export function describeMatch(name, pool, max = 80) {
  try {
    const tool = (Array.isArray(pool) ? pool : []).find((t) => t?.name === name);
    const first = String(tool?.description ?? '').split(/[。\n]/)[0].trim();
    if (first === '') return name;
    return `${name}：${first.length > max ? `${first.slice(0, max)}…` : first}`;
  } catch {
    return name;
  }
}

/**
 * 每个会话一份披露状态。
 * 注意：**只按 sessionId 存内存**，进程重启后重建（工具可见性本来就是进程内的）。
 */
export class DisclosureSession {
  /**
   * @param {{
   *   sid: string,
   *   tools: any,                       // agent.ctx.tools
   *   scope?: any,                      // agent（names 的 scope 参数）
   *   core?: string[],                  // 配置的常驻名
   *   log?: (line: string) => void,
   * }} opts
   */
  constructor(opts) {
    this.sid = opts.sid;
    this.tools = opts.tools;
    this.scope = opts.scope;
    this.coreConfigured = opts.core ?? [];
    // 2026-12-29：按设置页开关算出来的常驻名（gateCoreNames）；它变了就重算白名单。
    this.extraCore = Array.isArray(opts.extraCore) ? [...opts.extraCore] : [];
    this.described = new Map();
    this.log = opts.log ?? (() => {});
    this.loaded = new Set();
    this.disposer = undefined;
    this.appliedAllow = undefined;
    this.core = [];
    this.pool = [];
    this.allNames = new Set();
    this.active = false;
    this.reason = '';
  }

  /** 读一次可继承的全部工具名。失败返回 undefined。 */
  readNames() {
    try {
      const api = this.tools;
      if (api === undefined || api === null) return undefined;
      // 官方形态：`names(scope)` 返回 { restrictable: Set<string> }。
      // 但这条只是**最优先**的一条，不能是唯一一条 —— 2026-12-14 的教训：
      // 只认它的时候，只要形态稍有不同（或 names 不收参数）就走到 `names-unavailable`，
      // 而那条分支当年是静默的 ⇒ 披露永远不启用、日志里一个字都没有，真机与"没执行"分不开。
      const pick = (info) => {
        const set = info?.restrictable;
        if (set === undefined || set === null) return undefined;
        if (typeof set[Symbol.iterator] !== 'function') return undefined;
        const arr = [...set];
        return arr.every((name) => typeof name === 'string') ? arr : undefined;
      };
      const tries = [
        () => pick(api.names(this.scope)),
        () => pick(api.names()),
        () => {
          // 有的版本/桩直接把数组给你，没有 restrictable 包装。
          const raw = api.names();
          if (Array.isArray(raw) && raw.every((name) => typeof name === 'string')) return raw;
          return undefined;
        },
        () => {
          // 最后一招：getAll() 的名字（readCatalog 已经在用这条通道，证明它通常可用）。
          const catalog = this.readCatalog();
          if (!Array.isArray(catalog)) return undefined;
          const arr = catalog.map((t) => t?.name).filter((name) => typeof name === 'string');
          return arr.length > 0 ? arr : undefined;
        },
      ];
      for (const attempt of tries) {
        let got;
        try { got = attempt() } catch { continue }
        if (Array.isArray(got)) return got;
      }
      this.log('disclosure 跳过：读不到工具名（names()/getAll() 都没有可用的形态）');
      return undefined;
    } catch (err) {
      this.log(`disclosure names 读取失败：${err?.message ?? err}`);
      return undefined;
    }
  }

  /**
   * 读一次工具目录（名字 + 描述）。
   * 有描述才能让模型按「我要读表格」搜到 `excel_read`；只靠名字等于逼模型背工具名。
   * 拿不到就退回只有名字，不阻断。
   */
  readCatalog() {
    try {
      const api = this.tools;
      if (api === undefined || api === null || typeof api.getAll !== 'function') return undefined;
      let list;
      try { list = api.getAll(this.scope); } catch { list = api.getAll(); }
      if (list === undefined || list === null || typeof list[Symbol.iterator] !== 'function') return undefined;
      const out = [];
      for (const def of list) {
        if (def === undefined || def === null) continue;
        const name = typeof def.name === 'string' ? def.name : undefined;
        if (name === undefined || name.length === 0) continue;
        out.push({ name, description: typeof def.description === 'string' ? def.description : '' });
      }
      return out.length > 0 ? out : undefined;
    } catch (err) {
      this.log(`disclosure 工具目录读取失败（退回只认名字）：${err?.message ?? err}`);
      return undefined;
    }
  }

  /**
   * 建立披露。返回 false 表示「没启用」，调用方不用管。
   * 所有失败路径都 fail-open。
   */
  install() {
    const names = this.readNames();
    if (names === undefined) {
      this.reason = 'names-unavailable';
      return false;
    }
    const visibleNames = names.filter((name) => !ALWAYS_HIDDEN.includes(name));
    this.allNames = new Set(visibleNames);
    const { keep, dropped, pool } = selectCore(visibleNames, [...this.coreConfigured, ...this.extraCore]);
    if (!keep.includes('load_tools')) {
      // 决定性前置条件：取回工具的那个工具自己都不可见 ⇒ 一旦施加白名单，
      // 模型永远无法再取回任何工具。此时必须放弃披露。
      this.reason = 'load_tools-not-inheritable';
      this.log(`disclosure 跳过：load_tools 不在可继承集合里（共 ${names.length} 个工具）`);
      return false;
    }
    if (pool.length === 0) {
      this.reason = 'no-pool';
      return false;
    }
    this.core = keep;
    // 有目录就带上描述（模型能按语义搜），没有就只剩名字（至少能精确点名）。
    const catalog = this.readCatalog();
    const known = new Set(names);
    const described = new Map((catalog ?? []).map((t) => [t.name, t.description]));
    this.described = described;
    this.pool = pool.filter((name) => known.has(name)).map((name) => ({ name, description: described.get(name) ?? '' }));
    this.active = true;
    this.reason = 'ok';
    this.log(`disclosure 启用：常驻 ${keep.length} 个（${keep.join(',')}），可披露 ${pool.length} 个${dropped.length > 0 ? `，配置里无效的名字 ${dropped.join(',')}` : ''}`);
    return this.applyRestriction();
  }

  /**
   * 2026-12-29：设置页开关变了 ⇒ 常驻集合跟着改（不重装整个披露，只重算白名单并重设）。
   * 返回 true 表示集合确实变了、已重新施加；false 表示没变（或披露没启用）。
   */
  setExtraCore(names) {
    const next = Array.isArray(names)
      ? [...new Set(names.filter((n) => typeof n === 'string' && n.length > 0))]
      : [];
    const same = next.length === this.extraCore.length && next.every((n) => this.extraCore.includes(n));
    if (same) return false;
    this.extraCore = next;
    if (this.active !== true) return false;
    const { keep, pool } = selectCore([...this.allNames], [...this.coreConfigured, ...next]);
    this.core = keep;
    this.pool = pool
      .filter((name) => this.allNames.has(name))
      .map((name) => ({ name, description: this.described.get(name) ?? '' }));
    this.applyRestriction();
    this.log(`disclosure 常驻随设置改：${keep.length} 个（设置开关带进的：${next.join(',') || '无'}）`);
    return true;
  }

  /**
   * 重新读一次工具名。
   * 插件会被卸载/重载，工具集合是动的。只用 install 时的快照，白名单会慢慢失效
   * （已经没了的名字进 allow ⇒ 宿主抛 "unknown inherited tool" ⇒ 整条限制设不上）。
   * 读失败时**保留旧快照**（fail-open：宁可多放几个，也不能因为一次读失败就把工具全藏了）。
   */
  refreshNames() {
    const fresh = this.readNames();
    if (Array.isArray(fresh)) this.allNames = new Set(fresh.filter((name) => !ALWAYS_HIDDEN.includes(name)));
  }

  /** 施加（或重设）限制：先解除旧的，再设新的（求交语义要求如此）。 */
  applyRestriction() {
    if (!this.active) return false;
    this.refreshNames();
    const { allow } = mergeLoaded(this.core, this.loaded, this.allNames);
    if (allow.length === 0) {
      // 空 allow 等于「全藏」——这是唯一会造成死锁的形状，绝不施加。
      this.reason = 'empty-allow-refused';
      this.log('disclosure 拒绝施加空白名单（会藏掉全部工具）');
      return false;
    }
    // 白名单一字没变就跳过解除+重设。每步都动一次有两个坏处：
    // ① 宿主要重建工具定义，可能破坏提示词缓存（缓存一破，整段历史重付）；
    // ② dispose 与 set 之间有个「限制为空」的窗口，恰好那一刻读清单会看到全部工具。
    const sig = allow.join('\u0001');
    if (this.appliedAllow === sig) return true;
    const prev = this.disposer;
    this.disposer = undefined;
    try {
      if (typeof prev === 'function') prev();
    } catch (err) {
      this.log(`disclosure 解除旧限制失败（继续设新的）：${err?.message ?? err}`);
    }
    try {
      const disposer = this.tools.restrict({ allow });
      this.disposer = disposer;
      this.appliedAllow = sig;
      this.reason = 'ok';
      return true;
    } catch (err) {
      // 到这里说明限制没设上 ⇒ 全部工具可见 ⇒ fail-open，安全方向。
      this.active = false;
      this.reason = `restrict-failed:${err?.message ?? err}`;
      this.log(`disclosure 施加限制失败（已回退为全暴露）：${err?.message ?? err}`);
      return false;
    }
  }

  /**
   * 处理一次 load_tools 调用。
   * @param {{ names?: string[], query?: string, reset?: boolean }} args
   * @returns {{ ok: boolean, text: string }}
   */
  load(args) {
    if (!this.active) {
      return { ok: false, text: `按需披露未启用（${this.reason}），当前全部工具本来就可见。` };
    }
    const reset = args?.reset === true;
    // 2026-12-29：`probe:true` ＝ 只搜不取（学 Claude Code / Anthropic 的 tool search）——
    // 先给候选清单（名字＋一句话描述）让模型挑，不改工具清单、不记 loaded；
    // 要真取回还得用 names 点一次（或去掉 probe 再查）。
    const probe = args?.probe === true && reset !== true;
    if (reset) {
      this.loaded.clear();
    }
    const matched = matchPool(this.pool, args ?? {});
    if (probe) {
      if (matched.length === 0) {
        const hint = this.pool.slice(0, 40).map((t) => t.name).join(', ');
        return {
          ok: false,
          text: `没有匹配的工具。可用的未披露工具共 ${this.pool.length} 个：${hint}${this.pool.length > 40 ? ' …' : ''}`,
        };
      }
      const lines = matched.slice(0, 12).map((n) => `- ${describeMatch(n, this.pool)}`);
      const more = matched.length > 12 ? `\n…另有 ${matched.length - 12} 个，把 query 写具体些再看` : '';
      return {
        ok: true,
        text: `搜到 ${matched.length} 个候选（仅搜索、未取回，工具清单没变）：\n${lines.join('\n')}${more}\n`
          + '要取回哪一个：调 load_tools({ names: "名字1,名字2" })。',
      };
    }
    if (matched.length === 0) {
      if (reset) {
        // reset 是「收窄回核心」的指令，不能因为"没匹配到新工具"就空转。
        this.applyRestriction();
        return { ok: true, text: '已清空取回记录，工具清单收窄回核心集合（下一轮请求生效）。' };
      }
      const hint = this.pool.slice(0, 40).map((t) => t.name).join(', ');
      return {
        ok: false,
        text: `没有匹配的工具。可用的未披露工具共 ${this.pool.length} 个：${hint}${this.pool.length > 40 ? ' …' : ''}`,
      };
    }
    const before = this.loaded.size;
    for (const name of matched) this.loaded.add(name);
    const applied = this.applyRestriction();
    const again = this.loaded.size - before;
    const parts = [
      `已取回 ${matched.length} 个工具（新增 ${again}，本会话累计 ${this.loaded.size} 个）：`,
      matched.map((n) => `- ${describeMatch(n, this.pool)}`).join('\n'),
    ];
    if (applied) {
      parts.push('这些工具**从下一次模型请求起**出现在工具清单里，本轮请求里还没有——本轮请继续用已有工具，或下一轮再调它们。');
    } else {
      parts.push('⚠️ 限制没能刷新，当前全部工具仍然可见，可以直接调用。');
    }
    return { ok: true, text: parts.join('\n') };
  }

  /**
   * 收尾：解除限制（agent 销毁/插件卸载时调）。
   * @returns {boolean} 是否真的解除干净。false = 宿主上的限制**可能还在**，
   *   调用方此刻若再叠加一层 allow（宿主语义是求交），可见工具会越来越窄，
   *   极端情况下被压成空集（模型一个工具都调不了）。所以 false 时调用方必须停手。
   */
  dispose() {
    const prev = this.disposer;
    this.disposer = undefined;
    // 必须一并作废签名：否则「解除后重新安装、白名单恰好相同」会因为签名命中
    // 跳过重设，限制实际已经不存在了（工具全暴露，且日志显示 ok）。
    this.appliedAllow = undefined;
    this.active = false;
    this.loaded.clear();
    if (typeof prev !== 'function') return true;
    try {
      prev();
      return true;
    } catch {
      // 解除失败 ⇒ 宿主上的限制可能仍生效。此后绝不再给这个会话叠加新白名单。
      this.stuck = true;
      return false;
    }
  }
}

/** 进程内按会话保存的披露状态（与宿主同生共死，不需要持久化）。 */
export const disclosureSessions = new Map();

/**
 * 2026-12-29：跨轮记住「已取回」的工具名（按 sid）。
 * 为什么：agent/disposed（每轮收尾）会 drop 掉 DisclosureSession，`loaded` 跟着清空；
 * 模型上一轮 load_tools 取回过 read_image 之类的工具，新的一轮清单里又没它，
 * 它却只记得「用 read_image」→ 看不到工具 → 只输出思考就停（真机 2026-12-28/29 两次）。
 * 这里在 drop 时把 loaded 存下，重新 install 时原样恢复（仍受 allNames 过滤）。
 */
const carriedLoaded = new Map();
const CARRIED_LOADED_MAX = 300;

/**
 * 给一个 agent 建立披露（幂等：同 sid 重复调用返回已有实例）。
 * @returns {DisclosureSession|undefined} undefined 表示没启用（调用方跳过即可）
 */
export function installDisclosureFor(agent, opts) {
  const sid = opts?.sid;
  if (typeof sid !== 'string' || sid.length === 0) return undefined;
  const existing = disclosureSessions.get(sid);
  if (existing !== undefined) {
    // stuck：上次解除失败，宿主的旧限制可能还在。再 install 只会叠加变窄（求交），
    // 宁可这个会话永久退回全暴露，也不把它压成空集。
    if (existing.stuck === true) return undefined;
    return existing.active ? existing : undefined;
  }
  const session = new DisclosureSession({ ...opts, sid });
  const carried = carriedLoaded.get(sid);
  if (Array.isArray(carried)) for (const name of carried) session.loaded.add(name);
  disclosureSessions.set(sid, session);
  const ok = session.install();
  if (ok) {
    // 已经不在可继承集合里的（工具卸载/改名）从台账里剔掉，免得 load_tools 回显老名字。
    for (const name of [...session.loaded]) if (!session.allNames.has(name)) session.loaded.delete(name);
  }
  return ok ? session : undefined;
}

/** 取某会话的披露实例（工具处理函数用它）。 */
export function disclosureFor(sid) {
  return disclosureSessions.get(sid);
}

/** 该会话是否真的处于「已施加限制」状态（切换 PTC 前用来判断要不要让位）。 */
export function disclosureEnabledFor(sid) {
  const session = disclosureSessions.get(sid);
  return session !== undefined && session.active === true;
}

/**
 * 销毁某会话的披露。
 * @returns {boolean} 是否解除干净。false = 宿主的限制可能还在（调用方不能再叠新白名单，
 *   否则求交会把可见工具压窄，最坏变空集）。
 */
export function dropDisclosureFor(sid) {
  const session = disclosureSessions.get(sid);
  if (session === undefined) return true;
  // 先存台账再 dispose（dispose 会把 loaded 清空）：下一轮 install 恢复。
  if (session.loaded.size > 0) {
    carriedLoaded.set(sid, [...session.loaded]);
    if (carriedLoaded.size > CARRIED_LOADED_MAX) carriedLoaded.delete(carriedLoaded.keys().next().value);
  } else {
    carriedLoaded.delete(sid);
  }
  const clean = session.dispose();
  // 没解除干净就**留在表里**（带 stuck 标记），这样后续 install 会看到它并放弃，
  // 而不是删掉记录后再叠加一层、把工具集越压越窄。
  if (clean !== false) disclosureSessions.delete(sid);
  return clean !== false;
}

/**
 * 2026-12-29：模型调用了一个「不在工具清单里」的工具名时，回给它的可读错误。
 *
 * 为什么需要：`tools.restrict` 隐藏工具之后，模型硬调这个名字，宿主只会回
 * `unknown tool "X"`（没有 callable 列表、也不提 load_tools）。模型读不出
 * 「这是我自己能用 load_tools 取回的」，常见的反应是原地打转或直接停工。
 * 这里换成一句能照做的：被披露藏起的 → 明确给出 load_tools 的调用方式；
 * 真没有这个名字的 → 提示用 query 搜，并列几个未披露的名字。
 *
 * 返回 undefined 表示不管（披露没启用 → 没有「被藏」这回事，让宿主的原话透出）。
 * @param {{active?: boolean, pool?: Array<{name: string}>}|undefined} session
 * @param {string} name
 * @returns {string|undefined}
 */
/** 2026-12-29：被取代并隐藏的宿主工具 → 该用哪个（unknownToolReason 给模型指路用）。 */
const HIDDEN_REPLACEMENTS = Object.freeze({
  grep: 'quick_ref_read（传 scope:"files"，keyword 给要搜的字符串或正则）',
});

export function unknownToolReason(session, name) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (n.length === 0) return undefined;
  if (session === undefined || session === null || session.active !== true) return undefined;
  const pool = Array.isArray(session.pool) ? session.pool : [];
  if (pool.some((t) => t?.name === n)) {
    return `工具 "${n}" 现在被「按需披露」隐藏了（不在你的工具清单里，所以这一调用不会执行）。`
      + `要使用它：请先调 load_tools({ names: ["${n}"] }) 取回；下一次模型请求起它就会出现在工具清单里，然后直接调用它。`
      + `不要放弃这一项工作，也不要换名字相近的工具去猜。`;
  }
  // 2026-12-29：被我们**取代并隐藏**的宿主工具（grep 已并进 quick_ref_read scope:"files"）。
  // 模型按旧习惯调 grep 时，要给出去处，而不是只说「没有这个工具」。
  const replaced = HIDDEN_REPLACEMENTS[n];
  if (replaced !== undefined) {
    return `没有名为 "${n}" 的工具：它已被 ${replaced} 取代（原生 ${n} 已隐藏）。`
      + `要做同一件事请直接用 ${replaced}。`;
  }
  const sample = pool.slice(0, 12).map((t) => t?.name).filter((x) => typeof x === 'string' && x.length > 0).join(', ');
  return `没有名为 "${n}" 的工具（名字拼错了，或者它被「按需披露」隐藏了）。`
    + `可以调 load_tools({ query: "用途关键词" }) 搜尚未披露的工具`
    + (sample.length > 0 ? `（未披露的例如：${sample}${pool.length > 12 ? ' …' : ''}）` : '')
    + `；确认没有，就改用工具清单里已有的工具，不要重复调这个名字。`;
}
