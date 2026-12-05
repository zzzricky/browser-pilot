/**
 * BrowserPilot - Background Service Worker
 *
 * 职责：装配连接管理器与指令引擎，并处理来自 Popup / Options / Content 的消息。
 * 连接与重试逻辑全部在 ConnectionManager 中，本文件只做编排。
 */

import { WSClient } from './ws-client.js';
import { clientVersionHeaders } from './client-meta.js';
import { CredentialStore } from './credential-store.js';
import { CommandEngine } from './command-engine.js';
import { AuthManager } from './auth.js';
import { HeartbeatManager } from './heartbeat.js';
import { ConnectionManager } from './connection.js';
import { ScriptEngine } from './script-engine.js';
import { ScriptScheduler } from './script-scheduler.js';
import { ScriptWatcher } from './script-watcher.js';
import { handleSandboxMessage } from './script-sandbox.js';
import { handleSavedNotificationClick } from './utils/export-helper.js';
import { config } from '../../config.js';

console.log('[BrowserPilot] Service Worker starting...');

// 兼容旧版本：账号体系已移除，清掉遗留的登录态存储
try {
  chrome.storage.local.remove(['bp_user', 'bp_user_first_run']);
} catch (err) {
  console.warn('[BrowserPilot] 清理旧账号存储失败:', err);
}

// ============ 全局实例 ============
const auth = new AuthManager();
const wsClient = new WSClient();
const heartbeat = new HeartbeatManager(wsClient);
const connection = new ConnectionManager({ wsClient, heartbeat, auth });
const commandEngine = new CommandEngine(wsClient, { connection, auth });
const scriptEngine = new ScriptEngine(commandEngine);
const scriptScheduler = new ScriptScheduler(scriptEngine);
const scriptWatcher = new ScriptWatcher(scriptEngine);

// 标签页台账：SW 启动时恢复持久化台账并对账，注册闲置回收 alarm。
// 回收器通过 provider 拿到「运行中执行打开的页」，等待阶段不会被误回收。
commandEngine.tabHandler.setActiveTabsProvider(() => scriptEngine.getActiveOpenedTabs());
commandEngine.tabHandler.init().catch((err) => {
  console.warn('[BrowserPilot] TabHandler init failed:', err);
});

// 重载保护：有脚本正在跑时 system.reload 会拒绝（避免打断任务）；
// 同时清理上次重载的 pending 标记——标记能清掉说明这次重载成功回到了运行态，
// 清不掉（残留）时设置页会提示「上次重载没回来，需手动重载扩展」。
commandEngine.systemHandler.setActiveExecutionCountProvider(
  () => (scriptEngine.activeExecutions ? scriptEngine.activeExecutions.size : 0)
);
commandEngine.systemHandler.finishPendingReload().catch((err) => {
  console.warn('[BrowserPilot] 重载确认失败:', err);
});

console.log('[BrowserPilot] Script engine initialized');

// ============ 悬浮面板事件出口 ============
// 脚本执行的开始/日志/结束事件统一推给页面里的 content script 悬浮面板。
// 这样无论脚本是从 popup、设置页、定时还是 pageMatch 触发的，用户都能在
// 当前网页里看到完整的执行过程和结果，不用挤在 320px 宽的 popup 里。
scriptEngine.setEventSink((tabId, event) => {
  if (!tabId) return;
  // 受限页面（chrome:// 等）没有 content script，sendMessage 会 reject，直接忽略
  chrome.tabs
    .sendMessage(tabId, { action: 'overlay.' + event.type, data: event.data })
    .catch(() => {});
});

/**
 * 确保目标标签页里有悬浮面板的 content script。
 * manifest 声明的注入发生在页面加载时，扩展重载前就开着的标签页没有，
 * 这时用 scripting.executeScript 补一次。
 * @param {number} tabId
 * @returns {Promise<boolean>} 是否可用
 */
async function ensureOverlayInjected(tabId) {
  // 先探测：大多数情况脚本已经在页面里了
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { action: 'overlay.ping' });
    if (pong && pong.pong) return true;
  } catch (err) {
    // 没有监听者，继续尝试补注入
  }

  // 受限页面（chrome://、chrome-extension://、Web Store）这里会抛错
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/content/overlay.js'],
    });
    return true;
  } catch (err) {
    console.warn('[BrowserPilot] Overlay inject failed:', err.message);
    return false;
  }
}

