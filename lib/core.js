/**
 * 纯逻辑层：配置校验、制作意图识别、路径判定、危险删除识别、巡检规则。
 *
 * 这一层不碰 Cordis、不碰文件系统，只接收普通对象并返回普通结果，
 * 因此可以用 `node test/core.test.mjs` 单独跑，出问题也好定位。
 *
 * 对应《经验之谈》九条：
 *   1 原始资源归档            2 速查记忆文件（目录）
 *   3 错题本 / 常识本 / 铁律本 4 压缩前先留完整档
 *   5 拿不准就直接问          6 不确定必须标注
 *   7 删除必须进回收站        8 卡住就换思路
 *   9 思考一律用中文
 *
 * @module dsh-context-steward/core
 */

/** 默认的四个记忆文件名（速查记忆文件必须排第一，它是目录）。 */
export const DEFAULT_MEMORY = Object.freeze({
  quick: '速查记忆.md',
  mistakes: '专属错题本.md',
  commonSense: '常识记忆本.md',
  ironRules: '铁律记录本.md',
});

/** 记忆文件在“速查记忆”里的顺序（也是提示段里的固定顺序）。 */
export const MEMORY_ORDER = Object.freeze(['quick', 'mistakes', 'commonSense', 'ironRules']);

/**
 * 记忆四件套允许的第二个位置：归档根下的子目录名。
 *
 * 现实里两种摆法都出现过（本仓就是：Strata 会话把本子放归档根，
 * 插件自己把本子放 `记忆\`），所以两个位置都认，避免同一个归档根里
 * 出现两套同名本子、互相看不见。
 */
export const MEMORY_SUBDIR = '记忆';

/** 记忆文件的中文角色说明，提示段与自查工具共用，避免两处说法漂移。 */
export const MEMORY_ROLE = Object.freeze({
  quick: '速查记忆文件（目录：只放索引与指针，指向下面三个本子；不设体积上限，'
    + '瘦身时搬走变更流水账、不丢结论与指针）',
  mistakes: '专属错题本（每个犯过的错 + 解决办法，详细记录与解释）',
  commonSense: '常识记忆本（本项目常用概念，避免每次重新解析）',
  ironRules: '铁律记录本（把错误与用户要求精炼成“直接照做”的答案；可能本身有错，难解问题时也要怀疑它）',
});

// 三个默认工具表都 export：lib/apply.js 的 Config schema 必须用**同一份**默认值。
// 为什么（2026-10-12 审计发现的真 bug）：Loader 会先用 schema 的 .default() 填一遍配置，
// 再把它交给 normalizeConfig；而 pickList 只把 undefined 当“没配”。schema 里 readOnly 曾经是
// 空数组 → 真机上“只读工具表”是空的 → 连 read/grep 都会走完整闸门（读归档根外的文件被拦），
// 而单测是绕过 schema 直接调 normalizeConfig 的，所以全绿 —— “测试通过 ≠ 真机生效”的又一例。
/**
 * 默认写入类工具名（参数里带 file_path / path）。
 *
 * `ops_replace` 是批量替换工具，它**会改磁盘文件**，但名字里既没有 write 也没有 edit，
 * 于是曾经漏在表外 —— 落点闸门、记忆留档闸门、knownPaths 学习三处会一起绕过它
 * （2026-10-15 审计：留档闸门因此形同虚设）。任何新增的写盘工具都要补进这里。
 */
export const DEFAULT_WRITE_TOOLS = Object.freeze(['write', 'edit', 'str_replace_editor', 'ops_replace']);
/** 默认 shell 类工具名（参数里带 command）。 */
export const DEFAULT_SHELL_TOOLS = Object.freeze(['pwsh', 'bash']);
/** 默认只读工具名（一定放行，避免把“读一眼”也卡住）。 */
export const DEFAULT_READ_TOOLS = Object.freeze([
  'read',
  'glob',
  'grep',
  'read_image',
  'web_search',
  'web_fetch',
  'todo_write',
  'ask_user_question',
  'dsh_hard_constraints',
]);

const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  archiveRoots: [],
  /**
   * 「每个对应用哪个归档文件夹」——**持久化版**的会话声明（2026-10-23 用户要求）。
   *
   * 为什么要有：消息里那句「本项目的归档文件夹在 X」只活在**内存**里，进程一重启
   * （或者换一个新会话）就没了；而项目是跨天、跨会话的，等于每次重启都要再说一遍。
   * 这两项把「哪个对 → 哪个根」写进配置，重启也不丢。
   *
   * 条目写法：`<键>=<绝对路径>`
   *   - `archiveRootBySession`：键 = 会话 ID（`agent.session.id`），钉住**某一个**对话
   *   - `archiveRootByWorkspace`：键 = 工作目录（`agent.session.header.cwd`），钉住**某个项目目录**下开的任何对话
   * 按**第一个 `=`** 切：键里别写 `=`（路径里带 `=` 是允许的）。
   */
  archiveRootBySession: [],
  archiveRootByWorkspace: [],
  enforcement: 'hard',
  taskDetection: 'auto',
  inspectFinalOutput: true,
  registerInspectTool: true,
  /** 是否注册 `switch_channel`（自动切换冻结后的手动逃生门）。 */
  registerChannelTool: true,
  memoryFiles: { ...DEFAULT_MEMORY },
  toolNames: {
    write: [...DEFAULT_WRITE_TOOLS],
    shell: [...DEFAULT_SHELL_TOOLS],
    readOnly: [...DEFAULT_READ_TOOLS],
  },
  pathArgumentKeys: ['file_path', 'path', 'target', 'file', 'paths', 'files', 'directory', 'dir'],
  requireArchiveRoot: true,
  /**
   * 制作类约束总开关（2026-10-12 用户要求：“唯一触发前提＝选中生产模式”）。
   *
   * `false` = 只保留两条与任务类型无关的约束：第 7 条（删除只进回收站）
   * 与第 9 条（思考与回复用中文）；**不再**注入九条铁律提示段、不做归档落点闸门、
   * 不管记忆四件套、不做“先读速查”前置与事后巡检。
   *
   * 用法：profile 根上的**全局实例**设 `false`；生产模式预设里的实例保持默认 `true`
   * （预设内的 `languageGate` 要设 `off`，中文闸门由全局实例负责，避免插两条纠正消息）。
   */
  productionConstraints: true,
  /**
   * 自动工具通道（标准原生工具 vs PTC 程序化调用）：off = 不管；notice = 只判定并提示；
   * enforce = 判定为 PTC 时**拦掉**非 `run_code` 的直接工具调用（只读工具仍放行）。
   *
   * 为什么需要它：preset 在任务创建时就定死了、运行中换不了 preset，
   * 所以「自动切换」卡片用 `mode: both` 把两种形态都呈现出来，
   * 再由本插件按任务内容把模型逼上其中一条通道 —— 效果等价于自动切换。
   */
  autoChannel: 'off',
  /** 目录实测文件数达到多少就算批量型（`probe` 分支的阈值）。 */
  autoChannelMinFiles: 5,
  /** 覆盖内置批量语义词（空数组 = 用 DEFAULT_BATCH_KEYWORDS）。 */
  autoChannelKeywords: [],
  /** 追加“强制走 PTC”的正则。 */
  autoChannelPatterns: [],
  /**
   * 首次**非只读**工具调用后就冻结通道（不再重判）——
   * 用户 2026-10-12 要求：“已经开始使用工具就不识别了”。
   * 冻结后通道照旧生效（拦截仍按最后的判定），只是不再变。
   */
  autoChannelFreezeAfterTools: true,
  /**
   * 只在本轮用户消息出现“文件／目录”信号时才判定 —— 用户要求“选中文件时才进行识别”。
   * 纯闲聊不判，省掉无谓的判定与指令。
   */
  autoChannelRequireFileSignal: true,
  /**
   * PTC 通道的**传输工具名**（默认 `run_code`）。
   * 放进配置的原因：拦截逻辑会放行“这条通道的那一个工具”；一旦 DSH 改了工具名而这里还写着旧名，
   * 就会把**唯一的通道也拦掉** → 会话直接卡死。所以它必须是可改的配置，而不是代码里的字面量。
   */
  autoChannelPtcTool: 'run_code',
  /**
   * 系统临时目录（%TEMP%）是否算合规落点。
   *
   * 只放开“临时脚本 / 中间产物”这一类；**产出与素材仍然必须进归档根**。
   * 2026-10-11 的教训：把 %TEMP% 也一并拦掉，会让模型连个探针脚本都写不出来，
   * 白白多绕好几步（插件作者自己就被困住过）。
   */
  allowTempDir: true,
  /**
   * **已退役（2026-11-23）**：速查闸门现在只认设置页的逐条档位 `quickRef`。
   *
   * 这个键当初的意思是“实例级开关”，与页面上的「速查·强制」按钮、`生产会话` 判定
   * 三处各算一遍，结果是：设置页改成 off 也不生效、面板说不会拦却照拦、按钮时亮时不亮。
   * 用户定「统一设置」后只保留一个真相 ⇒ 本键保留只为兼容老 profile（不再参与判定，
   * 取值校验也照旧），代码里不再有读取点。
   */
  quickRefGate: 'steer',
  /**
   * 输入框左侧那颗「速查·强制」按钮是否可用。
   *
   * **默认 false（2026-11-23 用户要求“删了吧，不过代码留着只是代码关掉”）**：
   * 那个按钮的“亮/不亮”依赖一轮异步查询，切会话时常常要刷新两次才对，
   * 而且它背后是第三套口径。现在同一件事改由设置页的 `quickRef` 档位表达
   * （按会话、与闸门同源）；按钮与 `/quickref on|off` 路由都还在，显式置 true 即可复活。
   */
  quickRefForceButton: false,
  /**
   * 上下文卫生：只给“什么时候可以折叠”的行为规范，不裁剪历史、不改计费。
   * off = 不提；notice = 一段简短规则；guide = 规则 + 折叠写法的要求。
   */
  contextHygiene: 'notice',
  /**
   * **大文件禁整读**（2026-10-25 用户点名 A1a）：`read` 没带 `limit/offset` 就去读一个超大文件时拒绝。
   *
   * 为什么不是“多知道点东西”：整读会把无关段落一起塞进注意力、稀释掉真正要改的那几十行；
   * 实测一个会话里 148KB 的文件被整读 69 次，而 `read` 一项占了上下文的 40%，
   * 同时 `edit` 失败 34 次（几乎都是“文件没读过/文件已变”）。所以限制窗口是**给精选证据**。
   *
   * `off` = 不拦；`steer` = 超阈值且没带 limit/offset 就拒绝（默认）。
   * 判据是**字节与行数都要超**（AND，宁可漏拦不误伤）；
   * **四本记忆本与「未压缩完整档」备份一律豁免** —— 那几个文件的整篇通读是流程要求的动作。
   */
  readWindowGate: 'steer',
  /**
   * 只管哪一个工具（默认 `read`）。
   *
   * 为什么不是“所有只读工具”（2026-10-25 复查修的真 bug）：`read_image` 也在只读名单里，
   * 它同样带 `file_path`、同样没有 `limit/offset` ⇒ 读一张大截图会被这条拒掉，
   * 而拒绝语里“先 grep -n 定位”对图片毫无意义。只读名单是「落点闸门」的口径，不是「会整读文本」的集合。
   */
  readWindowTool: 'read',
  /**
   * 超过这么多字节才去数行（先看字节，避免每次 read 都去全文扫行）。
   *
   * 默认 **131072**（＝128KiB，2026-10-25 复查后从 512KiB 下调）：512KiB 的门槛**形同虚设** ——
   * 实测最贵的那个文件 `lib/apply.js` 只有 145KB，整读 69 次全漏过去了。
   * 真实代价在**行数与注意力**，不在字节；字节只是“便宜的第一道筛”。
   */
  readWindowMaxBytes: 131072,
  /** 超过这么多行才拒绝整读（未带 `limit`/`offset` 时）。 */
  readWindowMaxLines: 1200,
  /**
   * **单任务工具输出预算**（2026-10-25 用户点名“输出预算提醒”）：一个任务里累计工具结果字符数
   * 超过阈值时，**提醒一次**“该收尾/该折叠了”。
   *
   * `off` = 不提醒；`steer` = 提醒一次（默认）。
   * 只提醒、不拦截：什么时候收尾是判断题，拦错了会打断正当的长任务（这点和 A2 被否掉同理）。
   */
  outputBudgetGate: 'steer',
  /**
   * 单任务累计工具输出字符阈值（1.2MB，2026-10-25 用户从 600000 上调：
   * “我最近的任务基本都是要这样的改动，所以抬到 1.2MB 应该没问题”）。
   */
  outputBudgetChars: 1200000,
  extraIntentPatterns: [],
  /**
   * 追加“**不算**制作”的正则（优先级最高，可压过内置强词）。
   * 用在自己把“安装／更新”当正式制作流程的项目里，或者反过来把某些行话排除掉。
   */
  extraExcludePatterns: [],
  notifyIntervalMs: 1800000,
  memoryBackupMarker: '未压缩完整档',
  /**
   * 每个本子**最多保留几份**未压缩完整档（2026-10-25 用户口径：“最多两个备份档，有一个容错”）。
   *
   * 每次改写记忆本子前，**插件自己**复制一份新档（不再拦下来让模型复制）；
   * 超出的旧档**搬进同目录的 `留档\`**，不删（第 7 条：删除只能进回收站，而插件没有回收站 API）。
   */
  memoryBackupKeep: 2,
  /**
   * 长任务加强：在模型请求发出前调整上下文权重。默认关。
   *
   * 两种写法：
   *   false                     —— 完全不起代理（默认）
   *   { port, providers: {...} } —— 起本地透传代理，DSH 的 provider baseURL 指过来
   *
   * 单一 `true` 不接（没有 providers 就没有路由，起了也是空转），
   * 所以这里只认 false 或对象。
   */
  contextFold: false,
  // ── 第 9 条（说中文）的硬约束档位 ──
  /** off = 不启用；notice = 只提示；enforce = 主动插纠正消息，屡教不改则中断本轮。 */
  languageGate: 'enforce',
  /** main = 只管主会话（子代理不拦）；all = 连子代理一起管。 */
  languageScope: 'main',
  /** enforce 档下：一个 turn 内最多插几条纠正消息。 */
  languageCorrectionsPerTurn: 1,
  /** enforce 档下：连续违规多少条消息后中断本轮；0 表示永不中断（只纠正）。 */
  languageHardStopAfter: 2,
  /** 判定阈值：去掉代码/路径/专名后，英文词数达到多少才算“成篇英文”。 */
  languageMinWords: 12,
  /** 判定阈值：汉字占“汉字+英文词”的比例低于多少才算违规（中文夹术语不算）。 */
  languageMaxHanRatio: 0.15,
});

