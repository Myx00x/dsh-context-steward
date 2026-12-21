/**
 * 用户提问提醒（2026-12-20 用户要求）。
 *
 * 触发点是宿主真正派发 human question 的 waterfall：`user-questions/request`。
 * 它在 userQuestions.ask() 的参数校验、调用者校验之后，把问题交给回答者之前触发；
 * 比从 tool/call 猜「模型可能要问」准确，也不依赖 ask_user_question 最终采用哪种通道。
 *
 * 本模块只做旁路观察：
 *   · 必须排在最外层（prepend）并且原样调用 next()，绝不替回答者作答；
 *   · next() 返回的原始结果/异常原样交还调用方，邮件或音频失败不能影响提问；
 *   · 由同步答案或立即失败的调用（自动回答器、无回答者）不提醒；
 *     等到一个微任务后下游仍 pending，才说明请求确实在等待用户。
 */

/**
 * @param {object} opts
 * @param {(request: object) => void} opts.onAsk 真正等待用户的提问；异常在本模块内消化
 * @param {(line: string) => void} [opts.log]
 * @param {(fn: () => void) => void} [opts.schedule] 默认 queueMicrotask，测试可注入
 * @returns {(request: object, next: () => unknown) => unknown}
 */
export function createUserQuestionTap(opts = {}) {
  const { onAsk, log = () => {}, schedule = queueMicrotask } = opts
  const seen = new WeakSet()
  const safeLog = (line) => { try { log(line); } catch { /* 日志失败不影响提问 */ } }
  return function tapUserQuestion(request, next) {
    // 不包 next()：同步异常原样传播，回答链的语义不变。
    const downstream = next()
    try {
      if (typeof onAsk !== 'function' || request === null || typeof request !== 'object') return downstream
      if (!downstream || typeof downstream.then !== 'function') return downstream
      let state = 'pending'
      // 这个分支永远返回 undefined，并同时处理成功/失败；不会制造未处理拒绝。
      Promise.resolve(downstream).then(() => { state = 'settled' }, () => { state = 'rejected' })
      schedule(() => {
        try {
          if (state !== 'pending' || seen.has(request)) return
          seen.add(request)
          onAsk(request)
        } catch (error) {
          safeLog(`onAsk error: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
    } catch (error) {
      safeLog(`tap error: ${error instanceof Error ? error.message : String(error)}`)
    }
    return downstream
  }
}
