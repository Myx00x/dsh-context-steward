/**
 * 折叠代理的「一键接管所有 provider」——纯文本层规划与改写。
 *
 * 为什么需要它（2026-11-24）：
 *   折叠只能在 HTTP 层做 MITM（`llm/stream` 的 options 是 deep-frozen，改不了请求体），
 *   而 MITM 要成立必须**两边同时成立**：
 *     ① 宿主 `llm-pi-ai.config.providers.<id>.baseURL` 指向 `http://127.0.0.1:<port>/<id>`
 *     ② 插件 `config.contextFold.providers.<id>.target` 记着**原来的真实地址**
 *   少任一边，那个 provider 的请求就不经代理 —— 换模型时折叠悄悄失效。
 *   原先只手工配了 opencode-go 一条，其余 provider 全部漏折。
 *
 * 这里的做法是**只动需要动的那几行**（不重新序列化 YAML）：
 *   整份 cordis.patch.yml 有 1.3 万字、几十条注释，用库直接 dump 会把注释和
 *   顺序全冲掉，一旦写坏 DSH 直接起不来。所以只做「行级插入／替换」，
 *   其它字节一律不动，并且是幂等的（跑第二遍不产生任何变更）。
 */

import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 代理地址前缀。带尾斜杠，拼上 provider id 就是该 provider 的入口。 */
export function proxyBase(port, id) {
  return `http://127.0.0.1:${port}/${id}`;
}

/** 这条 baseURL 是不是已经指向本端口的代理。 */
export function isProxyUrl(url, port) {
  if (typeof url !== 'string') return false;
  return url.startsWith(`http://127.0.0.1:${port}/`) || url.startsWith(`http://localhost:${port}/`);
}

/** 从代理地址里取回 provider id（`http://127.0.0.1:18788/oc-go` → `oc-go`）。 */
export function idFromProxyUrl(url, port) {
  if (!isProxyUrl(url, port)) return '';
  const rest = url.replace(/^https?:\/\/[^/]+\//, '');
  return rest.replace(/\/+$/, '');
}

/** 本机地址（ollama 之类）不接管：绕一圈没有收益，还多一个故障点。 */
export function isLocalUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(:|\/|$)/.test(`${url}`);
}

/**
 * 这条 baseURL 是不是「本机任意端口的 `/<id>` 入口」——不看端口，只看形状。
 *
 * 用途只有一个：认出**我们自己以前写进去的代理入口**（端口可能是上几次启动留下的）。
 * 与 `isLocalUrl` 的区别：它回答"这是不是用户自己的本机服务"，
 * 本函数回答"这是不是我们写的、只是端口过期了"。后者必须纠正，不能放过。
 *
 * @returns {string} 认出的 provider id；形状不符返回 ''
 */