/**
 * 归一化配置：补默认值、去重、丢掉空串。
 * 校验失败的项直接抛错（宁可在装载时报错，也不要在会话中途静默失效）。
 *
 * @param raw - Loader 传入的原始配置（可能为 undefined）。
 * @returns 完整可用的配置对象。
 */
export function normalizeConfig(raw) {
  const input = isPlainObject(raw) ? raw : {};
  const merged = { ...CONFIG_DEFAULTS, ...input };
  const config = {
    ...merged,
    archiveRoots: normalizeStringList(merged.archiveRoots, 'archiveRoots'),
    archiveRootBySession: normalizeStringList(merged.archiveRootBySession, 'archiveRootBySession'),
    archiveRootByWorkspace: normalizeStringList(merged.archiveRootByWorkspace, 'archiveRootByWorkspace'),
    extraIntentPatterns: normalizeStringList(merged.extraIntentPatterns, 'extraIntentPatterns'),
    extraExcludePatterns: normalizeStringList(merged.extraExcludePatterns, 'extraExcludePatterns'),
    autoChannelKeywords: normalizeStringList(merged.autoChannelKeywords, 'autoChannelKeywords'),
    autoChannelPatterns: normalizeStringList(merged.autoChannelPatterns, 'autoChannelPatterns'),
    pathArgumentKeys: normalizeStringList(merged.pathArgumentKeys, 'pathArgumentKeys'),
    memoryFiles: normalizeMemoryFiles(merged.memoryFiles),
    toolNames: normalizeToolNames(merged.toolNames),
  };
  if (config.contextFold !== false && (config.contextFold === null || typeof config.contextFold !== 'object')) {
    throw new TypeError('dsh-context-steward: contextFold 只能是 false 或 { port, providers } 对象');
  }
  if (config.contextFold && typeof config.contextFold === 'object') {
    const cf = config.contextFold;
    if (cf.port !== undefined && !(Number.isInteger(cf.port) && cf.port > 0 && cf.port < 65536)) {
      throw new TypeError('dsh-context-steward: contextFold.port 必须是 1~65535 的整数');
    }
    if (cf.providers !== undefined && (cf.providers === null || typeof cf.providers !== 'object')) {
      throw new TypeError('dsh-context-steward: contextFold.providers 必须是 { 名称: { target, apiKeyEnv? } } 对象');
    }
    for (const [name, entry] of Object.entries(cf.providers ?? {})) {
      if (!entry || typeof entry.target !== 'string' || entry.target.length === 0) {
        throw new TypeError(`dsh-context-steward: contextFold.providers.${name}.target 必须是非空 URL`);
      }
    }
    if (cf.fallback !== undefined) {
      const f = cf.fallback;
      if (f === null || typeof f !== 'object') {
        throw new TypeError('dsh-context-steward: contextFold.fallback 必须是对象');
      }
      if (f.enabled !== undefined && typeof f.enabled !== 'boolean') {
        throw new TypeError('dsh-context-steward: contextFold.fallback.enabled 必须是布尔');
      }
      if (f.model !== undefined && (typeof f.model !== 'string' || f.model.length === 0)) {
        throw new TypeError('dsh-context-steward: contextFold.fallback.model 必须是非空模型名');
      }
      if (f.maxAttempts !== undefined && !(Number.isInteger(f.maxAttempts) && f.maxAttempts >= 0 && f.maxAttempts <= 5)) {
        throw new TypeError('dsh-context-steward: contextFold.fallback.maxAttempts 必须是 0~5 的整数');
      }
      if (f.onStatus !== undefined) {
        if (!Array.isArray(f.onStatus) || f.onStatus.some((x) => !Number.isInteger(x))) {
          throw new TypeError('dsh-context-steward: contextFold.fallback.onStatus 必须是整数数组');
        }
      }
    }
    if (cf.fold !== undefined) {
      const f = cf.fold;
      if (f === null || typeof f !== 'object') {
        throw new TypeError('dsh-context-steward: contextFold.fold 必须是对象');
      }
      if (f.enabled !== undefined && typeof f.enabled !== 'boolean') {
        throw new TypeError('dsh-context-steward: contextFold.fold.enabled 必须是布尔');
      }
      if (f.minAge !== undefined && !(Number.isInteger(f.minAge) && f.minAge >= 1)) {
        throw new TypeError('dsh-context-steward: contextFold.fold.minAge 必须是不小于 1 的整数');
      }
      if (f.minChars !== undefined && !(Number.isInteger(f.minChars) && f.minChars >= 0)) {
        throw new TypeError('dsh-context-steward: contextFold.fold.minChars 必须是不小于 0 的整数');
      }
    }
  }
  if (config.enforcement !== 'hard' && config.enforcement !== 'soft') {
    throw new TypeError(`dsh-context-steward: enforcement 只能是 "hard" 或 "soft"，收到 ${JSON.stringify(config.enforcement)}`);
  }
  if (config.taskDetection !== 'auto' && config.taskDetection !== 'always') {
    throw new TypeError(`dsh-context-steward: taskDetection 只能是 "auto" 或 "always"，收到 ${JSON.stringify(config.taskDetection)}`);
  }
  if (config.languageGate !== 'off' && config.languageGate !== 'notice' && config.languageGate !== 'enforce') {
    throw new TypeError(`dsh-context-steward: languageGate 只能是 "off" / "notice" / "enforce"，收到 ${JSON.stringify(config.languageGate)}`);
  }
  if (config.languageScope !== 'main' && config.languageScope !== 'all') {
    throw new TypeError(`dsh-context-steward: languageScope 只能是 "main" 或 "all"，收到 ${JSON.stringify(config.languageScope)}`);
  }
  // 已退役键（2026-11-23）：保留校验只为让老 profile 不报错；判定不再读它。
  if (config.quickRefGate !== 'off' && config.quickRefGate !== 'notice' && config.quickRefGate !== 'steer') {
    throw new TypeError(`dsh-context-steward: quickRefGate 只能是 "off" / "notice" / "steer"，收到 ${JSON.stringify(config.quickRefGate)}`);
  }
  if (typeof config.quickRefForceButton !== 'boolean') {
    config.quickRefForceButton = false;
  }
  if (config.contextHygiene !== 'off' && config.contextHygiene !== 'notice' && config.contextHygiene !== 'guide') {
    throw new TypeError(`dsh-context-steward: contextHygiene 只能是 "off" / "notice" / "guide"，收到 ${JSON.stringify(config.contextHygiene)}`);
  }
  // 2026-10-25 A1a / 输出预算：档位只允许 off / steer，阈值必须是非负整数。
  if (config.readWindowGate !== 'off' && config.readWindowGate !== 'steer') {
    throw new TypeError(`dsh-context-steward: readWindowGate 只能是 "off" / "steer"，收到 ${JSON.stringify(config.readWindowGate)}`);
  }
  if (!Number.isInteger(config.readWindowMaxBytes) || config.readWindowMaxBytes < 0) {
    throw new TypeError('dsh-context-steward: readWindowMaxBytes 必须是不小于 0 的整数（0 = 不按字节判）');
  }
  if (typeof config.readWindowTool !== 'string' || config.readWindowTool.trim() === '') {
    // 空值退回默认：宁可只拦 read，也不能因为配错而一个都不拦。
    config.readWindowTool = 'read';
  } else {
    config.readWindowTool = config.readWindowTool.trim();
  }
  if (!Number.isInteger(config.readWindowMaxLines) || config.readWindowMaxLines < 0) {
    throw new TypeError('dsh-context-steward: readWindowMaxLines 必须是不小于 0 的整数（0 = 不按行数判）');
  }
  if (config.outputBudgetGate !== 'off' && config.outputBudgetGate !== 'steer') {
    throw new TypeError(`dsh-context-steward: outputBudgetGate 只能是 "off" / "steer"，收到 ${JSON.stringify(config.outputBudgetGate)}`);
  }
  if (!Number.isInteger(config.memoryBackupKeep) || config.memoryBackupKeep < 1) {
    throw new TypeError('dsh-context-steward: memoryBackupKeep 必须是不小于 1 的整数');
  }
  if (!Number.isInteger(config.outputBudgetChars) || config.outputBudgetChars < 0) {
    throw new TypeError('dsh-context-steward: outputBudgetChars 必须是不小于 0 的整数（0 = 不提醒）');
  }
  if (!Number.isInteger(config.languageCorrectionsPerTurn) || config.languageCorrectionsPerTurn < 0) {
    throw new TypeError('dsh-context-steward: languageCorrectionsPerTurn 必须是不小于 0 的整数');
  }
  if (!Number.isInteger(config.languageHardStopAfter) || config.languageHardStopAfter < 0) {
    throw new TypeError('dsh-context-steward: languageHardStopAfter 必须是不小于 0 的整数');
  }
  if (typeof config.autoChannelPtcTool !== 'string' || config.autoChannelPtcTool.trim() === '') {
    // 空值会退回默认：宁可少拦，也不能因为配置写错把唯一通道拦掉。
    config.autoChannelPtcTool = 'run_code';
  } else {
    config.autoChannelPtcTool = config.autoChannelPtcTool.trim();
  }
  if (typeof config.autoChannelFreezeAfterTools !== 'boolean') {
    throw new TypeError('dsh-context-steward: autoChannelFreezeAfterTools 只能是布尔值');
  }
  if (typeof config.autoChannelRequireFileSignal !== 'boolean') {
    throw new TypeError('dsh-context-steward: autoChannelRequireFileSignal 只能是布尔值');
  }
  if (config.autoChannel !== 'off' && config.autoChannel !== 'notice' && config.autoChannel !== 'enforce') {
    throw new TypeError(`dsh-context-steward: autoChannel 只能是 "off" / "notice" / "enforce"，收到 ${JSON.stringify(config.autoChannel)}`);
  }
  if (!Number.isInteger(config.autoChannelMinFiles) || config.autoChannelMinFiles < 1) {
    throw new TypeError('dsh-context-steward: autoChannelMinFiles 必须是不小于 1 的整数');
  }
  if (typeof config.productionConstraints !== 'boolean') {
    throw new TypeError(`dsh-context-steward: productionConstraints 只能是布尔值，收到 ${JSON.stringify(config.productionConstraints)}`);
  }
  if (config.pathArgumentKeys.length === 0) config.pathArgumentKeys = [...CONFIG_DEFAULTS.pathArgumentKeys];
  return config;
}

