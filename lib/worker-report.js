/**
 * P2：子智能体的**汇报闸**（`dsh_report_result`）。
 *
 * 为什么自己做，而不是用宿主的 `outputSchema`：
 * 宿主的工具 schema 校验器只支持 `type/oneOf/properties/required/additionalProperties/items/enum/const`
 * —— **不支持 `maxLength`**（2026-11-26 实测，见 test/worker-schema.mjs）。所以"结果不许超过 N 字"
 * 没法靠 schema 声明，只能**在工具内部校验 + 退回让模型重报**。
 *
 * 这套东西是整条链路跟宿主自带子智能体**真正不同**的地方：
 * 自带子代理的结论有多长就多长、直接灌进父会话上下文；这里**先量长度，超了就退回重报**。
 *
 * 分层（与 30 号设计一致）：
 * - L3 策略：`inspectReport()` / `reportRetryHint()` —— 纯函数，可单测，不碰 ctx。
 * - L1 存储：`readReports()` / `appendReport()` —— 只碰文件，出错不抛。
 * - L4 接口：`registerReportTools()` —— 只做"把策略和执行粘起来"，不写业务逻辑。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { ourTool, registerToolSafe } from './our-tool.js';
import { pendingWorkerNotices, pushWorkerNotice } from './worker-prompt.js';

/** 汇报正文的默认上限（字）。用户口径：1500 字，可配。 */
export const REPORT_CAP_DEFAULT = 1500;

/** 超限最多退回几次；第 N+1 次超限就收下并标截断，避免死循环。 */
export const REPORT_RETRY_MAX = 2;

/** 存储里最多留多少条（防史山）。 */
const REPORT_KEEP = 200;

/** 字数口径：与项目其它闸一致，用 `str.length`。 */
export function countChars(text) {
  return typeof text === 'string' ? text.length : 0;
}

/**
 * L3：量一下这份汇报合不合规。**纯函数**。
 * @returns {{content:string,chars:number,cap:number,over:boolean,overBy:number}}
 */
export function inspectReport(raw, cap = REPORT_CAP_DEFAULT) {
  const content = typeof raw === 'string' ? raw.trim() : '';
  const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : REPORT_CAP_DEFAULT;
  const chars = countChars(content);
  return {
    content,
    chars,
    cap: limit,
    over: chars > limit,
    overBy: Math.max(0, chars - limit),
  };
}

/** L3：退回时只回一句话（不整段复述、不讲道理），把"压到多少字"说清楚。 */
export function reportRetryHint(chars, cap) {
  return `超了：正文 ${chars} 字，上限 ${cap} 字。请把结论压到 ${cap} 字以内再报一次`
    + '（先给结论，再给要点；删掉过程推理、重复内容和客套话）。';
}

/** L3：第 3 次仍超限时的截断（保留开头，末尾留标记，绝不假装完整）。 */
export function truncateReport(content, cap) {
  const text = typeof content === 'string' ? content : '';
  if (countChars(text) <= cap) return { text, truncated: false };
  let head = text.slice(0, cap);
  // 按 UTF-16 码元切会把 emoji（代理对）切成"半个"：留下孤立高位 `\uD83D`。
  // 那种字符串写进 JSON 是合法的 `\ud83d`，但任何地方再显示一次就变成 `�`，
  // 而且 `JSON.parse` 回来也不等于原文 —— 静默的信息损坏（2026-12-13 编码审计）。
  // 只需处理**末尾是高位代理**这一种：截断只可能在代理对中间断开。
  if (/[\uD800-\uDBFF]/.test(head.at(-1) ?? '')) head = head.slice(0, -1);
  return { text: `${head}\n…（超限，已截断）`, truncated: true };
}

/** L1：汇报存放位置（跟其它插件数据放一起）。 */
export function reportsPath(dataDir) {
  const base = typeof dataDir === 'string' && dataDir !== ''
    ? dataDir
    : join(homedir(), '.dsh', 'plugin-data', 'hard-constraints');
  return join(base, 'worker-reports.jsonl');
}

/** L1：读回最近的汇报（从新到旧）。文件坏了当空，不抛。 */
export function readReports(dataDir, limit = 10) {
  const file = reportsPath(dataDir);
  if (!existsSync(file)) return [];
  try {
    const rows = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((row) => row !== null);
    const take = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 10;
    return rows.slice(-take).reverse();
  } catch {
    return [];
  }
}

