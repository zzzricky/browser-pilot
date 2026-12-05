/**
 * Script Sandbox - 脚本安全沙箱
 *
 * 执行环境有两条路径，运行时自动选择：
 *
 *  1. 本地求值（Node / 允许 eval 的环境，例如单元测试）
 *     —— 直接使用 Function 构造器，快但依赖 CSP 放行。
 *
 *  2. 离屏沙箱（MV3 扩展的真实运行环境）
 *     —— MV3 扩展页面 CSP 为 `script-src 'self'`，禁止 eval / new Function。
 *        因此把用户代码送到「离屏文档里承载的 sandbox 页面」执行，
 *        该页面拥有独立 CSP（允许 unsafe-eval）且没有 chrome.* 权限，
 *        脚本里的 ctx.tools 调用通过 postMessage → offscreen → SW 回传执行。
 *
 * 语法校验统一走 acorn（纯 JS 解析器），不依赖 eval，因此在任何环境都可用。
 */

import * as acorn from '../vendor/acorn.mjs';

/** 离屏文档地址（chrome.offscreen 要求相对扩展根目录、不带前导斜杠） */
const OFFSCREEN_URL = 'src/offscreen/offscreen.html';

/** 进行中的沙箱执行：runId -> { ctx, logs, done, timer, resolve } */
const activeRuns = new Map();

let offscreenError = null;

// ============================================================
// 能力探测
// ============================================================

/**
 * 当前环境是否允许 eval / new Function
 * 扩展 Service Worker 里会抛 CSP 错误，返回 false
 */
function hasEvalSupport() {
  try {
    // eslint-disable-next-line no-new-func
    new Function('return 1');
    return true;
  } catch {
    return false;
  }
}

/**
 * 是否处于离屏沙箱可用的环境
 */
function hasOffscreenSupport() {
  return (
    typeof chrome !== 'undefined' &&
    chrome.offscreen &&
    typeof chrome.offscreen.createDocument === 'function'
  );
}

// ============================================================
// 本地求值路径
// ============================================================

/**
 * 创建安全的 console 代理
 * @param {Function} logFn - 日志记录函数
 * @returns {Object} 安全的 console 对象
 */
function createSafeConsole(logFn) {
  const levels = ['log', 'info', 'warn', 'error', 'debug'];
  const safeConsole = {};

  for (const level of levels) {
    safeConsole[level] = (...args) => {
      logFn({
        level,
        message: args
          .map((a) => {
            try {
              return typeof a === 'object' ? JSON.stringify(a) : String(a);
            } catch {
              return String(a);
            }
          })
          .join(' '),
        timestamp: Date.now()
      });
    };
  }

  return safeConsole;
}

async function runLocally(code, ctx, timeout) {
  const logs = [];

  const safeConsole = createSafeConsole((entry) => {
    logs.push(entry);
    if (ctx.log) ctx.log(entry);
  });

  const sandbox = {
    ctx: {
      tools: ctx.tools,
      log: safeConsole,
      data: ctx.data || {},
      abort: ctx.abort || (() => {}),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      // 触发上下文
      trigger: ctx.trigger,
      tabId: ctx.tabId,
      matchedUrl: ctx.matchedUrl,
      triggerTime: ctx.triggerTime,
    },
    console: safeConsole,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Symbol,
    URL,
    URLSearchParams,
    fetch: typeof fetch !== 'undefined' ? fetch.bind(globalThis) : undefined
  };

  const wrappedCode = `
    return (async function main(ctx) {
      ${code}
    })(sandbox.ctx);
  `;

  try {
    const keys = Object.keys(sandbox);
    const values = Object.values(sandbox);
    // eslint-disable-next-line no-new-func
    const execFn = new Function('sandbox', ...keys, wrappedCode);
    const boundFn = execFn.bind(null, sandbox, ...values);

    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`脚本执行超时 (${timeout}ms)`)), timeout);
    });

    const result = await Promise.race([boundFn(), timeoutPromise]);

    return { success: true, result, logs };
  } catch (error) {
    return { success: false, error: error.message, stack: error.stack, logs };
  }
}

// ============================================================
// 离屏沙箱路径
// ============================================================

