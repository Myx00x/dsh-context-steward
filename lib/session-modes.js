/**
 * 按会话的档位与强度。
 *
 * 两个正交维度（照 OC 那边的口径）：
 *   mode    = standard 标准（九条全开）｜minimal 极简（只留删除进回收站 + 说中文）｜off 关闭
 *   enforce = full 强制（违规就拦）｜basic 部分强制（只拦最关键的两条）｜off 关闭（连提示都不发）
 *
 * 存两段：
 *   defaults —— 新建对话用的默认值
 *   sessions —— 每个会话自己的覆盖值（没有就走 defaults）
 *
 * 为什么不走宿主 configForms：那是**全局**设置文档，表达不了"每个对话独立"。
 * 这里的 JSON 是插件自己的会话级存储，设置页通过本插件的 webServer 路由读写。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalSessionId } from './core.js';

export const MODES = Object.freeze(['standard', 'minimal', 'off']);
export const ENFORCES = Object.freeze(['full', 'basic', 'off']);

export const DEFAULT_MODES = Object.freeze({ mode: 'standard', enforce: 'full' });

/**
 * 可以逐条调的项目。
 *
 * 每条三档（跟 OC 那边的口径一致）：
 *   off    不发提示、不拦
 *   notice 只提示
 *   block  拦下来（部分项目只有 off/notice 两档，见 LEVELS）
 *
 * id 是存储键，别改——改了等于把用户已存的设置丢掉重建。
 */
