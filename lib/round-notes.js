/**
 * 轮记：每轮结尾模型写的两行摘要。
 *
 * 为什么要它：会话被压缩、或者老轮次被折叠之后，那几轮到底干了什么就没人记得了。
 * 轮记是**当轮自己写下的**摘要，几十轮也就几 KB，回溯时 read 一下就行。
 *
 * 存储分两处：
 *   - `round-notes.json` 只存**用户改过的版本**（edited=true），模型原文每次从消息里现提取；
 *   - 每会话一份 `轮记-<日期>.md`，按轮往下排，给人看也方便 grep。
 */

import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';

/**
 * 原子写 JSON（2026-12-13，极端情况审计）。
 *
 * 为什么需要：原来是 `writeFileSync(file, 整个JSON)`。进程在写到一半时被杀
 * （重启、崩溃窗、断电、任务管理器强杀）就留下**半个 JSON**，而
 * `readRoundNotesRaw` 对坏 JSON 一律 `ok:false`，`writeRoundNote` 见 `ok:false` 就
 * 直接 `return false` —— 于是**轮记从此再也写不进去**，面板一片空白，
 * 而用户看不到任何提示（历史上"轮记面板为什么空"那一次就是这型）。
 *
 * 做法：先写 `<file>.tmp`，再 `rename` 覆盖。同盘 rename 是原子的：
 * 要么看到旧文件，要么看到完整新文件，不存在"半个"。
 */
function writeJsonAtomic(file, value, indent = 1) {
  const tmp = `${file}.tmp-writing`;
  const text = `${JSON.stringify(value, null, indent)}\n`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, file);
  } catch (error) {
    // 临时文件残留会挡住下一次写入（Windows 上同名 rename 需要目标可替换，
    // 但 tmp 自己被人占着就只能等下一轮）；这里尽力清掉再抛，由调用方按老逻辑 catch。
    try { rmSync(tmp, { force: true }); } catch { /* 清不掉就算了，下次换名字 */ }
    throw error;
  }
}

import { join, dirname } from 'node:path';
import { canonicalSessionId, toText } from './core.js';

export const ROUND_NOTES_FILE = 'round-notes.json';

/**
 * 轮记写入工具的名字。
 *
 * 「这一轮有没有轮记」的唯一判据是**模型有没有调用它**（2026-11-23 用户定）：
 * 不再要求模型在回复正文末尾打 `【轮记】`，也不再靠正则去正文里捞 ——
 * 正文里出现这个词可能只是"在讨论轮记"，会误判成"写了"。
 */
export const ROUND_NOTE_TOOL = 'round_note_write';

/** 用户消息实际长度超过这个数，才要求写轮记。太短的寒暄不值得记。 */
export const NOTE_REQUIRED_ABOVE = 188;

/*
 * 两行轮记的提取。
 *
 * 模型实际会写成 `④ **【轮记】用户：**…` —— 前面带序号、标签被 ** 包住。
 * 只认行首裸 `【轮记】` 会一条都匹配不上（面板全是空的，还查不出原因）。
 * 所以三条同时满足才算：① 行首允许序号/圆点/星号/空格 ② 标签前后允许 **
 * ③ 必须有 `用户：` / `结论：` 结构 —— 最后这条是为了别把"我要写轮记"当轮记。
 */
const NOTE_LINE_PREFIX = String.raw`^[\p{N}\d.、•*\s]*\*{0,2}`;
export const USER_RE = new RegExp(
  `${NOTE_LINE_PREFIX}【轮记】\\*{0,2}\\s*用户\\*{0,2}\\s*[：:]\\*{0,2}\\s*(.+)$`, 'mu');
export const DONE_RE = new RegExp(
  `${NOTE_LINE_PREFIX}【轮记】\\*{0,2}\\s*结论\\*{0,2}\\s*[：:]\\*{0,2}\\s*(.+)$`, 'mu');

/**
 * 取消息的 part 数组。
 *
 * ⚠️ 2026-11-23（第五次"面板还是空"）：`content` 不一定是数组 —— 纯文本的 user／assistant
 * 消息在宿主里是**字符串**形态。旧写法对字符串返回 `[]`，于是
 * ① `isRealUser()` 判假 ⇒ 一轮都切不出来 ② part 循环空转 ⇒ 一条轮记都提不到，
 * 全程不报错。字符串在这里包成一个 text part，让上下游都按同一形状处理。
 */
const partsOf = (m) => {
  if (Array.isArray(m?.content)) return m.content;
  if (typeof m?.content === 'string') return [{ type: 'text', text: m.content }];
  return [];
};

/** 文本拼起来（content 可能是字符串，也可能是 part 数组）。 */
export function textOf(m) {
  if (typeof m === 'string') return m;
  if (typeof m?.content === 'string') return m.content;
  // 宿主的 user/text 事件有时只带 text；统一给分类器与预览一个入口。
  if (typeof m?.text === 'string') return m.text;
  return partsOf(m)
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('\n');
}

/**
 * 真用户消息：排除工具结果与我们自己注入的提醒（它们也长着 user 的脸）。
 *
 * ⚠️ 这个判据必须跟速查前置闸门那边的口径一致。差一条，同一条消息
 * 在这里算新一轮、在那边算上一轮，轮记就会串到别的轮次上。
 */
export function isRealUser(m) {
  // 宿主内部格式可能只带 source.kind=user（没有 wire 的 role）；有 role 时仍以 role 为准。
  if (m?.role !== undefined && m?.role !== null) {
    if (m.role !== 'user') return false;
  } else if (m?.source?.kind !== 'user') return false;
  // 结构性判据优先于猜文案：宿主给插件/后台任务的 user 消息带 source.kind。
  // 其它插件明天换一段不带【标题】、不带「无需回应」的文案，也不能变成真人开新轮。
  // wire/原生简化形状可能完全没有 source；只有「明确不是 user」才在这里排除。
  const sourceKind = m?.source?.kind;
  if (typeof sourceKind === 'string' && sourceKind !== '' && sourceKind !== 'user') return false;
  const parts = partsOf(m);
  if (parts.length === 0) return false;
  if (parts.some((p) => p?.type === 'tool-result' || p?.type === 'tool_result')) return false;
  // 宿主合成的「图片中转」user 消息不是人说的话（见 isImageRelayUserMessage）。
  if (isImageRelayUserMessage(m)) return false;
  // 真用户只发图、不带字：textOf(m) 为空，isInjectedPromptText('') 为 true —— 旧写法
  // 把这一轮当成注入，轮号/轮龄都不涨。带图的真用户消息必须算一轮。
  if (hasImagePart(m) && stripInjectedText(textOf(m)).trim() === '') return true;
  return !isInjectedPromptText(textOf(m));
}

/** 消息里有没有图片 part（OpenAI wire / 宿主 part 数组两种形状都认）。 */
export function hasImagePart(m) {
  if (!Array.isArray(m?.content)) return false;
  return m.content.some((p) => p !== null && typeof p === 'object'
    && (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image'
      || (p.type === undefined && typeof p.image_url === 'string')));
}