function makeRunId() {
  return 'run_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

/**
 * 确保离屏文档存在（只会有一个）
 */
async function ensureOffscreenDocument() {
  if (!hasOffscreenSupport()) {
    throw new Error('当前环境不支持脚本沙箱：缺少 chrome.offscreen（需要 Chrome 109+）');
  }

  // Chrome 116+ 提供 hasDocument
  if (typeof chrome.offscreen.hasDocument === 'function') {
    try {
      if (await chrome.offscreen.hasDocument()) return;
    } catch {
      /* 忽略，继续尝试创建 */
    }
  }

  if (offscreenError) {
    // 之前失败过，重试一次即可，不做持久降级
    offscreenError = null;
  }

  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['IFRAME_SCRIPTING'],
      justification: '运行用户脚本；脚本内的工具调用需要回传到 Service Worker 执行'
    });
  } catch (err) {
    // 已存在（并发创建）时不是错误
    if (!/single offscreen|already exists|Only a single/i.test(err.message || '')) {
      offscreenError = err.message;
      throw err;
    }
  }
}

async function runInOffscreen(code, ctx, timeout) {
  await ensureOffscreenDocument();

  const runId = makeRunId();
  const run = { ctx, logs: [], done: false, timer: null, resolve: null };
  activeRuns.set(runId, run);

  const outcome = new Promise((resolve) => {
    run.resolve = resolve;
    run.timer = setTimeout(async () => {
      if (run.done) return;
      run.done = true;
      activeRuns.delete(runId);

      // 尽力通知中继重置 iframe
      try {
        await chrome.runtime.sendMessage({ action: 'sandbox.abort', runId });
      } catch {
        /* 忽略 */
      }

      // 脚本可能是 while(true) 之类的死循环：此时离屏文档所在线程已被占死，
      // 上面的 abort 消息根本处理不了。直接销毁离屏文档，把线程释放掉，
      // 下一次执行会重新创建。
      try {
        if (chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') {
          await chrome.offscreen.closeDocument();
        }
      } catch {
        /* 已关闭则忽略 */
      }

      resolve({ success: false, error: `脚本执行超时 (${timeout}ms)`, logs: run.logs });
    }, timeout);
  });

  try {
    const resp = await chrome.runtime.sendMessage({
      action: 'sandbox.run',
      runId,
      code,
      data: ctx.data || {},
      trigger: ctx.trigger,
      tabId: ctx.tabId,
      matchedUrl: ctx.matchedUrl,
      triggerTime: ctx.triggerTime,
    });
    if (!resp || resp.success !== true) {
      throw new Error((resp && resp.error) || '沙箱启动失败');
    }
  } catch (err) {
    clearTimeout(run.timer);
    activeRuns.delete(runId);
    return { success: false, error: err.message, logs: run.logs };
  }

  return outcome;
}

/**
 * 在沙箱中执行脚本代码
 *
 * @param {string} code - 脚本代码
 * @param {Object} ctx - 脚本上下文
 * @param {Object} ctx.tools - 工具代理（本地路径使用）
 * @param {Function} ctx.execTool - (toolName, payload) => Promise，离屏路径使用
 * @param {Function} ctx.log - 日志函数
 * @param {Object} ctx.data - 脚本数据
 * @param {Function} ctx.abort - 中止函数
 * @param {number} timeout - 超时时间（毫秒）
 * @returns {Promise<{success: boolean, result?: any, error?: string, logs: Array}>}
 */
export async function runInSandbox(code, ctx, timeout = 30000) {
  if (hasEvalSupport()) {
    return runLocally(code, ctx, timeout);
  }

  if (!ctx.execTool) {
    return {
      success: false,
      error: '沙箱配置缺失：离屏执行需要 ctx.execTool',
      logs: []
    };
  }

  return runInOffscreen(code, ctx, timeout);
}

/**
 * 处理来自离屏文档的沙箱消息（在 Service Worker 的 onMessage 里转发过来）
 *
 * @param {{action: string, runId: string, tool?: string, payload?: any, entry?: any, ok?: boolean, result?: any, error?: string}} msg
 */