/** L1：追加一条汇报。**永不抛**（写不进去也不能把 worker 的活搞崩）。 */
export function appendReport(dataDir, entry) {
  const file = reportsPath(dataDir);
  try {
    mkdirSync(dirname(file), { recursive: true });
    const rows = existsSync(file)
      ? readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '')
      : [];
    rows.push(JSON.stringify(entry));
    const kept = rows.slice(-REPORT_KEEP);
    writeFileSync(file, `${kept.join('\n')}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 从工具执行上下文里取"这个 agent 是谁"。
 *
 * ⚠️ 2026-11-27 真机教训：原来只取 `exec.agent.name`，而实跑时它取不到 ——
 * 所有 worker 都被记成 `(unknown)`，于是**它们共用同一个超限计数器**：
 * A 的两次超限会把 B 的第 1 次超限直接顶成"第 3 次"而被截断。
 * 本仓库登记归属用的是 `agent.session?.id ?? agent.id`（见 apply.js），这里照同一口径。
 */
export function agentKeyOf(exec) {
  const agent = exec?.agent;
  if (agent === undefined || agent === null) return '(unknown)';
  const id = agent?.session?.id ?? agent?.id ?? agent?.name;
  return typeof id === 'string' && id !== '' ? id : '(unknown)';
}

/** 每个 agent 的超限次数（进程内）。成功一次就清零。 */
const attemptsByAgent = new Map();

/** 仅供测试：清掉计数。 */
export function resetReportAttempts() {
  attemptsByAgent.clear();
}

function bumpAttempts(agent) {
  const key = typeof agent === 'string' && agent !== '' ? agent : '(unknown)';
  const next = (attemptsByAgent.get(key) ?? 0) + 1;
  attemptsByAgent.set(key, next);
  return next;
}

/** 读当前计数（不清零）。 */
export function attemptsOf(agent) {
  return attemptsByAgent.get(agent) ?? 0;
}

// —— schema 常量（抽出来为了能离线过一遍宿主的 assertObjectJsonSchema）——

export const REPORT_RESULT_PARAMS = {
  content: { type: 'string', required: true, description: '要汇报的结论正文。先结论后要点，别写过程。' },
  title: { type: 'string', description: '一句话标题（可选）。' },
};

export const REPORT_RESULT_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' }, // 注意：boolean 不能带 required，否则整个工具注册失败
    summary: { type: 'string', required: true },
    chars: { type: 'number' },
    cap: { type: 'number' },
    attempt: { type: 'number' },
    retries: { type: 'number' },
    truncated: { type: 'boolean' },
  },
};

export const REPORT_LIST_PARAMS = {
  limit: { type: 'number', description: '读最近几条，默认 5。' },
};

export const REPORT_LIST_OUTPUT = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string', required: true },
    text: { type: 'string' },
  },
};

/** 提醒队列统一放在 ./worker-prompt.js：提示层与投递层共用一份，避免两份队列各排各的。 */
export {
  pushWorkerNotice,
  drainWorkerNotices as takeWorkerNotices,
  resetWorkerNotices,
} from './worker-prompt.js';

/** 看某会话还有几条没取走（测试与排错用）。 */
export function pendingNoticeCount(sessionId) {
  return pendingWorkerNotices(sessionId).length;
}

/**
 * 找到"这个 worker 的父会话"，把提醒排进它的队列。
 *
 * ⚠️ 走 `subagents.rootOf`，而不是自己维护父子表：worker 可能是任何层级的子代理，
 *   rootOf 是宿主自己的口径，我们抄一份必然先走样。
 *   拿不到就**安静地不提醒**（fail-open）——结论已经落库了，提醒只是方便。
 */
function notifyParent(ctx, exec, line) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined;
    const rootOf = service?.rootOf;
    if (typeof rootOf !== 'function') return false;
    const parent = rootOf.call(service, exec?.agent);
    const parentId = agentKeyOf({ agent: parent });
    if (parentId === '(unknown)') return false;
    if (parentId === agentKeyOf(exec)) return false; // 自己就是根，别提醒自己
    return pushWorkerNotice(parentId, line);
  } catch {
    return false;
  }
}

/**
 * L4：注册两个工具。
 * - `dsh_report_result`：worker 用它汇报，自带长度闸与退回。
 * - `dsh_report_list`：派活方用它取回最近的汇报。
 */
/**
 * 2026-11-28：从 `exec` 里推「这次汇报该用多大的上限」。
 *
 * 抽成导出纯函数是为了能单测 —— 真实 `exec.agent.session` 上到底有没有
 * `parentSessionId`，取决于宿主版本；测不了那件事，但能测「有就走会话、
 * 没有就退回兜底、值不合法也不炸」这三条。
 *
 * @param exec 工具执行上下文
 * @param settingsFor `(sessionId) => 设置对象`；不是函数时直接走兜底
 * @param fallback 拿不到父会话时用的上限
 */
export function reportCapForExec(exec, settingsFor, fallback) {
  if (typeof settingsFor !== 'function') return fallback;
  let parentId = '';
  try {
    const s = exec?.agent?.session;
    parentId = String(s?.parentSessionId ?? s?.parent ?? '');
  } catch {
    parentId = '';
  }
  if (parentId === '') return fallback;
  try {
    const mine = settingsFor(parentId);
    const v = mine?.reportCap;
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
  } catch {
    return fallback;
  }
}

export function registerReportTools(ctx, { config, log, dataDir, settingsFor } = {}) {
  const cap = Number.isFinite(config?.workerReportCap) && config.workerReportCap > 0
    ? Math.floor(config.workerReportCap)
    : REPORT_CAP_DEFAULT;

  /**
   * 2026-11-28：汇报上限**按父会话**取 —— 设置页已经按对话独立了，
   * 这里再吃全局那一份就等于没生效。
   *
   * ⚠️ 诚实边界：worker 是**独立 session**，`exec.agent.session` 上不一定带
   * `parentSessionId`（宿主把它放在会话列表投影层）。拿不到就退回全局 `cap`，
   * 行为与改动前一致、不会炸。所以这条是「能按会话就按，不能就和以前一样」。
   */
  const capForExec = (exec) => reportCapForExec(exec, settingsFor, cap);

  registerToolSafe(ctx, ourTool({
    name: 'dsh_report_result',
    description:
      '把结论汇报出来（子智能体干完活必须调它）。正文有字数上限，超了会被退回让你压缩后重报。'
      + '只写结论与要点，不要写推理过程。',
    parameters: REPORT_RESULT_PARAMS,
    output: {
      schema: REPORT_RESULT_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: String(value?.summary ?? '（无结果）') }],
    },
    execute(args, exec) {
      const agent = agentKeyOf(exec);
      const seen = inspectReport(args?.content, capForExec(exec));

      if (seen.content === '') {
        return { ok: false, summary: '正文是空的：请把结论写进 content 再报。', chars: 0, cap: seen.cap };
      }

      if (seen.over) {
        const attempt = bumpAttempts(agent);
        if (attempt <= REPORT_RETRY_MAX) {
          log?.('info', `[worker-report] 超限退回 agent=${agent} chars=${seen.chars} cap=${seen.cap} attempt=${attempt}`);
          return {
            ok: false,
            summary: reportRetryHint(seen.chars, seen.cap),
            chars: seen.chars,
            cap: seen.cap,
            attempt,
          };
        }
        const cut = truncateReport(seen.content, seen.cap);
        appendReport(dataDir, {
          at: new Date().toISOString(),
          agent,
          title: typeof args?.title === 'string' ? args.title : '',
          chars: countChars(cut.text),
          truncated: true,
          attempt,
          content: cut.text,
        });
        log?.('warn', `[worker-report] 连续超限 agent=${agent} chars=${seen.chars} 已截断收下`);
        return {
          ok: true,
          summary: `连续 ${attempt} 次超限（${seen.chars} 字 > ${seen.cap} 字），已截断收下并标记 truncated。`,
          chars: countChars(cut.text),
          cap: seen.cap,
          attempt,
          truncated: true,
        };
      }

      // 记下"它被退回了几次才达标"——这是审计用的，别清零后再写 0（那样看不出退回发生过）。
      const bounced = attemptsOf(agent);
      attemptsByAgent.delete(agent);
      appendReport(dataDir, {
        at: new Date().toISOString(),
        agent,
        title: typeof args?.title === 'string' ? args.title : '',
        chars: seen.chars,
        truncated: false,
        retries: bounced,
        content: seen.content,
      });
      log?.('info', `[worker-report] 已收下 agent=${agent} chars=${seen.chars} retries=${bounced}`);
      // 提醒父会话"有人交结论了"——只排一行指针，不搬正文（正文让父会话按需去取）。
      const noticed = notifyParent(
        ctx,
        exec,
        `- ${agent} 交了结论（${seen.chars} 字${bounced > 0 ? `，退回 ${bounced} 次后达标` : ''}），用 dsh_report_list 取回。`,
      );
      return {
        ok: true,
        summary: `已记录（${seen.chars} / ${seen.cap} 字）${noticed ? '，已提醒派活方' : ''}。`,
        chars: seen.chars,
        cap: seen.cap,
        retries: bounced,
        truncated: false,
      };
    },
  }));

  registerToolSafe(ctx, ourTool({
    name: 'dsh_report_list',
    description: '取回子智能体最近的汇报（从新到旧）。派活方用它看结果。',
    parameters: REPORT_LIST_PARAMS,
    output: {
      schema: REPORT_LIST_OUTPUT,
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? value?.summary ?? '（无结果）') }],
    },
    execute(args) {
      const limit = Number.isFinite(args?.limit) && args.limit > 0 ? Math.floor(args.limit) : 5;
      const rows = readReports(dataDir, limit);
      if (rows.length === 0) {
        return { ok: true, summary: '还没有任何汇报。', text: '（空）' };
      }
      const text = rows.map((row) => {
        const flag = row.truncated === true ? '（截断）' : '';
        const title = row.title ? ` ${row.title}` : '';
        return `· [${row.at}] ${row.agent}${title}${flag} ${row.chars} 字\n${row.content}`;
      }).join('\n\n');
      return { ok: true, summary: `最近 ${rows.length} 条汇报。`, text };
    },
  }));
}