function normalizeStringList(value, field) {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const cleaned = [];
  for (const item of list) {
    if (typeof item !== 'string') throw new TypeError(`dsh-context-steward: ${field} 里的每一项都必须是字符串，收到 ${JSON.stringify(item)}`);
    const trimmed = item.trim();
    if (trimmed !== '' && !cleaned.includes(trimmed)) cleaned.push(trimmed);
  }
  return cleaned;
}

function normalizeMemoryFiles(value) {
  const input = isPlainObject(value) ? value : {};
  const result = { ...DEFAULT_MEMORY };
  for (const key of MEMORY_ORDER) {
    const name = input[key];
    if (name === undefined) continue;
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError(`dsh-context-steward: memoryFiles.${key} 必须是非空字符串`);
    }
    result[key] = name.trim();
  }
  return result;
}

function normalizeToolNames(value) {
  const input = isPlainObject(value) ? value : {};
  return {
    write: pickList(input.write, DEFAULT_WRITE_TOOLS),
    shell: pickList(input.shell, DEFAULT_SHELL_TOOLS),
    readOnly: pickList(input.readOnly, DEFAULT_READ_TOOLS),
  };
}

function pickList(value, fallback) {
  if (value === undefined) return [...fallback];
  return normalizeStringList(value, 'toolNames');
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// ───────────────────────────── 制作意图识别 ─────────────────────────────

/**
 * 制作意图词表（2026-10-12 修订：用户反馈“安装什么东西都说是生产”太宽）。
 *
 * 判据只有一条：**用户是不是要“造／改一件东西”**（程序、文档、素材…）。
 * 只是安装／配置／运行／升级别人做好的东西、或者纯问答，都不算制作。
 *
 * 分四档，按优先级生效（顺序见 `explainProductionIntent`）：
 *   1. `INTENT_STRONG`      —— 造物动词本身即成立（制作／写一个／开发／重构…）；
 *   2. `INTENT_QUESTION`    —— 纯问答一律不算（解释／是什么／为什么…），它优先于下一条的弱词组合；
 *   3. `INTENT_WEAK` ＋ `INTENT_DELIVERABLE` —— “改类动词 + 具体交付物”才成立（优化 + 插件）；
 *   4. `INTENT_USAGE`       —— 使用／运维现成东西的动作（安装／配置／运行／升级…）不算制作。
 *
 * 旧版把“安装／部署／插件／版本／资源”混在同一个大正则里，于是“帮我安装这个插件”被判成制作任务，
 * 这一版把它们拆开了：交付物名词只在与改造动词同现时才算信号，“安装”单独出现一律不算。
 */
const INTENT_STRONG = new RegExp(
  [
    // 造物动词：对象可以是程序、文档、素材、图纸……
    '制作',
    '做一个',
    '做一份',
    '做一张',
    '做一套',
    '做一版',
    '做个',
    '做出来',
    '写一个',
    '写个',
    '写一份',
    '写一套',
    '写一段',
    '写代码',
    '写脚本',
    '写文档',
    '编写',
    '撰写',
    '开发',
    '实现',
    '新增',
    '新建',
    '创建',
    '建立',
    '搭建',
    '搭一个',
    '建一个',
    '起一个',
    '开一个',
    '重构',
    '重写',
    '改写',
    '翻新',
    '改造',
    '重做',
    '设计',
    '画一个',
    '画个',
    '画一张',
    '建模',
    '生成一个',
    '生成一份',
    '生成一套',
    '生成个',
    '生成图片',
    '生成代码',
    '加一个',
    '加个',
    '加上一个',
    '添一个',
    '补一个',
    '打包成',
    '编译成',
    '\\b(?:write|create|generate|build|implement|develop|refactor|rewrite|scaffold|draft|author)\\b',
  ].join('|'),
  'i',
);

/** 纯问答：命中即不算制作（优先级高于“改造动词 + 交付物”）。 */
const INTENT_QUESTION = new RegExp(
  [
    '解释',
    '介绍',
    '说明',
    '讲讲',
    '是什么',
    '什么意思',
    '为什么',
    '怎么用',
    '如何使用',
    '怎么办',
    '原理',
    '区别',
    '对比',
    '能不能',
    '可以吗',
    '\\b(?:explain|what\\s+is|what\\s+are|why\\b|how\\s+to|difference\\s+between)\\b',
  ].join('|'),
  'i',
);

/** 改造类动词：单独出现**不算**，必须同时出现下面的交付物名词。 */
const INTENT_WEAK = new RegExp(
  [
    '优化',
    '完善',
    '改进',
    '调整',
    '修复',
    '精简',
    '美化',
    '排版',
    '整理',
    '迭代',
    '翻译',
    '归档',
    '移动',
    '复制',
    '重命名',
    '改名',
    '修改',
    '改一下',
    '改改',
    '润色',
    '校对',
    '加注释',
    '补注释',
    '补文档',
    '补测试',
    '导出',
    '生成',
    '打包',
    '压缩',
    '拆分',
    '合并',
    '替换',
    '迁移',
    '接入',
    '集成',
    '\\b(?:optimize|improve|fix|adjust|tidy|polish|port|export|convert|migrate|integrate|merge|split|compress|modify|patch)\\b',
  ].join('|'),
  'i',
);

/** 具体交付物：单独出现**不算**，必须同时出现上面的改造类动词。 */
const INTENT_DELIVERABLE = new RegExp(
  [
    '代码',
    '脚本',
    '插件',
    '程序',
    '软件',
    '应用',
    '工具',
    '函数',
    '组件',
    '模块',
    '接口',
    '页面',
    '网页',
    '网站',
    '前端',
    '后端',
    '服务',
    '命令行',
    '配置文件',
    '配置项',
    '文档',
    '说明书',
    '手册',
    '报告',
    '表格',
    '图表',
    '图纸',
    '示意图',
    '流程图',
    '思维导图',
    '幻灯片',
    '演示文稿',
    '封面',
    '海报',
    '图标',
    '图片',
    '照片',
    '素材',
    '贴图',
    '音效',
    '音乐',
    '视频',
    '动画',
    '模型',
    '游戏',
    '项目',
    '工程',
    '仓库',
    '安装包',
    '补丁',
    '正则',
    '测试',
    '用例',
    '提示词',
    '算法',
    '数据库',
    '界面',
    '样式',
    '布局',
    '模板',
    '清单',
    '剧本',
    '文案',
    '文件',
    '逻辑',
    '规则',
    '判定',
    '\\b(?:code|script|plugin|program|software|app|tool|function|component|module|api|page|website|site|service|cli|config|configuration|doc|docs|document|report|table|chart|diagram|slide|slides|deck|cover|poster|icon|image|photo|asset|sprite|sound|music|video|animation|model|game|project|repo|repository|package|patch|regex|test|prompt|algorithm|database|ui|style|layout|template|file)\\b',
  ].join('|'),
  'i',
);

/** 使用／运维“别人做好的东西”的动作：没有造物信号时，命中即不算制作。 */
const INTENT_USAGE = new RegExp(
  [
    '安装',
    '重装',
    '装上',
    '装到',
    '装好',
    '装一下',
    '卸载',
    '下载',
    '部署',
    '配置',
    '设置',
    '启用',
    '禁用',
    '开启',
    '关闭',
    '启动',
    '运行',
    '跑一下',
    '打开',
    '登录',
    '注册',
    '购买',
    '订阅',
    '申请',
    '升级',
    '更新',
    '查看',
    '查询',
    '查一下',
    '检索',
    '搜索',
    '搜一下',
    '找一下',
    '看看',
    '\\b(?:install|uninstall|reinstall|download|deploy|configure|setup|enable|disable|launch|run|open|login|sign\\s*in|subscribe|upgrade|update)\\b',
  ].join('|'),
  'i',
);

// ───────────────────── 自动工具通道（标准 vs PTC）判定 ─────────────────────

/**
 * “这次任务像是批量型”的默认语义词：命中即判为 PTC（程序化工具调用）通道。
 *
 * 刻意**不**收录裸的「所有／每个／全部」：「所有问题」不是批量任务。
 * 真正的批量信号交给“候选目录实测文件数”兜底 ——
 * 例如「检查 configs/ 下的 JSON 文件」不含这些词，但 configs/ 里可能有 30 个文件。
 */
export const DEFAULT_BATCH_KEYWORDS = Object.freeze([
  '批量', '批处理', '批量处理', '遍历', '逐个', '逐一', '全量',
  '所有文件', '全部文件', '每个文件', '每一个文件', '每份文件',
  '多个文件', '多份文件', '若干文件', '多个目录',
  '统计', '汇总', '去重', '分类汇总', '归类',
]);

// ───────────────── “这次任务要不要接续以前的活儿” ─────────────────
//
// 2026-10-25：曾经在这里做过一版关键词判据（`DEFAULT_PRIOR_WORK_KEYWORDS` ＋ `needsPriorWork`），
// 想只对“要接续旧内容”的任务强提醒。**已删除**，原因（用户原话）：
//   “这些判据太窄了，用户不是 AI，表述千奇百怪，这些词难以命中；速查可是这个插件体系的底层逻辑。”
// 结论：速查提醒**只要是生产模式就每个任务都发**，不猜意图。
// 留个空段只是标记这段历史，避免以后有人又照着“加关键词”的思路重做一遍。

/**
 * 把一条被截短的候选，顺着原文往后“长”回磁盘上存在的完整路径。
 *
 * 为什么需要：token 字符类只能收下已知的字符。用户给一条中文目录名，里头可能还有
 * 全角括号、书名号、间隔点……漏一个就**在那一处截断**，而且截出来的上级目录往往真实存在，
 * 于是错得很安静（归档根悄悄差一层）。与其把标点一个个往字符类里加（永远漏），
 * 不如换个判据：**候选是原文的一段前缀，就往后再吃字符，吃到磁盘上不存在为止**。
 *
 * 取向：只在“候选能在原文里定位”时工作；吃不下（第一个字符就失败）就原样返回。
 *
 * @param text - 用户消息原文（或其中一行）。
 * @param candidate - 已经抽出来的候选（通常是被截短的那一段）。
 * @param exists - 存在性判定（注入以便单测，默认“都不存在”）。
 * @returns 最长的、磁盘上存在的、且仍是原文前缀的那一段。
 */
export function growToExistingPath(text, candidate, exists = () => false) {
  if (typeof text !== 'string' || typeof candidate !== 'string') return candidate;
  if (candidate.trim() === '' || text === '') return candidate;
  const probe = (value) => {
    try {
      return exists(value) === true;
    } catch {
      return false;
    }
  };
  // 同一段文字可能在消息里出现多次（「先看 D:\桌面 再归档 D:\桌面\优秀mod」）。
  // 逐个起点都试，取"长得最长"的那一条 —— 只用 indexOf 的第一个会漏掉后一个。
  let best;
  for (let start = text.indexOf(candidate); start >= 0; start = text.indexOf(candidate, start + 1)) {
    const limit = Math.min(text.length, start + 512);
    for (let end = start + candidate.length; end <= limit; end += 1) {
      const slice = text.slice(start, end);
      // 路径在原文里遇到换行/回车就停：跨行拼出来的东西不是路径
      if (/[\r\n]/.test(slice)) break;
      if (!probe(slice)) continue;
      if (best === undefined || slice.length > best.length) best = slice;
    }
  }
  return best === undefined ? candidate : best.replace(/[\\/]+$/, '');
}

/**
 * 把一条候选路径按“磁盘上真正存在的最长前缀”回退。
 *
 * 为什么需要：全角标点既可能是目录名的一部分（\`！A我的\`），也可能是句末标点
 * （\`…神临，对不对\`）。字符串级分不出这两者，只能拿磁盘去问。
 *
 * 取向：**起点必须命中**。候选本身不存在时原样返回 —— 那说明用户写的路径不对，
 * 该让后面按“未声明”处理，而不是把无关的上级目录认成归档根。
 *
 * @param candidate - 候选路径（绝对路径）。
 * @param exists - 存在性判定（注入以便单测，默认“都不存在”）。
 * @returns 存在的最长前缀；起点不命中则原样返回。
 */
export function trimToExistingPath(candidate, exists = () => false) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return candidate;
  const probe = (value) => {
    try {
      return exists(value) === true;
    } catch {
      return false;
    }
  };
  if (probe(candidate)) return candidate;
  for (let end = candidate.length - 1; end > 0; end -= 1) {
    if (/[\\/]/.test(candidate[end - 1])) continue;
    const head = candidate.slice(0, end).replace(/[\\/]+$/, '');
    if (head === '' || !probe(head)) continue;
    // 退化保护：回退到盘符根这一层不算命中，宁可原样返回让上层按“未声明”处理
    if (head.length < 4) return candidate;
    return head;
  }
  return candidate;
}

