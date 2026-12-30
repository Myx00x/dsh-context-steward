/**
 * 对话完成邮件提醒（2026-12-18 用户要求）。
 *
 * 触发口径与任务结束提示音**完全同源**：只有「自己没登记重启的主对话 turn/end」才发，
 * 子代理不发；别的会话登记了重启（全局 pending）或重启开火，都不影响本会话这两项提醒
 * （由 task-end-sound tracker 按会话判定）。
 *
 * 全局设置：`~/.dsh/plugin-data/hard-constraints/notify-email.json`（`{ email }`），
 * 设置页「对话设置」顶部的全局卡片读写它；留空＝关闭。它不是按会话的档位，不随会话切。
 *
 * 投递（2026-12-19 用户定案：直发才是主路，转发只做手动兜底）：
 *   ① 默认/推荐：QQ 邮箱 SMTP 授权码直发，经 smtp.qq.com:465 TLS，用自己的邮箱发给自己。
 *   ② FormSubmit AJAX 转发只有用户显式保存 route=formsubmit 才会调用；慢且回执不可靠，不再自动回退。
 *      首次启用转发要向该邮箱确认；它可能延迟到达，所以一次通知只提交一次，超时也不补发。
 *   ③ 缺授权码时明确报 SMTP_NOT_CONFIGURED，既不假装成功也不偷走转发；关闭邮箱则安静跳过。
 * 发送失败不抛给调用方、不影响宿主事件分发；结果写 boot.log 的 task-end-mail 分类，绝不记录授权码。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const NOTIFY_EMAIL_FILE_NAME = 'notify-email.json';
export const NOTIFY_SMTP_FILE_NAME = 'notify-smtp.json';
export const NOTIFY_ROUTE_FILE_NAME = 'notify-mail-route.json';
export const COMPLETION_MAIL_ENDPOINT = 'https://formsubmit.co/ajax/';

/**
 * 2026-12-19：FormSubmit 的公开 AJAX 转发不保证送达时延——生产实机有 1.9s / 3.2s 成功，
 * 也有一次 84s 才报 HTTP 522（用户约两分钟才收到）；一次性邮箱实测 HTTP 要 13~45s，邮件
 * 才写入收件箱。等待/重试在自己的进程里做不出速度，而且三次 abort 实收三封证明错误重试会重复。
 * 现方案：在设置页填 QQ 邮箱的 SMTP 授权码（不是登录密码），默认由 nodemailer 经 smtp.qq.com:465
 * TLS 直接投递；没填就明确不发送，不偷偷走转发。FormSubmit 仅用户显式选择时才作为手动兜底。
 * 授权码只存本机插件数据目录、GET 不回传，日志不打印；它不是 QQ 登录密码，也不进聊天内容。
 */
export function smtpProfileFor(email) {
  const normalized = normalizeNotifyEmail(email);
  if (!normalized.ok || normalized.email === '') return null;
  const at = normalized.email.lastIndexOf('@');
  const domain = normalized.email.slice(at + 1).toLowerCase();
  if (domain === 'qq.com' || domain === 'vip.qq.com' || domain === 'foxmail.com') {
    return { host: 'smtp.qq.com', port: 465, secure: true, user: normalized.email };
  }
  return null;
}

export function normalizeSmtpAuthCode(raw) {
  if (typeof raw !== 'string') return { ok: false, code: '', error: '授权码必须是文本' };
  const code = raw.trim();
  if (code === '') return { ok: true, code: '' };
  if (code.length < 6 || code.length > 64 || /[\s\r\n\0]/.test(code)) return { ok: false, code: '', error: '授权码形状不对（应是邮箱生成的 SMTP 授权码，不是登录密码）' };
  return { ok: true, code };
}