export const ITEMS = Object.freeze([
  { id: 'recommendTeam', group: '动手之前', name: '推荐智能体团队',
    // 来源：用户 2026-11-25 提出。DSH 自带 team 提示词第一句是
    // "only when the user explicitly asks"——默认保守，于是模型从不主动派活。
    // 打开后由代理把那一句换成可判定的主动触发条件，其余安全约束原样保留。
    desc: '把 DSH 团队提示词的「仅用户明确要求才用」改成「满足条件就主动派活」',
    levels: ['off', 'on'],
    labels: { off: '关', on: '开' }, fallback: 'off' },
  { id: 'quickRef', group: '动手之前', name: '速查前置',
    desc: '没读速查记忆之前，写文件／执行命令会被拦下',
    levels: ['off', 'notice', 'block'],
    labels: { off: '关', notice: '提示', block: '拦' }, fallback: 'block' },
  { id: 'thinkPlan', group: '动手之前', name: '规划思考流程',
    // 来源：用户 2026-11-27。此前项目里**没有任何一句**提示要求"先想清楚再动手"，
    // 所以模型根本没这一步，也不会在规划时想到"这半截要不要派子智能体"——
    // 派活口径写得再好也轮不到登场。这一段补的就是那个缺口。
    // on = 注入到系统提示**最末尾**（order 12000，最显眼、最贴近动手那一刻）。
    desc: '固定流程：读题→搜记忆→读正文→再想→规划（含分支预案、并行调用与实施方式）',
    levels: ['off', 'on'],
    labels: { off: '关', on: '开' }, fallback: 'on' },
  { id: 'delete', group: '文件与安全', name: '删除保护',
    desc: '删文件／删目录必须走回收站，直接删会拦下来',
    levels: ['off', 'block'],
    labels: { off: '关', block: '拦' }, fallback: 'block' },
  { id: 'language', group: '语言与记忆', name: '强制说中文',
    desc: '回复成篇英文时提醒，屡教不改就中断本轮',
    levels: ['off', 'notice', 'block'],
    labels: { off: '关', notice: '提示', block: '拦' }, fallback: 'block' },
  { id: 'memory', group: '语言与记忆', name: '记忆四件套',
    desc: '缺本子时提醒补齐；写记忆前自动留一份完整档',
    levels: ['off', 'notice'],
    labels: { off: '关', notice: '提示' }, fallback: 'notice' },
  { id: 'archive', group: '文件与安全', name: '归档根约束',
    desc: '制作类任务的产物只许落在归档根下',
    levels: ['off', 'notice', 'block'],
    labels: { off: '关', notice: '提示', block: '拦' }, fallback: 'block' },
  { id: 'readWindow', group: '开销与通道', name: '读窗口限制',
    // 这里原来写的是 off/notice（"关/提示"），但实现走的是硬拦路径 ——
    // 档位名与实际行为不符，选"提示"的人会被直接拒绝。现在如实改成"关/拦"。
    desc: '整读超大文件时拦下，要求改用 offset + limit',
    levels: ['off', 'block'],
    labels: { off: '关', block: '拦' }, fallback: 'block' },
  { id: 'outputBudget', group: '开销与通道', name: '输出预算',
    desc: '单轮输出太长时提醒收一收',
    levels: ['off', 'notice'],
    labels: { off: '关', notice: '提示' }, fallback: 'notice' },
  { id: 'delivery', group: '收尾', name: '收尾报备',
    // 2026-11-26 用户定口径：**每个回合都要**（不再只问"改过文件的回合"）。
    // 2026-12-04 用户定：从"在正文里写【记录已完成】"改成**调 `delivery_declare` 工具**——
    //   认字会把正文里"引用"这四个字也当成声明（实测误判过一次）。关档时该工具一并隐藏。
    desc: '每个回合收尾都要调 `delivery_declare` 工具报备（关档时工具一并隐藏）',
    levels: ['off', 'notice', 'block'],
    labels: { off: '关', notice: '提示', block: '拦' }, fallback: 'block' },
  { id: 'roundNote', group: '收尾', name: '轮记',
    // 2026-11-23 用户要求加"拦"档：轮记是回溯的唯一凭据，写没写必须能被强制。
    // "开"= 照旧（工具可用 + 提示词教它写）；"拦"= 本轮没写就 steer 回去补。
    desc: '每轮结尾写两行摘要（用户／结论）；"拦"档没写就不许收尾',
    levels: ['off', 'notice', 'block'],
    labels: { off: '关', notice: '开', block: '拦' }, fallback: 'notice' },
  { id: 'projectDef', group: '收尾', name: '项目定义',
    // 2026-12-03 用户口径（两次强调）：跟轮记**共用一个开关**，自己能选的只有"强不强制"。
    // 所以这里**故意没有 `off`**：轮记一关，这条由 gateLevelOf 自动变 off（不用存脏值）。
    // 早先我给这里留了「关」，等于在轮记之外又开了一个开关 —— 与"跟随轮记"直接矛盾，已删。
    desc: '随轮记开关；记录这个项目是干什么的、大致怎么做的，可选择是否强制',
    levels: ['notice', 'block'],
    labels: { notice: '提示', block: '拦' }, fallback: 'notice' },
  // 2026-12-11 用户定：从「要不要判定」改成「走哪条通道」，三档开/关/自动。
  //   开   = 一直强制 PTC（只留 run_code，工具在程序里调）
  //   关   = 一直走原生工具，不判定、不切换
  //   自动 = 按批量判据决定（原来的行为，保证升级后不变）
  // 旧的 `manual` 由 normalizeFlags 迁移成 `off`（语义等价：不自动切＝永远原生）。
  { id: 'autoChannel', group: '开销与通道', name: '工具通道',
    desc: '开＝一直用 PTC 程序化调用；关＝一直用原生工具；自动＝按任务批量与否自己判',
    levels: ['off', 'on', 'auto'],
    labels: { off: '关', on: '开', auto: '自动' }, fallback: 'auto' },
  // 2026-12-04 补：用户问「控制当前对话是否替换系统提示词，是不是漏了」——确实漏了。
  // 原先 `unifiedPrompt` 只是 profile 级配置：一旦打开就是**全局**替换，
  // 想在某一个对话里回到宿主原生提示词（比如原生提示词更合适、或怀疑统一版有问题）
  // 完全没有入口，只能去改配置文件再重启，影响所有对话。
  //
  // 现在它是一条普通档位：设置页「对话设置」里按对话单独切，改完下一轮就生效。
  // 实现上没有用 `complete: true`（那是注册期决定的，挡不住按会话变化），
  // 而是在 `system-prompt/assemble` 里按会话挑段（见 `selectSectionsForSession`）。
  { id: 'unifiedPrompt', group: '提示词', name: '统一系统提示词',
    desc: '把整套提示词合并成一段并替换宿主原生提示词；关掉则回到「宿主原生 + 本插件分段注入」',
    levels: ['off', 'on'],
    labels: { off: '关', on: '开' }, fallback: 'on' },

  { id: 'restartTool', group: '工具与通道', name: '允许重启 DSH',
    // 来源：用户 2026-12-09。改完插件必须重启宿主才生效，而重启只能靠人点；
    // 这条勾上后，模型可以自己排重启（restart_dsh），全自动验证循环。
    // 默认关：重启会中断当前所有对话，不该默认开。
    desc: '勾上后本对话可用 restart_dsh：任务全部结束后自动重启 DSH，重启完成后唤醒本对话',
    levels: ['off', 'on'], labels: { off: '关', on: '开' }, fallback: 'off' },]);