/**
 * 宿主合成的「工具结果图片托运」user 消息 —— **不是**用户说的话，不能算新的一轮。
 *
 * 2026-12-17 真机（0.3.0-rc.3，opencode-go）：宿主 @earendil-works/pi-ai 的
 * `openai-completions.js` L1058-1067 在工具结果带图时，会在 tool 消息后面追加一条
 *   { role:'user', content:[{type:'text', text:'Attached image(s) from tool result:'}, {type:'image_url',…}] }
 * 折叠层的轮龄按 `role==='user' && !isInjectedPromptText(text)` 数真用户轮次，这条字幕不在
 * 注入判据里 ⇒ 每次截图回来都被当成「新的一轮」：turns 7→8→9，整张表的 age +1 ⇒
 * 当前轮已发出去的思考被清空、工具入参被折 ⇒ 轮内每张图炸一次前缀缓存。
 * 判据同时要求「有图片 part」+「文本就是那句固定字幕」，不误伤真用户说话。
 */
export function isImageRelayUserMessage(m) {
  if (m?.role !== 'user' || !hasImagePart(m)) return false;
  const text = partsOf(m).map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
  return /^Attached image\(s\) from tool result\b/i.test(text);
}

/**
 * 这条"用户话"其实是我们自己或宿主注入的提醒吗（按纯文本判断，不看消息形状）。
 *
 * 判据只留一份、两处共用：插件侧消息是 parts 数组，代理侧是 OpenAI 的 content 字符串，
 * 形状不同但**该排除的是同一批**。差一条，同一条消息就会在这里算新一轮、
 * 在那边算上一轮，轮记串到别的轮次上。
 *
 * 2026-11-23 补两类宿主注入：`<system-reminder>` 与 `Time sampled while preparing…`
 * 也长着 user 的脸。之前没排 ⇒ 每来一条就多切一轮：落盘轮号虚高到 52，
 * 而实际只聊了 5 轮，面板上"第 52 轮"是伪造的。
 */
/**
 * 剥掉宿主／插件塞进 user 消息里的系统块，返回"人话"部分（空白已压成单空格）。
 *
 * 面板的"用户消息"列、轮记的 `user` 字段都该用它 —— 直接用原文，
 * 摘出来的前 60 字可能是 `Time sampled while preparing…`（2026-11-23 实测）。
 */
export function stripInjectedText(text) {
  let t = toText(text ?? '');
  t = t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
  t = t.replace(/Time sampled while preparing[^\n]*/gi, ' ');
  t = t.replace(/Browser time zone for this request[^\n]*/gi, ' ');
  t = t.replace(/Elapsed since the preceding[^\n]*/gi, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

export function isInjectedPromptText(text) {
  const original = toText(text ?? '').trim();
  const t = stripInjectedText(text);
  if (t === '') return true;                                   // 剥完什么都不剩 ⇒ 纯注入
  // 代理层自己追加的 role:user 信封（applyInjections）：机读头在最前，ACK 前缀不在行首。
  // 之前 foldStaleReminders 单独认得它，但 isRealUserWire/isRealUser 不认得 → 若留在历史里会被当真人。
  if (/^<<<DHC:BEGIN\s+v1\s+kind=[A-Za-z0-9_.-]+>>>/.test(original)) return true;
  // 宿主定时唤醒／本插件登记的重启唤醒（2026-12-20 实机）：以 user 送达，抬头是固定的机读信封，
  // 内容里的 DHC 提醒还可能在后文而非行首。旧判据只排除了己方通知文案，漏掉这个生产者；
  // 新进程首个自动唤醒就让 fold turns 9→10。按固定抬头识别，不要求正文含某个中文标题。
  if (/^\s*\[SCHEDULE REMINDER\]/.test(original)) return true;
  // 插件自己发出的「硬约束巡检／事前提醒」通知（2026-12-18 真机）：
  // 宿主以 user/message(source.kind=plugin:dsh-context-steward) 注入，正文前面带固定
  // 「（本条无需回应…）」前缀。旧判据只认「【…】开头」，带这句前缀的提醒没被排除，
  // 被折叠层当成真用户新一轮 → 8be435a7 一轮内被通知触发折叠 8 次。
  if (/^（本条无需回应/.test(t)) return true;
  // 宿主后台任务完成通知（source.kind=tool-jobs）也是 user 角色，正文由宿主拼成
  // “background job <id> (...) finished [status: …]”。它不是人说的话，不算新一轮。
  if (/^\s*background job\b/i.test(original)) return true;
  // 宿主上下文压缩后的 checkpoint 摘要（source.kind=compact-checkpoint）同样以 user 注入。
  if (/^This is an automatically generated checkpoint condensing\b/i.test(t)) return true;
  // 宿主图片中转消息的固定字幕（宿主把工具结果里的图片转成合成 user 消息时配的字）。
  // 纯文本口径也排除；带图消息的「纯图真用户」例外在 hasImagePart 那侧判。
  if (/^Attached image\(s\) from tool result\b/i.test(t)) return true;
  // ⚠️ 2026-12-23：这里原来有一条 `t !== original && t.length < 5 ⇒ 注入` 的兜底。
  // 它会把「继续」+ 追加的 `<system-reminder>` 当成系统注入（剥完剩 2 字 < 5），
  // 真的短消息不涨轮 ⇒ 轮龄/封存全错位。剥完为空的已是上面 t === '' 判掉；
  // 剥完还有非空人话（哪怕只有两个字）就该算真人，不再按长度猜。
  // 插件自己的提示词**全部**是「【…】」开头的长模板（`【交付前 · 记录确认】`／`【事前提醒】`…
  // 一条条列永远列不全：2026-11-23 漏了前者，轮号被顶到 45（实际 27）。按形状判一次到位。
  // 用户手打 `【急】帮我看看`（短于 20 字）仍算真话。
  if (t.startsWith('【') && t.length > 20) return true;
  if (/【收尾 · 自动提醒】|【硬约束|【记录已完成】触发/.test(t)) return true;
  // ⚠️ 2026-11-23（用户问"是不是子智能体让上下反复横跳"时查出来的）：
  // **子智能体完成通知也是 `user` 角色消息**，但它不是人开的新任务。
  // 本函数被两处共用，不排除就有两个后果：
  //   ① `lastUserTask` 认为换任务 ⇒ 立刻补一条「【硬约束提醒】本任务还没读速查」
  //      （本会话实测：每收到一条完成通知，下一条就带这条提醒）；
  //   ② 折叠层（proxy-fold）按 user 消息数算轮龄 ⇒ 轮数凭空 +1，
  //      老轮次提前跨过 `WHOLE_ROUND_AGE` 被整轮折掉
  //      ⇒ 用户看到的"优化后"字数一会儿掉、一会儿又涨回来。
  // 判据用形状（运行时的固定英文抬头），不看具体子任务名。
  if (/^\s*Background subagent\b/.test(original)) return true;
  if (/^\s*Its closing message:/.test(original)) return true;
  if (/finished and will do no further work unless you send it more/.test(original)) return true;
  return false;
}

/** 这条消息算不算"新的一轮"的起点。 */
function startsRound(m) {
  return isRealUser(m);
}

/**
 * 从 messages 里按轮提取轮记。
 *
 * 轮起点用"真用户消息"，中途的引导并入当前轮（不切新轮）——
 * 一个任务里用户补几句话很常见，按条切会把前面几段永远留成"缺轮记"。
 *
 * @returns {Map<string, {user: string, done: string, userLen: number, key: string, index: number}>}
 *          key 取用户消息自带的 id；没有 id 就用序号兜底
 */
export function extractRoundNotes(messages) {
  const out = new Map();
  if (!Array.isArray(messages)) return out;

  let key = '';
  let userLen = 0;
  let roundIndex = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (startsRound(msg)) {
      const len = textOf(msg).length;
      // 怎么算"新的一轮"：上一轮**已经写过轮记**才算结束，否则是中途补充。
      // 按条切会把"用户补几句话"拆成好几轮，前面几段永远缺轮记；
      // 永远不切又会让整段对话只算一轮。
      const prev = key === '' ? undefined : out.get(key);
      const prevClosed = prev !== undefined && (prev.user !== '' || prev.done !== '');
      if (key === '' || prevClosed) {
        key = String(msg?.id ?? `r${roundIndex}`);
        roundIndex += 1;
        userLen = len;
        // `ask` 必须保留规范化后的全文：它同时用于写入键和 UI 精确配对，
        // 截断会让长消息的键、门禁与页面看到的原话分叉。
        const ask = normalizeAskText(textOf(msg));
        out.set(key, { user: '', done: '', userLen, key, index: roundIndex - 1, ask });
      } else {
        userLen += len;
        if (prev !== undefined) prev.userLen = userLen;
      }
      continue;
    }
    if (key === '' || msg?.role !== 'assistant') continue;

    // 记下**这一轮最后一条助手消息的 id**：宿主的 `conversation.chat.assistant-actions`
    // 槽位渲染在每轮末尾，props 里正好是 `messageId`。两边对上才能把轮记挂到那一轮下面
    //（比 DOM 注入可靠得多 —— 注入器认不出宿主结构时整条就消失）。
    {
      const cur = out.get(key);
      if (cur !== undefined && typeof msg?.id === 'string' && msg.id !== '') cur.finalId = msg.id;
    }

    // ── 工具调用即信号（2026-11-23 用户定）──
    // 有了 `round_note_write` 这个工具，就**不该再要求模型在正文末尾打【轮记】**：
    // 打不算数、不打也不算漏，判据只有一条 —— 这一轮有没有调用过这个工具。
    // 工具的入参就是 user/done，比正文里正则去抓稳得多（正则还会被"提到这个词"误伤）。
    {
      const calls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
      const cur = out.get(key);
      if (cur !== undefined) {
        for (const call of calls) {
          const name = String(call?.function?.name ?? call?.name ?? '');
          if (name !== ROUND_NOTE_TOOL) continue;
          const raw = call?.function?.arguments ?? call?.arguments ?? '';
          let args = {};
          try {
            args = typeof raw === 'string' ? JSON.parse(raw) : (raw ?? {});
          } catch {
            args = {};
          }
          const u2 = typeof args?.user === 'string' ? args.user.trim() : '';
          const d2 = typeof args?.done === 'string' ? args.done.trim() : '';
          // ⚠️ 2026-11-26 用户定口径：“被截断，直接不设上限不予截断就行”。
          // 老代码这里是 `.slice(0, 400)`，而轮记天然会超过 400 字 —— 真机
          // `round-notes.json` 里 58 条 `done` 长度恰好 400、全断在句中，
          // 面板看起来像“没写完”。**不设上限**，逐字保存。
          if (u2 !== '') cur.user = u2;
          if (d2 !== '') cur.done = d2;
          break;
        }
      }
    }

    for (const part of partsOf(msg)) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue;
      const cur = out.get(key);
      if (cur === undefined) continue;
      const u = part.text.match(USER_RE);
      const d = part.text.match(DONE_RE);
      if (u !== null && u[1].trim() !== '') cur.user = u[1].trim();
      if (d !== null && d[1].trim() !== '') cur.done = d[1].trim();
    }
  }
  return out;
}

