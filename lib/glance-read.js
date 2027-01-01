/**
 * 「看一眼」读取（2026-12-31 用户定）：给 `read` 工具加一个 `read_type` 参数，
 * 模型每次读文件都要选：`keep` = 长久保留；`glance` = 只看一眼。
 *
 * 为什么放在代理层做（而不是改宿主工具定义）：
 *   · DSH 的 `ctx.tools.register` 不允许给已有工具改参数（同名会冲突），插件只能
 *     restrict / deny；宿主的 read 工具（dsh-tool-fs 的 applyReadTool）参数 schema
 *     是「隐式开放对象」（defineTool 的 parameterSchemaSpecToJsonSchema 不写
 *     additionalProperties:false ⇒ 额外键**不会**被 ToolArgsError 拒掉）。
 *   · 所以本层在**发出去的请求体**里给 read 的 schema 补上 read_type（含 required），
 *     模型就会照它填；宿主对自己的 read 校验时 extra 键合法，read 照常执行。
 *   · 回程不需要拦截：宿主把这条 tool-call 的 arguments 原样存回历史，
 *     下一次请求里我们就能从 tool_calls.arguments 读出 read_type。
 *   · 删除时机＝「模型已经看到结果并给出了下一段 assistant 回复」之后的那个请求：
 *     把这条 read 的 tool_call 与 tool 结果**整条删掉**（不是占位）。这就是用户说的
 *     「下一次思考过后的下一次请求，读取内容直接从上下文抹掉」。
 *
 * 缓存口径（务必如实）：
 *   · 删的是历史里中间的一对消息 ⇒ 从删点往后的后缀**不能复用**旧前缀缓存（位置错开）。
 *   · 但只要删得早（第一次能删的请求就删），删点之后的尾巴只是那条 assistant 回复
 *     （思考＋下一次工具调用），通常远小于被删掉的 read 结果。一次性重算那一小段，
 *     换回之后每一步都少带 20K 上下文的 read 结果。
 *   · 删完后形态稳定（幂等），之后的请求继续命中缓存。
 */

/** 宿主 read 工具的名字（dsh-tool-fs 注册）。 */
export const READ_TOOL_NAME = 'read';
/** 我们在出站 schema 上补的字段名。 */
export const READ_TYPE_FIELD = 'read_type';
export const READ_TYPE_KEEP = 'keep';
export const READ_TYPE_GLANCE = 'glance';
/**
 * 出站 read 工具描述里追加的说明（模型最先读到的地方）。
 * 必须写明「每次都要给」，否则模型会省掉这个参数（默认按 keep 处理，功能就永远不触发）。
 */
export const READ_TYPE_HINT =
  '每次调用必须给 `read_type`：`keep` = 长久保留（读后一直留在上下文，之后还要引用它时用）；'
  + '`glance` = 只看一眼（看完这一次思考、下一次请求起，这次 read 的调用和结果会整条从上下文删掉，'
  + '省上下文；读源码/日志/一次性查证用；之后再需要就重新读）。';