export function proxyIdAnyPort(url) {
  if (typeof url !== 'string') return '';
  const m = /^https?:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/([^/?#]+)\/?$/.exec(url.trim());
  if (!m) return '';
  return m[2];
}

/**
 * 扫描某插件块里的 `providers:` 映射。
 *
 * @param {string[]} lines 整份文件按行拆开
 * @param {string} pluginId 顶层 `- id:` 的值（如 `llm-pi-ai`）
 * @param {string} valueKey 每个 provider 下要取/改的字段（`baseURL` 或 `target`）
 * @returns {{entries: Array, mapLine: number, mapIndent: number, lastLine: number, flow: boolean}}
 */
export function scanMap(lines, pluginId, valueKey) {
  /** 当前块正在累加的条目（块结束时才提交，避免被后续顶层条目清空）。 */
  let pending = [];
  let meta = { mapLine: -1, mapIndent: -1, lastLine: -1 };
  /** 已提交的结果：后出现的同名块覆盖先出现的（YAML patch 语义）。 */
  let committed = null;
  let inBlock = false;
  let inMap = false;
  let mapIndent = -1;
  let curIndent = -1;
  let flow = false;

  const commit = () => {
    committed = { entries: pending, mapLine: meta.mapLine, mapIndent: meta.mapIndent, lastLine: meta.lastLine, flow };
  };
  const reset = () => {
    pending = [];
    meta = { mapLine: -1, mapIndent: -1, lastLine: -1 };
    inMap = false;
    mapIndent = -1;
    curIndent = -1;
    flow = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = String(lines[i] ?? '').replace(/\t/g, '  ');
    const trimmed = line.trim();
    const indent = (line.match(/^ */) ?? [''])[0].length;

    // 顶层列表项：`- id: xxx` / `- insert:` 等（缩进 0）
    if (/^- /.test(line)) {
      if (inMap) commit();
      reset();
      inBlock = trimmed === `- id: ${pluginId}`;
      continue;
    }
    if (!inBlock) continue;

    if (!inMap) {
      if (/^providers:\s*(\{.*\})?\s*$/.test(trimmed)) {
        inMap = true;
        mapIndent = indent;
        meta.mapLine = i;
        meta.lastLine = i;
        meta.mapIndent = indent;
        if (trimmed !== 'providers:') flow = true;
      }
      continue;
    }


    // 出了 map（缩进回到 map 同级或更浅）就提交并结束
    if (trimmed !== '' && indent <= mapIndent) {
      inMap = false;
      commit();
      continue;
    }
    if (trimmed === '') continue;
    meta.lastLine = i;

    // provider 条目：比 mapIndent 深一级，形如 `id:`
    if (indent === mapIndent + 2 && /^[^\s#][^:]*:\s*$/.test(trimmed)) {
      pending.push({
        id: trimmed.replace(/:$/, ''), url: '', urlLine: -1, indent,
        apiKeyEnv: '', apiKeyEnvLine: -1, apiKeyEnvIndent: -1,
      });
      curIndent = indent;
      continue;
    }
    if (pending.length === 0) continue;
    const m = trimmed.match(new RegExp(`^${valueKey}:\\s*(.+)$`));
    if (m !== null && curIndent >= 0 && indent > curIndent) {
      const rec = pending[pending.length - 1];
      const scalar = m[1].replace(/\s+#.*$/, '').trim();
      rec.url = scalar.startsWith("'") && scalar.endsWith("'")
        ? scalar.slice(1, -1).replace(/''/g, "'")
        : scalar.replace(/^['"]|['"]$/g, '');
      rec.urlLine = i;
      rec.urlIndent = indent;
    }
    // 顺带捕获 apiKeyEnv（host 侧用来复制给代理路由；fold 侧用来判断缺不缺）。
    // 2026-12-01 根因：路由表只有 target 没有 apiKeyEnv → 代理转发不带 key → 上游 401。
    const km = trimmed.match(/^apiKeyEnv:\s*(.+)$/);
    if (km !== null && curIndent >= 0 && indent > curIndent) {
      const rec = pending[pending.length - 1];
      const scalar = km[1].replace(/\s+#.*$/, '').trim();
      rec.apiKeyEnv = scalar.replace(/^['"]|['"]$/g, '');
      rec.apiKeyEnvLine = i;
      rec.apiKeyEnvIndent = indent;
    }
  }

  if (inMap) commit();
  return committed ?? { entries: pending, mapLine: -1, mapIndent: -1, lastLine: -1, flow: false };
}

/**
 * 纯规划：给定宿主 provider 列表与折叠配置，算出要改哪些行。
 *
 * @param {{entries: Array}} host scanMap(lines, 'llm-pi-ai', 'baseURL')
 * @param {{entries: Array}} fold scanMap(lines, 'hard-constraints', 'target')
 * @param {number} port 代理端口
 * @returns {{rewrite: Array, add: Array, skip: Array}}
 */
export function planRoutes(host, fold, port) {
  const rewrite = [];
  const add = [];
  const keyFix = [];
  const skip = [];
  const folded = new Map((fold?.entries ?? []).map((e) => [e.id, e]));
  const origin = new Map((host?.entries ?? []).map((e) => [e.id, e]));

  // 既有路由缺/错 apiKeyEnv 时，算出怎么补。want 为空（宿主用字面 apiKey 或无 key）则不动。
  // 返回 null＝无需改；replace＝改既有行；否则＝在 target 行后插一行。
  const keyAction = (id, hostEntry, foldEntry) => {
    const want = hostEntry.apiKeyEnv || '';
    if (!want || !foldEntry) return null;
    if (foldEntry.apiKeyEnv === want) return null;
    if (foldEntry.apiKeyEnvLine >= 0) {
      return { id, apiKeyEnv: want, line: foldEntry.apiKeyEnvLine, indent: foldEntry.apiKeyEnvIndent, replace: true };
    }
    return { id, apiKeyEnv: want, afterLine: foldEntry.urlLine, indent: foldEntry.urlIndent, replace: false };
  };
  const pushKeyFix = (id, hostEntry, foldEntry) => {
    const k = keyAction(id, hostEntry, foldEntry);
    if (k) keyFix.push(k);
  };

  for (const [id, entry] of origin) {
    if (typeof entry.url !== 'string' || entry.url === '') {
      skip.push({ id, reason: 'no-baseURL' });
      continue;
    }
    const pointedAt = proxyIdAnyPort(entry.url);
    if (pointedAt === id) {
      if (isProxyUrl(entry.url, port)) {
        // 已接管：只要 target 还在就算完整，否则无法还原原地址，只能报告
        const t = folded.get(id);
        if (t === undefined || t.url === '') skip.push({ id, reason: 'proxied-but-no-target' });
        else {
          pushKeyFix(id, entry, t); // 已接管也可能缺 key（本次事故正是如此）
          skip.push({ id, reason: 'already' });
        }
        continue;
      }
      // 端口漂移：是我们自己写的入口，但端口和本次代理不一致。
      // 2026-12-01 踩过：某次启动代理落在 18898，写进文件后实例再起在 18788，
      // 这条会被下面的 isLocalUrl 当成"用户自己的本机地址"放过 → 永久指向死端口。
      rewrite.push({
        id, from: entry.url, to: proxyBase(port, id), line: entry.urlLine, indent: entry.urlIndent, portDrift: true,
      });
      pushKeyFix(id, entry, folded.get(id));
      continue;
    }
    if (isLocalUrl(entry.url)) {
      skip.push({ id, reason: 'local-url' });
      continue;
    }
    rewrite.push({ id, from: entry.url, to: proxyBase(port, id), line: entry.urlLine, indent: entry.urlIndent });
    const t = folded.get(id);
    if (t === undefined || t.url !== entry.url) add.push({ id, target: entry.url, apiKeyEnv: entry.apiKeyEnv || '' });
    else pushKeyFix(id, entry, t); // 路由已在、target 也对，只可能缺 key
  }

  // 折叠侧多出来、宿主已没有的 provider：留着无害，仅报告
  for (const [id] of folded) {
    if (!origin.has(id)) skip.push({ id, reason: 'fold-only' });
  }

  return { rewrite, add, keyFix, skip };
}

/** 追加到 `baseURL:` 行尾的自动标记，便于人工识别与回退。 */
export const AUTO_TAG = '# 折叠代理（自动接管；原地址见 hard-constraints.contextFold）';

/**
 * 把规划结果落到文本上（**只改/插必要行**）。
 *
 * @returns {{lines: string[], changed: boolean}}
 */
export function applyPlan(lines, plan, meta) {
  const out = lines.slice();
  let changed = false;
  const keyFix = plan.keyFix ?? [];

  // 1) 行替换（不移动行号）：baseURL 改写 ＋ 既有 apiKeyEnv 行替换。
  for (const r of plan.rewrite) {
    if (r.line < 0) continue;
    const pad = ' '.repeat(r.indent);
    const next = `${pad}baseURL: ${r.to}  ${AUTO_TAG}`;
    if (out[r.line] !== next) {
      out[r.line] = next;
      changed = true;
    }
  }
  for (const k of keyFix) {
    if (!k.replace || k.line < 0) continue;
    const pad = ' '.repeat(k.indent);
    const next = `${pad}apiKeyEnv: ${k.apiKeyEnv}`;
    if (out[k.line] !== next) {
      out[k.line] = next;
      changed = true;
    }
  }

  // 2) 行插入（会移动行号）：收集所有插入点，按锚点行号**从大到小**落刀，
  //    高处的插入就不会挪动低处锚点。add 整块插在 fold 末尾；keyFix 插在各自 target 行后。
  const inserts = [];
  if (plan.add.length > 0 && meta.foldLastLine >= 0) {
    const providerIndent = ' '.repeat(meta.foldMapIndent + 2);
    const fieldIndent = ' '.repeat(meta.foldMapIndent + 4);
    const block = [];
    for (const a of plan.add) {
      block.push(`${providerIndent}${a.id}:`);
      block.push(`${fieldIndent}target: '${a.target.replace(/'/g, "''")}'`);
      if (a.apiKeyEnv) block.push(`${fieldIndent}apiKeyEnv: ${a.apiKeyEnv}`);
    }
    inserts.push({ at: meta.foldLastLine, block });
  }
  for (const k of keyFix) {
    if (k.replace || k.afterLine < 0) continue;
    const pad = ' '.repeat(k.indent);
    inserts.push({ at: k.afterLine, block: [`${pad}apiKeyEnv: ${k.apiKeyEnv}`] });
  }
  inserts.sort((a, b) => b.at - a.at);
  for (const ins of inserts) {
    out.splice(ins.at + 1, 0, ...ins.block);
    changed = true;
  }

  return { lines: out, changed };
}

/**
 * 一步到位：从文件文本算出新文本 + 报告。调用方负责备份与写回。
 */
export function syncProviderRoutes(text, port) {
  const lines = String(text).split('\n');
  const host = scanMap(lines, 'llm-pi-ai', 'baseURL');
  const fold = scanMap(lines, 'hard-constraints', 'target');
  const plan = planRoutes(host, fold, port);
  const existingFoldIds = new Set(fold.entries.map(({ id }) => id));
  const blockedReason = host.flow || fold.flow
    ? 'providers 不是受支持的块映射，请手动检查配置。'
    : plan.add.length > 0 && fold.lastLine < 0
      ? '折叠配置缺少 providers 块，无法添加代理路由。'
      : plan.skip.some((entry) => entry.reason === 'proxied-but-no-target')
        ? '有已接管的 provider 缺少 target，请先恢复对应路由。'
        : plan.add.some(({ id }) => existingFoldIds.has(id))
          ? '已有代理路由的 target 与宿主地址不同，请手动确认，避免生成重复条目。'
          : '';
  const safePlan = blockedReason ? { ...plan, rewrite: [], add: [], keyFix: [] } : plan;
  const applied = applyPlan(lines, safePlan, {
    foldLastLine: fold.lastLine,
    foldMapIndent: fold.mapIndent,
  });
  return {
    text: applied.lines.join('\n'),
    changed: applied.changed,
    rewrite: plan.rewrite,
    add: plan.add,
    keyFix: plan.keyFix,
    skip: plan.skip,
    hostFlow: host.flow,
    foldFlow: fold.flow,
    blocked: blockedReason !== '',
    blockedReason,
  };
}

/**
 * 当前 profile 的 cordis.patch.yml 在哪。
 *
 * 用 `DSH_PROFILE_DIR`（宿主启动时注入，最准），没有就按约定的默认结构拼。
 * 早先这块功能写完却从没接进启动流程，就是因为「文件在哪」没人定 —— 定成函数就一句话的事。
 */
export function defaultPatchFile(env = process.env) {
  if (typeof env.DSH_PROFILE_DIR === 'string' && env.DSH_PROFILE_DIR !== '') {
    return join(env.DSH_PROFILE_DIR, 'cordis.patch.yml');
  }
  const home = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== ''
    ? env.DSH_HOME
    : join(homedir(), '.dsh');
  return join(home, 'profiles', env.DSH_PROFILE || 'desktop', 'cordis.patch.yml');
}

/** 备份文件名的时间戳（人类看得懂，且不会撞车到毫秒以外）。 */
function backupStamp(now = Date.now()) {
  const d = new Date(now);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-`
    + `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/**
 * 启动时把「设置页里手动配的 provider」自动接到折叠代理上（幂等、可回退）。
 *
 * 为什么必须自动：折叠要求宿主 baseURL 指向代理**且** target 记着真实地址，
 * 少一边这个 provider 就静默直连 —— 每加一个新 provider 都要人肉补两行，
 * 忘了就是「优化后 79k，实际请求 300k」那种查无可查的现象。
 *
 * 范围按用户口径**只碰 `llm-pi-ai` 块**（＝设置页的模型配置），
 * 订阅类（ocg 等）不在它的 `providers:` 映射里，天然不受影响。
 *
 * 安全底线，按重要性排：
 *   ① 代理没在监听就**一个字都不写** —— 接管等于把请求指向空气，比不折叠严重得多；
 *   ② 任何一步失败只记日志、不抛异常 —— 配置文件写坏会让 DSH 直接起不来；
 *   ③ 写前一定备份，写用「临时文件 + rename」保住原子性；
 *   ④ 规划阶段 blocked（配置结构看不懂）就整份不动，把原因原样报出去。
 *
 * ⚠️ 写盘之后**本次启动不生效**：宿主早把 baseURL 读进内存了。要用户再启动一次。
 */
export function ensureProviderRoutes({ port, file, dryRun = false, now = Date.now(), env = process.env } = {}) {
  const target = typeof file === 'string' && file !== '' ? file : defaultPatchFile(env);
  const base = { file: target, port };

  if (!existsSync(target)) return { ok: false, ...base, reason: 'no-file' };

  let text = '';
  try {
    text = readFileSync(target, 'utf8');
  } catch (error) {
    return { ok: false, ...base, reason: 'read-failed', error: String(error?.message ?? error) };
  }

  let plan = null;
  try {
    plan = syncProviderRoutes(text, port);
  } catch (error) {
    // 解析炸了说明文件格式超出预期，宁可不动
    return { ok: false, ...base, reason: 'plan-failed', error: String(error?.message ?? error) };
  }

  const brief = {
    // 保留 portDrift 等诊断字段：日志要能区分"首次接管"和"纠正过期端口"。
    rewrite: plan.rewrite.map((x) => x),
    add: plan.add.map(({ id, target: t, apiKeyEnv }) => ({ id, target: t, apiKeyEnv })),
    keyFix: (plan.keyFix ?? []).map(({ id, apiKeyEnv }) => ({ id, apiKeyEnv })),
    skip: plan.skip.map(({ id, reason }) => ({ id, reason })),
  };

  if (plan.blocked) return { ok: false, ...base, reason: 'blocked', detail: plan.blockedReason, ...brief };
  if (!plan.changed) return { ok: true, ...base, changed: false, ...brief };
  if (dryRun) return { ok: true, ...base, changed: false, dryRun: true, wouldChange: true, ...brief };

  const stamp = backupStamp(now);
  const backup = `${target}.bak-${stamp}`;
  const tmp = `${target}.tmp-${process.pid}-${stamp}`;
  let backupMade = false;
  try {
    copyFileSync(target, backup);
    backupMade = true;
  } catch (error) {
    // 备份都做不了就不写 —— 出事没法回退
    return { ok: false, ...base, reason: 'backup-failed', error: String(error?.message ?? error), ...brief };
  }
  try {
    writeFileSync(tmp, plan.text, 'utf8');
    renameSync(tmp, target);
  } catch (error) {
    return { ok: false, ...base, reason: 'write-failed', backup, error: String(error?.message ?? error), ...brief };
  }

  return {
    ok: true,
    ...base,
    changed: true,
    needsRestart: true,
    backup: backupMade ? backup : '',
    ...brief,
  };
}