/** 档位的合法值：每条按自己的 levels 收，默认 fallback。 */
export function normalizeFlags(raw) {
  const out = {};
  for (const item of ITEMS) {
    const v = raw?.[item.id];
    // 老值不在新的合法集合里怎么办：**能降就降成等价档**，不要一律回 fallback。
    // 例：`projectDef` 早先允许 `off`，现在只允许 notice/block —— 用户当年存的 `off`
    // 应该理解成"不强制"（=notice），而不是被悄悄改写成一个他没选过的档。
    if (item.levels.includes(v)) {
      out[item.id] = v;
      continue;
    }
    if (v === 'off' && item.levels.includes('notice')) {
      out[item.id] = 'notice';
      continue;
    }
    // 2026-12-11 `autoChannel` 从 manual/auto 改三档：老值 `manual` 的语义是
    // "不自动判定"＝永远原生，正好等价于新档 `off`。这里显式迁移，
    // 不靠上面的通用降档（那条只认 notice）——否则用户老设置会掉回 fallback='auto'，
    // 等于升级一次把他的"关"悄悄改成"自动"。
    if (v === 'manual' && item.id === 'autoChannel' && item.levels.includes('off')) {
      out[item.id] = 'off';
      continue;
    }
    if (v === 'block' && item.levels.includes('notice')) {
      out[item.id] = 'notice';
      continue;
    }
    out[item.id] = item.fallback;
  }
  return out;
}

/** 存到插件自己的数据目录，跟 boot.log 同一层。 */
function storePath(dataDir) {
  return join(dataDir, 'session-modes.json');
}

/**
 * 读存储。文件不存在 / 解析失败都退到默认值，绝不抛——
 * 档位读不出来不能让整个插件跟着挂。
 */
export function readStore(dataDir) {
  const empty = {
    defaults: { ...DEFAULT_MODES, flags: normalizeFlags() },
    // 预备模型是**全局**的：服务商挂了不分是哪个对话，所以不按会话存
    fallback: { enabled: true, provider: '', model: '', effort: '' },
    sessions: {},
    lastActive: '',
  };
  try {
    const p = storePath(dataDir);
    if (!existsSync(p)) return empty;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const defaults = {
      mode: MODES.includes(raw?.defaults?.mode) ? raw.defaults.mode : DEFAULT_MODES.mode,
      enforce: ENFORCES.includes(raw?.defaults?.enforce) ? raw.defaults.enforce : DEFAULT_MODES.enforce,
      flags: normalizeFlags(raw?.defaults?.flags),
    };
    const sessions = {};
    for (const [rawSid, v] of Object.entries(raw?.sessions ?? {})) {
      if (typeof rawSid !== 'string' || rawSid.length === 0) continue;
      // 旧文件里可能存的是带前缀的 `session-<uuid>`，而运行时统一用裸 UUID。
      // 读的时候顺手归一化：归一化后的键已存在就保留它（后写的更可信），
      // 否则把旧键的设置搬过来 —— 不然用户之前存过的档位会全部读不到、退回默认值。
      const sid = canonicalSessionId(rawSid);
      if (sid === '') continue;
      const mode = MODES.includes(v?.mode) ? v.mode : defaults.mode;
      const enforce = ENFORCES.includes(v?.enforce) ? v.enforce : defaults.enforce;
      if (sessions[sid] === undefined) {
        sessions[sid] = { mode, enforce, flags: normalizeFlags(v?.flags ?? defaults.flags) };
      }
    }
    const lastActive = canonicalSessionId(
      typeof raw?.lastActive === 'string' ? raw.lastActive : '',
    );
    const fallback = {
      // enabled 必须一起读回来：只读 provider/model/effort 会让"用户关掉预备模型"
      // 在重启后自己变回开（文件里存着 false，读的时候被丢掉）。
      enabled: typeof raw?.fallback?.enabled === 'boolean' ? raw.fallback.enabled : true,
      provider: typeof raw?.fallback?.provider === 'string' ? raw.fallback.provider : '',
      model: typeof raw?.fallback?.model === 'string' ? raw.fallback.model : '',
      effort: typeof raw?.fallback?.effort === 'string' ? raw.fallback.effort : '',
    };
    return { defaults, sessions, lastActive, fallback };
  } catch {
    return empty;
  }
}

