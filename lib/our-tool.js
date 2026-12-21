/**
 * 本插件的工具外壳（2026-12-12）。
 *
 * 存在的理由只有一件事：**把"结构化错误返回"做成一层，而不是 13 个工具各抄一遍**。
 * 宿主的 `defineTool()` 只负责把项目内的简写 schema 规范成标准 JSON Schema，
 * 它不知道我们的 `{ok:false,error:{...}}` 约定，也不会在 `additionalProperties:false`
 * 的情况下自动放行 `error` 字段 —— 于是每个工具都得自己写三处：schema、render 分支、execute 兜底。
 * 抄 13 遍的结果必然是"有人漏抄一次"，而漏掉的那次正是模型撞上的那次。
 *
 * 这一层做三件事，都是**幂等**的（工具自己写了也不冲突）：
 *   1. 往 `output.schema.properties` 注入 `error`（可选对象，正常路径不填）；
 *   2. render 外层先试结构化错误分支，不是错误就原样交给工具自己的 render；
 *   3. execute 外层 try/catch，未预料异常转成 `{ok:false,error:{code:'TOOL_THREW',...}}` 并留日志。
 *
 * ⚠️ 它不改参数校验。参数不合法时工具自己 `return toolError(...)` 能给出更精确的 code；
 * 这一层只兜"没人想到会抛"的那种异常。
 */
import { defineTool } from '@deepseek-ai/dsh-tools';
import { TOOL_ERROR_PROPS, renderToolErrorIfAny, withToolError } from './tool-error.js';

export function ourTool(def) {
  if (!def || typeof def !== 'object') return defineTool(def);

  // ① schema：注入可选 error 字段（原样复制，不改调用方传进来的对象）
  const out = def.output;
  if (out && typeof out === 'object' && out.schema && typeof out.schema === 'object') {
    const props = out.schema.properties;
    if (props && typeof props === 'object' && !props.error) {
      out.schema = { ...out.schema, properties: { ...props, ...TOOL_ERROR_PROPS } };
    }
  }

  // ② render：先判结构化错误
  if (out && typeof out === 'object' && typeof out.render === 'function') {
    const orig = out.render;
    out.render = (args, value) => {
      const er = renderToolErrorIfAny(value);
      if (er) return er;
      return orig(args, value);
    };
  }

  // ③ execute：兜异常
  if (typeof def.execute === 'function') {
    def.execute = withToolError(def.name ?? 'tool', def.execute);
  }

  return defineTool(def);
}

/** 仅供测试：不经过宿主 defineTool，直接跑外壳三步（宿主的 defineTool 在测试环境里不一定可用）。 */
export function ourToolShim(def) {
  if (!def || typeof def !== 'object') return def;
  const out = def.output;
  if (out && typeof out === 'object' && out.schema && typeof out.schema === 'object') {
    const props = out.schema.properties;
    if (props && typeof props === 'object' && !props.error) {
      out.schema = { ...out.schema, properties: { ...props, ...TOOL_ERROR_PROPS } };
    }
  }
  if (out && typeof out === 'object' && typeof out.render === 'function') {
    const orig = out.render;
    out.render = (args, value) => renderToolErrorIfAny(value) ?? orig(args, value);
  }
  if (typeof def.execute === 'function') {
    def.execute = withToolError(def.name ?? 'tool', def.execute);
  }
  return def;
}

/**
 * 注册工具的**安全外壳**（2026-12-13，0.3.0 适配审计时补）。
 *
 * 为什么需要（这是"极端情况没想过"里最贵的一类）：
 *   宿主在 apply 期间校验每个工具的 schema，**任何一条不合法都会抛出**。
 *   而本插件的 13 处 `ctx.tools.register(...)` 全是裸调（无一处在 try 里），
 *   于是一条 schema 有问题 → apply 抛 → **整个插件不激活** → 铁律、记忆、闸门全没了。
 *   这正是 0.3.0 升级时 agent-loop 的死法（截图里那句
 *   `1 required plugin did not activate`），只是那次不是我们。
 *   我们已经踩过一次同类：`error` 字段没写 `additionalProperties:false`，
 *   15 个测试同时红、整条工具注册失败（见速查 2026-12-12 那条）。
 *
 * 取舍：**丢一个工具，还是丢整个插件**？显然前者。所以这里只兜住注册这一步，
 * 吞掉异常但**必须留下证据**（走 log 回调 → boot.log），否则"工具凭空消失"就成了无声事故。
 *
 * 注意：不改变正常路径的任何行为（返回值原样透传），也不吞工具执行期的异常
 * （那是 withToolError 的事）。
 */
export function safeRegister(ctx, log = () => {}) {
  return function registerTool(def) {
    try {
      return ctx.tools.register(def);
    } catch (error) {
      const name = def?.name ?? def?.function?.name ?? '(未命名)';
      const msg = `工具注册失败（已跳过，插件继续加载）：${name} — ${toShortText(error)}`;
      try { log(msg); } catch { /* 日志自身失败不能变成新故障 */ }
      return undefined;
    }
  };
}

/**
 * `safeRegister` 的一次性版本：注册一个工具，失败就记日志继续。
 * 各处 `ctx.tools.register(ourTool({...}))` 只替换前缀即可（`register(x)` → `registerToolSafe(ctx, x)`，
 * 括号层数不变），因此这个改动是纯文本、零结构风险。
 */
export function registerToolSafe(ctx, def, log = () => {}) {
  return safeRegister(ctx, log)(def);
}

/** 把任何抛出物压成一行短文本（Error / 字符串 / 宿主自定义对象都吃）。 */
function toShortText(value) {
  let text;
  if (value instanceof Error) text = `${value.name}: ${value.message}`;
  else {
    try { text = String(value); } catch { text = '(无法转成文本的抛出物)'; }
  }
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}