/** 仅在本机插件数据目录保存授权码；文件权限交给用户目录 ACL，绝不经设置 GET 回传。 */
export function writeNotifySmtpCredential(dataDir, email, rawCode) {
  const norm = normalizeSmtpAuthCode(rawCode);
  if (!norm.ok) return norm;
  const profile = smtpProfileFor(email);
  if (!profile) return { ok: false, code: '', error: 'SMTP 直发目前只支持 QQ 邮箱 / Foxmail 收件地址' };
  if (norm.code === '') return clearNotifySmtpCredential(dataDir);
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, NOTIFY_SMTP_FILE_NAME), JSON.stringify({ user: profile.user, code: norm.code, updatedAt: new Date().toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 });
    return { ok: true, code: norm.code };
  } catch (error) {
    return { ok: false, code: '', error: `保存授权码失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

export function clearNotifySmtpCredential(dataDir) {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, NOTIFY_SMTP_FILE_NAME), JSON.stringify({ user: '', code: '', updatedAt: new Date().toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 });
    return { ok: true, code: '' };
  } catch (error) {
    return { ok: false, code: '', error: `清除授权码失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 凭据与当前收件地址绑定：换绑收件箱后旧授权码不再使用。空/损坏/不匹配一律当未配置。 */
export function readNotifySmtpCredential(dataDir, email) {
  const profile = smtpProfileFor(email);
  if (!profile) return '';
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, NOTIFY_SMTP_FILE_NAME), 'utf8'));
    if (String(parsed?.user ?? '').toLowerCase() !== profile.user.toLowerCase()) return '';
    const norm = normalizeSmtpAuthCode(typeof parsed?.code === 'string' ? parsed.code : '');
    return norm.ok ? norm.code : '';
  } catch {
    return '';
  }
}

/**
 * 投递路由偏好：只有两个明确值，没有含糊的 auto。
 *   smtp（默认，fail-closed）：只能走自己的 QQ 邮箱授权码直发；缺码不发送，绝不偷偷转给第三方。
 *   formsubmit：用户显式选择的手动兜底；即使本机存有授权码也按偏好走转发。
 * 文件缺失/损坏/旧版本不认识的任何值 → smtp，避免升级后意外回到会延迟和重复的公共转发。
 */
export function normalizeNotifyRoute(raw) {
  return raw === 'smtp' || raw === 'formsubmit' ? raw : '';
}

export function readNotifyRoute(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, NOTIFY_ROUTE_FILE_NAME), 'utf8'));
    return normalizeNotifyRoute(parsed?.route) || 'smtp';
  } catch {
    return 'smtp';
  }
}