/** 原子写：先写 .tmp 再 rename，断电也不留半截文件。 */
export function writeStore(dataDir, store) {
  const p = storePath(dataDir);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify({
    defaults: store.defaults,
    fallback: store.fallback ?? { enabled: true, provider: '', model: '', effort: '' },
    sessions: store.sessions,
    lastActive: store.lastActive,
  }, null, 2), 'utf8');
  renameSync(tmp, p);
}

/**
 * 某个会话当前生效的档位与强度：会话有覆盖就用它，没有就用默认。
 * @returns {{mode: string, enforce: string, source: 'session'|'default'}}
 */
export function effectiveFor(store, sessionId) {
  // 归一化收口在存储层：调用方不必再各自记着把 `session-<uuid>` 转成裸 UUID。
  const sid = canonicalSessionId(sessionId);
  const own = sid !== '' ? store.sessions[sid] : undefined;
  if (own) return { mode: own.mode, enforce: own.enforce, flags: own.flags, source: 'session' };
  return { mode: store.defaults.mode, enforce: store.defaults.enforce, flags: store.defaults.flags, source: 'default' };
}

/** 改某个会话的档位/强度（留空则保持原值）。 */
export function setForSession(store, sessionId, patch) {
  const sid = canonicalSessionId(sessionId);
  if (sid === '') return { ok: false, error: '缺少会话' };
  const cur = effectiveFor(store, sid);
  const mode = MODES.includes(patch?.mode) ? patch.mode : cur.mode;
  const enforce = ENFORCES.includes(patch?.enforce) ? patch.enforce : cur.enforce;
  const flags = normalizeFlags({ ...cur.flags, ...(patch?.flags ?? {}) });
  store.sessions[sid] = { mode, enforce, flags };
  store.lastActive = sid;
  return { ok: true, mode, enforce, flags };
}

/** 把某个会话的值提升为新对话的默认值。 */
/**
 * 新会话继承上一个会话的档位（而不是读可能被改坏的 defaults）。
 *
 * 用户口径（2026-11-23 拍板）："保持按会话，但新会话继承当前"。
 * 起因：每次退出重进 DSH 都会给一个新会话 id，它没有自己的条目 ⇒ 读 defaults；
 * 而 defaults 一旦被 promoteToDefaults 写成 off，用户就看到"退出重进又关了"。
 *
 * 只继承档位本身，不继承轮记/速查已读等运行时状态 —— 那些必须每个任务重新来。
 */
export function inheritFromLastSession(store, newSessionId) {
  const sid = canonicalSessionId(newSessionId);
  if (sid === '') return false;
  if (store.sessions[sid] !== undefined && typeof store.sessions[sid] === 'object') return false;
  const sourceId = canonicalSessionId(store.lastActive);
  if (sourceId === '' || sourceId === sid) return false;
  const source = store.sessions[sourceId];
  if (source === undefined || typeof source !== 'object') return false;
  store.sessions[sid] = {
    mode: source.mode,
    enforce: source.enforce,
    flags: normalizeFlags(source.flags),
  };
  return true;
}

