/**
 * System Handler - 系统管理指令
 * 支持插件自刷新、获取系统信息等
 *
 * 注意 system.reload 的危险性：chrome.runtime.reload() 之后如果扩展代码本身有语法
 * 错误，Service Worker 再也起不来，表现为 popup 空白、设置页参数空白、设备离线，
 * 而且**无法远端恢复**——只能人到浏览器里手动重载。真机上已经踩过一次。
 * 因此这里在重载前做三道闸门：
 *   1. 模块预检：遍历 index.js 的依赖图，用 acorn 纯解析每个模块；有语法错误就拒绝重载；
 *   2. 冷却期：默认 60 秒内不允许再次重载，避免连续调用把 SW 打入起不来的状态；
 *   3. 运行中保护：有脚本正在执行时拒绝，避免打断用户任务（可用 force 强制）。
 * 另外重载前写入 pending 标记，SW 重新起来时清除；若设置页读到超时未清的 pending，
 * 说明「上次重载没回来」，会提示用户手动重载——把静默失败变成可见告警。
 *
 * 为什么是「纯解析」而不是「import 一遍」：后台模块在顶层会注册 chrome 监听器/闹钟，
 * 用带时间戳的 import 校验会把监听器重复注册到正在运行的 SW 上，反而制造问题。
 * 解析校验只读源码不执行，能精准拦住「语法错误导致起不来」这个真实事故原因。
 */

import * as acorn from '../../vendor/acorn.mjs';

/** 重载冷却时间（毫秒）：窗口内重复调用会被拒绝，除非 force:true */
export const RELOAD_COOLDOWN_MS = 60 * 1000;

/** 上次成功请求重载的时间戳（跨重载保留，用于计算冷却） */
export const RELOAD_AT_KEY = 'bp_last_reload_at';

/** 重载已下发、等待 SW 重启确认的标记；残留超过阈值即视为「重载后没回来」 */
export const RELOAD_PENDING_KEY = 'bp_reload_pending';

/** pending 残留多久算作重载失败（毫秒） */
export const RELOAD_PENDING_STALE_MS = 60 * 1000;

/** 自己的后台入口文件（只读它的 import 列表，不执行它） */
const ENTRY_URL = 'src/background/index.js';

/**
 * 纯解析校验一段 ES Module 源码，不执行。
 * @returns {{valid: boolean, error?: string}}
 */
export function validateModuleSource(source, filename = 'module') {
  try {
    acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: true,
      allowHashBang: true,
    });
    return { valid: true };
  } catch (err) {
    const loc = err.loc ? ` (第 ${err.loc.line} 行, 第 ${err.loc.column} 列)` : '';
    return { valid: false, error: `${filename}: ${err.message}${loc}` };
  }
}

/**
 * 从入口文件递归收集所有相对导入的模块 URL。
 * 用递归遍历而不是硬编码清单，后续新增/改名文件会被自动纳入预检。
 */
async function collectModuleUrls(entryUrl) {
  const seen = new Map();
  const queue = [entryUrl];

  while (queue.length > 0) {
    const url = queue.pop();
    if (seen.has(url)) continue;

    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`无法读取模块 ${url}: HTTP ${res.status}`);
    }
    const text = await res.text();
    seen.set(url, text);

    const baseDir = url.slice(0, url.lastIndexOf('/') + 1);
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      // 只跟进明确的相对路径（./ 或 ../）。
      // 注意：不能只判断「以 . 开头」——源码注释里存在 `from '...'` 这种写法
      // （acorn.mjs 里就有），会被误当成模块路径。
      if (!spec.startsWith('./') && !spec.startsWith('../')) continue;
      const abs = new URL(spec, baseDir).href;
      if (!seen.has(abs)) queue.push(abs);
    }
  }

  return Array.from(seen.keys());
}

/**
 * 预检一个入口的整个模块依赖图（纯解析，不执行）。
 * 单独导出便于单测：可以指向一个临时入口，验证它真的能揪出坏模块。
 *
 * @param {string} entryUrl - 入口模块的绝对 URL
 * @returns {Promise<{ok: boolean, checkedModules: number, failures: Array, readError?: string}>}
 */
