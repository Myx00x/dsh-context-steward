/**
 * L3：把宿主**活的** LLM 注册表投影成"模型清单"。
 *
 * 为什么要这一层（2026-11-27，用户截图对照）：
 *   DSH 自带的「子智能体」设置页能把**所有**模型列出来，因为它是拿 `ctx.llm`
 *   这份活的注册表（`listProviders()` → `listModels()` → `resolveModelInfo()`）现算的。
 *   我们早先读的是 profile 里的配置文本，等于**抄二手账**：
 *   凭据是代理/模拟保存的 provider 一个都读不到，所以"候选模型选不全"。
 *
 * 口径完全对齐 `dsh-api-session-controller/src/catalog.ts`（同一个宿主的官方实现）：
 *   - 每个 provider 一个分组；该 provider 里的模型全列；
 *   - 单个 provider 取模型失败**不拖垮整张表**，记进 failures；
 *   - 空分组丢掉（否则界面上冒出个空壳）；
 *   - 挡位带 defaultEffort，供"换模型必须指定挡位"那条规则用。
 *
 * 本模块是**纯函数**（除了调用传入的 llm 服务），没有 ctx、没有 IO，可单测。
 *
 * @module dsh-context-steward/worker-catalog
 */

/** 没有 llm 服务时怎么办：返回空表 + 一条原因，绝不让调用方炸掉。 */
export const EMPTY_CATALOG = Object.freeze({ groups: [], failures: [], reason: 'NO_LLM' });

/**
 * 取一份活目录。
 *
 * @param {{ listProviders?: Function, listModels?: Function, resolveModelInfo?: Function } | undefined} llm
 *   宿主的 llm 服务（`ctx.llm`）；传 undefined 时返回 EMPTY_CATALOG。
 * @returns {Promise<{groups: Array, failures: Array}>}
 */
export async function buildWorkerCatalog(llm) {
  try {
    if (llm === undefined || llm === null || typeof llm.listProviders !== 'function') {
      return { ...EMPTY_CATALOG };
    }
    const providers = llm.listProviders() ?? [];
    const settled = await Promise.all(providers.map(async (provider) => {
      const providerId = typeof provider?.id === 'string' ? provider.id : '';
      const providerName = typeof provider?.name === 'string' && provider.name !== '' ? provider.name : providerId;
      if (providerId === '') return undefined;
      try {
        const models = (await llm.listModels(providerId)) ?? [];
        const entries = await Promise.all(models.map(async (model) => {
          const modelId = typeof model?.id === 'string' ? model.id : '';
          if (modelId === '') return undefined;
          // resolveModelInfo 才带挡位与徽标；它失败不该让整行消失，退回 listModels 的字段即可。
          let resolved;
          try {
            resolved = typeof llm.resolveModelInfo === 'function'
              ? await llm.resolveModelInfo(providerId, modelId)
              : undefined;
          } catch {
            resolved = undefined;
          }
          const reasoning = resolved?.reasoning ?? model?.reasoning;
          const efforts = Array.isArray(reasoning?.efforts)
            ? reasoning.efforts
              .map((effort) => ({
                id: typeof effort?.id === 'string' ? effort.id : String(effort ?? ''),
                name: typeof effort?.name === 'string' ? effort.name : '',
              }))
              .filter((effort) => effort.id !== '')
            : [];
          return {
            id: modelId,
            provider: providerId,
            name: typeof model?.name === 'string' && model.name !== '' ? model.name : modelId,
            efforts,
            defaultEffort: typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : undefined,
            badge: typeof model?.badge === 'string' ? model.badge : undefined,
          };
        }));
        const rows = entries.filter((entry) => entry !== undefined);
        if (rows.length === 0) return undefined; // 空分组直接丢，不留空壳
        return { id: providerId, name: providerName, models: rows };
      } catch (error) {
        return {
          failure: {
            id: providerId,
            name: providerName,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }));

    const groups = [];
    const failures = [];
    for (const item of settled) {
      if (item === undefined) continue;
      if (item.failure !== undefined) failures.push(item.failure);
      else groups.push(item);
    }
    return { groups, failures };
  } catch (error) {
    return {
      groups: [],
      failures: [{ id: '', name: '', message: error instanceof Error ? error.message : String(error) }],
    };
  }
}

/** 拍平成工具层要的老形状 `[{provider,id,efforts}]`（`resolveWorkerRoute` 认这个）。 */
export function flattenWorkerCatalog(catalog) {
  if (catalog === undefined || catalog === null || !Array.isArray(catalog.groups)) return [];
  const rows = [];
  for (const group of catalog.groups) {
    for (const model of group?.models ?? []) {
      rows.push({
        provider: typeof model?.provider === 'string' ? model.provider : group.id,
        id: typeof model?.id === 'string' ? model.id : '',
        efforts: Array.isArray(model?.efforts) ? model.efforts.map((effort) => effort.id) : [],
      });
    }
  }
  return rows.filter((row) => row.id !== '');
}

/** 一句话总览：`provider 名（N 个模型）`，给"模型找不到"的报错当提示用。 */
export function describeWorkerCatalog(catalog) {
  if (catalog === undefined || catalog === null || !Array.isArray(catalog.groups) || catalog.groups.length === 0) {
    return '（宿主还没提供模型目录）';
  }
  const parts = catalog.groups.map((group) => `${group.name}（${(group.models ?? []).length} 个模型）`);
  return `可选：${parts.join('、')}`;
}