/**
 * 从任务描述里抽出“看起来是目录”的路径片段（字符串级，core 不碰文件系统）。
 *
 * 例：「检查 configs/ 下所有 JSON 文件」→ `['configs']`；
 * 「分析 D:\data\*.csv」→ `['D:\data']`；「看 logs/app.log」→ `['logs']`。
 *
 * @param text - 用户消息正文。
 * @returns 目录候选（去重；真正数文件数是 `apply.js` 的事）。
 */
export function extractCandidatePaths(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const found = new Set();
  // ⚠️ `:` 必须在字符类里（2026-10-15 修）。此前漏了冒号，`D:\data` 会被切成
  // `D` + `\data`，**盘符被丢掉** —— 相对路径看起来还对，绝对路径一律退化成
  // `\data` 这种空根路径，自动通道的目录探测与"本次指定的归档文件夹"都会失准。
  // 之所以长期没暴露：既有用例只测相对路径，没有一条绝对路径断言（本次补上）。
  // 2026-10-23 修：字符类补上全角「！」「：」「—」（U+FF01 / U+FF1A / U+2014）。
  // 此前缺这几类，中文目录名里的全角符号会把一条路径**拦腰截断**：
  // 「D:\桌面\优秀mod\！A我的\车万女仆」被切成「D:\桌面\优秀mod」，于是
  // 「本次指定的归档文件夹」抽成了一个磁盘上根本不存在的上级目录。
  // 全角标点也可能只是句末标点，所以尾巴交给 trimToExistingPath 按磁盘实际存在回退。
  const tokens = text.match(/[A-Za-z0-9_.\-\\/:!！：—\u4e00-\u9fa5]+/g) ?? [];
  for (const raw of tokens) {
    // URL 不是本机路径（`https://…` 含冒号后必然出现这个片段）。
    if (/:\/\//.test(raw)) continue;
    // 中文说明与路径会连成**一个** token（这个字符类同时收中文），例如
    // 「归档文件夹在D:\项目」整段是一个 token。从盘符处截断，丢掉前面的说明文字 ——
    // 否则 `looksLikePath` 会因为开头是中文而判它不是路径。
    const drive = /[A-Za-z]:[\\/]/.exec(raw);
    let token = drive !== null && drive.index > 0 ? raw.slice(drive.index) : raw;
    // 全角标点既可能是目录名的一部分（「！A我的」「——」「：」），也可能是行文标点
    // （「归档到 D:\目标！记得同步」）。字符串级分不清 ⇒ **这里不猜**，token 原样保留，
    // 由消费方拿磁盘裁决（trimToExistingPath：按存在的最长前缀回退）。
    // 代价：探测目录文件数时这类 token 会数到 0、退回原生通道 —— 失败方向是安全的（只是慢一点）。
    if (!/[\\/]/.test(token)) continue;
    const trailingSlash = /[\\/]+$/.test(token);
    let dir = token.replace(/[\\/]+$/, '');
    if (dir === '') continue;
    const wildcard = dir.search(/[*?]/);
    if (wildcard >= 0) {
      // 「logs/*.log」→ 取通配符之前的目录
      const before = dir.slice(0, wildcard);
      const cut = Math.max(before.lastIndexOf('/'), before.lastIndexOf('\\'));
      if (cut <= 0) continue;
      dir = before.slice(0, cut);
    } else if (trailingSlash) {
      // 「configs/」明确写成目录 → 直接用
    } else {
      const cut = Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\'));
      if (cut <= 0) continue;
      const tail = dir.slice(cut + 1);
      // 「lib/apply.js」是在指定**单个文件**，不是批量任务 → 丢弃整条候选
      if (/\.[A-Za-z0-9]{1,6}$/.test(tail)) continue;
    }
    if (dir.length > 240) continue;
    found.add(dir);
  }
  return [...found];
}

/**
 * 「本次消息指定了归档根」的判定窗口：归档关键词与路径之间允许的最大字符距离。
 *
 * 距离是**字符数**，不是词数：中文里「归档文件夹在」+ 路径 ≈ 6 个字符，
 * 而一句里同时提到两个目录时（「归档到 A，素材原在 B」）两者的距离差通常也够大。
 * 48 是实测挑的值：够认「这个插件的归档文件夹在 D:\…」，又不至于把
 * 「原始素材在 E:\…，回头归档」里的素材目录误收成归档根。
 */
export const DECLARED_ROOT_MAX_DISTANCE = 48;

/**
 * 「归档」前面紧挨着一个否定词吗（「不是归档文件夹」「并非归档」）。
 *
 * 2026-12-31 真机事故：异环会话的用户抱怨「这个记忆文件夹是什么情况？这是工作区不是
 * 归档文件夹啊 @D:\…\异环mod\记忆/」—— 一句抱怨让插件把工作区里那个误放的 `记忆`
 * 当成「本次消息指定」的归档根（提示词、记忆根、记住表全被带偏，真正在用的
 * `…\常规\自动钓鱼` 被挤掉）。**否定语境里的路径不是声明**。
 */
const ARCHIVE_NEGATION_TAIL = /(?:不是|并非|不算|不属于|而不是|不要|别把|别再|不该|不应该|别在|别放)[^。；;！!？?\n]{0,10}$/;

/** 一行里所有**肯定语境**的「归档」出现的位置（用于算最近距离）。 */
function archiveWordPositions(line) {
  const positions = [];
  const pattern = /归档/g;
  let match = pattern.exec(line);
  while (match !== null) {
    // 否定只看**本分句**（逗号/句号之后重算）：否则「不是归档 X，归档在 Y」里后一个
    // 正向出现会被前一个的「不是」误杀。
    const head = line.slice(0, match.index);
    const cut = Math.max(...['，', ',', '。', '；', ';', '！', '!', '？', '?', '、', '\n'].map((c) => head.lastIndexOf(c)));
    const clauseBefore = head.slice(cut + 1).slice(-16);
    if (!ARCHIVE_NEGATION_TAIL.test(clauseBefore)) positions.push(match.index);
    match = pattern.exec(line);
  }
  return positions;
}

/**
 * 从用户消息里抽出「本项目的归档文件夹」。
 *
 * 为什么要有这条：`archiveRoots` 是**配置**里的固定清单，而真实用法是
 * 「每开一个新项目，用户在第一条消息里顺手说一句『这个项目的归档文件夹在 X』」。
 * 只认配置的话，每开一个新项目都得改一次插件配置；用户的原话是
 * 「这插件应该是『要求 AI 使用指定的归档文件夹』而不是『使用固定的归档文件夹』」。
 *
 * 判定刻意保守（放宽闸门必须是窄口子）：
 *   - 只在**真实用户消息**上跑（调用方保证）；
 *   - 必须同一行出现「归档」字样 —— 只写路径不算；
 *   - 只认**绝对路径**（盘符 / UNC / POSIX 根，由 `looksLikePath` 判）；
 *   - 一行里若出现多个路径，只取**离「归档」最近**的那一个，且距离不超过
 *     {@link DECLARED_ROOT_MAX_DISTANCE} 个字符 —— 这样「归档到 A，素材在 B」只会收 A。
 *
 * @param text - 用户消息正文。
 * @returns 去重后的绝对路径列表（保持出现顺序）。
 */
export function extractDeclaredArchiveRoots(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('归档')) continue;
    const keywordPositions = archiveWordPositions(line);
    if (keywordPositions.length === 0) continue;

    let best;
    for (const candidate of extractCandidatePaths(line)) {
      if (!looksLikePath(candidate)) continue;
      const at = line.indexOf(candidate);
      if (at < 0) continue;
      let distance = Number.POSITIVE_INFINITY;
      for (const position of keywordPositions) {
        distance = Math.min(distance, Math.abs(position - at));
      }
      if (distance > DECLARED_ROOT_MAX_DISTANCE) continue;
      if (best === undefined || distance < best.distance) best = { path: candidate, distance };
    }
    if (best === undefined) continue;

    const normalized = best.path.replace(/[\\/]+$/, '');
    if (normalized !== '' && !found.includes(normalized)) found.push(normalized);
  }
  return found;
}