export async function preflightModules(entryUrl) {
  let urls;
  try {
    urls = await collectModuleUrls(entryUrl);
  } catch (err) {
    return { ok: false, checkedModules: 0, failures: [], readError: err.message };
  }

  const failures = [];
  const prefix = entryUrl.slice(0, entryUrl.lastIndexOf('/') + 1).replace(/[^/]+\/$/, '');

  for (const url of urls) {
    let text;
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      text = await res.text();
    } catch (err) {
      failures.push({ module: url.replace(prefix, ''), error: `读取失败：${err.message}` });
      continue;
    }
    const result = validateModuleSource(text, url.replace(prefix, ''));
    if (!result.valid) failures.push({ module: url.replace(prefix, ''), error: result.error });
  }

  return { ok: failures.length === 0, checkedModules: urls.length, failures };
}

export class SystemHandler {
  constructor(wsClient) {
    this.wsClient = wsClient;
    /** 由 index.js 注入：返回当前运行中的脚本执行数 */
    this.activeExecutionCountProvider = null;
  }

  /**
   * 注入「运行中脚本执行数」提供者（index.js 接线，供重载前判断是否正在跑任务）
   */
  setActiveExecutionCountProvider(fn) {
    this.activeExecutionCountProvider = typeof fn === 'function' ? fn : null;
  }

  /**
   * SW 启动后调用：如果存在重载 pending 标记，说明上次重载成功回到运行态，清掉标记。
   * 若标记一直没被清除，设置页会据此提示用户手动重载。
   */
  async finishPendingReload() {
    try {
      const data = await chrome.storage.local.get(RELOAD_PENDING_KEY);
      const pending = data[RELOAD_PENDING_KEY];
      if (!pending) return { hadPending: false };

      await chrome.storage.local.remove(RELOAD_PENDING_KEY);
      console.log(
        `[BrowserPilot] 重载完成确认（请求于 ${new Date(pending.at).toISOString()}）`
      );
      return { hadPending: true, at: pending.at };
    } catch (err) {
      console.warn('[BrowserPilot] 清理重载标记失败:', err);
      return { hadPending: false, error: err.message };
    }
  }

  /**
   * 三道闸门校验，全部通过才允许重载。
   * @returns {{ok: boolean, error?: string, message?: string, detail?: object}}
   */
  async preflightReload({ force = false, skipValidation = false } = {}) {
    // 闸门 1：冷却期（跨重载读 storage，避免 reload 后计数被重置）
    if (!force) {
      try {
        const data = await chrome.storage.local.get(RELOAD_AT_KEY);
        const lastAt = data[RELOAD_AT_KEY];
        if (lastAt) {
          const elapsed = Date.now() - lastAt;
          if (elapsed < RELOAD_COOLDOWN_MS) {
            const retryAfterMs = RELOAD_COOLDOWN_MS - elapsed;
            return {
              ok: false,
              error: 'RELOAD_COOLDOWN',
              message: `距上次重载仅 ${Math.round(elapsed / 1000)} 秒，为防止扩展起不来，${Math.ceil(
                retryAfterMs / 1000
              )} 秒后再试（或传 force:true 强制）`,
              detail: { lastAt, retryAfterMs }
            };
          }
        }
      } catch (err) {
        console.warn('[BrowserPilot] 读取重载冷却时间失败，按无冷却处理:', err);
      }
    }

    // 闸门 2：有脚本正在执行时不打断用户任务
    if (!force && this.activeExecutionCountProvider) {
      let count = 0;
      try {
        count = this.activeExecutionCountProvider() || 0;
      } catch {
        count = 0;
      }
      if (count > 0) {
        return {
          ok: false,
          error: 'ACTIVE_EXECUTIONS',
          message: `有 ${count} 个脚本正在执行，重载会中断它们；确认要重载请传 force:true`,
          detail: { activeExecutions: count }
        };
      }
    }

    // 闸门 3：模块预检——这是防「改坏了把自己变成砖」的关键一步
    if (!skipValidation) {
      const entryUrl = chrome.runtime.getURL(ENTRY_URL);
      const result = await preflightModules(entryUrl);

      if (result.readError) {
        return {
          ok: false,
          error: 'MODULE_PREFLIGHT_FAILED',
          message: `重载前无法读取入口模块：${result.readError}`,
          detail: { error: result.readError }
        };
      }

      if (!result.ok) {
        return {
          ok: false,
          error: 'MODULE_SYNTAX_ERROR',
          message: `预检发现 ${result.failures.length} 个模块有语法/读取问题，已拒绝重载（重载后扩展会起不来）：${result.failures[0].error}`,
          detail: { failures: result.failures, checkedModules: result.checkedModules }
        };
      }

      return { ok: true, checkedModules: result.checkedModules };
    }

    return { ok: true, checkedModules: 0 };
  }

