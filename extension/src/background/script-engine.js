/**
 * Script Engine - 脚本引擎核心
 * 
 * 职责：
 * 1. 脚本的 CRUD 操作（存储到 chrome.storage.local）
 * 2. 脚本执行（通过 commandEngine 调用 105 种工具）
 * 3. 执行记录管理
 * 4. 权限静态分析
 */

import { analyzePermissions, getMaxPermissionLevel, extractToolCalls } from './script-permissions.js';
import { clientVersionHeaders } from './client-meta.js';
import { runInSandbox, validateSyntax, checkDangerousPatterns } from './script-sandbox.js';

// 存储键名
const STORAGE_KEYS = {
  SCRIPT_LIST: 'scripts:list',
  SCRIPT_PREFIX: 'scripts:',
  LOGS_PREFIX: 'scripts:logs:',
  EXECUTIONS_PREFIX: 'scripts:executions:',
};

// 最大执行记录数
const MAX_EXECUTION_LOGS = 100;

// 单次执行向悬浮面板推送的日志上限，防止脚本刷屏把 content script 打爆
const MAX_OVERLAY_LOG_EVENTS = 500;

export class ScriptEngine {
  constructor(commandEngine) {
    this.commandEngine = commandEngine;
    this.running = new Map(); // scriptId -> AbortController
    this.activeExecutions = new Map(); // scriptId -> execution（运行中，供回收器跳过其标签页）
    this.listeners = new Set(); // 状态变更监听器
    // 执行事件出口，由 background/index.js 注入，用于推送悬浮面板
    // 签名：(tabId, { type, data }) => void
    this.eventSink = null;
  }

  /**
   * 设置执行事件出口（悬浮面板用）
   * @param {(tabId: number, event: {type: string, data: Object}) => void} fn
   */
  setEventSink(fn) {
    this.eventSink = fn;
  }

  /**
   * 安全地把执行事件推给面板：任何失败都不允许影响脚本本身
   */
  emitEvent(tabId, type, data) {
    if (!tabId || !this.eventSink) return;
    try {
      this.eventSink(tabId, { type, data });
    } catch (err) {
      // 推送失败（标签页已关闭 / 受限页面）不应中断执行
    }
  }

