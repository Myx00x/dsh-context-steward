/**
 * 结构化错误返回（2026-12-12，用户点名要做的一条）。
 *
 * 为什么要有：工具失败时如果只靠宿主抛异常，模型拿到的是一段自由文本，
 * 想恢复就得猜三件事——**错在哪个参数 / 该改成什么 / 能不能重试**。
 * 猜一次＝一次完整往返（按全价计费）。把这三点写进结构里，模型一次就能改对。
 *
 * 约定（本插件所有自有工具统一）：
 *   `{ ok: false, error: { code, message, hint?, retryable } }`
 *   · code      稳定短标识（模型可据此分支，别用中文长句）
 *   · message   一句话说清"哪一步的什么不合法"
 *   · hint      怎么改（可省略）
 *   · retryable 同一参数原样重试有没有意义
 *
 * 与正常返回的关系：正常路径 `ok: true` 且**不带** `error` 字段。
 * 各工具 `output.schema` 里给 `error` 声明一个可选对象，避免 `additionalProperties:false` 把它拒掉。
 */

/** 各工具 `output.schema.properties` 里共用的一段（可选，正常路径不填）。 */
export const TOOL_ERROR_PROPS = {
  error: {
    type: 'object',
    // ⚠️ 必须显式写 false：宿主 defineTool 的 schema 编译器要求每个 object 都显式声明
    // additionalProperties（漏了会整条工具注册失败：unsupported JSON schema）。2026-12-12 实测。
    additionalProperties: false,
    description: '失败时才有：{code,message,hint?,retryable}。',
    properties: {
      code: { type: 'string' },
      message: { type: 'string' },
      hint: { type: 'string' },
      retryable: { type: 'boolean' },
    },
  },
};

/** 构造一个结构化错误对象（可直接作为 execute 的返回值）。 */
export function toolError(code, message, hint, retryable = false) {
  const error = { code: String(code), message: String(message), retryable: Boolean(retryable) };
  if (typeof hint === 'string' && hint !== '') error.hint = hint;
  return { ok: false, error };
}

/**
 * 把结构化错误渲染成给人看的一小段文本。
 *
 * 为什么还要文本：宿主最终是把工具结果当文本塞进上下文的。
 * JSON 原样扔进去，模型要看懂还得在脑子里解一层；这里给一份**逐行、带结论**的写法，
 * 并且**首行就写死"失败"**，避免模型把失败当成成功继续往下走。
 */
export function renderToolError(err) {
  const e = err && typeof err === 'object' ? err : {};
  const lines = [`⚠️ 工具调用失败（${e.code ?? 'UNKNOWN'}）：${e.message ?? '没有给出原因'}`];
  if (typeof e.hint === 'string' && e.hint !== '') lines.push(`怎么改：${e.hint}`);
  lines.push(`可否原样重试：${e.retryable ? '可以（同一参数重试有意义）' : '不行（先改参数或换做法）'}`);
  return lines.join('\n');
}

/** render 侧的统一入口：命中结构化错误就渲染它，否则返回 null 交给各工具自己的渲染。 */
export function renderToolErrorIfAny(value) {
  if (value && typeof value === 'object' && value.ok === false && value.error) {
    return [{ type: 'text', text: renderToolError(value.error) }];
  }
  return null;
}

/**
 * 包一层 execute：异常兜住，转成结构化错误。
 *
 * 不做的事（有意）：不改参数校验的位置。参数不合法时各工具仍可自己 `return toolError(...)`，
 * 拿到更精确的 code；这一层只负责"没预料到的异常"——那种情况最容易被写成裸文本，
 * 也最容易被模型当成"工具坏了，别用了"。
 */
export function withToolError(toolName, fn) {
  return async function wrapped(args, exec) {
    try {
      return await fn(args, exec);
    } catch (err) {
      const message = err && typeof err.message === 'string' ? err.message : String(err);
      const code = err && typeof err.code === 'string' && err.code !== '' ? err.code : 'TOOL_THREW';
      const result = toolError(
        code,
        `${toolName} 执行时抛异常：${message}`,
        '这是插件侧的意外错误，原样重试通常无效；把这条错误连同当时的参数一起报给用户。',
        false
      );
      // 异常本身要留痕：否则"工具返回 ok:false"会被当成正常失败，真正的崩溃永远查不到。
      try {
        exec?.logger?.('hard-constraints')?.warn?.(`[工具异常] ${toolName} code=${code}：${message}`);
      } catch {
        // 连日志都拿不到时不能再抛，否则这层兜底就没意义了
      }
      return result;
    }
  };
}