export function writeNotifyRoute(dataDir, raw) {
  const route = normalizeNotifyRoute(raw);
  if (route === '') return { ok: false, error: '投递方式只能是 smtp（QQ邮箱直发）或 formsubmit（手动兜底转发）' };
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, NOTIFY_ROUTE_FILE_NAME), JSON.stringify({ route, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    return { ok: true, route };
  } catch (error) {
    return { ok: false, error: `保存投递方式失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 给设置页/发送器看的真实状态；只报告有没有凭据，绝不返回凭据值。 */
export function inspectNotifyDelivery(dataDir, email) {
  const route = readNotifyRoute(dataDir);
  const normalized = normalizeNotifyEmail(typeof email === 'string' ? email : '');
  const address = normalized.ok ? normalized.email : '';
  const directConfigured = Boolean(address !== '' && smtpProfileFor(address) && readNotifySmtpCredential(dataDir, address) !== '');
  const mode = address === '' ? 'off' : route === 'formsubmit' ? 'formsubmit' : directConfigured ? 'smtp' : 'smtp-unconfigured';
  return { route, directConfigured, mode };
}

/**
 * 生产发送器：每次现读路由与凭据，设置页保存后立即生效，不需要重启。
 * 可注入两个底层发送函数用于离线回归；生产默认 sendCompletionMailSmtp / sendCompletionMail。
 */
export function createNotifySender({ dataDir, sendDirect = sendCompletionMailSmtp, sendRelay = sendCompletionMail } = {}) {
  return async function sendNotifyMail(email, mail) {
    if (readNotifyRoute(dataDir) === 'formsubmit') return sendRelay(email, mail);
    const smtpCode = readNotifySmtpCredential(dataDir, email);
    if (smtpCode === '') {
      throw Object.assign(new Error('已选择 QQ 邮箱 SMTP 直发，但尚未配置该邮箱的授权码；本次未发送，也不会回退到第三方转发'), {
        code: 'SMTP_NOT_CONFIGURED', deliveryUnknown: false, retryable: false,
      });
    }
    return sendDirect(email, mail, { authCode: smtpCode });
  };
}

export function normalizeNotifyEmail(raw) {
  if (typeof raw !== 'string') return { ok: false, email: '', error: '邮箱必须是文本' };
  const email = raw.trim();
  if (email === '') return { ok: true, email: '' };
  if (email.length > 254 || /[\r\n\0]/.test(email)) return { ok: false, email: '', error: '邮箱格式不对' };
  // 只做形状校验：本地部分允许常见字符（含 + 别名），域名至少一段点分；不追求 RFC 5322 全量。
  const ok = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(email);
  if (!ok) return { ok: false, email: '', error: '邮箱格式不对' };
  return { ok: true, email };
}

export function notifyEmailPath(dataDir) {
  return join(dataDir, NOTIFY_EMAIL_FILE_NAME);
}

/** 读全局收件邮箱；文件缺失/损坏一律当未配置（返回空串），绝不抛。 */
export function readNotifyEmail(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(notifyEmailPath(dataDir), 'utf8'));
    const normalized = normalizeNotifyEmail(typeof parsed?.email === 'string' ? parsed.email : '');
    return normalized.ok ? normalized.email : '';
  } catch {
    return '';
  }
}

/** 写全局收件邮箱。`''` 表示清空/关闭通知。返回 { ok, email } 或 { ok:false, error }。 */
export function writeNotifyEmail(dataDir, raw) {
  const normalized = normalizeNotifyEmail(raw);
  if (!normalized.ok) return normalized;
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(notifyEmailPath(dataDir), JSON.stringify({
      email: normalized.email,
      updatedAt: new Date().toISOString(),
    }, null, 2), 'utf8');
    return { ok: true, email: normalized.email };
  } catch (error) {
    return { ok: false, email: '', error: `保存失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 对话名净化：只用于邮件文本，不改写会话真实标题。空/全空白回退「未命名对话」。 */
export function cleanConversationTitle(title) {
  const clean = String(title ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean === '' ? '未命名对话' : clean.slice(0, 200);
}

/** 邮件正文长度上限（字符）。超出截断并在末尾标注原长，防一次超长回复把邮件撑爆。 */
export const MAIL_BODY_MAX = 8000;

/**
 * 2026-12-29：邮件正文清洁。只做换行统一/去控制字符/trim/截断，不改写内容。
 * 传空/非字符串返回 ''（此时只发原来那一句提示，保持旧行为）。
 */
export function normalizeMailBody(raw, max = MAIL_BODY_MAX) {
  let s = typeof raw === 'string' ? raw : '';
  s = s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAIL_BODY_MAX;
  if (s.length > cap) s = `${s.slice(0, cap)}\n…（正文过长，已截断，原文 ${s.length} 字）`;
  return s;
}

function mailTextWithBody(sentence, body) {
  const content = normalizeMailBody(body);
  return content === '' ? sentence : `${sentence}\n\n${content}`;
}

export function buildCompletionMail(title, body = '') {
  const name = cleanConversationTitle(title);
  const sentence = `名为「${name}」的对话已经完成`;
  return { subject: sentence, text: mailTextWithBody(sentence, body), title: name };
}

/**
 * 2026-12-20：对话停下来等待用户选择或补充时发这一句。
 * 2026-12-29：第二参数起也带正文（＝提问的具体内容，见 formatQuestionBody）；不传则只发提示句。
 */
export function buildUserQuestionMail(title, body = '') {
  const name = cleanConversationTitle(title);
  const sentence = `名为「${name}」的对话有问题询问用户`;
  return { subject: sentence, text: mailTextWithBody(sentence, body), title: name };
}

/**
 * 2026-12-29：从 `assistant/message` 事件的 message 里取**正文**（只看 text 块，不看 reasoning）。
 * message.content 可能是字符串，也可能是 part 数组（type=text / reasoning / tool-call…）。
 * 没有正文返回 ''。
 */
export function extractAssistantText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (part && part.type === 'text' && typeof part.text === 'string') out += part.text;
  }
  return out.trim();
}

/**
 * 2026-12-29：把 `user-questions/request` 的 questions 转成纯文本（询问邮件的正文）。
 * 形状来自 DSH `AskUserQuestionItem`：{ question, header?, detail?, options?: [{label, description?}] }。
 */
export function formatQuestionBody(questions) {
  if (!Array.isArray(questions)) return '';
  const blocks = [];
  for (const item of questions) {
    if (item === null || typeof item !== 'object') continue;
    const lines = [];
    const q = typeof item.question === 'string' ? item.question.trim() : '';
    const header = typeof item.header === 'string' ? item.header.trim() : '';
    if (q !== '') lines.push(header !== '' ? `【${header}】${q}` : q);
    else if (header !== '') lines.push(`【${header}】`);
    const detail = typeof item.detail === 'string' ? item.detail.trim() : '';
    if (detail !== '') lines.push(detail);
    const options = Array.isArray(item.options) ? item.options : [];
    if (options.length > 0) {
      lines.push('选项：');
      options.forEach((opt, index) => {
        const label = typeof opt?.label === 'string' ? opt.label.trim() : '';
        const desc = typeof opt?.description === 'string' ? opt.description.trim() : '';
        if (label === '' && desc === '') return;
        lines.push(`${index + 1}. ${label}${desc !== '' ? ` —— ${desc}` : ''}`);
      });
    }
    if (lines.length > 0) blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

/** 闸门拦截用的 notice summary：只有这三种才算「因为没写某样东西被插件拦了」。 */
export const GATE_STEER_SUMMARIES = Object.freeze(['交付前记录确认', '项目定义拦截', '轮记拦截']);

/**
 * 2026-12-29：给邮件正文按会话记两段文本——
 *   `lastText`   ：最近一条带正文的 assistant 消息；
 *   `preSteerText`：本轮第一次被闸门拦截**之前**的那段正文。
 * 只旁听 session/event：
 *   turn/start        → 新一轮：上一轮正文留作 prevText，清掉本轮状态；
 *   assistant/message → extractAssistantText（只认 text 块）；
 *   user/message      → source 是本插件闸门 notice（GATE_STEER_SUMMARIES）时冻结 preSteerText。
 * 取值：被拦过 → 拦截前那段（没有就退 lastText/prevText）；没被拦 → 最后一段（lastText → prevText）。
 */
export function createMailBodyTracker() {
  const states = new Map();
  const cap = 400;
  const get = (sid) => {
    let st = states.get(sid);
    if (st === undefined) {
      st = { lastText: '', prevText: '', preSteerText: '', steered: false };
      states.set(sid, st);
      if (states.size > cap) states.delete(states.keys().next().value);
    }
    return st;
  };
  const isGateNotice = (event) => {
    const src = event?.data?.source;
    if (!src || typeof src !== 'object') return false;
    if (src.kind !== 'plugin:dsh-context-steward') return false;
    return GATE_STEER_SUMMARIES.includes(src.summary);
  };
  return {
    noteEvent(sid, event) {
      if (typeof sid !== 'string' || sid === '' || !event || typeof event !== 'object') return;
      const type = event.type;
      if (type === 'turn/start') {
        const st = get(sid);
        st.prevText = st.lastText !== '' ? st.lastText : st.prevText;
        st.lastText = '';
        st.preSteerText = '';
        st.steered = false;
      } else if (type === 'assistant/message') {
        const text = extractAssistantText(event.data?.message);
        if (text !== '') get(sid).lastText = text;
      } else if (type === 'user/message' && isGateNotice(event)) {
        const st = get(sid);
        if (!st.steered) {
          st.steered = true;
          st.preSteerText = st.lastText !== '' ? st.lastText : st.prevText;
        }
      }
    },
    bodyFor(sid) {
      const st = states.get(sid);
      if (st === undefined) return '';
      if (st.steered) return st.preSteerText || st.lastText || st.prevText || '';
      return st.lastText || st.prevText || '';
    },
    stateFor(sid) { return states.get(sid); },
    reset() { states.clear(); },
  };
}

/** 日志里不写完整邮箱：保留前 2 个字符。 */
export function maskEmail(email) {
  const s = String(email ?? '');
  const at = s.indexOf('@');
  if (at <= 0) return '***';
  return `${s.slice(0, Math.min(2, at))}***${s.slice(at)}`;
}

/**
 * 真正发信：FormSubmit AJAX。测试可注入 fetchImpl；失败一律抛 Error 给上层重试。
 * @returns {Promise<{ok:true, id?: string}>}
 */
export async function sendCompletionMail(email, mail, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 没有 fetch，无法发信');
  if (typeof AbortController === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30000);
    timer.unref?.();
    opts = { ...opts, signal: controller.signal, clearTimer: () => clearTimeout(timer) };
  }
  try {
    const url = `${opts.endpointBase ?? COMPLETION_MAIL_ENDPOINT}${encodeURIComponent(email)}`;
    const payload = {
      name: 'DSH 任务提醒',
      email,
      message: mail.text,
      _subject: mail.subject,
      _template: 'table',
      _captcha: 'false',
    };
    let res;
    let raw;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        // FormSubmit 要求像浏览器表单一样带 Origin/Referer；缺了会返回 HTTP 200 但正文是
        // “Make sure you open this page through a web server…” 的提示页（2026-12-18 真机首测）。
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          origin: 'https://formsubmit.co',
          referer: 'https://formsubmit.co/',
        },
        body: JSON.stringify(payload),
        signal: opts.signal,
      });
      raw = await res.text();
    } catch (cause) {
      // 这是 POST 提交完成通知：连接中断/超时发生在服务端收下以后完全可能。
      // 2026-12-19 三次 30s abort 实收三封，证明不能把“本地没拿到回执”当成“没发出去”去重试。
      const error = new Error(cause instanceof Error ? cause.message : String(cause));
      error.name = cause?.name === 'AbortError' ? 'AbortError' : 'DeliveryUnknownError';
      error.code = 'DELIVERY_UNKNOWN';
      error.deliveryUnknown = true;
      error.retryable = false;
      error.cause = cause;
      throw error;
    }
    let data;
    try { data = JSON.parse(raw); } catch { data = undefined; }
    const success = data?.success === true || data?.success === 'true';
    if (!res.ok || success !== true) {
      const detail = String(data?.message ?? raw ?? '').replace(/\s+/g, ' ').slice(0, 180);
      const error = new Error(`邮件转发返回 HTTP ${res.status}：${detail || '无响应正文'}`);
      // 首次给某邮箱发信：FormSubmit 返回 HTTP 200 但 success=false，正文提示已发激活邮件。
      // 这不是网络故障，重试只会重复触发激活信；标记出来让通知器只记一次、等用户点确认。
      if (/needs?\s+activation|activate\s+form|activate[ds]?\b/i.test(detail)) {
        error.needsActivation = true;
        error.code = 'ACTIVATION_REQUIRED';
      }
      // 5xx/网关超时可能已经从上游发出；4xx 通常是明确拒收。两种情况都不自动重发。
      error.deliveryUnknown = res.status >= 500;
      error.retryable = false;
      throw error;
    }
    return { ok: true, transport: 'formsubmit', message: String(data?.message ?? '') };
  } finally {
    opts.clearTimer?.();
  }
}