// ============ 脚本能力桥接 ============
// 把脚本引擎的能力暴露成 WS 指令，让 MCP / 后端 REST 无需操作扩展页面
// 就能驱动脚本模式（用于自动化自测与远程运维）。
// 刻意不桥接 script.import / script.export：这两个涉及批量写入与文件，
// 只保留在扩展页面内使用，以缩小远程攻击面。
commandEngine
  .register('script.list', () => scriptEngine.list())
  .register('script.get', ({ scriptId }) => scriptEngine.get(scriptId))
  .register('script.create', ({ script }) => scriptEngine.create(script))
  .register('script.update', ({ scriptId, updates }) => scriptEngine.update(scriptId, updates))
  .register('script.delete', ({ scriptId }) => scriptEngine.delete(scriptId))
  .register('script.execute', ({ scriptId, ...options }) => scriptEngine.execute(scriptId, options))
  .register('script.abort', ({ scriptId }) => {
    scriptEngine.abort(scriptId);
    return { success: true };
  })
  .register('script.getRunning', () => scriptEngine.getRunning())
  .register('script.getExecutions', ({ scriptId, limit }) => scriptEngine.getExecutions(scriptId, limit || 20))
  .register('script.clearExecutions', async ({ scriptId }) => {
    await scriptEngine.clearExecutions(scriptId);
    return { success: true };
  })
  .register('script.validate', ({ code }) => scriptEngine.validate(code || ''))
  // 脚本库相关
  .register('script.publish', ({ scriptId, options }) => scriptEngine.publish(scriptId, options || {}))
  .register('script.installFromLibrary', ({ libraryScriptId }) => scriptEngine.installFromLibrary(libraryScriptId))
  .register('script.getMarketplaceScripts', (options) => scriptEngine.getMarketplaceScripts(options || {}))
  .register('script.getMyPublishedScripts', () => scriptEngine.getMyPublishedScripts())
  .register('script.unpublish', ({ libraryScriptId }) => scriptEngine.unpublish(libraryScriptId))
  .register('script.getSchedules', () => scriptScheduler.getSchedules())
  .register('script.isScheduled', ({ scriptId }) => scriptScheduler.isScheduled(scriptId))
  .register('script.getWatchers', () => scriptWatcher.getWatchers())
  .register('script.isWatching', ({ scriptId }) => scriptWatcher.isWatching(scriptId))
  .register('script.testPattern', ({ url, pattern }) => scriptWatcher.testPattern(url, pattern))
  // 悬浮面板：远程指令也能驱动，便于自动化测试与运维排查
  .register('overlay.open', async ({ tabId } = {}) => {
    const target = tabId || (await scriptEngine.resolveActiveTabId());
    if (!target) throw new Error('没有可用的标签页');
    const ready = await ensureOverlayInjected(target);
    if (!ready) throw new Error('当前页面不支持悬浮面板（浏览器内置页面）');
    await chrome.tabs.sendMessage(target, { action: 'overlay.show' });
    return { success: true, tabId: target };
  })
  .register('overlay.close', async ({ tabId } = {}) => {
    const target = tabId || (await scriptEngine.resolveActiveTabId());
    if (!target) throw new Error('没有可用的标签页');
    await chrome.tabs.sendMessage(target, { action: 'overlay.hide' });
    return { success: true, tabId: target };
  })
  // 自检专用：让页面里的 content script 代发一批 chrome.runtime 消息。
  // 设置页/popup 是 chrome-extension:// 页面，扩展注入不进自身页面，
  // 所以 UI 按钮走的那条消息链路只能借 content script 来驱动验证。
  // 只是转发消息，不执行任何字符串代码。
  .register('overlay.uiCall', async ({ tabId, calls } = {}) => {
    const target = tabId || (await scriptEngine.resolveActiveTabId());
    if (!target) throw new Error('没有可用的标签页');
    const ready = await ensureOverlayInjected(target);
    if (!ready) throw new Error('当前页面不支持（浏览器内置页面）');
    const res = await chrome.tabs.sendMessage(target, {
      action: 'overlay.uiCall',
      calls: Array.isArray(calls) ? calls : [],
    });
    return res;
  });

console.log('[BrowserPilot] Script commands bridged to command engine');

// 初始化定时调度器和页面监听器
(async () => {
  try {
    await scriptScheduler.init();
    await scriptWatcher.init();
    console.log('[BrowserPilot] Script scheduler and watcher initialized');
  } catch (err) {
    console.error('[BrowserPilot] Failed to initialize scheduler/watcher:', err);
  }
})();

