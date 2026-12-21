/**
 * 全局“制作类任务”硬约束插件 —— DSH（DeepSeek Harness）Host 端插件。
 *
 * 它把《经验之谈》的九条经验翻译成三样东西：
 *   1. 常驻系统提示段（每个 Agent、每一步都看得到，含铁律与记忆体系约定：四件套 ＋ 第 5 类功能详解层）；
 *   2. 可判定的硬闸门（tools.guard）——直接删文件、制作任务写到归档根之外、
 *      无备份就改写记忆文件，这三类动作会被当场拦下并给出替代做法；
 *   3. 事后巡检（agent/pre-step）——输出里出现“没标注把握”的说法、用英文思考、
 *      该给多选项却没给，就往下一步补一条中文提示。
 *
 * 判定细节在 ./core.js，Cordis 装配在 ./apply.js。
 *
 * @module dsh-context-steward
 */

import { apply, Config, isPlainObject } from './apply.js';

/** Cordis 插件名（Loader 诊断用）。 */
export const name = 'dsh-context-steward';

/** 本插件依赖的服务：提示段注册表与工具运行时（两者就绪后才 apply）。 */
export const inject = ['systemPrompt', 'tools'];

export { apply, Config, isPlainObject };