/**
 * 主路发送：QQ 邮箱 SMTP 授权码直发（TLS 465）。只有设置页保存过授权码时才会走到这里；
 * 无凭据明确拒绝、不回退转发。错误只带阶段/服务器回复，绝不把授权码塞进异常文本。
 */
export async function sendCompletionMailSmtp(email, mail, opts = {}) {
  const profile = smtpProfileFor(email);
  if (!profile) throw Object.assign(new Error('当前收件地址不适用 QQ 邮箱 SMTP 直发'), { code: 'SMTP_UNSUPPORTED' });
  const authCode = normalizeSmtpAuthCode(typeof opts.authCode === 'string' ? opts.authCode : '');
  if (!authCode.ok || authCode.code === '') throw Object.assign(new Error('尚未配置 QQ 邮箱 SMTP 授权码'), { code: 'SMTP_NOT_CONFIGURED' });
  const imported = await import('nodemailer');
  const nodemailer = imported.default ?? imported;
  if (typeof nodemailer.createTransport !== 'function') throw new Error('nodemailer 不可用，无法 SMTP 直发');
  const transport = nodemailer.createTransport({
    host: profile.host,
    port: profile.port,
    secure: profile.secure,
    pool: false,
    connectionTimeout: opts.connectTimeoutMs ?? 8000,
    greetingTimeout: opts.greetingTimeoutMs ?? 8000,
    socketTimeout: opts.socketTimeoutMs ?? 20000,
    tls: { servername: profile.host, minVersion: 'TLSv1.2' },
    auth: { user: profile.user, pass: authCode.code },
  });
  try {
    if (typeof opts.sendTransport === 'function') return await opts.sendTransport(transport, profile, mail);
    const info = await transport.sendMail({
      from: `"DSH 任务提醒" <${profile.user}>`,
      to: email,
      subject: mail.subject,
      text: mail.text,
    });
    if (!info || !info.accepted || info.accepted.length === 0) throw new Error('SMTP 服务器没有接受收件人');
    return { ok: true, transport: 'smtp', id: String(info.messageId ?? ''), response: String(info.response ?? '') };
  } catch (cause) {
    // 到 DATA 阶段以后断线/超时：邮件可能已被服务器收下，绝不能自动再投同一封。
    // 认证失败、信封拒收是明确的“未接受”，但同样不自动重试（用户改配置后下次通知再走）。
    const code = String(cause?.code ?? 'SMTP_SEND_FAILED').slice(0, 64);
    const responseCode = Number(cause?.responseCode);
    const ambiguous = /^(ETIMEDOUT|ETIMEOUT|ESOCKET|ECONNRESET|ECONNECTION|EPIPE|EAI_AGAIN|EDNS)$/i.test(code)
      || (!Number.isFinite(responseCode) && code !== 'EAUTH' && code !== 'EENVELOPE');
    let reason = cause instanceof Error ? cause.message : String(cause);
    reason = reason.split(authCode.code).join('***').slice(0, 300);
    const error = new Error(reason);
    error.code = code;
    error.deliveryUnknown = ambiguous;
    error.retryable = false;
    if (Number.isFinite(responseCode)) error.responseCode = responseCode;
    error.cause = cause;
    throw error;
  } finally {
    try { transport.close?.(); } catch { /* 关闭连接失败不改写已发送结果 */ }
  }
}

