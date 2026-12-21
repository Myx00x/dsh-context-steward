/**
 * L0 探针：问清宿主「子智能体」地基到底长什么样。
 *
 * 为什么要有这一层（设计见 `记忆/功能详解/07-架构与增强/30-多模型协同-架构设计.md`）：
 * 多模型协同整套功能都建立在 `ctx.subagents` 之上，而我们对它有 5 条**推断**而非事实：
 *   ①profile 根上下文能不能拿到这个服务；
 *   ②全局 `maxDepth` 被设成 0 时，逐次传 `maxDepth:1` 还放不放行；
 *   ③真实并发容量是多少（速查记 3、设置页截图 9、DSH 默认 8，三个数打架）；
 *   ④`outputSchema` 支不支持 `maxLength`（决定能不能"让子智能体自己精简"，而不是我们截断）；
 *   ⑤spawn provider 有哪些能力位。
 *
 * 没有 ①②④ 的实测答案，L1~L4 写出来就是空中楼阁 —— 所以先有这一层，且**永远只读**：
 * 不建子代理、不发模型请求、不改任何配置，只把观测结果写进 boot.log。
 *
 * 每次启动都跑（不是一次性）：DSH 升级后这些事实可能变，探针跟着重启自证最省事。
 */

/** 探针只读：拿不到服务就如实记「拿不到」，绝不自己造一个。 */
const SERVICE_NAME = 'subagents';

/** 我们关心的能力位（spawn 声明过的四个，加两个判断连续性用的）。 */
const CAPABILITY_KEYS = ['agentOptions', 'agentPreset', 'outputSchema', 'depthLimit'];

/**
 * 安全取值：任何一步抛错都只影响它自己那一行，不能让探针把插件拖垮。
 * @param fn 取值动作。
 * @returns `{ ok, value }` 或 `{ ok:false, error }`。
 */
function safe(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 把任意值压成一行短描述，避免往日志里灌大对象。 */
function brief(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'function') return 'function';
  if (typeof value === 'string') return value.length > 60 ? `${JSON.stringify(value.slice(0, 60))}…` : JSON.stringify(value);
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return `[${value.length}]`;
  if (value instanceof Map) return `Map(${value.size})`;
  if (value instanceof Set) return `Set(${value.size})`;
  return `{${Object.keys(value).slice(0, 8).join(',')}}`;
}

/**
 * 取 `subagents` 服务：优先 `ctx.get()`（ptc 与 tool-subagent 都这么拿），
 * 退回直接属性。两者都没有就是「拿不到」，这是必须如实上报的结论。
 */
function resolveService(ctx) {
  const viaGet = safe(() => (typeof ctx.get === 'function' ? ctx.get(SERVICE_NAME) : undefined));
  if (viaGet.ok && viaGet.value) return { via: 'ctx.get', svc: viaGet.value };
  const viaProp = safe(() => ctx[SERVICE_NAME]);
  if (viaProp.ok && viaProp.value) return { via: 'ctx.subagents', svc: viaProp.value };
  return {
    via: 'none',
    svc: undefined,
    detail: viaGet.ok ? 'ctx.get 返回空' : `ctx.get 抛错: ${viaGet.error}`,
  };
}

/**
 * 探测 spawn provider 的能力位（不靠猜，按 provider 实例读）。
 * @returns 一行描述，例如 `spawn{agentOptions,outputSchema,…}·零父上下文`。
 */
function describeProvider(svc, name) {
  const got = safe(() => svc.getProvider(name));
  if (!got.ok) return `${name}:抛错(${got.error})`;
  const provider = got.value;
  if (!provider) return `${name}:不存在`;
  const caps = provider.capabilities ?? {};
  const on = CAPABILITY_KEYS.filter((k) => caps[k] === true);
  const off = CAPABILITY_KEYS.filter((k) => caps[k] !== true);
  return `${name}{开:${on.join('/') || '无'}·关:${off.join('/') || '无'}}`
    + `·零父上下文=${provider.inheritsParentContext === false ? '是' : '否'}`;
}

/** 列出已注册的 provider 名：先试 `listProviders()`，退回内部 Map。 */
function listProviderNames(svc) {
  const viaList = safe(() => (typeof svc.listProviders === 'function' ? svc.listProviders() : undefined));
  if (viaList.ok && Array.isArray(viaList.value)) return viaList.value.map((p) => (typeof p === 'string' ? p : p?.name)).filter(Boolean);
  const viaMap = safe(() => (svc.providers instanceof Map ? [...svc.providers.keys()] : undefined));
  if (viaMap.ok && Array.isArray(viaMap.value)) return viaMap.value;
  return [];
}