/**
 * 这条消息是否涉及“文件／目录”（自动通道只在这时才判定）。
 *
 * 判据从宽：有路径分隔符、有“名字.扩展名”、或出现文件类名词，都算。
 * 宁可多判一次（判定本身不花 token），也不要漏掉真正的批量任务。
 *
 * @param text - 用户消息正文。
 * @returns 涉及文件即 true。
 */
export function mentionsFiles(text) {
  if (typeof text !== 'string' || text.trim() === '') return false;
  if (/[\\/]/.test(text)) return true;
  if (/[\w\u4e00-\u9fa5-]+\.[A-Za-z0-9]{1,6}\b/.test(text)) return true;
  return /(?:文件|目录|文件夹|日志|表格|图片|照片|文档|素材|贴图|音效|截图|代码|脚本|数据|记录|一批|若干份|多份)/.test(text);
}

/**
 * 判定这次任务该走哪条工具通道。
 *
 * 判定顺序：
 *   ① 用户配置的 `ptcPatterns` 命中 → PTC；
 *   ② 批量语义词命中 → PTC；
 *   ③ 抽到目录候选 → `probe`（交给调用方实测文件数后再定）；
 *   ④ 其余 → 原生工具通道。
 *
 * @param text - 用户消息正文。
 * @param options - `keywords` 覆盖默认词表；`ptcPatterns` 追加“强制 PTC”正则。
 * @returns `{ channel, reason, matched, dirs, label }`，`channel` ∈ `'ptc'|'native'|'probe'`。
 */
export function detectAutoChannel(text, options = {}) {
  const keywords = Array.isArray(options.keywords) && options.keywords.length > 0
    ? options.keywords
    : DEFAULT_BATCH_KEYWORDS;
  const dirs = extractCandidatePaths(text);
  if (typeof text !== 'string' || text.trim() === '') {
    return { channel: 'native', reason: 'empty', dirs, label: '空消息：按原生工具通道' };
  }
  const userHit = firstUserPattern(text, Array.isArray(options.ptcPatterns) ? options.ptcPatterns : []);
  if (userHit !== undefined) {
    return { channel: 'ptc', reason: 'user-ptc', matched: userHit, dirs, label: `命中你配置的 PTC 正则「${userHit}」` };
  }
  const keyword = keywords.find((word) => typeof word === 'string' && word !== '' && text.includes(word));
  if (keyword !== undefined) {
    return { channel: 'ptc', reason: 'keyword', matched: keyword, dirs, label: `批量信号「${keyword}」` };
  }
  if (dirs.length > 0) {
    return { channel: 'probe', reason: 'dirs', dirs, label: `抽到 ${dirs.length} 个目录候选，待实测文件数` };
  }
  return { channel: 'native', reason: 'none', dirs, label: '没有批量信号：按原生工具通道' };
}

/**
 * 判定一条用户消息的制作意图，并给出**理由**（供测试、日志与自查工具展示）。
 *
 * 判定顺序（先命中先返回）：
 *   ① 用户自定义排除（`excludePatterns`，最高优先，可压过任何内置词表）
 *   ② 强造物动词 → 是制作
 *   ③ 纯问答 → 不是制作
 *   ④ 改造类动词 ＋ 交付物名词 → 是制作
 *   ⑤ 使用／运维类动作 → 不是制作
 *   ⑥ 用户自定义追加（`extraPatterns`）→ 是制作
 *   ⑦ 其余 → 不是制作
 *
 * @param text - 用户消息正文。
 * @param options - `extraPatterns` 追加“算制作”的正则；`excludePatterns` 追加“不算制作”的正则。
 * @returns 判定结果：`production` 为布尔值，另带 `reason`／`matched`／`label`（给人和日志看）。
 */
export function explainProductionIntent(text, options = {}) {
  const extraPatterns = Array.isArray(options.extraPatterns) ? options.extraPatterns : [];
  const excludePatterns = Array.isArray(options.excludePatterns) ? options.excludePatterns : [];
  if (typeof text !== 'string' || text.trim() === '') {
    return { production: false, reason: 'empty', matched: undefined, label: '空消息' };
  }

  const userExclude = firstUserPattern(text, excludePatterns);
  if (userExclude !== undefined) {
    return {
      production: false,
      reason: 'user-exclude',
      matched: userExclude,
      label: `命中你配置的排除正则「${userExclude}」`,
    };
  }

  const strong = matchOf(text, INTENT_STRONG);
  if (strong !== undefined) {
    return { production: true, reason: 'strong', matched: strong, label: `强造物动词「${strong}」` };
  }

  const question = matchOf(text, INTENT_QUESTION);
  if (question !== undefined) {
    return { production: false, reason: 'question', matched: question, label: `纯问答「${question}」` };
  }

  const weak = matchOf(text, INTENT_WEAK);
  const deliverable = matchOf(text, INTENT_DELIVERABLE);
  if (weak !== undefined && deliverable !== undefined) {
    return {
      production: true,
      reason: 'weak+deliverable',
      matched: weak,
      deliverable,
      label: `改造类动词「${weak}」＋交付物「${deliverable}」`,
    };
  }

  const usage = matchOf(text, INTENT_USAGE);
  if (usage !== undefined) {
    return {
      production: false,
      reason: 'usage',
      matched: usage,
      label: `使用／运维类动作「${usage}」——装／用别人做好的东西，不算制作`,
    };
  }

  const extra = firstUserPattern(text, extraPatterns);
  if (extra !== undefined) {
    return { production: true, reason: 'user-extra', matched: extra, label: `命中你追加的正则「${extra}」` };
  }

  return {
    production: false,
    reason: 'none',
    matched: undefined,
    label: weak === undefined
      ? '没有制作信号'
      : `只有改造类动词「${weak}」、没有具体交付物`,
  };
}

/**
 * 判断一条用户消息是否表达“制作”意图（旧签名，第 2 个参数仍是“追加为正制作”的正则列表）。
 *
 * @param text - 用户消息正文。
 * @param extraPatterns - 配置里追加的正则字符串。
 * @param excludePatterns - 配置里追加的“不算制作”正则字符串。
 * @returns 命中即 true。
 */
export function detectProductionIntent(text, extraPatterns = [], excludePatterns = []) {
  return explainProductionIntent(text, { extraPatterns, excludePatterns }).production;
}

/** 正则命中就返回命中文本，否则 undefined。 */
function matchOf(text, regex) {
  const match = regex.exec(text);
  return match === null ? undefined : match[0];
}

/** 依次试用户写的正则；命中返回该正则原文，非法正则忽略（不让插件装载失败）。 */
function firstUserPattern(text, patterns) {
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern, 'i').test(text)) return pattern;
    } catch {
      // 用户写的正则不合法：忽略它，不要让插件装载失败。
    }
  }
  return undefined;
}

/** 从一条 user 消息的内容块里取出全部文本。 */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// ───────────────────────────── 已绑定归档根（持久化） ─────────────────────────────

/**
 * 把 `键=路径` 形式的条目解析成 `[{ key, root }]`。
 *
 * 按**第一个** `=` 切：键（会话 ID / 工作目录）里一般不含 `=`，而路径里**可能**含
 * （`D:\a=b\c` 这种目录名），按最后一个 `=` 切就会把路径切坏 —— 2026-10-23 的用例当场撞出来。
 * 取舍：**键里不许出现 `=`**（真出现了，路径里含 `=` 的那种写法会让位给键，属已知限制；
 * 工作目录里带 `=` 时改用 `archiveRootBySession`，那个键是 UUID，绝不含 `=`）。
 * 缺 `=`、键为空、路径为空的条目**直接跳过**（配置写错不该让闸门乱认根）。
 *
 * @param entries - 配置里那一项（字符串数组）。
 * @returns 解析结果，保持原顺序。
 */
