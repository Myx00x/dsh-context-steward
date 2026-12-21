/**
 * L4：给设置页用的读写路由（`/…/worker`）。
 *
 * 只做三件事：读出"当前设置 + 活模型目录"、保存设置并**立刻**作用到本进程、
 * 保存后刷一次目录。**不碰**工具与提示段——那些有自己的注册路径。
 *
 * 为什么目录要现算：用户 2026-11-27 的截图对照发现，自带「子智能体」设置页能把
 * 所有模型列出来（它拿 `ctx.llm` 的活注册表），而我们早先读 profile 文本，
 * 代理/模拟保存的 provider 一个都读不到 ⇒ "候选模型选不全"。
 *
 * @module dsh-context-steward/worker-routes
 */
import { describeWorkerCatalog } from './worker-catalog.js';

/**
 * 从请求里取"这是哪个对话"（2026-11-28：设置改成按对话独立）。
 *
 * 设置页会带 `?session=<id>`；老版本不带的，退回空串 = 只读写 defaults，
 * **不会串到别的会话**。做一层清洗：只留合法字符，避免 `../` 之类进文件名或键名。
 */
const sessionFromRequest = (url, payload) => {
  // 2026-12-03：设置页要能改"新对话默认"（不改当前对话）。
  // 带 `?scope=defaults` 就明确表示"写 defaults 层"，返回空串正好是 store 的 defaults 语义。
  if (url?.searchParams?.get('scope') === 'defaults') return '';
  const raw = url?.searchParams?.get('session')
    ?? (typeof payload?.session === 'string' ? payload.session : '')
    ?? '';
  const id = String(raw).trim();
  if (id === '') return '';
  return /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : '';
};

/** 给测试用的出口（路由内部用的同一个判定）。 */
export const __sessionFromRequest = sessionFromRequest;

const reply = (res, status, payload) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
};

const readBody = async (req) => {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) return undefined; // 只收一个小 JSON，别给本机留内存放大器
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return undefined;
  }
};

/**
 * 注册 `GET/POST ${base}/worker`。
 *
 * @param {{ register: Function }} webServer
 * @param {{
 *   base: string,
 *   getSettings: () => object,
 *   setSettings: (patch: object) => { ok: boolean, settings?: object, error?: string },
 *   getCatalog: () => object,
 *   refreshCatalog: () => Promise<object>,
 *   recordBoot?: (channel: string, message: string) => void,
 * }} deps
 * @returns {Array<Function>} 撤销函数
 */
export function registerWorkerRoutes(ctx, deps) {
  // 2026-11-27 真机踩到：调用方传进来的是**上下文**（跟 registerQuickRefRoutes 同一形状），
  // 直接 `ctx.register` 会被 Cordis 当成"取未声明的服务"，报
  // `cannot get property "register" without inject`，路由整块注册失败。
  const webServer = ctx?.webServer ?? ctx;
  if (webServer === undefined || typeof webServer.register !== 'function') {
    throw new Error('没有可用的 webServer 服务');
  }
  const { base, getSettings, setSettings, getCatalog, refreshCatalog, recordBoot, validatePatch } = deps;
  const disposers = [];

  disposers.push(webServer.register({
    kind: 'prefix',
    path: `${base}/worker`,
    handler: async (req, res) => {
      try {
        if (req.method === 'POST') {
          const payload = await readBody(req);
          if (payload === undefined) {
            reply(res, 400, { ok: false, error: 'bad json' });
            return;
          }
          // 设置按对话独立：读、校验、写都用同一个 sessionId。
          const sid = sessionFromRequest(req.url ? new URL(req.url, 'http://127.0.0.1') : undefined, payload);
          // 2026-11-27 F16：保存前必须校验三件套。
          // 这里曾经什么都不校验，`hy4-flash-free + low` 被照样存盘，派活时上游拒绝、
          // 子代理静默秒死。校验放在保存**之前**，让"存下来的"和"能跑的"一致，
          // 而不是存下来再在派活时偷偷纠正（那样设置页显示的和实际跑的不是一回事）。
          if (typeof validatePatch === 'function') {
            // ⚠️ 必须 await：apply.js 传进来的校验器是 async（它要现刷一次目录）。
            // 漏了 await，`verdict` 就是个 Promise、`verdict.ok` 恒为 undefined，
            // 校验器等于写成摆设 —— 这种"写了但不生效"最容易骗自己。
            const verdict = await validatePatch(payload, sid);
            if (verdict !== undefined && verdict !== null && verdict.ok === false) {
              recordBoot?.('worker-routes', `rejected ${JSON.stringify(payload)} → ${verdict.error}`);
              reply(res, 400, { ok: false, error: verdict.error, settings: getSettings(sid) });
              return;
            }
          }
          const out = setSettings(payload, sid);
          if (out.ok !== true) {
            reply(res, 400, { ok: false, error: out.error ?? 'save failed' });
            return;
          }
          // 改完立刻刷目录：用户可能刚保存了一个代理 provider 的凭据。
          const catalog = await refreshCatalog();
          recordBoot?.('worker-routes', `saved ${JSON.stringify(out.settings ?? {})}`);
          reply(res, 200, { ok: true, settings: out.settings, catalog });
          return;
        }
        // 打开设置页时**现算**一次：适配器是异步注册的，用旧缓存会把能用的
        // provider 误标成"配置里有、未激活"（2026-11-27 用户报）。
        let catalog = getCatalog();
        try {
          if (typeof refreshCatalog === 'function') catalog = await refreshCatalog();
        } catch {
          // 现算失败就退回缓存，宁可标签旧一点，也不能让页面打不开。
        }
        reply(res, 200, {
          ok: true,
          settings: getSettings(sessionFromRequest(req.url ? new URL(req.url, 'http://127.0.0.1') : undefined, undefined)),
          catalog,
          catalogSummary: describeWorkerCatalog(catalog),
        });
      } catch (error) {
        reply(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  return disposers;
}