/**
 * ④ 结构化 schema 支不支持 `maxLength` —— 这条决定「让子智能体自己精简」能不能落地：
 * 支持就在 schema 里限字数，超了宿主自己报错退回；不支持就只能我们截断（用户明确不要）。
 * 用动态 import 拿 `assertObjectJsonSchema`：插件包不一定把它列成依赖，拿不到就如实记。
 */
async function probeSchemaKeywords() {
  const mod = await safeAsync(() => import('@deepseek-ai/dsh-tools'));
  if (!mod.ok) return `拿不到 dsh-tools(${mod.error})`;
  const assert = mod.value?.assertObjectJsonSchema;
  if (typeof assert !== 'function') return 'dsh-tools 里没有 assertObjectJsonSchema';

  const plain = { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] };
  const bounded = { type: 'object', additionalProperties: false, properties: { text: { type: 'string', maxLength: 1500 } }, required: ['text'] };
  const a = safe(() => assert(plain));
  const b = safe(() => assert(bounded));
  const plainOk = a.ok ? '接受' : `拒绝(${a.error})`;
  const boundedOk = b.ok ? '接受' : `拒绝(${b.error})`;
  return `无约束:${plainOk}·带maxLength:${boundedOk}`;
}

/** async 版的 safe。 */
async function safeAsync(fn) {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 跑一次探针。**只读、不发请求、不建子代理**；任何异常都被吃掉，由调用方兜底。
 * @param ctx 插件的 cordis 上下文（profile 根）。
 * @param log `(step, detail) => void`，写进 boot.log。
 */
export async function probeWorkerCapabilities(ctx, log) {
  const emit = (step, detail) => {
    try {
      log(step, detail);
    } catch {
      /* 日志写不进去也不能影响插件 */
    }
  };

  const got = resolveService(ctx);
  if (!got.svc) {
    // 拿不到服务：如实记下，并把「后果」写清楚 —— 这一步红了，L2~L4 全部不用写。
    emit('[P0 探针] 服务', `拿不到 ctx.subagents（${got.via}·${got.detail ?? ''}）⇒ 多模型协同不可实现，须换方案`);
    return { reachable: false };
  }

  const svc = got.svc;
  emit('[P0 探针] 服务', `拿得到（via ${got.via}）`);

  // 方法面：哪些在用到的接口真的存在。
  // `prompt` 是"结案后再追一句话"的通道（Remote 方法），用来判断能不能做"太长就退回重报"。
  const methods = ['startActivation', 'getProvider', 'resolveMaxDepth', 'rootOf', 'registerProvider', 'prompt'];
  emit('[P0 探针] 方法', methods.map((m) => `${m}=${typeof svc[m] === 'function' ? '有' : '无'}`).join(' '));

  // ① provider 与能力位。
  const names = listProviderNames(svc);
  emit('[P0 探针] provider', names.length === 0 ? '列不出来（接口名可能变了）' : names.map((n) => describeProvider(svc, n)).join(' | '));

  // ② 深度：全局值 vs 逐次覆盖。这条决定「用户关掉自带插件后我们还能不能派」。
  const globalDepth = safe(() => svc.resolveMaxDepth());
  const explicit1 = safe(() => svc.resolveMaxDepth(1));
  const explicit0 = safe(() => svc.resolveMaxDepth(0));
  const managed = safe(() => svc.resolveMaxDepth('provider-managed'));
  emit(
    '[P0 探针] 深度',
    `全局=${globalDepth.ok ? brief(globalDepth.value) : `抛错(${globalDepth.error})`}`
    + ` 传1=${explicit1.ok ? brief(explicit1.value) : `抛错(${explicit1.error})`}`
    + ` 传0=${explicit0.ok ? brief(explicit0.value) : `抛错(${explicit0.error})`}`
    + ` provider-managed=${managed.ok ? brief(managed.value) : `抛错(${managed.error})`}`,
  );

  // ③ 并发容量：从服务配置读，读不到就记「读不到」（不要拿速查里的旧数当事实）。
  const cfg = safe(() => svc.config);
  const capacity = cfg.ok && cfg.value
    ? `maxActiveSubagents=${brief(safe(() => cfg.value.maxActiveSubagents?.get?.() ?? cfg.value.maxActiveSubagents).value)}`
      + ` maxDepth=${brief(safe(() => cfg.value.maxDepth?.get?.() ?? cfg.value.maxDepth).value)}`
    : '读不到 config';
  emit('[P0 探针] 容量', capacity);

  // ④ schema 关键字：决定「超限让它自己精简」能否实现。
  emit('[P0 探针] schema', await probeSchemaKeywords());

  return { reachable: true, providers: names, globalDepth: globalDepth.ok ? globalDepth.value : undefined };
}