export function promoteToDefaults(store, sessionId) {
  const cur = effectiveFor(store, sessionId);
  store.defaults = { mode: cur.mode, enforce: cur.enforce, flags: { ...cur.flags } };
  return { ok: true, ...store.defaults };
}

/** 清掉某个会话的覆盖，回到默认。 */
export function clearSession(store, sessionId) {
  const sid = canonicalSessionId(sessionId);
  if (sid !== '') delete store.sessions[sid];
  return { ok: true };
}

// ── 接线：把「档位 + 强度 + 逐条」换算成某个项目**实际生效**的档位 ──

/**
 * 内存缓存。
 *
 * 提示段在**每个 step 装配时**都会被调用，每次都去读盘太浪费；
 * 而设置页改完会走 `mutateCached` 更新同一份缓存，所以内存与磁盘不会打架。
 */
let CACHE = null;
let CACHE_DIR = '';

/** 拿（并缓存）整份存储。换目录就重读，主要给测试用。 */
export function storeCached(dir) {
  if (CACHE === null || CACHE_DIR !== dir) {
    CACHE = readStore(dir);
    CACHE_DIR = dir;
  }
  return CACHE;
}

/** 改缓存 + 落盘。改完清空 lastActive 之外的东西都不动。 */
export function mutateCached(dir, fn) {
  const s = storeCached(dir);
  const r = fn(s);
  writeStore(dir, s);
  return r;
}

/**
 * 某条项目在某个会话里实际生效的档位。
 *
 * 三层收口，顺序不能改：
 *   ① 总档位关 → 全部 off
 *   ② 极简档 → 只放行「删除保护」和「强制说中文」，其余 off
 *   ③ 强度 basic → block 降级成 notice；强度 off → 全部 off
 *
 * 只降不升：默认档位下返回的就是用户选的那个值，行为跟接线前一致。
 *
 * @returns {'off'|'notice'|'block'|'manual'|'auto'}
 */
export function levelFor(eff, id) {
  const item = ITEMS.find((x) => x.id === id);
  if (item === undefined || eff === undefined) return 'off';
  // 「自动/开/关」不是拦截档，但它们**同样要受总档与强度约束**：
  // 总档关了、或者极简档，就不该还在自动切通道 —— 一律按「不切」处理，即返回 'off'
  // （2026-12-11 三档改造：原来这里返回 'manual'，现在 'manual' 已不是合法档位）。
  if (item.levels.includes('auto') || item.levels.includes('manual')) {
    const raw = eff.flags?.[id] ?? item.fallback;
    if (eff.mode === 'off') return 'off';
    if (eff.mode === 'minimal') return 'off';
    if (eff.enforce === 'off') return 'off';
    return raw;
  }

  let lv = eff.flags?.[id] ?? item.fallback;
  if (eff.mode === 'off') return 'off';
  if (eff.mode === 'minimal' && id !== 'delete' && id !== 'language') return 'off';
  if (eff.enforce === 'off') return 'off';
  if (eff.enforce === 'basic' && lv === 'block') return 'notice';
  return lv;
}

/** 便捷判断：这条现在拦不拦。 */
export function blocks(eff, id) {
  return levelFor(eff, id) === 'block';
}

/** 便捷判断：这条现在发不发提示（notice 或 block 都算在管）。 */
export function notices(eff, id) {
  const lv = levelFor(eff, id);
  return lv === 'notice' || lv === 'block';
}


/** 改全局预备模型（模型名 / 思考强度）。空字符串表示"没设"。 */
export function setFallback(store, patch) {
  const cur = store.fallback ?? { enabled: true, provider: '', model: '', effort: '' };
  store.fallback = {
    // 总开关：关掉之后代理完全不换模型，选好的那个也留着不丢
    enabled: typeof patch?.enabled === 'boolean' ? patch.enabled : cur.enabled !== false,
    provider: typeof patch?.provider === 'string' ? patch.provider : cur.provider,
    model: typeof patch?.model === 'string' ? patch.model : cur.model,
    effort: typeof patch?.effort === 'string' ? patch.effort : cur.effort,
  };
  return { ok: true, ...store.fallback };
}