export async function handleSandboxMessage(msg) {
  const run = activeRuns.get(msg.runId);

  switch (msg.action) {
    case 'sandbox.toolCall': {
      if (!run || run.done) {
        return { success: false, error: '脚本执行已结束' };
      }
      try {
        const value = await run.ctx.execTool(msg.tool, msg.payload || {});
        const entry = {
          level: 'info',
          message: `调用工具: ${msg.tool}`,
          timestamp: Date.now()
        };
        run.logs.push(entry);
        // 必须转发给 ctx.log，否则悬浮面板看不到工具调用日志，
        // 出现「面板比执行记录少几条」的不一致
        if (run.ctx.log) run.ctx.log(entry);
        return { success: true, data: value === undefined ? null : value };
      } catch (err) {
        const entry = {
          level: 'error',
          message: `工具调用失败: ${msg.tool} - ${err.message}`,
          timestamp: Date.now()
        };
        run.logs.push(entry);
        if (run.ctx.log) run.ctx.log(entry);
        return { success: false, error: err.message };
      }
    }

    case 'sandbox.log': {
      if (run && !run.done) {
        run.logs.push(msg.entry);
        if (run.ctx.log) run.ctx.log(msg.entry);
      }
      return { success: true };
    }

    case 'sandbox.result': {
      if (!run || run.done) return { success: true };
      run.done = true;
      clearTimeout(run.timer);
      activeRuns.delete(msg.runId);

      // 给在途的 log 消息一点时间落库
      await new Promise((resolve) => setTimeout(resolve, 30));

      run.resolve(
        msg.ok
          ? { success: true, result: msg.result, logs: run.logs }
          : { success: false, error: msg.error, logs: run.logs }
      );
      return { success: true };
    }

    default:
      return { success: false, error: `未知的沙箱消息: ${msg.action}` };
  }
}

// ============================================================
// 语法校验（acorn，不依赖 eval）
// ============================================================

/**
 * 把 acorn 报错里的位置换算回用户代码的行号
 * 包装代码在用户代码前多了一行 `(async () => {`
 */
function normalizeParseError(error) {
  const raw = String((error && error.message) || error || '语法错误');
  return raw.replace(/\((\d+):(\d+)\)/g, (match, line, col) => {
    const userLine = Number(line) - 1;
    return `(第 ${userLine > 0 ? userLine : 1} 行, 第 ${col} 列)`;
  });
}

/**
 * 验证脚本语法
 * @param {string} code - 脚本代码
 * @returns {{valid: boolean, error?: string}}
 */
export function validateSyntax(code) {
  if (typeof code !== 'string') {
    return { valid: false, error: '代码必须是字符串' };
  }

  const source = `(async () => {\n${code}\n})`;

  try {
    acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: false,
      allowHashBang: true
    });
    return { valid: true };
  } catch (error) {
    return { valid: false, error: normalizeParseError(error) };
  }
}

// ============================================================
// 危险模式检查
// ============================================================

/**
 * 检查代码中是否包含危险模式
 * @param {string} code - 脚本代码
 * @returns {Array<{type: string, message: string, line: number}>}
 */
export function checkDangerousPatterns(code) {
  const warnings = [];
  const lines = code.split('\n');

  const patterns = [
    {
      pattern: /\beval\s*\(/,
      type: 'eval',
      message: '使用 eval() 可能导致安全风险'
    },
    {
      pattern: /\bFunction\s*\(/,
      type: 'function_constructor',
      message: '使用 Function() 构造器可能导致安全风险'
    },
    {
      pattern: /\bwindow\b/,
      type: 'global_access',
      message: '访问 window 对象在沙箱中不可用'
    },
    {
      pattern: /\bdocument\b/,
      type: 'global_access',
      message: '访问 document 对象在沙箱中不可用'
    },
    {
      pattern: /\bchrome\b/,
      type: 'global_access',
      message: '直接访问 chrome API 不可用，请使用 ctx.tools'
    },
    {
      pattern: /\bglobalThis\b/,
      type: 'global_access',
      message: '访问 globalThis 在沙箱中不可用'
    },
    {
      pattern: /\bprocess\b/,
      type: 'global_access',
      message: '访问 process 对象在沙箱中不可用'
    },
    {
      pattern: /\brequire\s*\(/,
      type: 'module',
      message: 'CommonJS require() 不可用'
    },
    {
      pattern: /\bimport\s+/,
      type: 'module',
      message: 'ES Module import 不可用'
    }
  ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { pattern, type, message } of patterns) {
      if (pattern.test(line)) {
        warnings.push({
          type,
          message,
          line: i + 1,
          content: line.trim()
        });
      }
    }
  }

  return warnings;
}