  /**
   * 重新加载插件
   * 调用 chrome.runtime.reload() 重新加载扩展
   *
   * @param {Object} payload
   * @param {boolean} payload.force - 跳过冷却/运行中检查（预检仍生效）
   * @param {boolean} payload.skipValidation - 跳过模块预检（危险，仅排障用）
   * @param {number} payload.delayMs - 延迟毫秒（默认 500，留出时间把响应发回服务端）
   * @param {boolean} payload.dryRun - 只跑预检、不真的重载（排查/自动化用）
   * @param {string} payload.entryUrl - 仅 dryRun 诊断用：自定义入口模块（必须位于扩展内部）
   */
  async reload(payload = {}) {
    const {
      force = false,
      skipValidation = false,
      delayMs = 500,
      dryRun = false,
      entryUrl = null,
    } = payload;

    // dryRun 支持指定别的入口，便于验证「依赖图里有坏模块时会被拦下」而不动真实入口。
    // 限制只能读扩展自己的文件，避免变成任意 URL 读取器。
    let overrideEntry = null;
    if (dryRun && entryUrl) {
      const abs = chrome.runtime.getURL(entryUrl);
      const selfPrefix = chrome.runtime.getURL('');
      if (!abs.startsWith(selfPrefix)) {
        return {
          success: false,
          error: 'INVALID_ENTRY',
          message: 'entryUrl 必须位于扩展内部',
        };
      }
      overrideEntry = abs;
    }

    const preflight = overrideEntry
      ? await (async () => {
          const result = await preflightModules(overrideEntry);
          if (result.readError) {
            return {
              ok: false,
              error: 'MODULE_PREFLIGHT_FAILED',
              message: `无法读取入口模块：${result.readError}`,
            };
          }
          if (!result.ok) {
            return {
              ok: false,
              error: 'MODULE_SYNTAX_ERROR',
              message: `预检发现 ${result.failures.length} 个模块有问题：${result.failures[0].error}`,
              detail: result,
            };
          }
          return { ok: true, checkedModules: result.checkedModules };
        })()
      : await this.preflightReload({ force, skipValidation });

    if (!preflight.ok) {
      return {
        success: false,
        error: preflight.error,
        message: preflight.message,
        ...(preflight.detail ? { detail: preflight.detail } : {})
      };
    }

    // 只体检不重载
    if (dryRun) {
      return {
        success: true,
        dryRun: true,
        message: `预检通过，共检查 ${preflight.checkedModules} 个模块（未重载）`,
        checkedModules: preflight.checkedModules,
      };
    }

    const now = Date.now();
    // 先落盘再重载：冷却时间与 pending 标记必须跨重载保留
    try {
      await chrome.storage.local.set({
        [RELOAD_AT_KEY]: now,
        [RELOAD_PENDING_KEY]: { at: now, force, skipValidation }
      });
    } catch (err) {
      return {
        success: false,
        error: 'STORAGE_FAILED',
        message: `写入重载标记失败，已取消重载：${err.message}`
      };
    }

    const wait = Math.max(0, Number(delayMs) || 0);
    setTimeout(() => {
      chrome.runtime.reload();
    }, wait);

    return {
      success: true,
      message: `插件将在 ${wait}ms 后重载`,
      checkedModules: preflight.checkedModules,
      reloadAt: now
    };
  }

  /**
   * 获取插件信息
   */
  async getInfo() {
    const manifest = chrome.runtime.getManifest();

    return {
      id: chrome.runtime.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      permissions: manifest.permissions || [],
      hostPermissions: manifest.host_permissions || []
    };
  }

  /**
   * 获取浏览器信息
   */
  async getBrowserInfo() {
    return new Promise((resolve) => {
      chrome.runtime.getPlatformInfo((platformInfo) => {
        resolve({
          os: platformInfo.os,
          arch: platformInfo.arch,
          nacl_arch: platformInfo.nacl_arch,
          userAgent: navigator.userAgent
        });
      });
    });
  }
}