  /**
   * 解析当前活动标签页 ID，用于手动执行时定位悬浮面板所在页面
   * @returns {Promise<number|null>}
   */
  async resolveActiveTabId() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      return tabs && tabs[0] ? tabs[0].id : null;
    } catch (err) {
      return null;
    }
  }
  
  // ============ 脚本 CRUD ============
  
  /**
   * 获取所有脚本列表
   * @returns {Promise<Array>}
   */
  async list() {
    const data = await chrome.storage.local.get(STORAGE_KEYS.SCRIPT_LIST);
    return data[STORAGE_KEYS.SCRIPT_LIST] || [];
  }
  
  /**
   * 获取单个脚本
   * @param {string} scriptId 
   * @returns {Promise<Object|null>}
   */
  async get(scriptId) {
    const key = STORAGE_KEYS.SCRIPT_PREFIX + scriptId;
    const data = await chrome.storage.local.get(key);
    return data[key] || null;
  }
  
  /**
   * 创建新脚本
   * @param {Object} script - 脚本数据
   * @returns {Promise<Object>} 创建的脚本
   */
  async create(script) {
    const id = this.generateId();
    const now = new Date().toISOString();
    
    // 分析权限
    const permissions = analyzePermissions(script.code || '');
    
    const newScript = {
      id,
      name: script.name || '未命名脚本',
      description: script.description || '',
      code: script.code || '',
      trigger: script.trigger || { type: 'manual' },
      timeout: script.timeout || 30000,
      enabled: script.enabled !== false,
      pinned: false, // 是否固定到 Popup
      permissions,
      maxPermissionLevel: getMaxPermissionLevel(script.code || ''),
      createdAt: now,
      updatedAt: now,
      lastExecutedAt: null,
      executionCount: 0,
    };
    
    // 保存到存储
    const key = STORAGE_KEYS.SCRIPT_PREFIX + id;
    await chrome.storage.local.set({ [key]: newScript });
    
    // 更新列表
    const list = await this.list();
    list.push({
      id,
      name: newScript.name,
      description: newScript.description,
      trigger: newScript.trigger,
      enabled: newScript.enabled,
      pinned: newScript.pinned,
      maxPermissionLevel: newScript.maxPermissionLevel,
      createdAt: newScript.createdAt,
      updatedAt: newScript.updatedAt,
      lastExecutedAt: newScript.lastExecutedAt,
      executionCount: newScript.executionCount,
    });
    await chrome.storage.local.set({ [STORAGE_KEYS.SCRIPT_LIST]: list });
    
    this.notifyListeners('created', newScript);
    return newScript;
  }
  
  /**
   * 更新脚本
   * @param {string} scriptId 
   * @param {Object} updates - 要更新的字段
   * @returns {Promise<Object>} 更新后的脚本
   */
  async update(scriptId, updates) {
    const script = await this.get(scriptId);
    if (!script) {
      throw new Error(`脚本不存在: ${scriptId}`);
    }
    
    // 合并更新
    const updated = {
      ...script,
      ...updates,
      id: scriptId, // 不允许修改 id
      createdAt: script.createdAt, // 不允许修改创建时间
      updatedAt: new Date().toISOString(),
    };
    
    // 如果代码更新了，重新分析权限
    if (updates.code !== undefined) {
      updated.permissions = analyzePermissions(updates.code);
      updated.maxPermissionLevel = getMaxPermissionLevel(updates.code);
    }
    
    // 保存
    const key = STORAGE_KEYS.SCRIPT_PREFIX + scriptId;
    await chrome.storage.local.set({ [key]: updated });
    
    // 更新列表
    const list = await this.list();
    const index = list.findIndex(s => s.id === scriptId);
    if (index >= 0) {
      list[index] = {
        ...list[index],
        name: updated.name,
        description: updated.description,
        trigger: updated.trigger,
        enabled: updated.enabled,
        pinned: updated.pinned,
        maxPermissionLevel: updated.maxPermissionLevel,
        updatedAt: updated.updatedAt,
      };
      await chrome.storage.local.set({ [STORAGE_KEYS.SCRIPT_LIST]: list });
    }
    
    this.notifyListeners('updated', updated);
    return updated;
  }
  
  /**
   * 删除脚本
   * @param {string} scriptId 
   * @returns {Promise<void>}
   */
  async delete(scriptId) {
    const script = await this.get(scriptId);
    if (!script) {
      throw new Error(`脚本不存在: ${scriptId}`);
    }
    
    // 如果正在运行，先中止
    if (this.running.has(scriptId)) {
      this.abort(scriptId);
    }
    
    // 删除脚本数据
    const key = STORAGE_KEYS.SCRIPT_PREFIX + scriptId;
    await chrome.storage.local.remove(key);
    
    // 删除执行记录
    const logsKey = STORAGE_KEYS.LOGS_PREFIX + scriptId;
    await chrome.storage.local.remove(logsKey);
    
    // 更新列表
    const list = await this.list();
    const newList = list.filter(s => s.id !== scriptId);
    await chrome.storage.local.set({ [STORAGE_KEYS.SCRIPT_LIST]: newList });
    
    this.notifyListeners('deleted', { id: scriptId });
  }
  
  /**
   * 导入脚本
   * @param {Object} scriptData - 导入的脚本数据
   * @returns {Promise<Object>}
   */
  async import(scriptData) {
    // 生成新 ID，避免冲突
    const { id, createdAt, updatedAt, ...rest } = scriptData;
    return this.create(rest);
  }
  
  /**
   * 导出脚本
   * @param {string} scriptId 
   * @returns {Promise<Object>}
   */
  async export(scriptId) {
    const script = await this.get(scriptId);
    if (!script) {
      throw new Error(`脚本不存在: ${scriptId}`);
    }
    return script;
  }

  // ============ 脚本库（分享/安装） ============

  /**
   * 发布脚本到脚本库
   * @param {string} scriptId - 本地脚本 ID
   * @param {Object} options - 发布选项
   * @param {string} options.visibility - 可见性：'public' | 'private'
   * @returns {Promise<Object>} 发布结果
   */
  /**
   * 带用户 token 的服务端请求
   * 优先使用登录用户 token；未登录时回退到设备密钥（兼容旧部署）
   */
  async _serverFetch(url, options = {}) {
    const creds = await this._getCredentials();
    const headers = { ...(options.headers || {}) };
    if (creds) {
      headers['X-Device-ID'] = creds.deviceId;
      headers['X-Device-Secret'] = creds.deviceSecret;
    }
    return fetch(url, { ...options, headers });
  }

  async publish(scriptId, options = {}) {
    const script = await this.get(scriptId);
    if (!script) {
      throw new Error(`脚本不存在: ${scriptId}`);
    }

    // 获取凭证
    const creds = await this._getCredentials();
    if (!creds) {
      throw new Error('未连接服务器');
    }

    const response = await this._serverFetch(`${creds.serverUrl}/api/scripts/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: script.name,
        description: script.description,
        code: script.code,
        trigger: script.trigger,
        timeout: script.timeout,
        permissions: script.permissions,
        maxPermissionLevel: script.maxPermissionLevel,
        visibility: options.visibility || 'public'
      })
    });

    const result = await response.json();
    if (!result.success) {
      throw new Error(result.message || result.error || '发布失败');
    }

    // 保存脚本库 ID 到本地脚本
    await this.update(scriptId, { libraryId: result.data.id });

    return result.data;
  }

  /**
   * 从脚本库安装脚本
   * @param {string} libraryScriptId - 脚本库中的脚本 ID
   * @returns {Promise<Object>} 安装的脚本
   */
  async installFromLibrary(libraryScriptId) {
    // 获取凭证
    const creds = await this._getCredentials();
    if (!creds) {
      throw new Error('未连接服务器');
    }

    // 先获取脚本详情（含代码）
    const detailResponse = await this._serverFetch(`${creds.serverUrl}/api/scripts/marketplace/${libraryScriptId}`);

    const detailResult = await detailResponse.json();
    if (!detailResult.success) {
      throw new Error(detailResult.message || detailResult.error || '获取脚本失败');
    }

    const scriptData = detailResult.data;

    // 通知服务器增加下载计数
    await this._serverFetch(`${creds.serverUrl}/api/scripts/marketplace/${libraryScriptId}/install`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      }
    });

    // 创建本地脚本
    const localScript = await this.create({
      name: scriptData.name,
      description: scriptData.description,
      code: scriptData.code,
      trigger: scriptData.trigger || { type: 'manual' },
      timeout: scriptData.timeout || 30000
    });

    // 保存脚本库 ID
    await this.update(localScript.id, { libraryId: libraryScriptId });

    return localScript;
  }

  /**
   * 获取脚本库列表
   * @param {Object} options - 查询选项
   * @param {number} options.page - 页码
   * @param {number} options.pageSize - 每页数量
   * @param {string} options.search - 搜索关键词
   * @returns {Promise<Object>} 脚本列表
   */
  async getMarketplaceScripts(options = {}) {
    const creds = await this._getCredentials();
    if (!creds) {
      throw new Error('未连接服务器，请先绑定设备');
    }

    const params = new URLSearchParams();
    if (options.page) params.set('page', options.page);
    if (options.pageSize) params.set('pageSize', options.pageSize);
    if (options.search) params.set('search', options.search);

    const url = `${creds.serverUrl}/api/scripts/marketplace?${params}`;
    console.log('[ScriptEngine] Fetching marketplace:', url);

    let response;
    try {
      response = await this._serverFetch(url);
    } catch (fetchErr) {
      console.error('[ScriptEngine] Fetch failed:', fetchErr);
      throw new Error(`网络请求失败: ${fetchErr.message}`);
    }

    console.log('[ScriptEngine] Response status:', response.status);
    const result = await response.json();
    console.log('[ScriptEngine] Response body:', result);
    
    if (!result.success) {
      throw new Error(result.message || result.error || '获取脚本库失败');
    }

    // 返回 scripts 数组和 pagination 信息
    return {
      scripts: result.data || [],
      pagination: result.pagination || null
    };
  }

  /**
   * 获取我发布的脚本列表
   * @returns {Promise<Array>}
   */
  async getMyPublishedScripts() {
    const creds = await this._getCredentials();
    if (!creds) {
      throw new Error('未连接服务器');
    }

    const response = await this._serverFetch(`${creds.serverUrl}/api/scripts/my`);

    const result = await response.json();
    if (!result.success) {
      throw new Error(result.message || result.error || '获取脚本列表失败');
    }

    return result.data;
  }

  /**
   * 下架脚本
   * @param {string} libraryScriptId - 脚本库中的脚本 ID
   * @returns {Promise<void>}
   */
  async unpublish(libraryScriptId) {
    const creds = await this._getCredentials();
    if (!creds) {
      throw new Error('未连接服务器');
    }

    const response = await this._serverFetch(`${creds.serverUrl}/api/scripts/${libraryScriptId}`, {
      method: 'DELETE'
    });

    const result = await response.json();
    if (!result.success) {
      throw new Error(result.message || result.error || '下架失败');
    }
  }

  /**
   * 获取凭证（内部方法）
   */
  async _getCredentials() {
    const data = await chrome.storage.local.get('bp_credentials');
    const creds = data.bp_credentials;
    console.log('[ScriptEngine] _getCredentials raw:', creds ? {
      serverUrl: creds.serverUrl,
      deviceId: creds.deviceId ? 'present' : 'MISSING',
      deviceSecret: creds.deviceSecret ? 'present' : 'MISSING'
    } : 'NULL');
    
    // 验证凭证完整性
    if (!creds || !creds.deviceId || !creds.deviceSecret || !creds.serverUrl) {
      console.warn('[ScriptEngine] Credentials incomplete or missing');
      return null;
    }
    return creds;
  }

  // ============ 脚本执行 ============
  
  /**
   * 执行脚本
   * @param {string} scriptId 
   * @param {Object} options - 执行选项
   * @param {Object} options.data - 传递给脚本的数据
   * @param {number} options.timeout - 超时时间（覆盖脚本设置）
   * @returns {Promise<Object>} 执行结果
   */
  async execute(scriptId, options = {}) {
    const script = await this.get(scriptId);
    if (!script) {
      throw new Error(`脚本不存在: ${scriptId}`);
    }
    
    if (!script.enabled) {
      throw new Error(`脚本已禁用: ${script.name}`);
    }
    
    if (this.running.has(scriptId)) {
      throw new Error(`脚本正在运行中: ${script.name}`);
    }
    
    // 创建执行记录
    const executionId = this.generateId();
    const startedAt = new Date().toISOString();

    // 面板展示页与脚本目标页必须分开：
    // - overlayTabId 只决定悬浮面板推到哪个页面（手动执行时退化为当前活动页）
    // - ctx.tabId 只认显式传入的值，绝不隐式回落活动页，
    //   否则远程触发的手动脚本会直接操作用户正在浏览的页面
    const overlayTabId = options.tabId || await this.resolveActiveTabId();
    const scriptTabId = typeof options.tabId === 'number' ? options.tabId : undefined;
    
    const execution = {
      id: executionId,
      scriptId,
      scriptName: script.name,
      status: 'running',
      // 触发来源：manual / scheduled / pageMatch，便于在记录里区分是谁触发的
      trigger: options.trigger || 'manual',
      // 记录执行所在标签页，便于事后排查
      tabId: overlayTabId || null,
      startedAt,
      finishedAt: null,
      duration: null,
      result: null,
      error: null,
      logs: [],
      // 本次执行通过 tabOpen 新开的标签页（执行结束后自动关闭，keepOpen 豁免）
      openedTabs: [],
      closedTabs: 0,
    };

    // 创建 AbortController
    const abortController = new AbortController();
    this.running.set(scriptId, abortController);
    this.activeExecutions.set(scriptId, execution);

    // 记录开始
    await this.saveExecution(scriptId, execution);
    this.notifyListeners('executionStarted', { scriptId, executionId });

    // 通知页面悬浮面板：开始执行
    this.emitEvent(overlayTabId, 'runStarted', {
      executionId,
      scriptId,
      scriptName: script.name,
      trigger: execution.trigger,
    });

    // 日志函数提升到 try 外：finally 里的自动回收也要写日志
    let overlayLogCount = 0;
    const logFn = (entry) => {
      execution.logs.push(entry);
      if (overlayLogCount < MAX_OVERLAY_LOG_EVENTS) {
        overlayLogCount++;
        this.emitEvent(overlayTabId, 'log', entry);
      }
    };

    try {
      // 创建工具代理
      const tools = this.createToolsProxy(scriptId, execution, logFn);

      // 创建上下文
      const ctx = {
        tools,
        // 离屏沙箱路径使用：脚本在沙箱页里跑，工具调用需回传到这里执行。
        // 包装一层：tab.open 成功后把新开标签页登记到 openedTabs（执行结束自动回收）
        execTool: async (toolName, payload = {}) => {
          const value = await this.execTool(toolName, payload);
          try {
            if (this.resolveToolCommand(toolName) === 'tab.open') {
              this.trackOpenedTab(execution, payload, value);
            }
          } catch (err) {
            // 回收跟踪失败不影响工具调用
          }
          return value;
        },
        log: logFn,
        data: options.data || {},
        abort: () => abortController.abort(),
        // 触发上下文：pageMatch 时包含 tabId、matchedUrl 等
        trigger: options.trigger || 'manual',
        tabId: scriptTabId,
        matchedUrl: options.matchedUrl,
        triggerTime: options.triggerTime,
      };
      
      // 执行脚本
      const timeout = options.timeout || script.timeout || 30000;
      const sandboxResult = await runInSandbox(script.code, ctx, timeout);
      
      // 记录结果
      const finishedAt = new Date().toISOString();
      execution.finishedAt = finishedAt;
      execution.duration = new Date(finishedAt) - new Date(startedAt);
      execution.logs = sandboxResult.logs || execution.logs;
      
      if (sandboxResult.success) {
        execution.status = 'success';
        execution.result = sandboxResult.result;
      } else {
        execution.status = 'failed';
        execution.error = sandboxResult.error;
      }
      
    } catch (error) {
      execution.status = 'failed';
      execution.error = error.message;
      execution.finishedAt = new Date().toISOString();
      execution.duration = new Date(execution.finishedAt) - new Date(startedAt);
      
    } finally {
      // 清理运行状态（自动回收不依赖它，且此时起回收器不再豁免这些页）
      this.running.delete(scriptId);
      this.activeExecutions.delete(scriptId);

      // 自动回收本次执行新开的标签页。
      // 只关「本执行创建」的页（navigated===false），复用导航的页不关——
      // 它可能是上一次 keepOpen 交接下来的。keepTabs / keepOpen 豁免。
      execution.closedTabs = 0;
      if (
        options.keepTabs !== true &&
        Array.isArray(execution.openedTabs) &&
        execution.openedTabs.length > 0
      ) {
        for (const openedTabId of execution.openedTabs) {
          try {
            await this.commandEngine.execute('tab.close', { tabId: openedTabId });
            execution.closedTabs += 1;
          } catch (err) {
            // 脚本可能已自行关闭；忽略，不让回收失败影响执行结果
          }
        }
        if (execution.closedTabs > 0) {
          logFn({
            level: 'info',
            message: `任务结束，自动关闭 ${execution.closedTabs} 个标签页`,
            timestamp: Date.now()
          });
        }
      }

      await this.saveExecution(scriptId, execution);
      
      // 更新脚本统计
      await this.update(scriptId, {
        lastExecutedAt: execution.finishedAt,
        executionCount: (script.executionCount || 0) + 1,
      });

      // 通知页面悬浮面板：执行结束（含结果/错误/耗时/自动回收数量）
      this.emitEvent(overlayTabId, 'runFinished', {
        executionId,
        status: execution.status,
        result: execution.result,
        error: execution.error,
        duration: execution.duration,
        closedTabs: execution.closedTabs,
      });
      
      this.notifyListeners('executionFinished', { scriptId, executionId, execution });
    }
    
    return execution;
  }
  
  /**
   * 中止正在运行的脚本
   * @param {string} scriptId 
   */
  abort(scriptId) {
    const controller = this.running.get(scriptId);
    if (controller) {
      controller.abort();
      this.running.delete(scriptId);
    }
  }
  
  /**
   * 获取正在运行的脚本
   * @returns {string[]}
   */
  getRunning() {
    return Array.from(this.running.keys());
  }
  
  /**
   * 拆掉内部 IPC 信封，把真正有用的数据交给脚本
   *
   * 走 chrome.scripting.executeScript 的那批指令（page.getText、page.injectJS、
   * element.*、form.*）内部为了回传 frame 信息，会包成 { tabId, result } 甚至
   * { success, tabId, result }。这层信封是扩展内部实现细节，不该泄漏给写脚本的人
   * —— 否则 await ctx.tools.pageGetText() 拿到的是 { result: {...} }，
   * 直接取 .text 会得到 undefined（踩过这个坑）。
   *
   * 只解「纯信封」：必须同时含 tabId 和 result，且除 success 外没有别的业务字段。
   * 像 page.screenshot 返回 { tabId, dataUrl, ... }、tab.open 返回
   * { tabId, url, title, ... }，因为没有 result 键，不会被误伤。
   *
   * @param {any} result 指令原始返回
   * @returns {any} 解包后的值
   */
  normalizeToolResult(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return result;
    }

    const hasOwn = (k) => Object.prototype.hasOwnProperty.call(result, k);
    if (!hasOwn('tabId') || !hasOwn('result')) {
      return result;
    }

    // 还有别的业务字段说明这不是纯信封，原样返回更安全
    const extraKeys = Object.keys(result).filter(
      (k) => k !== 'tabId' && k !== 'result' && k !== 'success'
    );
    if (extraKeys.length > 0) {
      return result;
    }

    return result.result;
  }

  /**
   * 把工具名解析为底层指令名（tabOpen / tab_open / tab.open → tab.open）
   * @param {string} toolName
   * @returns {string|null}
   */
  resolveToolCommand(toolName) {
    if (!toolName || typeof toolName !== 'string') return null;
    const toolToCommand = this.buildToolCommandMap();
    return toolToCommand[toolName] || this.findCommand(toolName) || null;
  }

  /**
   * 登记本次执行新开的标签页，供执行结束后自动回收。
   * 只记「新建」的页（navigated===false）：复用导航的页可能是
   * 上一次 keepOpen 交接下来的，不能由本次执行关闭。
   *
   * @param {Object} execution
   * @param {Object} payload 工具调用参数
   * @param {any} value tab.open 的返回值（已解包）
   * @returns {boolean} 是否登记成功
   */
  trackOpenedTab(execution, payload, value) {
    if (!execution || !value || typeof value !== 'object') return false;
    if (payload && payload.keepOpen === true) return false;
    if (value.navigated !== false) return false;
    if (typeof value.tabId !== 'number') return false;
    if (!Array.isArray(execution.openedTabs)) execution.openedTabs = [];
    if (!execution.openedTabs.includes(value.tabId)) {
      execution.openedTabs.push(value.tabId);
    }
    return true;
  }

  /**
   * 所有运行中执行新开的标签页并集。
   * 由 background/index.js 接给 TabHandler，闲置回收器据此跳过这些页。
   * @returns {number[]}
   */
  getActiveOpenedTabs() {
    const ids = [];
    for (const execution of this.activeExecutions.values()) {
      for (const tabId of execution.openedTabs || []) {
        ids.push(tabId);
      }
    }
    return ids;
  }

  /**
   * 按工具名执行一条指令
   *
   * 供离屏沙箱使用：脚本在沙箱页里运行时拿不到 commandEngine，
   * 只能通过消息把「工具名 + 参数」回传到 Service Worker，由这里解析成指令。
   *
   * @param {string} toolName - 形如 tabsList / tabs_list / tabs.list
   * @param {Object} payload - 工具参数
   * @returns {Promise<any>} 已解包的工具返回值
   */
  async execTool(toolName, payload = {}) {
    if (!toolName || typeof toolName !== 'string') {
      throw new Error('工具名不能为空');
    }

    const cmd = this.resolveToolCommand(toolName);

    if (!cmd) {
      throw this.unknownToolError(toolName);
    }

    const raw = await this.commandEngine.execute(cmd, payload);
    return this.normalizeToolResult(raw);
  }

  /**
   * 创建工具代理
   * 将 ctx.tools.xxx 映射到 commandEngine.execute(cmd, payload)
   *
   * @param {string} scriptId
   * @param {Object} execution 执行记录
   * @param {(entry: Object) => void} [logger] 统一日志出口。
   *   必须走这个出口而不是直接 push 到 execution.logs，否则悬浮面板会漏掉
   *   「调用工具」这类引擎自己产生的日志，导致面板和记录不一致。
   */
  createToolsProxy(scriptId, execution, logger) {
    const engine = this;
    
    // 工具名到指令名的映射
    const toolToCommand = this.buildToolCommandMap();
    
    // 未注入 logger 时退回直接写入记录，保证单独调用也不报错
    const log = logger || ((entry) => execution.logs.push(entry));
    
    return new Proxy({}, {
      get(target, prop) {
        // 特殊方法
        if (prop === 'wait' || prop === 'sleep') {
          return (ms) => new Promise(resolve => setTimeout(resolve, ms));
        }
        
        // 查找对应的指令
        const cmd = toolToCommand[prop];
        if (!cmd) {
          // 尝试直接匹配（支持驼峰和下划线）
          const altCmd = engine.findCommand(prop);
          if (!altCmd) {
            return async () => {
              throw engine.unknownToolError(prop);
            };
          }
          return async (payload = {}) => {
            log({
              level: 'info',
              message: `调用工具: ${prop}`,
              timestamp: Date.now()
            });
            const raw = await engine.commandEngine.execute(altCmd, payload);
            const value = engine.normalizeToolResult(raw);
            if (altCmd === 'tab.open') {
              engine.trackOpenedTab(execution, payload, value);
            }
            return value;
          };
        }

        return async (payload = {}) => {
          log({
            level: 'info',
            message: `调用工具: ${prop} → ${cmd}`,
            timestamp: Date.now()
          });
          try {
            const raw = await engine.commandEngine.execute(cmd, payload);
            const value = engine.normalizeToolResult(raw);
            if (cmd === 'tab.open') {
              engine.trackOpenedTab(execution, payload, value);
            }
            return value;
          } catch (error) {
            log({
              level: 'error',
              message: `工具调用失败: ${prop} - ${error.message}`,
              timestamp: Date.now()
            });
            throw error;
          }
        };
      }
    });
  }
  
  /**
   * 构建工具名到指令名的映射
   */
  buildToolCommandMap() {
    const map = {};
    const commands = this.commandEngine.listCommands();
    
    for (const cmd of commands) {
      // tabs.list -> tabsList
      const toolName = cmd.replace(/\.(.)/g, (_, c) => c.toUpperCase());
      map[toolName] = cmd;
      
      // 也支持原始格式
      map[cmd.replace(/\./g, '_')] = cmd;
    }
    
    return map;
  }
  
  /**
   * 查找匹配的指令
   */
  findCommand(toolName) {
    const commands = this.commandEngine.listCommands();
    const lower = toolName.toLowerCase();
    
    // 直接匹配
    for (const cmd of commands) {
      if (cmd.toLowerCase() === lower) return cmd;
      if (cmd.replace(/\./g, '').toLowerCase() === lower) return cmd;
    }
    
    return null;
  }

  /**
   * 猜用户想调用的是哪个工具，用于「未知工具」报错时给出正确名字
   *
   * 之前只报「未知工具: tabsQuery」，用户根本不知道该写什么。
   * 这里按「驼峰拆词后共享前缀 + 编辑距离」挑 3 个最接近的候选。
   *
   * @param {string} toolName 用户写的工具名
   * @returns {string[]} 形如 ['tabsList', 'tabs.list']
   */
  suggestTools(toolName) {
    if (!toolName || typeof toolName !== 'string') return [];

    const target = toolName.toLowerCase();
    const commands = this.commandEngine.listCommands();

    // 编辑距离（只算小写短名，长度都很小，O(n*m) 无所谓）
    const distance = (a, b) => {
      const m = a.length;
      const n = b.length;
      const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
      for (let j = 1; j <= n; j++) dp[0][j] = j;
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
          dp[i][j] = Math.min(
            dp[i - 1][j] + 1,
            dp[i][j - 1] + 1,
            dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
          );
        }
      }
      return dp[m][n];
    };

    const scored = commands.map((cmd) => {
      const camel = cmd.replace(/\.(.)/g, (_, c) => c.toUpperCase());
      const camelLower = camel.toLowerCase();
      const flat = cmd.replace(/\./g, '').toLowerCase();

      let score = Math.min(
        distance(target, camelLower),
        distance(target, flat)
      );

      // 共享前缀额外加权（tabsQuery vs tabsList 都以 tabs 开头）
      const prefix = (s) => {
        let i = 0;
        while (i < target.length && i < s.length && target[i] === s[i]) i++;
        return i;
      };
      const sharedPrefix = Math.max(prefix(camelLower), prefix(flat));
      score -= sharedPrefix * 0.5;

      return { cmd, camel, score };
    });

    scored.sort((a, b) => a.score - b.score);

    const out = [];
    for (const item of scored.slice(0, 3)) {
      out.push(item.camel);
      // 顺带给出点号写法，两类写法都支持
      if (!out.includes(item.cmd)) out.push(item.cmd);
    }
    return out.slice(0, 4);
  }

  /**
   * 构造带建议的未知工具错误
   */
  unknownToolError(toolName) {
    // 只展示驼峰写法（ctx.tools.xxx）：点号写法是等价写法，重复提示反而噪音
    const camelNames = this.suggestTools(toolName).filter((s) => !s.includes('.'));
    const hint = camelNames.length
      ? `。你是不是想用：${camelNames.slice(0, 3).map((s) => `ctx.tools.${s}(...)`).join(' 或 ')}`
      : '。可在设置页脚本编辑器的「插入工具」里查可用工具';
    return new Error(`未知工具: ${toolName}${hint}`);
  }
  
  // ============ 执行记录 ============
  
  /**
   * 保存执行记录
   */
  async saveExecution(scriptId, execution) {
    const key = STORAGE_KEYS.LOGS_PREFIX + scriptId;
    const data = await chrome.storage.local.get(key);
    const logs = data[key] || [];
    
    // 更新或添加记录
    const index = logs.findIndex(l => l.id === execution.id);
    if (index >= 0) {
      logs[index] = execution;
    } else {
      logs.unshift(execution);
    }
    
    // 限制记录数
    const trimmed = logs.slice(0, MAX_EXECUTION_LOGS);
    await chrome.storage.local.set({ [key]: trimmed });
  }
  
  /**
   * 获取执行记录
   * @param {string} scriptId 
   * @param {number} limit - 返回数量
   * @returns {Promise<Array>}
   */
  async getExecutions(scriptId, limit = 20) {
    const key = STORAGE_KEYS.LOGS_PREFIX + scriptId;
    const data = await chrome.storage.local.get(key);
    const logs = data[key] || [];
    return logs.slice(0, limit);
  }
  
  /**
   * 清除执行记录
   * @param {string} scriptId 
   */
  async clearExecutions(scriptId) {
    const key = STORAGE_KEYS.LOGS_PREFIX + scriptId;
    await chrome.storage.local.remove(key);
  }
  
  // ============ 脚本验证 ============
  
  /**
   * 验证脚本
   * @param {string} code - 脚本代码
   * @returns {Object} 验证结果
   */
  validate(code) {
    const syntax = validateSyntax(code);
    const warnings = checkDangerousPatterns(code);
    const permissions = analyzePermissions(code);
    
    return {
      valid: syntax.valid,
      syntaxError: syntax.error,
      warnings,
      permissions,
      maxPermissionLevel: getMaxPermissionLevel(code),
      toolCalls: Array.from(extractToolCalls(code)),
    };
  }
  
  // ============ 事件监听 ============
  
  /**
   * 添加状态变更监听器
   * @param {Function} listener 
   */
  addListener(listener) {
    this.listeners.add(listener);
  }
  
  /**
   * 移除监听器
   * @param {Function} listener 
   */
  removeListener(listener) {
    this.listeners.delete(listener);
  }
  
  /**
   * 通知监听器
   */
  notifyListeners(event, data) {
    for (const listener of this.listeners) {
      try {
        listener(event, data);
      } catch (e) {
        console.error('[ScriptEngine] Listener error:', e);
      }
    }
  }
  
  // ============ 工具方法 ============
  
  /**
   * 生成唯一 ID
   */
  generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2, 9);
  }

  // ============ 内置脚本自动安装 ============

  /**
   * 自动安装内置脚本并置顶到 Popup
   * 在扩展启动或连接服务器后调用
   */
  async autoInstallBuiltinScripts() {
    try {
      const creds = await this._getCredentials();
      if (!creds) {
        console.log('[ScriptEngine] 未连接服务器，跳过内置脚本安装');
        return;
      }

      // 获取当前已安装的脚本列表
      const localScripts = await this.list();
      const installedLibraryIds = new Set(
        localScripts.filter(s => s.libraryId).map(s => s.libraryId)
      );

      // 获取脚本库中的内置脚本
      const marketplaceResult = await this.getMarketplaceScripts({ page: 1, pageSize: 100 });
      const marketplaceScripts = marketplaceResult.scripts || [];

      // 筛选内置脚本（id 以 'builtin-' 开头）
      const builtinScripts = marketplaceScripts.filter(s => s.id && s.id.startsWith('builtin-'));

      console.log(`[ScriptEngine] 发现 ${builtinScripts.length} 个内置脚本`);

      for (const script of builtinScripts) {
        // 检查是否已安装
        if (installedLibraryIds.has(script.id)) {
          console.log(`[ScriptEngine] 内置脚本已安装: ${script.name}`);
          continue;
        }

        try {
          // 安装脚本
          const localScript = await this.installFromLibrary(script.id);
          
          // 设置为置顶
          await this.update(localScript.id, { pinned: true });
          
          console.log(`[ScriptEngine] ✅ 已安装并置顶内置脚本: ${script.name}`);
        } catch (err) {
          console.error(`[ScriptEngine] 安装内置脚本失败: ${script.name}`, err);
        }
      }
    } catch (err) {
      console.error('[ScriptEngine] 自动安装内置脚本失败:', err);
    }
  }
}