/**
 * 加权长度：CJK 字符按 2 计。
 *
 * 为什么需要：`NOTE_REQUIRED_ABOVE` 当初按英文篇幅定（188 字符 ≈ 一句半英文）。
 * 中文一个字信息量约等于英文两三个字符 —— 2026-11-24 实测：用户一句 **122 字**的中文任务
 * （「1、重启了 2、当务之急，你现在先让子代理辅助…」）被算成 122 < 188 ⇒ 判"短消息"直接放行，
 * 于是开着 block 档也不写轮记。用加权长度后 122 字中文 ≈ 244 > 188，不再被误判。
 */
export function weightedLen(text) {
  const s = toText(text ?? '');
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const isCjk = (c >= 0x3400 && c <= 0x9fff)   // CJK 统一表意
      || (c >= 0xf900 && c <= 0xfaff)            // 兼容表意
      || (c >= 0x3040 && c <= 0x30ff)            // 日文假名
      || (c >= 0xac00 && c <= 0xd7af)            // 韩文
      || (c >= 0xff00 && c <= 0xffef);           // 全角标点
    n += isCjk ? 2 : 1;
  }
  return n;
}

/**
 * 这一轮要不要写轮记。
 *
 * @param {string|number} input 用户消息原文（推荐）或已算好的长度。
 *   传字符串时按 `weightedLen` 判；传数字时按裸长度判（兼容旧调用）。
 */
export function needsRoundNote(input) {
  if (typeof input === 'string') return weightedLen(input) > NOTE_REQUIRED_ABOVE;
  return Number(input) > NOTE_REQUIRED_ABOVE;
}

/**
 * 读用户改过的版本。
 *
 * @returns {{ok: boolean, data: object}} `ok:false` = 文件在但读坏了。
 *   必须跟"空表"分开：写的时候遇到坏文件要**拒绝覆盖**，
 *   否则一次写入能把所有会话、所有轮次的轮记清成一条。
 */
export function readRoundNotesRaw(file) {
  try {
    if (!existsSync(file)) return { ok: true, data: {} };
    const o = JSON.parse(readFileSync(file, 'utf8'));
    if (o === null || typeof o !== 'object' || Array.isArray(o)) return { ok: false, data: {} };
    return { ok: true, data: o };
  } catch {
    return { ok: false, data: {} };
  }
}

/** 旧数据里 `turn:<13位时间戳>` 不是轮次号；统一降级成手工项，避免串轮。 */
export function normalizeStoredRoundKey(key) {
  if (typeof key !== 'string' || key === '') return '';
  const m = /^turn:(\d{7,})$/.exec(key);
  return m === null ? key : `manual:${m[1]}`;
}

/**
 * 把「这一轮用户说了什么」压成一个稳定键：`ask:<hash>`。
 *
 * ⚠️ 为什么不再用 `turn:N` 当键（2026-11-23 最终定案）：
 * 宿主的轮号 `turn/start` 给的数**时而比界面大 1、时而大 2**（取决于
 * `turn/start` 有没有提前触发），三轮实测三种结果都出现过。凡是拿它算键，
 * 都必然隔几轮错一次 —— 这就是"只有最近这两轮错"的来源。
 *
 * 而"这一轮用户说了什么"永远稳定：写的时候从 messages 取、画的时候从 DOM 取，
 * 同一句话。所以键用内容，轮号只作为**显示用**的参考值。
 */