export function parseRootEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const parsed = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const text = entry.trim();
    if (text === '') continue;
    const at = text.indexOf('=');
    if (at <= 0) continue;
    const key = text.slice(0, at).trim();
    const root = text.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    if (key === '' || root === '') continue;
    parsed.push({ key, root });
  }
  return parsed;
}

/**
 * 从「已绑定归档根」里找这个会话该用哪个根。
 *
 * 顺序：先按会话 ID 精确匹配，再按工作目录匹配（工作目录的键按 {@link normalizePath} 比较，
 * 所以斜杠方向与大小写不同也算同一个）。**按会话 ID 的优先** —— 它更具体。
 *
 * @param config - 归一化配置。
 * @param options - `{ sessionId, cwd }`，都可缺省。
 * @returns `{ root, source }`；一处都没命中时返回 undefined。
 */
export function boundArchiveRoot(config, options = {}) {
  if (config === undefined || config === null) return undefined;
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
  const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : '';

  if (sessionId !== '') {
    for (const entry of parseRootEntries(config.archiveRootBySession)) {
      if (entry.key === sessionId) return { root: entry.root, source: 'archiveRootBySession' };
    }
  }
  if (cwd !== '') {
    const normalizedCwd = normalizePath(cwd);
    for (const entry of parseRootEntries(config.archiveRootByWorkspace)) {
      if (normalizePath(entry.key) === normalizedCwd) {
        return { root: entry.root, source: 'archiveRootByWorkspace' };
      }
    }
  }
  return undefined;
}

// ──────────────────────────── 会话 id 归一化 ────────────────────────────

/**
 * DSH 的会话 id 有**两种形态**，指同一个会话：
 *   · `session-<uuid>`（44 字符，带前缀，来自 `agent.session.id`）
 *   · `<uuid>`（36 字符，裸 UUID，来自 `agent.id` 或会话列表）
 *
 * 不归一化就会出现"设置写在一份、运行时读另一份"：档位看着开了，闸门却不生效
 * （2026-11-22 用户报的"三项都开了却像没开"）。统一成**裸 UUID**。
 */
export function canonicalSessionId(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (text === '') return '';
  const matched = /^session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(text);
  return matched !== null ? matched[1] : text;
}

// ───────────────────────────── 路径判定 ─────────────────────────────

/** 比较路径用的归一形式：统一斜杠、去掉结尾斜杠、Windows 下大小写不敏感。 */
export function normalizePath(value) {
  if (typeof value !== 'string') return '';
  let path = value.trim().replace(/^["']|["']$/g, '');
  if (path === '') return '';
  path = path.replace(/\\/g, '/');
  path = path.replace(/\/+$/, '');
  if (path === '') path = '/';
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/** 归一化路径的目录部分；`/a.md` 这类没有目录的返回空串。 */
function dirOfPath(normalizedPath) {
  const index = normalizedPath.lastIndexOf('/');
  return index <= 0 ? '' : normalizedPath.slice(0, index);
}

/** 取路径的文件名部分（内部先归一化）。 */
function basenameOf(value) {
  const normalized = normalizePath(value);
  if (normalized === '') return '';
  return normalized.split('/').pop() ?? '';
}

/**
 * 目标路径是否落在某个归档根目录之下（含根本身）。
 *
 * @param target - 待判定路径。
 * @param roots - 归档根目录列表。
 * @returns 命中的归档根（原样返回），否则 undefined。
 */
export function matchArchiveRoot(target, roots) {
  const normalized = normalizePath(target);
  if (normalized === '') return undefined;
  for (const root of roots) {
    const normalizedRoot = normalizePath(root);
    if (normalizedRoot === '') continue;
    if (normalized === normalizedRoot || normalized.startsWith(`${normalizedRoot}/`)) return root;
  }
  return undefined;
}

/** 路径是否看起来是绝对路径（Windows 盘符、UNC、POSIX 根）。 */
export function looksLikePath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return false;
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('/') || trimmed.startsWith('file:');
}

/**
 * 从工具参数里收集“像路径”的字符串。
 * 只认配置里列出的参数名（默认 file_path/path/target/…），字符串数组会被展开。
 *
 * @param args - 工具调用参数。
 * @param keys - 参数名列表。
 * @returns 去重后的路径候选。
 */
export function collectArgumentPaths(args, keys) {
  if (!isPlainObject(args)) return [];
  const found = [];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string') {
      if (looksLikePath(value)) found.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && looksLikePath(item)) found.push(item);
    }
  }
  return [...new Set(found)];
}

// ───────────────────────────── 危险删除识别 ─────────────────────────────

/**
 * 可能造成“直接删掉、绕过回收站”的删除写法。
 * 命中即拦截，并给出回收站替代命令。
 *
 * 取向：**宁可误拦，不可漏检** —— 漏检的代价是文件被永久删除（不可逆），
 * 误拦的代价只是把那一句换成回收站写法（可逆）。但它终究只是**文本匹配**，
 * 所以连“注释里写到 Remove-Item”也会被拦（已知代价，拒绝信息里已写明“只需改那一句”）。
 *
 * 2026-10-14 补漏（隐藏 bug 审计）：原表只覆盖 cmd / PowerShell 系写法，把三类
 * 真会抹掉文件的写法漏在外面 ——
 *   ① `find … -delete`；② Python 的 `shutil.rmtree` / `os.remove` / `os.unlink`；
 *   ③ `robocopy /MIR`（镜像同步会把目标侧的“多余”文件删掉）。
 */
const DESTRUCTIVE_DELETE = new RegExp(
  [
    // ── cmd / PowerShell 命令名（需要前缀分隔符，避免把路径里的 `rm` 当命令）──
    // 2026-11-02 修：原来只认裸命令名，`/bin/rm`、`powershell -c "... Remove-Item ..."`
    // 这类前缀写法全漏（`(?:^|[\s;&|(=])` 后面直接就是 `rm` 才算）。
    // 现在允许一层路径前缀（`/bin/rm`、`C:\Windows\System32\rm.exe`），
    // 也不再把「引号内嵌命令」当作看不见 —— 只要文本里出现就拦（宁可误拦）。
    // 2026-11-02 第二轮补：前缀字符集加入反引号 `` ` ``，否则 `` `rm -rf x` ``（命令替换）会漏。
    '(?:^|[\\s;&|(="\'`])(?:[\\w./\\\\-]*[\\\\/])?(?:del|erase|rd|rmdir|rm|remove-item|ri)\\b',
    '\\bClear-Content\\b',

    // ── .NET 静态/实例删除 ──
    // 2026-11-02 修：原写法 `\bFile\.Delete\b` 匹配不到真实语法。
    // PowerShell 实际写法是 `[System.IO.File]::Delete(...)`、`[System.IO.Directory]::Delete(...)`，
    // 所以要用 `]::` 或 `.` 两种分隔，并且允许 `System.IO.` 前缀与 `FileInfo`/`DirectoryInfo`。
    // 2026-11-02 第二轮补：`System.IO.File::Delete("x")` 这种**不带方括号**的写法也合法，
    // 且 `::` 两侧可以没空格。原来的 `(?:\\]\\s*::|\\.)` 要求前面必须有 `]`，漏掉了这种。
    '\\b(?:File|Directory|FileInfo|DirectoryInfo)\\s*(?:\\]?\\s*::|\\.)\\s*Delete\\b',
    // 变量/对象上的 `.Delete()`（$f.Delete()、$dir.Delete()、Get-Item x | %{ $_.Delete() }）
    '\\.\\s*Delete\\s*\\(',
    // 2026-11-02 第二轮补：C# / Java 风格静态调用（`File.Delete(path)`、`Files.delete(p)`）
    '\\bFiles\\s*\\.\\s*delete\\b',
    '\\bFileUtils\\s*\\.\\s*rm(?:_rf|_r)?\\b', // ruby
    '\\bstd\\s*::\\s*fs\\s*::\\s*remove_(?:file|dir|dir_all)\\b', // rust
    '\\bos\\s*\\.\\s*Remove\\b', // go（大写 R）
    '\\bFormat-Volume\\b',
    '\\bClear-Disk\\b',
    '\\bdiskpart\\b',
    '\\bformat\\s+[a-z]:', // cmd `format D: /q`（2026-11-02 补）
    '\\bgit\\s+clean\\b',
    '\\bgit\\s+rm\\b', // 2026-11-02 补

    // ── Python ──
    '\\bshutil\\s*\\.\\s*rmtree\\b',
    '\\bos\\s*\\.\\s*(?:remove|unlink|rmdir)\\b', // 2026-11-02 补 rmdir
    // pathlib：`Path('x').unlink()`、`p.unlink()`、`p.rmdir()`
    // 变量名不可知，所以只认方法名 —— 这是「宁可误拦」的取舍。
    '\\.\\s*unlink\\s*\\(',
    '\\.\\s*rmdir\\s*\\(',
    '\\bos\\.rmdir\\b',

    // ── Node.js fs ──
    // 2026-11-02 补：原来完全没有覆盖 Node 的删文件 API。
    '\\b(?:unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|remove)\\s*\\(', // fs.unlink(...) / fs.rmSync(...)
    '\\bfs\\s*\\.\\s*promises\\s*\\.\\s*(?:unlink|rm|rmdir)\\b',
    '\\bfs\\s*\\.\\s*(?:unlink|rm|rmdir)(?:Sync)?\\b',
    '\\bDeno\\s*\\.\\s*(?:remove|removeSync)\\b', // 2026-11-02 补
    '\\bBun\\s*\\.\\s*(?:file|write)\\b\\s*\\(?[^\\n]*unlink', // 少见，兜底

    // ── Unix 命令 ──
    '\\bfind\\b[^\\n|;]*?\\s-delete\\b',
    '\\bfind\\b[^\\n|;]*?-exec\\s+(?:[\\w./\\\\-]*[\\\\/])?rm\\b', // 2026-11-02 补 find -exec rm
    '\\bunlink\\b', // `unlink x.txt` / perl `unlink 'x'`（2026-11-02 补）
    '\\btruncate\\b[^\\n|;]*?\\s-s\\s*0\\b', // 2026-11-02 补：truncate -s 0 等价清空
    '\\bsrm\\b', // 2026-11-02 补：安全删除工具

    // ── 同步工具（会删目标端多余文件）──
    '\\brobocopy\\b[^\\n|;]*?\\/(?:mir|purge)\\b', // 2026-11-02 补 /PURGE
    '\\brsync\\b[^\\n|;]*?--(?:delete|delete-after|delete-before|delete-during|delete-excluded)\\b', // 2026-11-02 补
    // 2026-11-02 第二轮补：`dd of=/dev/sdX` 覆盖整盘（不可逆，且远比删文件严重）
    '\\bdd\\b[^\\n|;]*?\\bof\\s*=\\s*\\/dev\\/',
  ].join('|'),
  'i',
);