/** 解析 tool_call 的 arguments（字符串或对象都认）；解析不了返回 null。 */
function parseCallArgs(raw) {
  if (raw !== null && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw);
    return v !== null && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** 一条消息里文本部分的长（给 saved 做账；数组/字符串都认）。 */
function contentCharsOf(m) {
  const c = m?.content;
  if (typeof c === 'string') return c.length;
  if (Array.isArray(c)) {
    let n = 0;
    for (const p of c) if (typeof p?.text === 'string') n += p.text.length;
    return n;
  }
  return 0;
}

/**
 * 在**出站请求体**的 `tools` 里给 `read` 工具补上 `read_type`（改成幂等）。
 *
 * 两种形状都认：
 *   · OpenAI 兼容：`{ type:'function', function:{ name, description, parameters } }`
 *   · Anthropic 风：`{ name, description, input_schema }`
 *
 * @param {object} body - 即将发往上游的请求体（原地改）
 * @returns {number} 这一趟改过的 read 工具数（0 = 没找到 read 或已经补过；>0 需要重新序列化）
 */
export function applyReadTypeSchema(body) {
  if (body === null || typeof body !== 'object') return 0;
  const tools = Array.isArray(body.tools) ? body.tools : null;
  if (tools === null) return 0;
  let patched = 0;
  for (const t of tools) {
    if (t === null || typeof t !== 'object') continue;
    const isFunctionShape = t.function !== null && typeof t.function === 'object';
    const holder = isFunctionShape ? t.function : t;
    const name = String(holder?.name ?? t?.name ?? '');
    if (name !== READ_TOOL_NAME) continue;
    const schemaKey = isFunctionShape
      ? 'parameters'
      : (holder.parameters !== undefined ? 'parameters' : (holder.input_schema !== undefined ? 'input_schema' : ''));
    if (schemaKey === '') continue;
    const schema = holder[schemaKey];
    if (schema === null || typeof schema !== 'object') continue;
    let changedThis = false;
    const props = schema.properties !== null && typeof schema.properties === 'object'
      ? schema.properties
      : (schema.properties = {});
    if (props[READ_TYPE_FIELD] === undefined) {
      props[READ_TYPE_FIELD] = {
        type: 'string',
        enum: [READ_TYPE_KEEP, READ_TYPE_GLANCE],
        description: '读取类型。keep=长久保留（读完一直留在上下文）；glance=只看一眼（下一次思考后自动从上下文整条删掉，省上下文）。',
      };
      changedThis = true;
    }
    // required：模型必须每次都选（不给就看默认 keep，删除逻辑也会放过它）。
    if (Array.isArray(schema.required)) {
      if (!schema.required.includes(READ_TYPE_FIELD)) { schema.required.push(READ_TYPE_FIELD); changedThis = true; }
    } else if (schema.required === undefined) {
      schema.required = [READ_TYPE_FIELD];
      changedThis = true;
    }
    if (typeof holder.description === 'string' && !holder.description.includes('read_type')) {
      holder.description = `${holder.description} ${READ_TYPE_HINT}`;
      changedThis = true;
    }
    if (changedThis) patched += 1;
  }
  return patched;
}

/**
 * 把「已经看过一眼」的 read 调用与结果从 messages 里**整条删掉**（原地改）。
 *
 * 判据（全部满足才删）：
 *   ① assistant 的 tool_call 名字是 `read`，arguments 里 `read_type === 'glance'`；
 *   ② 能按 tool_call_id 找到它的 tool 结果消息；
 *   ③ 那条结果之后已经出现过 assistant 消息（＝模型已经看过它、并想过了）。
 *      ——「下一次思考过后的下一次请求」正是这条判据；结果刚回来那一趟不删。
 *
 * 删法：
 *   · tool 结果消息整条删；
 *   · assistant 的 tool_calls 里摘掉这一条调用（若还有别的调用，消息保留）；
 *   · 摘完没有调用、也没有正文的 assistant 消息整条删（有正文的留下正文）。
 *
 * @param {Array<object>} messages - 线上格式的 messages（原地改）
 * @returns {{ removed: number, saved: number }} removed=删掉的 read 调用数；saved=省下的字符数
 */
export function dropGlanceReads(messages) {
  const out = { removed: 0, saved: 0 };
  if (!Array.isArray(messages) || messages.length === 0) return out;

  // 工具结果索引：callId → 消息下标
  const resultIndexById = new Map();
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    const role = m?.role;
    if (role !== 'tool' && role !== 'tool_result') continue;
    const id = String(m?.tool_call_id ?? m?.toolCallId ?? '');
    if (id !== '' && !resultIndexById.has(id)) resultIndexById.set(id, i);
  }
  if (resultIndexById.size === 0) return out;

  // 找 glance read 调用
  const candidates = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m?.role !== 'assistant') continue;
    for (const list of [m.tool_calls, m.toolCalls]) {
      if (!Array.isArray(list)) continue;
      for (const call of list) {
        const holder = call?.function ?? call?.fn ?? {};
        const name = String(holder?.name ?? call?.name ?? '');
        if (name !== READ_TOOL_NAME) continue;
        const args = parseCallArgs(holder?.arguments ?? call?.arguments ?? holder?.args);
        if (args === null) continue;
        if (String(args[READ_TYPE_FIELD] ?? '').trim().toLowerCase() !== READ_TYPE_GLANCE) continue;
        const id = String(call?.id ?? '');
        if (id === '') continue;
        candidates.push(id);
      }
    }
  }
  if (candidates.length === 0) return out;

  // 只删「已经看过、并且已经想过」的：结果之后必须已有 assistant 消息
  const removable = new Set();
  for (const id of candidates) {
    const ri = resultIndexById.get(id);
    if (ri === undefined) continue;
    let seenAssistantAfter = false;
    for (let j = ri + 1; j < messages.length; j += 1) {
      if (messages[j]?.role === 'assistant') { seenAssistantAfter = true; break; }
    }
    if (seenAssistantAfter) removable.add(id);
  }
  if (removable.size === 0) return out;

  const dropMsg = new Set();
  // ① 删结果
  for (const [id, idx] of resultIndexById) {
    if (!removable.has(id)) continue;
    dropMsg.add(idx);
    out.saved += contentCharsOf(messages[idx]);
  }
  // ② 摘调用
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m?.role !== 'assistant') continue;
    let touched = false;
    for (const key of ['tool_calls', 'toolCalls']) {
      const list = m[key];
      if (!Array.isArray(list) || list.length === 0) continue;
      let removedHere = false;
      const kept = [];
      for (const call of list) {
        const id = String(call?.id ?? '');
        if (id !== '' && removable.has(id)) {
          out.removed += 1;
          const holder = call?.function ?? call?.fn ?? {};
          if (typeof holder?.arguments === 'string') out.saved += holder.arguments.length;
          removedHere = true;
        } else {
          kept.push(call);
        }
      }
      if (!removedHere) continue;
      touched = true;
      if (kept.length === 0) delete m[key];
      else m[key] = kept;
    }
    if (!touched) continue;
    const stillHasCalls = [m.tool_calls, m.toolCalls].some((l) => Array.isArray(l) && l.length > 0);
    if (!stillHasCalls && contentCharsOf(m) === 0) dropMsg.add(i);
  }
  if (dropMsg.size > 0) {
    const kept = messages.filter((_, i) => !dropMsg.has(i));
    messages.length = 0;
    for (const m of kept) messages.push(m);
  }
  return out;
}
