/**
 * 工具返回值的“schema 自洽”校验。
 *
 * 为什么需要它（2026-12-08 真机事故）：
 *   `quick_ref_read` 的 output schema 写着 `additionalProperties: false`，
 *   我往 return 里加了 `truncated`/`total` 却没在 schema 里声明。
 *   当时：语法检查过、127 个测试全绿、打包正常 —— 但真机一调用整个工具报错：
 *     tool "quick_ref_read" returned invalid output:
 *     "value.truncated" is not a declared property
 *
 * 教训：**测试全绿不等于工具能用。** 这类错只在工具边界上暴露，
 * 所以校验也必须在边界上做，而不是靠“读源码猜字段”（那种做法我试过，
 * 静态解析极易误伤别的工具，连错三次）。
 */

/**
 * 找出 value 里 schema 未声明的顶层键。
 * @param {{properties?: object, additionalProperties?: boolean}} schema
 * @param {object} value
 * @returns {string[]} 未声明的键名（空数组表示自洽）
 */
export function extraKeys(schema, value) {
  if (!schema || typeof schema !== 'object') return [];
  if (schema.additionalProperties !== false) return [];
  const props = schema.properties;
  if (!props || typeof props !== 'object') return [];
  if (!value || typeof value !== 'object') return [];
  return Object.keys(value).filter((k) => !Object.prototype.hasOwnProperty.call(props, k));
}

/**
 * 校验不通过时抛错（错误文案要说清“加了字段却没声明”这件事，
 * 否则下次看到的人只会以为是序列化 bug）。
 */
export function assertFitsSchema(schema, value, toolName = '工具') {
  const extra = extraKeys(schema, value);
  if (extra.length === 0) return;
  throw new Error(
    `${toolName} 返回了 output schema 未声明的字段：${extra.join(', ')}。`
    + 'schema 是 additionalProperties:false 时，'
    + '加字段必须同时在 output.schema.properties 里声明，否则整个工具会被判非法输出。',
  );
}