/**
 * 把命令里的**字面量正文**抹掉，只留"命令骨架"。
 *
 * 为什么需要（2026-11-23 用户实测）：用 `pwsh` 写文件时常用 here-string
 *（`Set-Content -Value @'…'@`），里面整篇都是文档/脚本正文。旧闸门对全文做文本匹配，
 * 于是**正文里只要出现 `remove`、`fs.unlink` 这类词，整个写入就被拒** —— 用户原话
 *「经常误拦一些带有 remove 的代码写入」。删掉的是"提到删除"，不是"执行删除"。
 *
 * 取舍：真实删除语句本身就在骨架里（`Remove-Item 'x'`、`fs.unlinkSync(x)` 都不在引号内），
 * 照旧命中；而 `'fs.unlink' + 'Sync'` 这种拆词写法本就允许（拒绝信息里教的就是它）。
 */
function stripLiterals(text) {
  return text
    // PowerShell here-string：@'…'@ / @"…"@（成对出现）
    .replace(/@(['"])[\s\S]*?\1@/g, ' ')
    // 单引号字面量（PS 里用 '' 转义）
    .replace(/'(?:[^']|'')*'/g, "''")
    // 双引号字面量（反引号转义）
    .replace(/"(?:[^"`]|`[\s\S])*"/g, '""');
}

/**
 * 文本里是否包含危险删除写法。
 *
 * @param command - 命令或代码文本。
 * @returns 命中的写法，或 undefined。
 */
export function detectDestructiveDelete(command) {
  if (typeof command !== 'string' || command.trim() === '') return undefined;
  const direct = DESTRUCTIVE_DELETE.exec(command);
  if (direct === null) return undefined;
  // 命中只在字面量里 ≠ 真的会删：除非这条命令是把字符串**交给 shell 执行**
  //（`pwsh -Command "Remove-Item x"` / `cmd /c "del x"`，那种情况必须照拦）。
  const launchesShell = /(?:^|[\s;&|])(?:pwsh|powershell|cmd|python[0-9.]*|node|ruby|perl|php|deno|bun)(?:\.exe)?\s+(?:-command|-c|--eval|-e|\/c)\b/i.test(command);
  if (launchesShell) return direct[0].trim();
  const hit = DESTRUCTIVE_DELETE.exec(stripLiterals(command));
  return hit === null ? undefined : hit[0].trim();
}

/** 回收站替代命令（按删除对象是文件还是目录分开给，避免让模型猜）。 */
export const RECYCLE_HINTS = Object.freeze({
  general: [
    '# 文件：',
    "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('C:\\完整\\路径\\文件.txt','OnlyErrorDialogs','SendToRecycleBin')",
    '# 目录（递归）：',
    "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('C:\\完整\\路径\\目录','OnlyErrorDialogs','SendToRecycleBin')",
    '# 先确认、再删除；目录需要 DeleteDirectory 的重载，DeleteFile 不能删目录。',
  ].join('\n'),
});

// ───────────────────────────── 事后巡检 ─────────────────────────────

/** “这条结论其实没把握”的信号词。 */
const HEDGE = /(?:大概|大约|可能|也许|应该|似乎|估计|不确定|不一定|不太清楚|记不清|依稀|推测|猜)/;
/** 已经被显式标注过的写法，出现其一就不算漏标。 */
const HEDGE_LABEL = /(?:不一定准确|不保证准确|不确定|未经核实|未核实|待核实|存疑|瞎猜|猜测|暂时不知晓|暂时不确定|无法确认|不能确认|置信度|把握不大|需要用户确认|待确认)/;
/** 指向“外部权威”的说法：这种句子本身不算没把握。 */
const EXTERNAL_AUTHORITY = /(?:官方|文档|规范|源码|报错|链接|引用|测试结果|实测|按\s*README|依据)/;
/** 明显在讨论“英文术语/文件名/代码”的句子，不算思考语言违规。 */
const CONCEPT_QUOTE = /(?:这个|该|所谓|叫做|称为|即|也就是|原名|文件名|函数名|变量名|接口名|字段名|命令名|术语|关键词|专有名词|标识符|类名|包名|路径名)/;

/** 英文思考的判定：第一人称推理口吻，而不是“引用一个英文词”。 */
const ENGLISH_THINKING = [
  /\b(?:let me|let's|i need to|i should|i will|i'll|i can|i have to|i want to|i think|i see|i notice|we need|we should|we can|the user (?:wants|asked|said)|the task|looking at|based on the (?:above|context)|first,? i|next,? i|then,? i|in summary)\b/i,
  /\b(?:however|therefore|because|although|so that|which means)\b/i,
];

/**
 * 对一段模型输出做三种巡检。
 * 返回的是“建议补充什么”，不是判决；调用方据此追加一条提示。
 *
 * @param text - 模型可见的输出文本。
 * @param options - `requireOptions` 为 true 时检查“是否给了多选项”。
 * @returns 命中的巡检项列表。
 */
export function inspectOutput(text, options = {}) {
  const findings = [];
  if (typeof text !== 'string' || text.trim() === '') return findings;

  for (const raw of splitSentences(text)) {
    const sentence = raw.trim();
    if (sentence === '') continue;
    if (!HEDGE.test(sentence)) continue;
    if (HEDGE_LABEL.test(sentence)) continue;
    if (EXTERNAL_AUTHORITY.test(sentence)) continue;
    findings.push({ kind: 'unlabeled-hedge', excerpt: clip(sentence, 120) });
    break;
  }

  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  for (const line of lines) {
    if (CONCEPT_QUOTE.test(line)) continue;
    if (ENGLISH_THINKING.some((pattern) => pattern.test(line))) {
      findings.push({ kind: 'english-thinking', excerpt: clip(line, 120) });
      break;
    }
  }

  if (options.requireOptions === true && !hasOptionList(text)) {
    findings.push({ kind: 'missing-options', excerpt: clip(lines[0] ?? '', 120) });
  }

  return findings;
}

/** 输出里是否给出了“多选项 + 各自效果”。 */
export function hasOptionList(text) {
  if (typeof text !== 'string') return false;
  const markers = text.match(/(?:^|\n)\s*(?:[-*]\s*)?(?:选项|方案|Option|方案\s*[A-Za-z一二三])/gi);
  if (markers !== null && markers.length >= 2) return true;
  return /(?:^|\n)\s*(?:[-*]|\d+[.、)]|[A-DＡ-Ｄ][.、)])\s*\S+/g.test(text) && (text.match(/(?:^|\n)\s*(?:[-*]|\d+[.、)]|[A-DＡ-Ｄ][.、)])/g) ?? []).length >= 2;
}

/** 这一轮是否“在拿不准 / 需要用户拍板”，用来决定要不要要求列选项。 */
export function needsOptions(text) {
  if (typeof text !== 'string') return false;
  return /(?:需要(?:你|您)(?:来)?(?:确认|决定|选择|拍板)|请你(?:来)?(?:确认|决定|选择)|要不要|选哪|用哪种|两种(?:做法|方案)|几种(?:做法|方案)|哪个更|你(?:更)?倾向|请(?:你|您)?选)/.test(text);
}

function splitSentences(text) {
  return text.split(/(?<=[。！？!?；;\n])/);
}

function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

// ───────────────────────── 语言闸门（第 9 条：说中文）─────────────────────────