/** 规范化用户原话：空白折叠，供哈希与匹配共用。 */
export function normalizeAskText(text) {
  // 零宽字符必须**先删**再压空白（2026-12-13 编码审计实测）：
  //   `\s` 不匹配 `\u200b`（零宽空格）、`\u2060`（词连接符）、`\ufeff`（BOM）、`\u00ad`（软连字符），
  //   而从网页/微信/PDF 复制来的话**经常**带着它们。后果不是显示问题，是
  //   `askKey()` 算出不同哈希 ⇒ 判重认为"这轮还没写过" ⇒ **每轮都被拦一次**
  //   （现象是"档位写着拦，可我明明每轮都写了却还在拦"）。
  // 取舍：清洗后，历史轮记里带零宽的 ask 键会与新算法不一致 ——
  //   那只会让"这一轮是否已写过"在**老数据**上多失配一次，之后自愈；
  //   比起每轮误拦，这个代价小得多。
  const noInvisible = toText(text ?? '').replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, '');
  return noInvisible.replace(/\s+/g, ' ').trim();
}

/** djb2 变体：只用于内容指纹，不用于安全。 */
function hashAskText(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `ask:${h.toString(16)}`;
}

/**
 * 稳定内容键：规范化后的**全文**哈希。
 *
 * 2026-11-24 修：旧版只取前 24 字哈希，实测两条不同任务只要前 24 字相同
 * 就得到同一个 key：第二轮被误判成"已写过"而直接放行，写入还会覆盖上一轮。
 * 现在用全文，前缀相同不再碰撞；同一轮每次写仍得到同一个 key。
 */
export function askKey(text) {
  const norm = normalizeAskText(text);
  return norm === '' ? '' : hashAskText(norm);
}

/**
 * 轮次锚定用内容键：先剥掉宿主注入（时间提醒、system-reminder 等）再算全文哈希。
 *
 * 宿主会把 `Time sampled…` 之类的行追加进同一条 user 消息；用原文长度/前缀做键
 * 会随每步时间提醒变化（2026-12-23 模拟器实测：轮首 dropped=100，下一步变 99，
 * checkpoint 消息被改写 ⇒ 整段前缀缓存作废）。剥注入后的全文才是稳定身份。
 */
export function anchorKeyOfText(text) {
  const clean = stripInjectedText(text ?? '');
  return askKey(clean);
}

/**
 * 旧版内容键（前 24 字哈希）。只用于**读**存量数据，写入一律用 askKey()。
 * 这样历史轮记不会因为换了键口径而整批"消失"。
 */
export function legacyAskKey(text) {
  const norm = normalizeAskText(text).slice(0, 24);
  return norm === '' ? '' : hashAskText(norm);
}

/**
 * 拦闸该用哪些键去找"这一轮写了没有"。
 *
 * ⚠️ 速查 `记忆\速查记忆.md:99` 那条铁律：**拦闸的判定键必须和写入键一致**。
 * 2026-12-04 写入端为了修"同一句原话撞键"，把键分了三层
 * （`ask:<hash>` → `+turn:N` → `+c:<done指纹>`）；如果拦闸还只查第一层，
 * 结果就是**明明写了还每轮拦**——用户被挡在收尾外，且日志看起来一切正常。
 *
 * 内容层（`+c:`）无法凭空算出来（要哈希 done），所以返回值只保证"基础层 ＋ 轮号层"，
 * 调用方另外用 `askKeyOfRoundWroteByPrefix()` 做前缀匹配兜住内容层。
 *
 * @param {string} ask 这一轮的用户原话
 * @param {number} writeTurn `hostTurn - 2`（与写入端同一口径）
 * @returns {string[]} 按优先级排列的候选键
 */
export function roundNoteKeysForAsk(ask, writeTurn) {
  const base = askKey(ask);
  if (base === '') return Number.isInteger(writeTurn) && writeTurn > 0 ? [`turn:${writeTurn}`] : [];
  const out = [base];
  if (Number.isInteger(writeTurn) && writeTurn > 0) out.push(`${base}+turn:${writeTurn}`);
  return out;
}

/**
 * 内容层兜底：存盘里有没有"以这些基础键之一开头"的条目。
 *
 * 只用于**判"写过"**，不用于认"认哪一条"（认哪条仍按原话精确配对）。
 *
 * @param {object} stored 该会话的存盘条目表
 * @param {string[]} baseKeys `roundNoteKeysForAsk()` 的返回值
 * @returns {string} 命中的键，没命中返回空串
 */
export function askKeyOfRoundWroteByPrefix(stored, baseKeys) {
  if (stored === null || typeof stored !== 'object' || !Array.isArray(baseKeys)) return '';
  const bases = baseKeys.filter((k) => typeof k === 'string' && k !== '');
  if (bases.length === 0) return '';
  for (const key of Object.keys(stored)) {
    if (bases.some((b) => key.startsWith(`${b}+`))) return key;
  }
  return '';
}

export function readRoundNotes(file) {
  const data = readRoundNotesRaw(file).data;
  // 老文件里可能有带 `session-` 前缀的会话键；读的时候归一化成裸 UUID，
  // 免得写入侧已经改了、读取侧还按另一套 key 找（真机文件里就是前缀键）。
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    const sid = canonicalSessionId(key);
    if (sid === '') continue;
    if (out[sid] === undefined || typeof out[sid] !== 'object') out[sid] = {};
    for (const [rk, rv] of Object.entries(value ?? {})) {
      const safeKey = normalizeStoredRoundKey(rk);
      // 已有同名的手工项优先，绝不覆盖用户后来写的内容
      if (out[sid][safeKey] === undefined) out[sid][safeKey] = rv;
    }
  }
  return out;
}

