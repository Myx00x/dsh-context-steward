/**
 * opencode-go 思考泄露纠正（2026-12-16 真机事故）。
 *
 * 事故现象：deepseek-v4.1-flash（opencode-go）的 assistant 消息里，本该在
 * `reasoning` 字段的思考，被上游分两段发：先 `reasoning` 一小段，后续思考切到
 * `delta.content`（正文），并在最后吐一个 `＜/think＞` 收尾标签。会话里存成
 * 一个长 text 块（实测 3k~10k 字），折叠层按字段把它当正文 → 思考占比/折叠判定全错，
 * 且正文里的标签样例留在上下文会继续诱发模型模仿（自我强化）。
 *
 * 因果链（实测时间线）：上下文先出现 ＜think＞/＜/think＞ 标签样本 → 模型开始把
 * 思考写进 content 并以 ＜/think＞ 收尾。所以这里做两处纠正：
 *   ① 响应侧（本文件）：llm/stream waterfall 包装 opencode-go 的块流。流过的
 *      text-delta 原样放行（绝不缓冲，SSE 不卡）；只把 block-end 的 text 块
 *      命中泄露特征时改成 reasoning 块（BlockAssembler 以 block-end.block 为准，
 *      并据此组装 assistant/message 的 content）。
 *   ② 请求侧（proxy-fold 的 foldBody 调 `normalizeOcgLeakMessage`）：历史消息里
 *      已经存成正文的泄露段挪进 reasoning_content，按思考口径统计/折叠。
 *
 * 判据要**保守**（防误伤）：只有整个 text 块以 ＜/think＞ 结尾（尾巴只剩空白）、
 * 前面是实打实的文字、不在代码围栏/行内代码里引用该标签时，才算泄露思考。
 * 普通正文里讨论或引用这个标签不受影响。
 */

/** 关闭标签（允许空白）：`＜/think＞` / `＜/think ＞` 等。 */
const CLOSE_TAG_RE = /<\/think\s*>\s*$/i;

/** 开头标签（可带属性）：只在命中泄露后剥掉，避免显示时把标签当正文。 */
const OPEN_TAG_RE = /^\s*<think(?:\s[^>]*)?>/i;

/** 低于这个字数的“标签结尾文本块”不判泄露：太短的更可能是引用示例。 */
const MIN_LEAK_CHARS = 20;

/**
 * 判断一段 text 是否是「思考泄露进正文」。
 *
 * @param {unknown} text 纯文本（text 块的完整内容）
 * @returns {string|null} 命中返回思考正文（已去掉 ＜/think＞ 标签，保留原样空白），
 *   不命中返回 null。
 */