/** 汉字字符（含扩展 A 区与兼容区）。 */
const HAN_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
/** 连续的汉字串：用作切分符，切出来的每一段就是“不含汉字的连续区段”。 */
const HAN_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
/** 拉丁字母词。 */
const LATIN_WORD = /[A-Za-z][A-Za-z'’-]*/g;
/**
 * 「文件名带扩展名」的正则：识别 `foo.js`、`a.b/c.json` 这类固定概念并剔除。
 *
 * ⚠️ 单独提成常量只是为了在 `stripNonProse` 里做**带条件**的替换
 * （见那里的性能注释：`[\w.-]+` 在无空白的超长 token 上会超线性退化）。
 * 改这条正则时务必确认 `stripNonProse` 的 `includes('.')` 预筛仍然成立 ——
 * 该预筛的前提是「匹配里必须含 `.`」。
 */
const EXT_NAME_RULE = /[\w.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|json|yml|yaml|md|txt|py|ps1|sh|exe|dll|asar|log|zip|png|jpg|jpeg|webp|gif|svg|css|html)\b/gi;

/**
 * 剔除“本身非中文的固定概念”，再做语言判定。
 * 第 9 条明确豁免文件名、代码标识符这类固定概念，
 * 所以先把它们清掉，避免把“中文里夹了英文术语”误判成英文思考。
 *
 * @param text - 原始文本（思考块或回复块）。
 * @returns 只剩自然语言部分的文本。
 */
export function stripNonProse(text) {
  if (typeof text !== 'string') return '';
  let out = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\b(?:https?|file):\/\/\S+/gi, ' ')
    .replace(/\b[A-Za-z]:\\[^\s，。；、）)】]+/g, ' ')
    .replace(/(?:^|[\s（(])\/(?:[\w.-]+\/)+[\w.-]*/g, ' ');
  // 2026-10-16 修（性能）：下面这条"扩展名"正则要求匹配里**必须出现 '.'**，
  // 但它的 `[\w.-]+` 在"几十 KB 且不含空白的单一 token"上会退化成超线性
  // （实测 50K→1.4s、100K→5.5s、200K→26s），而本函数跑在语言闸门的每条消息
  // 路径上（apply.js 的 session/event 流式事件），一旦命中就冻住宿主事件循环。
  // 先做一次廉价的 includes('.') 预筛：不含点号的文本，这条正则**必然匹配不到**，
  // 跳过它与执行它结果逐字符相同（见下方同源注释与回归）。
  if (out.includes('.')) out = out.replace(EXT_NAME_RULE, ' ');
  return out
    .replace(/\b[\w-]*(?:_[\w-]+|::)[\w-]*\b/g, ' ')
    .replace(/\b\w+\.\w+\(/g, ' ');
}

/**
 * 语言判定：这段文本是不是“以拉丁字母（英文）为主”。
 *
 * 判定刻意宽松 —— 中文回答里夹英文术语、引用、路径都不算违规；
 * 只有“去掉代码／路径／专名之后仍然成篇英文”才判为违规。
 *
 * @param text - 待判定文本。
 * @param options - 阈值：minWords（英文词数下限）、maxHanRatio（汉字占比下限）。
 * @returns 违规详情；不违规或样本不足时返回 undefined。
 */
export function detectScriptViolation(text, options = {}) {
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  const minWords = options.minWords ?? 12;
  const maxHanRatio = options.maxHanRatio ?? 0.15;
  const prose = stripNonProse(text);
  const han = (prose.match(HAN_CHAR) ?? []).length;
  const words = prose.match(LATIN_WORD) ?? [];
  const excerptOf = (value) => clip(value.replace(/\s+/g, ' ').trim(), 120);

  // ① 最长“不含汉字的连续区段”——中文句子里夹一整句英文，靠这一条抓。
  //    只看到一小段英文就报，会误伤术语与引用，所以要求它长到像一句话（≥ minWords 个词）。
  let longestCount = 0;
  let longestText = '';
  for (const segment of prose.split(HAN_RUN)) {
    const count = (segment.match(LATIN_WORD) ?? []).length;
    if (count > longestCount) {
      longestCount = count;
      longestText = segment;
    }
  }
  if (longestCount >= minWords) {
    return {
      han,
      latin: words.length,
      ratio: han === 0 ? 0 : han / (han + words.length),
      excerpt: excerptOf(longestText),
    };
  }

  // ② 整体比例——去掉代码与专名之后仍然成篇英文。
  if (han === 0) return undefined;
  const total = han + words.length;
  if (total < 12) return undefined;
  const ratio = han / total;
  if (ratio >= maxHanRatio) return undefined;
  return { han, latin: words.length, ratio, excerpt: excerptOf(prose) };
}

/**
 * 对一条 assistant 消息做语言巡检：思考块与回复块分开判定。
 *
 * 分开是必要的 —— “思考用英文但回答用中文”和“回答直接甩英文”是两种毛病，
 * 纠正语也要给得不一样。
 *
 * @param blocks - assistant 消息的 content 块数组。
 * @param options - 阈值（透传给 detectScriptViolation）。
 * @returns 命中的项，kind 为 'reasoning' 或 'text'。
 */
export function inspectScript(blocks, options = {}) {
  const findings = [];
  if (!Array.isArray(blocks)) return findings;
  const reasoning = blocks
    .filter((block) => block?.type === 'reasoning' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  const visible = blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  const reasoningHit = detectScriptViolation(reasoning, options);
  if (reasoningHit !== undefined) findings.push({ kind: 'reasoning', ...reasoningHit });
  // 中转站可能把思考标签直接塞进 text；闭合与未闭合的标签都要识别，
  // 但不能把其中的英文草稿升级成取消工具的理由。
  const leakedReasoning = [];
  const reply = visible.replace(/<(think|thinking|analysis)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/gi,
    (_, tag, body) => { leakedReasoning.push(body); return ' '; });
  const leakedHit = detectScriptViolation(leakedReasoning.join('\n'), options);
  if (leakedHit !== undefined && reasoningHit === undefined) findings.push({ kind: 'reasoning', ...leakedHit });
  // 可见回复沿用调用方的阈值（默认 12 词）。不要在这里擅自降低阈值：
  // 低阈值会让正常的中英混排回复被反复判违规 → 每轮插纠正消息 → 反而打扰模型干活。
  const visibleHit = detectScriptViolation(reply, options);
  if (visibleHit !== undefined) findings.push({ kind: 'text', ...visibleHit });
  return findings;
}

// ───────────────────────────── 记忆巡检 ─────────────────────────────

/**
 * 判断一次写入是不是“在压缩/改写记忆文件”。
 * 经验之谈第 4 条：压缩前必须先把完整版另存一份，并指出保存位置。
 *
 * @param target - 写入目标路径。
 * @param memoryFiles - 四个记忆文件名。
 * @returns 命中的记忆文件名，或 undefined。
 */
export function looksLikeMemoryRewrite(target, memoryFiles = DEFAULT_MEMORY, backupMarker = '未压缩完整档') {
  const normalized = normalizePath(target);
  if (normalized === '') return undefined;
  const base = normalized.split('/').pop() ?? '';
  // 完整档是第 4 条**要求产出**的东西，不是记忆正文：不豁免它就会**死锁** ——
  // 写完整档被误判成"改写记忆"，于是又要求先有完整档，永远过不了闸门。
  // （完整档的名字天然以本子名开头，例如「速查记忆-未压缩完整档-….md」。2026-10-11 实测踩到。）
  // 大小写不敏感：normalizePath 在 Windows 下会把路径整体小写，而 marker 可能含大写英文。
  if (backupMarker !== '' && base.toLowerCase().includes(backupMarker.toLowerCase())) return undefined;
  for (const key of MEMORY_ORDER) {
    const name = normalizePath(memoryFiles[key] ?? '');
    if (name === '') continue;
    if (base === name || base.startsWith(name.replace(/\.md$/, ''))) return memoryFiles[key];
  }
  return undefined;
}

/**
 * 会话是否已经建立了记忆四件套（按已知路径集合判定）。
 *
 * @param knownPaths - 本会话已知存在的路径集合（绝对路径字符串）。
 * @param archiveRoot - 会话归档根。
 * @param memoryFiles - 四个记忆文件名。
 * @returns 每个本子是否存在。
 */
export function memoryPresence(knownPaths, archiveRoot, memoryFiles = DEFAULT_MEMORY) {
  const set = new Set([...knownPaths].map((path) => normalizePath(path)));
  const result = {};
  for (const key of MEMORY_ORDER) {
    const name = normalizePath(memoryFiles[key]);
    if (name === '') {
      result[key] = false;
      continue;
    }
    const candidates = memoryCandidates(archiveRoot, memoryFiles[key]);
    result[key] = candidates.some((candidate) => set.has(candidate));
  }
  return result;
}

/**
 * 把归档根下**实际存在**的记忆文件路径补进已知集合（就地补充）。
 *
 * 为什么需要它：`knownPaths` 只记录**本会话**观察到的写入，而四个本子往往是
 * **之前的会话**建立的 —— 不补这一刀，每个新会话都会误报"四件套缺三个"，
 * 甚至诱导模型去重建、覆盖已有内容（2026-10-11 实测踩到）。
 *
 * @param knownPaths - 已知路径集合（Set，会被就地补充）。
 * @param archiveRoot - 归档根。
 * @param memoryFiles - 四个记忆文件名。
 * @param exists - 存在性判定（注入以便单测，默认"都不存在"）。
 * @returns 这次补进去的路径条数。
 */
export function hydrateMemoryPaths(knownPaths, archiveRoot, memoryFiles = DEFAULT_MEMORY, exists = () => false) {
  let added = 0;
  for (const key of MEMORY_ORDER) {
    for (const candidate of memoryCandidates(archiveRoot, memoryFiles[key])) {
      if (knownPaths.has(candidate)) continue;
      let present = false;
      try {
        present = exists(candidate) === true;
      } catch {
        present = false;
      }
      if (!present) continue;
      knownPaths.add(candidate);
      added += 1;
    }
  }
  return added;
}

/**
 * 一个记忆文件的**规范位置**（两个）：`归档根/名字` 与 `归档根/记忆/名字`。
 *
 * 只在两个规范位置里认，不做“任何目录下的同名文件都算”的模糊匹配 ——
 * 后者会把 `D:\随便\速查记忆.md` 也算成这个项目的记忆本。
 *
 * @param archiveRoot - 会话归档根。
 * @param memoryName - 记忆文件名（如 `速查记忆.md`）。
 * @returns 归一化后的候选路径数组（可能为空）。
 */
export function memoryCandidates(archiveRoot, memoryName) {
  if (typeof memoryName !== 'string' || memoryName.trim() === '') return [];
  if (typeof archiveRoot !== 'string' || archiveRoot.trim() === '') return [];
  const name = normalizePath(memoryName);
  const direct = normalizePath(joinPath(archiveRoot, memoryName));
  const nested = direct === ''
    ? ''
    : normalizePath(joinPath(dirOfPath(direct), `${MEMORY_SUBDIR}/${memoryName}`));
  const out = [];
  for (const candidate of [direct, nested]) if (candidate !== '' && !out.includes(candidate)) out.push(candidate);
  return out;
}

/**
 * 路径是否指向“速查记忆文件”（只看文件名，不限定目录）。
 *
 * 用途：判断一次工具调用是不是“在读／写速查记忆”。
 *
 * ⚠️ 2026-10-14 审计记录（**查过，结论是不改**）：`速查记忆-未压缩完整档-….md`
 * 虽然名字里带 `-未压缩完整档`，但**它的内容就是速查全文**，
 * 读它＝读过速查、写它＝写过速查，所以这里**应该**判 true。
 * 这与 `wasWrittenBefore`（那里要把完整档排除，因为它判的是“**本子正文**是否被改写”）
 * 是**两个不同的问题**，别一概而论。`test/run.mjs` 第 338 行有对应用例锁住这个行为。
 *
 * @param target - 待判定路径。
 * @param memoryFiles - 四个记忆文件名。
 * @returns 命中返回 true。
 */
export function isQuickRef(target, memoryFiles = DEFAULT_MEMORY) {
  const base = basenameOf(target);
  const name = normalizePath(memoryFiles?.quick ?? '');
  if (base === '' || name === '') return false;
  return base === name || base.startsWith(name.replace(/\.md$/, ''));
}

/** 拼路径（只做字符串拼接，统一用当前平台分隔符）。 */
export function joinPath(root, name) {
  if (typeof root !== 'string' || root.trim() === '') return name ?? '';
  const base = root.replace(/[\\/]+$/, '');
  return `${base}${process.platform === 'win32' ? '\\' : '/'}${name}`;
}

/**
 * 安全转文本：`String(value)` 的等价物，只多兜一种情况。
 *
 * 为什么需要它（2026-12-13 极端输入审计，工具 `tools/_fuzz-pure.mjs` 查出）：
 *   `String(Object.create(null))` 会抛 `TypeError: Cannot convert object to primitive value`
 *   —— 没有原型的对象既没有 `toString` 也没有 `valueOf`，转原始值直接失败。
 *   真实链路里这种对象来自「自己造的字典」（例如 `local-search.js` 的 `vocab`），
 *   一旦哪一环把它当文本传进 `tokenize`／`weightedLen`／`askKey`，
 *   报出来的是一句和真因毫无关系的 TypeError，排查要重走一遍（和 constructor 那个坑同型）。
 *
 * 语义刻意与 `String()` **完全一致**（不做 `null`→`''` 这类改写，那会悄悄改变已有行为），
 * 只把"本来就该抛"的那一类换成空串：转不动的值当成"没有文本"，比打死整条调用链好。
 */
export function toText(value) {
  if (typeof value === 'string') return value;
  try { return String(value); } catch { return ''; }
}