/** 写回用户改过的某一轮。读坏了就不写，宁可这次没保存。 */
export function writeRoundNote(file, sessionId, roundKey, note) {
  try {
    const got = readRoundNotesRaw(file);
    // ⚠️ 这里**必须**保持 2026-11-22 的既有口径：「读坏了就不写，宁可这次没保存」。
    //    本轮（2026-12-13）一度想改成「备份坏文件 + 从空库继续」，被 smoke 里
    //    「坏文件不许覆盖」那条历史断言当场拦下 —— 那条是用户当时定的，优先于我的想法。
    //    真正该修的是**坏文件的来源**：现在写入走 writeJsonAtomic（tmp + rename），
    //    从根上不会再写出半个 JSON，所以这条 return 落到实处的机会已经大幅减少。
    //    文件真坏了怎么办：人工修（坏文件还在原地，没有被任何人动过）。
    if (!got.ok) return false;
    const all = got.data;
    // ⚠️ 会话 id 必须归一化：前端传来的可能是 `session-<uuid>`（带前缀），
    // 而后端读档位/轮记都用裸 UUID —— 两套 key 并存的结果是"保存了却读不到"
    //（真机 round-notes.json 里存的是 session-42a42785-…，读的时候按裸 UUID 找 ⇒ 空）。
    const sid = canonicalSessionId(sessionId);
    if (sid === '') return false;
    // 迁移旧文件：把带前缀的旧键搬到裸 UUID 下（只搬一次，merge 不覆盖新值）
    for (const oldKey of Object.keys(all)) {
      if (oldKey === sid || canonicalSessionId(oldKey) !== sid) continue;
      if (all[sid] === null || typeof all[sid] !== 'object') all[sid] = {};
      for (const [rk, rv] of Object.entries(all[oldKey] ?? {})) {
        const safeKey = normalizeStoredRoundKey(rk);
        if (safeKey !== '' && all[sid][safeKey] === undefined) all[sid][safeKey] = rv;
      }
      delete all[oldKey];
    }
    if (all[sid] === null || typeof all[sid] !== 'object') all[sid] = {};
    // 顺手把同会话里残留的假 turn 键搬正；已有同名手工项优先，不覆盖用户后写的内容。
    for (const oldRoundKey of Object.keys(all[sid])) {
      const safe = normalizeStoredRoundKey(oldRoundKey);
      if (safe === oldRoundKey || all[sid][safe] !== undefined) continue;
      all[sid][safe] = all[sid][oldRoundKey];
      delete all[sid][oldRoundKey];
    }
    const safeKey = normalizeStoredRoundKey(roundKey);
    if (safeKey === '') return false;
    const prev = all[sid][safeKey];
    all[sid][safeKey] = {
      // 2026-11-26 用户定口径：**不设上限、不予截断**（原来这里是 slice(0,400)）。
      user: String(note?.user ?? ''),
      done: String(note?.done ?? ''),
      // 写入时间（2026-12-13）：round_note_read 要按"谁更新"排，见 orderStoredNotes。
      at: Date.now(),
      // `ask` = 空白归一化后的完整原话：面板精确配对和 askKey() 必须使用同一内容。
      ask: normalizeAskText(note?.ask ?? prev?.ask ?? ''),
      edited: true,
    };
    mkdirSync(dirname(file), { recursive: true });
    writeJsonAtomic(file, all, 1);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把代理层看到的「模型原文轮记」写进存盘。
 *
 * 为什么需要这个（2026-11-23 定案）：宿主**从不广播 assistant 消息**——
 * `session/event` 实测只有 `role=system/user/tool` 三种，`assistant/message`
 * 这个名字根本不存在。所以插件侧那条采集链永远拿不到回复正文，唯一能看到
 * 全文的地方是代理层（它手里有完整 messages）。
 *
 * 为什么不复用 `writeRoundNote`：那个写 `edited:true`，那是"用户手改过"的语义。
 * 模型原文若标成 edited，面板会当成用户版本、并永久锁死后续更新。
 * 这里只补空位，**绝不覆盖** `edited:true`。
 *
 * @param entries `[{ turn, user, note }]`，turn 为 1-based 轮号。
 */
export function writeModelRoundNotes(file, sessionId, entries) {
  try {
    const got = readRoundNotesRaw(file);
    if (!got.ok) return -1;
    const all = got.data;
    const sid = canonicalSessionId(sessionId);
    if (sid === '') return -1;
    if (all[sid] === null || typeof all[sid] !== 'object') all[sid] = {};
    let changed = false;
    /** 实际写进去几条（-1 表示出错）。日志靠它区分"交上来了但被判重"和"真写进去了"。 */
    let wrote = 0;
    for (const e of Array.isArray(entries) ? entries : []) {
      // 2026-11-26 用户定口径：**不设上限、不予截断**（原来这里是 slice(0,400)）。
      const user = String(e?.user ?? '');
      // ⚠️ 字段名两套都要认（2026-11-23 修）：工具传 `done`，正文抽取传 `note`。
      // 早先只认 `note`，于是 `round_note_write` 写进去的**结论永远为空** ——
      // 用户看到的是"框在、但结论那行没有"，很容易当成"没记上"。
      const done = String(e?.note ?? e?.done ?? '');
      // `ask` 一起落盘：面板与页面都靠它认轮（见 askKey 的注释）
      const ask = normalizeAskText(e?.ask);
      // ⚠️ 键的优先级：`ask:<hash>` > `turn:N`（2026-11-23 定案）。
      // 轮号会隔几轮错一次（宿主 `turn/start` 时机不定），内容不会。
      // 给了 ask 就按内容定键，**同一轮重写多少次都落到同一条**，不会重复建。
      const turnRaw = Number(e?.turn);
      const turn = Number.isInteger(turnRaw) && turnRaw > 0 ? turnRaw : 0;
      // 宿主轮号一起存（2026-11-24）：面板用宿主 DOM 上的 `data-turn`（= `data.turn`）找条目，
      // 而这里存的是"按用户消息数的轮号"（宿主轮号 - 2）。两个计数器不一定相等，
      // 面板一旦按宿主轮号找就永远找不到 —— 两个都存，读的时候命中哪个算哪个，不必猜偏移。
      const hostRaw = Number(e?.hostTurn);
      const hostTurn = Number.isInteger(hostRaw) && hostRaw > 0 ? hostRaw : 0;
      const contentKey = ask === '' ? '' : askKey(ask);
      const turnKey = turn > 0 ? `turn:${turn}` : '';
      let key = contentKey !== '' ? contentKey : turnKey;
      if (key === '') continue;
      // ⚠️ 2026-12-04 真机事故（两层）：
      //   ①`askKey` 是**原话全文哈希**。用户同一句「已重启，开始验证」在多轮出现 ⇒ 每轮同键，
      //     第 2 轮起撞上第 1 轮的条目被当成"重复"挡掉；而提示语说"内容太短"，
      //     把我的 1000+ 字 done 当成太短，白找半天。
      //   ②更隐蔽：同键 + 同轮 + 内容不同时，`all[sid][key] = {…}` 原地**覆盖**旧条目，
      //     而 `wrote` 仍为 1 —— 看着像写成功，旧结论静默消失。
      // 所以键分三层，让"不同轮"与"同轮不同内容"都能各自落盘：
      //   基础：`ask:<hash>`（没原话时用 `turn:N`）
      //   第二层：同基础键已存在且轮号不同 → `…+turn:N`
      //   第三层：同基础键、同轮号、内容不同 → `…+c:<done 指纹>`
      // 判重只在"基础键 + 同轮 + 同内容"时幂等跳过；`edited`（用户手改）永远不覆盖。
      //
      // ⚠️ 拦闸必须用同一套键来找（`roundNoteKeysForAsk` + `askKeyOfRoundWroteByPrefix`），
      //    见速查 `记忆\速查记忆.md:99`「拦闸的判定键必须和写入键一致」。
      let writeKey = key;
      const baseOccupied = all[sid][key] !== undefined;
      if (baseOccupied && contentKey !== '' && turn > 0
        && Number(all[sid][key]?.turn ?? 0) !== turn) {
        writeKey = `${contentKey}+turn:${turn}`;
      }
      let prev0 = all[sid][writeKey];
      if (prev0 !== undefined && prev0?.edited !== true
        && prev0?.done !== done && turn > 0) {
        // 第三层不挂在纯 `turn:N` 上（那会把"按轮号对齐"的兜底条也拆散），
        // 挂在实际存在的那一层后面，保证前缀 `ask:<hash>` / `turn:N` 都能被拦闸找到。
        writeKey = `${writeKey}+c:${hashAskText(normalizeAskText(done)).slice(4)}`;
      }
      const prev = all[sid][writeKey];
      if (prev?.edited === true) continue;
      // 轮号一起存（2026-11-24 修）：`ask:<hash>` 键本身没有轮号，条目再不留 turn，
      // 列表接口只能回 `turn: null` ⇒ 按轮号对齐的兜底条认不出这一条，
      // 而原话一旦被宿主注入行污染，就两条路都匹配不上（"写了但哪都不显示"）。
      // 判重用 `prev`/`writeKey`（可能是加了轮号的那个键），不能再用 `old`/`key`。
      if (prev?.user === user && prev?.done === done && prev?.ask === ask
        && Number(prev?.turn ?? 0) === turn && Number(prev?.hostTurn ?? 0) === hostTurn) continue;
      all[sid][writeKey] = {
        user,
        done,
        ask,
        // 写入时间：回查要按"谁更新"排（2026-12-13）。没有它时 orderStoredNotes 只能靠
        // JSON 键的书写顺序兜底 —— 那对**存量**有效，对将来"同键改写"就失准了。
        at: Date.now(),
        ...(turn > 0 ? { turn } : {}),
        ...(hostTurn > 0 ? { hostTurn } : {}),
      };
      changed = true;
      wrote += 1;
    }
    if (!changed) return 0;
      mkdirSync(dirname(file), { recursive: true });
      writeJsonAtomic(file, all, 1);
      return wrote;
    } catch {
    return -1;
  }
}

/** 模型写的 + 用户改过的，用户优先。 */
/**
 * 把落盘的轮记整理成「轮号 → 正文」，**不筛 edited**，键统一成 `turn:<N>`。
 *
 * 为什么需要这一份（2026-11-26 critical）：
 *   ① `mergeRoundNotes` 只收 `edited === true`（用户手改过的），那是**面板**口径；
 *      模型用 `round_note_write` 工具写的那份走 `writeModelRoundNotes`（edited:false），
 *      **从来进不了折叠器**。后果：整轮折叠只认正文里的 `【轮记】` 行；改用工具之后
 *      正文没有这一行 ⇒ 老轮次折完只剩 99 字，结论整段丢失。
 *   ② 键空间原本就不一样：落盘键是 `ask:<hash>`／`turn:N`，而折叠器按**消息 id** 查，
 *      两边永远匹配不上。所以这里统一折成 `turn:<N>`，由折叠器按轮号回查。
 *
 * @returns {Map<string, {user: string, done: string}>} 键形如 `turn:12`
 */
/**
 * 出「落盘轮记」的索引，供**折叠器**读回来用（不看 `edited`）。
 *
 * ⚠️ 2026-11-26 踩过的坑（第二次修，第一次修成空转）：落盘条目的真实形状是
 * `{"user":…,"done":…,"ask":…}` —— **没有 `turn` 字段**，轮号在**键名**里（`turn:3`）。
 * 第一版这里读 `v.turn`，在真实数据上全部被 `continue` 跳过 ⇒ 索引恒空 ⇒ 修复等于没做，
 * 而当时的测试自己造了带 `turn` 的假数据，所以永远绿。别再重复。
 *
 * 三种键都建，因为存量的键形态有两种（实测本机 144 条：`ask:` 115 条、`turn:` 29 条）：
 *   · `turn:N`   —— 键名里的轮号，给"轮号能对上"的调用方用
 *   · 原始键名    —— `ask:<旧哈希>`，兼容旧口径
 *   · `askKey(ask)` —— 按**当前**规范化口径重算的内容哈希，跨版本仍能对上
 * 另外每种条目都记一个 `__first`，调用方可按"最近一条"兜底（可选，不强求）。
 *
 * @returns {Map<string, {user: string, done: string, ask: string}>}
 */
export function storedNoteIndex(stored, sessionId) {
  const out = new Map();
  const mine = stored?.[canonicalSessionId(sessionId)] ?? stored?.[sessionId];
  if (mine === null || typeof mine !== 'object') return out;
  for (const [key, v] of Object.entries(mine)) {
    if (v === null || typeof v !== 'object') continue;
    const user = String(v.user ?? '');
    const done = String(v.done ?? '');
    const ask = String(v.ask ?? '');
    if (user === '' && done === '') continue;
    const rec = { user, done, ask };
    const fromKey = /^turn:(\d+)$/.exec(key);
    if (fromKey !== null) {
      const turn = Number(fromKey[1]);
      if (Number.isInteger(turn) && turn > 0) {
        rec.turn = turn;
        out.set(`turn:${turn}`, rec);
      }
    }
    const fromField = Number(v.turn);
    if (Number.isInteger(fromField) && fromField > 0) {
      rec.turn = fromField;
      out.set(`turn:${fromField}`, rec);
    }
    const hostTurn = Number(v.hostTurn);
    if (Number.isInteger(hostTurn) && hostTurn > 0) {
      rec.hostTurn = hostTurn;
      out.set(`hostTurn:${hostTurn}`, rec);
    }
    if (key !== '') out.set(key, rec);
    const byAsk = ask === '' ? '' : askKey(ask);
    if (byAsk !== '') out.set(byAsk, rec);
    const byUser = user === '' ? '' : askKey(user);
    if (byUser !== '') out.set(byUser, rec);
  }
  return out;
}

/**
 * 把存盘里的轮记排成"从新到旧"。
 *
 * ⚠️ 为什么必须单独有它（2026-12-13 真机撞出来的 bug，别改回按 turn 降序）：
 * `round_note_read` 原来这样排：
 *     hit.sort((a, b) => (b.turn - a.turn) || String(b.key).localeCompare(String(a.key)))
 *   · `turn:N` 条目 turn>0，永远排前面；
 *   · 本机实测 362 条里 333 条落在 `ask:<hash>` 键下，turn 恒为 -1 ⇒ **永远沉底**；
 *   · 两个 ask 条目之间比的是**哈希字典序**，跟写入先后毫无关系。
 * 结果是：上一轮刚写的轮记，用 `limit:3` 回查只能看到几个月前的老轮。
 * 我按它回答"上次做了什么"就会照错信息往下做 —— 所以这条要有回归（test/round-note-order.mjs）。
 *
 * 排序依据，从强到弱：
 *   1. `at`（写入时间戳；2026-12-13 起写入会带，存量没有）
 *   2. `order`（**JSON 键的书写顺序＝写入先后**：后写的键追加在末尾，`Object.entries` 保序）
 *      —— 这是存量数据唯一可靠的"谁更新"证据，别用哈希键名字典序代替
 *   3. `turn`（真轮号；只在上面两条都并列时才用）
 *
 * @param {Record<string, any>} stored - `round-notes.json` 里某个会话的那一段
 * @returns {Array<{key: string, user: string, done: string, turn: number, at: number, order: number, label: string}>}
 */
export function orderStoredNotes(stored) {
  const rows = []
  if (stored === null || typeof stored !== 'object') return rows
  let order = 0
  for (const [key, v] of Object.entries(stored)) {
    order += 1
    if (v === null || typeof v !== 'object') continue
    const user = String(v.user ?? '')
    const done = String(v.done ?? '')
    if (user === '' && done === '') continue
    const fromKey = /^turn:(\d+)$/.exec(key)
    const fromField = Number(v.turn)
    const turn = Number.isInteger(fromField) && fromField > 0
      ? fromField
      : (fromKey !== null && Number(fromKey[1]) > 0 ? Number(fromKey[1]) : 0)
    const atRaw = Number(v.at)
    const at = Number.isFinite(atRaw) && atRaw > 0 ? atRaw : 0
    rows.push({
      key,
      user,
      done,
      ask: String(v.ask ?? ''),
      turn,
      hostTurn: Number.isInteger(Number(v.hostTurn)) && Number(v.hostTurn) > 0 ? Number(v.hostTurn) : 0,
      at,
      order,
      // 显示用：有时间就显示时间（比轮号更能说明"多久以前"），否则退回轮号，最后退回键名。
      label: at > 0
        ? new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
        : (turn > 0 ? `第 ${turn} 轮` : key),
    })
  }
  // 三种情形分开处理，别硬用一条比较器（2026-12-13 被 roundnote-read-tool.mjs 的旧断言纠正过）：
  //   · 全无 at、全有 turn  ⇒ 按 turn 降序：这是**纯老数据**的形态，写入顺序与轮号本来就同向，
  //     保持老语义（面板/测试都按轮号认）；
  //   · 全无 at、turn 只有一部分 ⇒ 按 order：混了 `ask:` 键时轮号靠不住，只有书写顺序能说明谁更新；
  //   · 有 at ⇒ 按 at；at 有的排在没的前面（at 是 2026-12-13 起才写的，有它就一定更新）。
  const allHaveTurn = rows.length > 0 && rows.every((r) => r.turn > 0)
  rows.sort((a, b) => {
    const aHasAt = a.at > 0 ? 1 : 0
    const bHasAt = b.at > 0 ? 1 : 0
    if (aHasAt !== bHasAt) return bHasAt - aHasAt
    if (aHasAt === 1 && bHasAt === 1 && a.at !== b.at) return b.at - a.at
    if (allHaveTurn) return b.turn - a.turn
    return b.order - a.order
  })
  return rows
}

export function mergeRoundNotes(extracted, stored, sessionId) {
  const out = new Map();
  for (const [k, v] of extracted) out.set(k, { ...v });
  const mine = stored?.[sessionId];
  if (mine !== null && typeof mine === 'object') {
    for (const [k, v] of Object.entries(mine)) {
      if (v?.edited !== true) continue;
      const cur = out.get(k) ?? { user: '', done: '', userLen: 0, key: k, index: 0 };
      out.set(k, {
        ...cur,
        user: String(v.user ?? cur.user),
        done: String(v.done ?? cur.done),
        // `ask`（该轮用户原话）藏着也没用 —— 页面靠它认轮，必须带到列表接口上
        ask: String(v.ask ?? cur.ask ?? ''),
      });
    }
  }
  return out;
}

/**
 * 一次性迁移：清掉旧口径产生的**伪造轮号**条目。
 *
 * 2026-11-23 之前 `isRealUser` 把宿主注入（`<system-reminder>`／`Time sampled…`／
 * 我们自己的【硬约束提醒】等）也当成"人说的话"，每一条都多切一轮，落盘成 `turn:52`
 * 这种根本不存在的轮次。
 *
 * 判据用**存量数据自身的特征**，而不是"轮号太大就删"：
 * 旧口径写进去的 `user` 列，本身就是那段注入文本；新代码在写入前已经按
 * `isInjectedPromptText` 过滤过，永远产不出这种条目 ⇒ 见到即可删，不会误伤真数据。
 * 旧轮记正文另有 `轮记-<日期>.md` 归档，删 json 不丢内容。
 *
 * @returns 删掉的条数（幂等，每次启动都可以调）
 */
export function migrateFakeTurnKeys(file) {
  try {
    if (!existsSync(file)) return 0;
    const got = readRoundNotesRaw(file);
    if (!got.ok) return 0;
    const all = got.data;
    let dropped = 0;
    for (const rounds of Object.values(all)) {
      if (rounds === null || typeof rounds !== 'object') continue;
      for (const [key, v] of Object.entries(rounds)) {
        if (!key.startsWith('turn:') || v?.edited === true) continue;
        const user = String(v?.user ?? '');
        // 「以【开头」也是旧口径的指纹：真用户不会用方括号报头说话，
        // 而注入的【硬约束提醒】【事前提醒】都长这样。
        if (user === '' || /^【/.test(user) || isInjectedPromptText(user)) {
          delete rounds[key];
          dropped += 1;
        }
      }
    }
      if (dropped > 0) writeJsonAtomic(file, all, 1);
      return dropped;
    } catch {
    return 0;
  }
}

/** 展示用的一句：优先「结论」，没有就退「用户」。 */export function noteSummary(note) {
  if (typeof note === 'string') return note;
  if (note === null || typeof note !== 'object') return '';
  return String(note.done || note.user || '');
}

export const roundNotesPath = (dataDir) => join(dataDir, ROUND_NOTES_FILE);

/** 每会话一份可通读的 md；同一天追加，跨天另起。 */
export const notesArchivePath = (dataDir, sessionId, at = Date.now()) => {
  const d = new Date(at);
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const short = String(sessionId).replace(/^session-/, '').slice(0, 8) || 'unknown';
  return join(dataDir, '轮记', `轮记-${short}-${day}.md`);
};

/**
 * 把某一轮的轮记追加进 md 归档。
 *
 * 同一个 (会话, 轮) 只写一次：靠行内标记判重，避免每轮都往里灌重复段落。
 */
export function appendNoteToArchive(dir, sessionId, roundKey, note, at = Date.now()) {
  try {
    if (typeof dir !== 'string' || dir === '') return null;
    const file = notesArchivePath(dir, sessionId, at);
    const marker = `<!-- round:${roundKey} -->`;
    if (existsSync(file) && readFileSync(file, 'utf8').includes(marker)) return file;
    mkdirSync(dirname(file), { recursive: true });
    const safe = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
    const block = [
      '',
      marker,
      `## ${new Date(at).toLocaleString('zh-CN', { hour12: false })}`,
      `- 用户：${safe(note?.user) || '（未写）'}`,
      `- 结论：${safe(note?.done) || '（未写）'}`,
      '',
    ].join('\n');
    appendFileSync(file, block, 'utf8');
    return file;
  } catch {
    return null;
  }
}

// ───────────────────────── 项目定义（2026-12-03 用户新需求）─────────────────────────
//
// 用户口径：「再额外加一个叫"项目定义"，给轮记工具增加一个新的写入口，两者绑定，
// 都用轮记那个开关决定是否开启。作用是让模型用比较简短的话总结这个对话的作用……
// 用于说明"这个项目是干什么的""这个项目是怎么干的"；防止模型出现记忆混乱。」
//
// 为什么**单独一个文件**、不塞进 round-notes.json：
//   那份是按 `turn:` / `ask:` 键组织的，读盘/合并/裁剪（proxy-fold 的 33% 预算）
//   都在遍历它的键；塞一个异类键进去，等于给三处遍历各埋一个分支。
//   项目定义是"每个会话一条、常驻、不参与轮次排序"，独立存最省事也最不容易串味。
export const PROJECT_DEFS_FILE = 'project-defs.json';

/** 每会话一条项目定义：`{ [sid]: { text, at } }`。 */
export const projectDefsPath = (dataDir) => join(dataDir, PROJECT_DEFS_FILE);

/** 读整份（**永不抛错**：文件坏了当没有）。 */
export function readProjectDefs(file) {
  try {
    if (typeof file !== 'string' || file === '') return {};
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return {};
    const out = {};
    for (const [sid, value] of Object.entries(parsed)) {
      if (sid === '' || value === null || typeof value !== 'object') continue;
      if (typeof value.text !== 'string' || value.text.trim() === '') continue;
      out[sid] = { text: value.text, at: typeof value.at === 'string' ? value.at : '' };
    }
    return out;
  } catch {
    return {};
  }
}

/** 读某个会话的项目定义（没有就返回空串）。 */
export function readProjectDef(file, sessionId) {
  const entry = readProjectDefEntry(file, sessionId);
  return entry.text;
}

/**
 * 读某会话的项目定义**整条**（含 `at` 时间戳）。
 *
 * 为什么要单独一个：设置页要显示「最后更新」，只有 text 就分不清
 * 眼前这段是模型刚写的、还是三天前的老版本 —— 那正好是判断该不该信它的依据。
 */
export function readProjectDefEntry(file, sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (sid === '') return { text: '', at: '' };
  const all = readProjectDefs(file);
  const bare = sid.replace(/^session-/, '');
  for (const key of [sid, bare, bare === '' ? '' : `session-${bare}`]) {
    if (key !== '' && all[key] !== undefined) return all[key];
  }
  return { text: '', at: '' };
}

/**
 * 「本轮更新过项目定义没有」——抽成纯函数，因为这里最容易判错。
 *
 * 两条判据（任一成立即算更新过）：
 * ① `markerTurn === hostTurn`：模型调了 `round_note_write({ project })`，工具会盖这个内存记号；
 * ② **定义文件的 `at` 比上次拦截时刻更晚**：设置页保存、维护脚本等不经工具的写入，
 *    不会碰内存记号；只认①会把"刚写完"判成"没写"，于是每轮都拦、拦到无法收尾。
 *
 * 注意②必须配"上次拦截时刻"而不是"进程启动时刻"：否则三天前写的定义也会被当成本轮写的。
 *
 * @param {object} p
 * @param {number} p.markerTurn 内存记号里的宿主轮次
 * @param {number} p.hostTurn   本轮宿主轮次
 * @param {string} p.at         定义文件里的 ISO 时间（空串＝没有定义）
 * @param {number} p.askedAt    上次拦截时刻（ms，0＝没拦过）
 * @returns {boolean}
 */
export function isProjectDefFresh({ markerTurn, hostTurn, at, askedAt }) {
  if (Number(markerTurn) === Number(hostTurn)) return true;
  const wrote = typeof at === 'string' && at !== '' ? Date.parse(at) : Number.NaN;
  if (!Number.isFinite(wrote)) return false;
  if (!(Number(askedAt) > 0)) return false;
  return wrote > askedAt;
}

/**
 * 项目定义闸门这一轮该做什么：`'block'` / `'notice'` / `'none'`（2026-12-04）。
 *
 * 为什么单独抽出来：`notice` 档曾经是**空壳** —— stop 钩子里只有
 * `if (gateLevelOf(...) === 'block')` 一条分支，档位选「提示」等于选了「关」，
 * 而且没有任何日志能看出"这条闸门今天啥也没干"。抽成纯函数后，
 * 三档的行为可以被单测钉住（`test/project-def-notice.mjs`）。
 *
 * 三档语义（用户口径）：
 *   · `off`    —— 轮记关掉时自动变 off（见 `gateLevelOf`），一个字都不提；
 *   · `notice` —— 没写就把该写什么**排进下一次请求的提示队列**，但**不拦收尾**；
 *   · `block`  —— 没写就 steer 反对收尾，逼本轮补上。
 *
 * @param {object} p
 * @param {string|undefined} p.level 档位（off/notice/block）
 * @param {number} p.markerTurn 内存记号里的宿主轮次
 * @param {number} p.hostTurn   本轮宿主轮次
 * @param {string} p.at         定义文件里的 ISO 时间（空串＝没有定义）
 * @param {number} p.askedAt    上次拦截/提醒时刻（ms，0＝没问过）
 * @returns {'block'|'notice'|'none'}
 */
export function projectDefGateAction({ level, markerTurn, hostTurn, at, askedAt }) {
  if (level !== 'block' && level !== 'notice') return 'none';
  // 第 1 轮与"认不出会话"一律放过：那时候问"我是谁"没有意义，
  // 而且 `hostTurn<=1` 时任何判据都不可信（轮号还没稳住）。
  if (!(Number(hostTurn) > 1)) return 'none';
  if (isProjectDefFresh({ markerTurn, hostTurn, at, askedAt })) return 'none';
  return level === 'block' ? 'block' : 'notice';
}

/**
 * 写某个会话的项目定义（**整条替换**，不是追加）。
 *
 * 为什么不追加：它是"这个项目是什么"的一句话说明，不是流水账；
 * 追加会越滚越长，最后又变成一份要压缩的正文。要改就整条重写。
 */
export function writeProjectDef(file, sessionId, text, at = new Date()) {
  try {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const body = typeof text === 'string' ? text.trim() : '';
    if (sid === '' || body === '') return { ok: false, error: 'empty' };
    const all = readProjectDefs(file);
    all[sid] = { text: body, at: at instanceof Date ? at.toISOString() : String(at) };
    mkdirSync(dirname(file), { recursive: true });
      const out = {};
      // 按写入时间排一下，人看文件时顺序稳定。
      for (const key of Object.keys(all).sort()) out[key] = all[key];
      writeJsonAtomic(file, out, 2);
      return { ok: true, length: body.length };
    } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 清空某个会话的项目定义（2026-12-03）。
 *
 * 为什么单独一个函数而不是 `writeProjectDef(file, sid, '')`：
 * 写入那边**故意**拒绝空正文 —— 那是为了防止"模型手滑给个空串把旧定义抹掉"。
 * 但设置页里的"清空"是**用户显式意图**，必须能生效。两种语义不能共用一条路径，
 * 否则要么堵死用户，要么让模型的空串也能抹数据。
 */
export function clearProjectDef(file, sessionId) {
  try {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (sid === '') return { ok: false, error: 'empty' };
    const all = readProjectDefs(file);
    if (all[sid] === undefined) {
      // 本来就没有：也算清空成功（幂等），但别为此写文件。
      return { ok: true, cleared: false };
    }
    delete all[sid];
    mkdirSync(dirname(file), { recursive: true });
      const out = {};
      for (const key of Object.keys(all).sort()) out[key] = all[key];
      writeJsonAtomic(file, out, 2);
      return { ok: true, cleared: true };
    } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