export function classifyOcgThinkLeak(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const end = text.replace(/[ \t\r\n]+$/, '');
  if (!CLOSE_TAG_RE.test(end)) return null;
  // 找到最后一个关闭标签（结尾那个）的位置，之前全部是思考正文。
  const re = /<\/think\s*>/gi;
  let last = null;
  let mm;
  while ((mm = re.exec(end)) !== null) {
    last = mm;
    if (mm[0].length === 0) re.lastIndex += 1;
  }
  if (!last) return null;
  const thinkRaw = end.slice(0, last.index);
  if (thinkRaw.trim().length < MIN_LEAK_CHARS) return null;
  // 不再用「thinkRaw 里 ``` 个数为奇数」整段跳过：2026-12-16 真机两条泄露文本
  // 都是因为思考里带了一个未闭合的 ``` 围栏（fences=1 / 3）被误判成"引用示例"放行。
  // 只要标签在块的最末尾，它就算泄露；合法的代码围栏引用会以 ``` 收尾、标签不在
  // 末尾，天然不会命中（见 test「代码围栏里引用标签」）。
  // 保守护栏：标签紧贴在反引号后面（行内代码 `＜/think＞`）当作引用示例。
  if (/`\s*$/.test(thinkRaw)) return null;
  const think = thinkRaw.replace(OPEN_TAG_RE, '');
  return think;
}

/**
 * 路由名是否 opencode-go（真机路由名 `opencode-go`，测试/别名里也有 `ocg`）。
 * @param {unknown} name
 * @returns {boolean}
 */
export function isOcgRoute(name) {
  const n = String(name ?? '').trim().toLowerCase();
  return n === 'opencode-go' || n === 'ocg';
}

/**
 * 请求侧：把一条 assistant 消息里的泄露正文挪进 reasoning_content。
 *
 * 只处理字符串 content（DSH 的 pi-ai 适配器对 assistant 永远发纯字符串）。
 * 命中时 content 置 null（pi-ai 对“只有思考+工具调用”的 assistant 消息本来就用 null）。
 *
 * @param {object} m wire 格式的一条消息（原地修改）
 * @returns {number} 1=改了，0=没动
 */
export function normalizeOcgLeakMessage(m) {
  if (m === null || typeof m !== 'object') return 0;
  if (m.role !== 'assistant' || typeof m.content !== 'string') return 0;
  const think = classifyOcgThinkLeak(m.content);
  if (think === null) return 0;
  const prev = typeof m.reasoning_content === 'string' ? m.reasoning_content : '';
  m.reasoning_content = prev === '' ? think : `${prev}\n${think}`;
  m.content = null;
  return 1;
}

/**
 * 响应侧：包装 opencode-go 的原始 chunk 流。
 *
 * 知识依据（dsh-llm/lib/index.js BlockAssembler）：
 *   · block-end 带 `block` 时以它为准（assemble 里 `if (partial.block) return partial.block`）；
 *   · text-delta / reasoning-delta 只是累积用；不改它们，流式 UI 不受影响。
 *
 * @param {AsyncIterable<object>} inner 下游 chunk 流
 * @param {{onFix?: (info: {index?: number, chars: number, synth?: boolean}) => void}} [opts]
 * @returns {AsyncIterable<object>}
 */
export async function* wrapOcgThinkChunkStream(inner, opts = {}) {
  const onFix = typeof opts.onFix === 'function' ? opts.onFix : () => {};
  /** 尚未关闭的 text 块：index -> 已见 delta 文本（给没有 block.text/缺 block-end 的协议兜底） */
  const openText = new Map();
  const fire = (info) => { try { onFix(info); } catch { /* 记录失败不能断流 */ } };

  for await (const chunk of inner) {
    if (chunk !== null && typeof chunk === 'object') {
      if (chunk.type === 'text-delta') {
        // 有的适配器不发 block-start，直接 delta-only：照样累积（只影响闭合时的兜底文本）。
        openText.set(chunk.index, (openText.get(chunk.index) ?? '') + String(chunk.text ?? ''));
        yield chunk;
        continue;
      }
      if (chunk.type === 'block-start' && chunk.blockType === 'text') {
        openText.set(chunk.index, '');
        yield chunk;
        continue;
      }
      if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        const acc = openText.get(chunk.index) ?? '';
        openText.delete(chunk.index);
        const full = typeof chunk.block.text === 'string' && chunk.block.text !== ''
          ? chunk.block.text
          : acc;
        const think = classifyOcgThinkLeak(full);
        if (think !== null) {
          fire({ index: chunk.index, chars: think.length });
          yield { ...chunk, block: { type: 'reasoning', text: think } };
          continue;
        }
        yield chunk;
        continue;
      }
      if (chunk.type === 'block-end') {
        if (chunk.index !== undefined) openText.delete(chunk.index);
        yield chunk;
        continue;
      }
      if (chunk.type === 'finish') {
        // 兜底：流里没有 block-end（截断/协议变体）时，在 finish 前把泄露的 text 补成 reasoning 块。
        for (const [index, text] of openText) {
          const think = classifyOcgThinkLeak(text);
          if (think === null) continue;
          fire({ index, chars: think.length, synth: true });
          yield { type: 'block-end', index, block: { type: 'reasoning', text: think } };
        }
        openText.clear();
        yield chunk;
        continue;
      }
    }
    yield chunk;
  }
}

/**
 * 造一个 `llm/stream` waterfall 中间件：只对 opencode-go 的请求包装 chunk 流。
 * 抽成纯函数便于单测（registerOcgThinkFix 只是把它挂到 ctx 上）。
 *
 * @param {{onFix?: Function}} [opts]
 * @returns {(options: object, next: Function) => unknown}
 */
export function createOcgStreamMiddleware(opts = {}) {
  return function ocgStreamMiddleware(options, next) {
    const stream = next();
    if (!isOcgRoute(options?.provider)) return stream;
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return stream;
    return wrapOcgThinkChunkStream(stream, opts);
  };
}

/** 模块级单例守卫：同一 Host 里插件会被 apply 多次，只允许第一个实例注册监听。 */
let OWNER = null;

/** 本进程内纠正统计（诊断用，重启归零）。 */
const STATS = { fixed: 0, fixedChars: 0 };

/**
 * 注册 opencode-go 思考泄露纠正的 `llm/stream` 监听。
 *
 * 失败绝不影响其它功能（与 context-fold 同一套防御风格）。
 *
 * @param {object} ctx Cordis 上下文
 * @param {(tag: string, msg: string) => void} [recordBoot] 启动/事件记录器
 * @returns {boolean}
 */
export function registerOcgThinkFix(ctx, recordBoot = () => {}) {
  if (OWNER !== null) return false;
  if (typeof ctx?.inject !== 'function' || typeof ctx?.on !== 'function') {
    recordBoot('ocg-think-fix', 'skipped（本上下文没有 inject/on）');
    return false;
  }
  const onEvent = ctx.on.bind(ctx);
  try {
    ctx.inject(['llm'], () => {
      if (OWNER !== null) return;
      try {
        const middleware = createOcgStreamMiddleware({
          onFix: (info) => {
            STATS.fixed += 1;
            STATS.fixedChars += info.chars;
            recordBoot('ocg-think-fix',
              `纠正 ${info.chars} 字思考：text 块 → reasoning（index=${info.index ?? '?'}${info.synth ? '，补 block-end' : ''}）`);
          },
        });
        onEvent('llm/stream', middleware);
        OWNER = {};
        recordBoot('ocg-think-fix', 'registered (llm/stream，provider=opencode-go)');
      } catch (error) {
        recordBoot('ocg-think-fix', `FAILED: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  } catch (error) {
    recordBoot('ocg-think-fix', `skipped（inject 调用失败：${error instanceof Error ? error.message : String(error)}）`);
    return false;
  }
  return true;
}

/** 统计快照（只读副本，测试/诊断用）。 */
export function ocgThinkFixStats() {
  return { ...STATS };
}

/** 仅供测试：清掉单例守卫与统计。 */
export function resetOcgThinkFixForTest() {
  OWNER = null;
  STATS.fixed = 0;
  STATS.fixedChars = 0;
}