/**
 * 有状态的完成通知器：读取全局邮箱 → 组信 → 投递；所有通知串行执行。
 *
 * 2026-12-19 起默认只提交一次。邮件没有服务端幂等键：请求超时/断连只说明“没拿到回执”，
 * 不代表没投递；三次 abort 实收三封就是证据。因此只有错误明确带 `retryable:true` 且
 * `deliveryUnknown!==true`（确定在接收前被拒）才允许重试；生产发信函数从不标这种错误。
 * maxAttempts 保留为显式单测旋钮，旧调用方误传 3 也不能让回执不明的失败重发。
 */
export function createCompletionMailer(opts = {}) {
  const {
    readEmail = () => '',
    sendMail = sendCompletionMail,
    log = () => {},
    maxAttempts = 1,
    retryDelayMs = 1500,
  } = opts;
  const stats = { queued: 0, sent: 0, failed: 0, skipped: 0, attempts: 0, activationRequired: 0 };
  let chain = Promise.resolve();
  const safeLog = (line) => { try { log(line); } catch { /* 日志失败不影响发信 */ } };
  const sleep = (ms) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

  function notify(info = {}) {
    let configured = '';
    try { configured = readEmail() || ''; } catch { configured = ''; }
    const normalized = normalizeNotifyEmail(typeof configured === 'string' ? configured : '');
    if (!normalized.ok || normalized.email === '') {
      stats.skipped += 1;
      return Promise.resolve({ ok: false, skipped: true, reason: 'not-configured' });
    }
    const email = normalized.email;
    const question = info.kind === 'question';
    const bodyChars = normalizeMailBody(info.body).length;
    const mail = question ? buildUserQuestionMail(info.title, info.body) : buildCompletionMail(info.title, info.body);
    const kindTag = question ? ' kind=question' : '';
    const sidShort = String(info.sid ?? '').replace(/^session-/, '').slice(-8) || '(none)';
    const job = async () => {
      stats.queued += 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        stats.attempts += 1;
        const attemptStarted = Date.now();
        try {
          const result = await sendMail(email, mail);
          const elapsedMs = Date.now() - attemptStarted;
          stats.sent += 1;
          safeLog(`sent to=${maskEmail(email)} sid=${sidShort} attempt=${attempt} via=${result?.transport ?? 'unknown'} elapsedMs=${elapsedMs} title=${JSON.stringify(mail.title)}${bodyChars > 0 ? ` bodyChars=${bodyChars}` : ''}${result?.id ? ` id=${String(result.id)}` : ''}${kindTag}`);
          return { ok: true, email, subject: mail.subject, attempts: attempt, kind: question ? 'question' : 'completion' };
        } catch (error) {
          const elapsedMs = Date.now() - attemptStarted;
          const brief = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').split(email).join(maskEmail(email)).slice(0, 160);
          safeLog(`attempt-failed to=${maskEmail(email)} sid=${sidShort} attempt=${attempt} elapsedMs=${elapsedMs} error=${brief}${kindTag}`);
          if (error?.needsActivation === true) {
            stats.activationRequired += 1;
            safeLog(`activation-required to=${maskEmail(email)} sid=${sidShort}（转发服务已发激活邮件，点确认后才会送达）`);
            return { ok: false, needsActivation: true, email, attempts: attempt };
          }
          // 仅“对方明确没接收”的失败可重试；超时/断连/回执不明以及普通未分类错误一律止步。
          if (error?.retryable === true && error?.deliveryUnknown !== true && attempt < maxAttempts) {
            if (retryDelayMs > 0) await sleep(retryDelayMs * attempt);
            continue;
          }
          stats.failed += 1;
          const uncertain = error?.deliveryUnknown === true;
          safeLog(`FAILED to=${maskEmail(email)} sid=${sidShort} attempts=${attempt} deliveryUnknown=${uncertain ? 'true' : 'false'} error=${brief}${kindTag}`);
          return { ok: false, email, error: brief, attempts: attempt, deliveryUnknown: uncertain };
        }
      }
      stats.failed += 1;
      safeLog(`FAILED to=${maskEmail(email)} sid=${sidShort} attempts=${maxAttempts} deliveryUnknown=false error=exhausted`);
      return { ok: false, email, error: 'exhausted', attempts: maxAttempts, deliveryUnknown: false };
    };
    const p = chain.then(job, job);
    chain = p.then(() => undefined, () => undefined);
    return p;
  }

  return { notify, flush: () => chain, stats: () => ({ ...stats }) };
}