// 监听脚本变化，更新调度器和监听器
scriptEngine.addListener((event, data) => {
  switch (event) {
    case 'created':
    case 'updated':
      scriptScheduler.update(data);
      scriptWatcher.update(data);
      break;
    case 'deleted':
      scriptScheduler.unschedule(data.id);
      scriptWatcher.unwatch(data.id);
      break;
  }
});

// ============ 带鉴权的服务端请求 ============

/**
 * 后端已启用设备鉴权：除 /api/devices/register|auth|bind 外都需带 Token。
 * 这里统一封装，401 时自动刷新 Token 重试一次。
 */
async function serverFetch(url, options = {}) {
  const call = async (token) => {
    const headers = clientVersionHeaders({ ...(options.headers || {}) });
    if (token) headers['Authorization'] = `Bearer ${token}`;
    return fetch(url, { ...options, headers });
  };

  let token = null;
  try {
    token = await auth.getToken();
    if (!token) {
      const r = await auth.authenticateDetailed();
      token = r && r.token ? r.token : null;
    }
  } catch (err) {
    // 取 token 失败时继续，由服务端返回 401
  }

  let res = await call(token);

  if (res.status === 401) {
    try {
      const r = await auth.authenticateDetailed();
      if (r && r.token) res = await call(r.token);
    } catch (err) {
      // 保留原始 401
    }
  }

  return res;
}

// ============ 指令处理 ============

wsClient.on('command', async (msg) => {
  console.log('[BrowserPilot] 📩 Command received:', msg.cmd);
  try {
    const result = await commandEngine.execute(msg.cmd, msg.payload || {});
    // handler 内部自带 success:false 的（如 page.injectJS 求值失败）也要如实透传，
    // 否则 ws 层永远 success:true，上层只能拿到埋在 data 里的失败
    const failed = result && typeof result === 'object' && result.success === false;
    if (failed) {
      wsClient.sendResponse(msg.msgId, { success: false, error: result.error || 'command failed', data: result });
    } else {
      wsClient.sendResponse(msg.msgId, { success: true, data: result });
    }
  } catch (err) {
    console.error('[BrowserPilot] Command failed:', err);
    wsClient.sendResponse(msg.msgId, { success: false, error: err.message });
  }
});

// ============ 生命周期 ============

chrome.runtime.onInstalled.addListener(async (details) => {
  console.log('[BrowserPilot] Extension installed:', details.reason);

  if (details.reason === 'install') {
    // 首次安装：生成本地凭证 → 绑定 → 连接（失败会自动退避重试）
    const result = await connection.connect({ manual: true });
    console.log('[BrowserPilot] Initial connect result:', result.status, result.reason || '');

    chrome.runtime.openOptionsPage();
  }
});

// 浏览器启动：清除「手动断开」标记，恢复自动连接
// （手动断开只应在当前浏览器会话内生效，否则重启后会永久连不上）
chrome.runtime.onStartup.addListener(async () => {
  console.log('[BrowserPilot] Browser startup, clearing manual disconnect');
  await connection.setManualDisconnect(false);
  await connection.connect();
});

// ============ 心跳保活 + 兜底重连 ============

// 注意：Chrome 对 alarm 周期有下限限制（约 30 秒），0.4 分钟为最小可用值
chrome.alarms.create('bp-keepalive', { periodInMinutes: 0.4 });

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'bp-keepalive') return;

  // 已连接则发心跳，未连接则补一次连接（SW 被销毁后定时器会丢失）
  if (wsClient.isConnected()) {
    heartbeat.sendPing();
  } else {
    connection.maybeReconnect().catch((err) => {
      console.error('[BrowserPilot] Alarm reconnect failed:', err);
    });
  }
});

// ============ 来自 Popup / Options / Content 的消息 ============

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // ---------- 沙箱中继（来自离屏文档） ----------
  // 必须在 switch 之前拦截：这些消息由 offscreen 文档转发，属于脚本执行内部协议
  if (msg && typeof msg.action === 'string' && msg.action.startsWith('sandbox.')) {
    handleSandboxMessage(msg)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  switch (msg.action) {
    // ---------- 连接管理 ----------

    case 'connect':
      connection.connect({ manual: true }).then((state) => sendResponse({ success: true, state }));
      return true;

    case 'reconnect':
      connection.reconnect().then((state) => sendResponse({ success: true, state }));
      return true;

    case 'disconnect':
      connection.disconnect().then(() => sendResponse({ success: true }));
      return true;








    case 'getStatus':
      Promise.all([connection.getState(), auth.getCredentials()]).then(([state, creds]) => {
        sendResponse({
          connected: wsClient.isConnected(),
          status: state.status,
          state,
          credentials: creds
        });
      });
      return true;

    // ---------- 新标签页管理 ----------

    case 'resetNewTabConfig':
      chrome.storage.local.remove('newtab_data', () => {
        // 查找所有新标签页并刷新
        chrome.tabs.query({ url: 'chrome-extension://*/src/newtab/newtab.html' }, (tabs) => {
          tabs.forEach(tab => chrome.tabs.reload(tab.id));
          sendResponse({ success: true, reloadedTabs: tabs.length });
        });
      });
      return true;

    // ---------- 凭证管理 ----------

    case 'getCredentials':
      auth.getCredentials().then((creds) => {
        sendResponse({ credentials: creds });
      });
      return true;

    // 获取用于 HTTP 鉴权的设备 Token（缓存在 storage，失效时自动重新认证）
    case 'getToken':
      (async () => {
        try {
          let token = await auth.getToken();
          if (!token) {
            const result = await auth.authenticateDetailed();
            token = result && result.token ? result.token : null;
          }
          sendResponse({ token, error: token ? null : 'NO_TOKEN' });
        } catch (err) {
          sendResponse({ token: null, error: err.message });
        }
      })();
      return true;

    // 强制刷新 Token（收到 401 后调用）
    case 'refreshToken':
      (async () => {
        try {
          const result = await auth.authenticateDetailed();
          sendResponse({ token: result && result.token ? result.token : null, error: result && result.error });
        } catch (err) {
          sendResponse({ token: null, error: err.message });
        }
      })();
      return true;

    case 'saveCredentials':
      auth
        .saveCredentials({
          deviceId: msg.deviceId,
          deviceSecret: msg.deviceSecret,
          serverUrl: msg.serverUrl,
          deviceName: msg.deviceName || '',
          registered: false
        })
        .then(() => {
          sendResponse({ success: true });
        });
      return true;

    case 'regenerateCredentials':
      connection.regenerate().then((result) => {
        sendResponse(result);
      });
      return true;

    // 重新签发 MCP 凭证（用本地 deviceSecret 证明归属，不需要账号密码）
    case 'user.mcpRotate':
      auth
        .rotateMcpToken()
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;

    case 'checkServer':
      connection.checkServer(msg.serverUrl).then((reachable) => {
        sendResponse({ success: true, reachable });
      });
      return true;

    // ---------- 执行命令（来自 Popup） ----------

    case 'executeCommand':
      (async () => {
        try {
          const result = await commandEngine.execute(msg.cmd, msg.payload || {});
          sendResponse({ success: true, data: result });
        } catch (err) {
          console.error('[BrowserPilot] executeCommand failed:', err);
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;

    // ---------- 悬浮面板 ----------

    case 'overlay.open':
      (async () => {
        try {
          const tabId = msg.tabId || (await scriptEngine.resolveActiveTabId());
          if (!tabId) {
            sendResponse({ success: false, error: '没有可用的标签页' });
            return;
          }

          const ready = await ensureOverlayInjected(tabId);
          if (!ready) {
            sendResponse({
              success: false,
              error: '当前页面不支持悬浮面板（浏览器内置页面）',
            });
            return;
          }

          await chrome.tabs.sendMessage(tabId, { action: 'overlay.show' });
          sendResponse({ success: true, tabId });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;

    case 'overlay.close':
      (async () => {
        try {
          const tabId = msg.tabId || (await scriptEngine.resolveActiveTabId());
          if (!tabId) {
            sendResponse({ success: false, error: '没有可用的标签页' });
            return;
          }
          await chrome.tabs.sendMessage(tabId, { action: 'overlay.hide' });
          sendResponse({ success: true, tabId });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;

    // ---------- 脚本管理 ----------

    case 'script.list':
      scriptEngine.list().then((scripts) => {
        sendResponse({ success: true, data: scripts });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.get':
      scriptEngine.get(msg.scriptId).then((script) => {
        sendResponse({ success: true, data: script });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.create':
      scriptEngine.create(msg.script).then((script) => {
        sendResponse({ success: true, data: script });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.update':
      scriptEngine.update(msg.scriptId, msg.updates).then((script) => {
        sendResponse({ success: true, data: script });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.delete':
      scriptEngine.delete(msg.scriptId).then(() => {
        sendResponse({ success: true });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.execute': {
      // UI 侧把面板所在 tabId 作为顶层字段传来（引擎不再隐式回落活动页），
      // 这里要把它并进执行选项，否则 tabId 会被丢掉。
      const executeOptions = { ...(msg.options || {}) };
      if (typeof msg.tabId === 'number') {
        executeOptions.tabId = msg.tabId;
      }
      scriptEngine.execute(msg.scriptId, executeOptions).then((execution) => {
        sendResponse({ success: true, data: execution });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;
    }

    case 'script.abort':
      scriptEngine.abort(msg.scriptId);
      sendResponse({ success: true });
      return true;

    case 'script.getRunning':
      sendResponse({ success: true, data: scriptEngine.getRunning() });
      return true;

    case 'script.getExecutions':
      scriptEngine.getExecutions(msg.scriptId, msg.limit || 20).then((executions) => {
        sendResponse({ success: true, data: executions });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.clearExecutions':
      scriptEngine.clearExecutions(msg.scriptId).then(() => {
        sendResponse({ success: true });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.validate':
      try {
        const result = scriptEngine.validate(msg.code || '');
        sendResponse({ success: true, data: result });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return true;

    // 脚本库相关
    case 'script.publish':
      scriptEngine.publish(msg.scriptId, msg.options || {}).then((data) => {
        sendResponse({ success: true, data });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.installFromLibrary':
      scriptEngine.installFromLibrary(msg.libraryScriptId).then((data) => {
        sendResponse({ success: true, data });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.getMarketplaceScripts':
      console.log('[Background] script.getMarketplaceScripts called with options:', msg.options);
      scriptEngine.getMarketplaceScripts(msg.options || {}).then((result) => {
        console.log('[Background] script.getMarketplaceScripts success:', result);
        sendResponse({ success: true, data: result.scripts, pagination: result.pagination });
      }).catch((err) => {
        console.error('[Background] script.getMarketplaceScripts error:', err.message);
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.getMyPublishedScripts':
      console.log('[Background] script.getMyPublishedScripts called');
      scriptEngine.getMyPublishedScripts().then((data) => {
        console.log('[Background] script.getMyPublishedScripts success:', data);
        sendResponse({ success: true, data });
      }).catch((err) => {
        console.error('[Background] script.getMyPublishedScripts error:', err.message);
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.unpublish':
      scriptEngine.unpublish(msg.libraryScriptId).then(() => {
        sendResponse({ success: true });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.import':
      scriptEngine.import(msg.script).then((script) => {
        sendResponse({ success: true, data: script });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'script.export':
      scriptEngine.export(msg.scriptId).then((script) => {
        sendResponse({ success: true, data: script });
      }).catch((err) => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    // ---------- 调度器状态 ----------

    case 'script.getSchedules':
      sendResponse({ success: true, data: scriptScheduler.getSchedules() });
      return true;

    case 'script.isScheduled':
      sendResponse({ success: true, data: scriptScheduler.isScheduled(msg.scriptId) });
      return true;

    // ---------- 页面监听状态 ----------

    case 'script.getWatchers':
      sendResponse({ success: true, data: scriptWatcher.getWatchers() });
      return true;

    case 'script.isWatching':
      sendResponse({ success: true, data: scriptWatcher.isWatching(msg.scriptId) });
      return true;

    case 'script.testPattern':
      sendResponse({ 
        success: true, 
        data: scriptWatcher.testPattern(msg.url, msg.pattern) 
      });
      return true;

    // ============ 来自 Content Script 的消息 ============

    case 'GET_CREDENTIALS_FOR_PAGE':
      handleGetCredentialsForPage(msg.url).then((result) => {
        sendResponse(result);
      });
      return true;

    case 'FILL_CREDENTIALS':
      handleFillCredentials(sender.tab.id, msg.credential, msg.formFields).then((result) => {
        sendResponse(result);
      });
      return true;

    case 'TEST_FILL':
      handleTestFill(sender.tab?.id || msg.tabId, msg.credential).then((result) => {
        sendResponse(result);
      });
      return true;

    case 'DETECT_LOGIN_FORM':
      handleDetectLoginForm(sender.tab?.id || msg.tabId).then((result) => {
        sendResponse(result);
      });
      return true;

    case 'credLocal':
      (async () => {
        try {
          const { credAction, payload = {} } = msg;
          let result;
          switch (credAction) {
            case 'list':
              result = await CredentialStore.list(!!payload.showPassword);
              break;
            case 'get': {
              const all = await CredentialStore.list(true);
              const site = (all.sites || []).find((s) => s.id === payload.id);
              result = site ? { success: true, site } : { success: false, error: '凭证不存在' };
              break;
            }
            case 'add':
              result = await CredentialStore.add(payload.site || {});
              break;
            case 'update':
              result = await CredentialStore.update(payload.id, payload.patch || {});
              break;
            case 'remove':
              result = await CredentialStore.remove(payload);
              break;
            case 'settings':
              result = await CredentialStore.getSettings();
              break;
            case 'saveSettings':
              result = await CredentialStore.saveSettings(payload.patch || {});
              break;
            case 'export':
              result = await CredentialStore.exportAll();
              break;
            case 'import':
              result = await CredentialStore.importAll(payload.data || payload);
              break;
            default:
              result = { success: false, error: 'Unknown credAction: ' + credAction };
          }
          sendResponse(result);
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
      })();
      return true;

    case 'GET_FILL_SETTINGS':
      (async () => {
        try {
          // 凭证与填充设置都在本机，不依赖服务器
          const result = await CredentialStore.getSettings();
          sendResponse({ settings: result.settings || {} });
        } catch (err) {
          sendResponse({ settings: {} });
        }
      })();
      return true;

    case 'pageLoaded':
      console.log('[BrowserPilot] Page loaded:', msg.url);
      break;

    default:
      console.warn('[BrowserPilot] Unknown action:', msg.action);
      sendResponse({ success: false, error: 'Unknown action: ' + msg.action });
      return true;
  }
});

// ============ 凭证自动填充处理 ============

async function handleGetCredentialsForPage(url) {
  try {
    // 凭证只在本机，匹配与设置均为本地操作
    const matchData = await CredentialStore.matchByUrl(url);
    const settingsData = await CredentialStore.getSettings();

    return {
      matches: matchData.matches || [],
      settings: settingsData.settings || {}
    };
  } catch (err) {
    console.error('[BrowserPilot] Failed to get credentials:', err);
    return { matches: [], settings: {} };
  }
}

async function handleFillCredentials(tabId, credential, formFields) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, {
      action: 'fillCredentials',
      credential: credential
    });
    return response;
  } catch (err) {
    console.error('[BrowserPilot] Failed to fill credentials:', err);
    return { success: false, error: err.message };
  }
}

async function handleTestFill(tabId, credential) {
  try {
    if (!tabId) {
      return { success: false, error: 'No tab ID' };
    }
    const response = await chrome.tabs.sendMessage(tabId, {
      action: 'testFill',
      credential: credential
    });
    return response;
  } catch (err) {
    console.error('[BrowserPilot] Failed to test fill:', err);
    return { success: false, error: err.message };
  }
}

async function handleDetectLoginForm(tabId) {
  try {
    if (!tabId) {
      return { success: false, error: 'No tab ID' };
    }
    const response = await chrome.tabs.sendMessage(tabId, {
      action: 'detectLoginForm'
    });
    return response;
  } catch (err) {
    console.error('[BrowserPilot] Failed to detect login form:', err);
    return { success: false, error: err.message };
  }
}

// ============ 保存成功通知 ============
// 静默保存后靠系统通知告知用户；点通知直接在系统文件夹里定位文件。
chrome.notifications.onClicked.addListener((notificationId) => {
  if (!notificationId || !notificationId.startsWith('bp-saved-')) return;
  handleSavedNotificationClick(notificationId);
  chrome.notifications.clear(notificationId).catch(() => {});
});

// ============ 启动 ============
// SW 每次启动都会执行这里：服务器可达就直接连上，不可达则进入退避重试

// 注册连接成功回调：自动安装内置脚本
connection.onConnected(async () => {
  console.log('[BrowserPilot] Connection established, checking built-in scripts...');
  try {
    await scriptEngine.autoInstallBuiltinScripts();
  } catch (err) {
    console.error('[BrowserPilot] Auto install built-in scripts failed:', err);
  }
});

connection.connect().catch((err) => {
  console.error('[BrowserPilot] Startup connect failed:', err);
});

console.log('[BrowserPilot] Service Worker ready.');
