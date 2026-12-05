/**
 * Script Watcher - 页面匹配触发器
 * 
 * 使用 chrome.webNavigation API 监听页面导航，
 * 当 URL 匹配脚本配置的 pattern 时自动执行脚本。
 * 
 * 支持的匹配模式：
 * - glob: * 匹配任意字符，? 匹配单个字符
 * - 精确匹配: 完整 URL 匹配
 * - 前缀匹配: 以某个字符串开头
 */

export class ScriptWatcher {
  constructor(scriptEngine) {
    this.scriptEngine = scriptEngine;
    this.watchers = new Map(); // scriptId -> { pattern, regex, scriptName }
    this.listening = false;
    // 缓存绑定的处理函数引用，确保 addListener 和 removeListener 使用同一个函数
    this._boundHandleNavigation = this.handleNavigation.bind(this);
  }

  /**
   * 初始化监听器
   * 从存储中加载所有页面匹配脚本
   */
  async init() {
    console.log('[ScriptWatcher] Initializing...');
    
    // 加载所有脚本
    const scripts = await this.scriptEngine.list();
    
    for (const script of scripts) {
      if (script.enabled && script.trigger?.type === 'pageMatch') {
        await this.watch(script);
      }
    }
    
    // 启动监听（如果还没有）
    if (!this.listening && this.watchers.size > 0) {
      this.startListening();
    }
    
    console.log(`[ScriptWatcher] Initialized with ${this.watchers.size} watchers`);
  }

  /**
   * 添加页面匹配监听
   * @param {Object} script - 脚本对象
   */
  async watch(script) {
    const { id, trigger } = script;
    
    if (!trigger || trigger.type !== 'pageMatch' || !trigger.config) {
      return;
    }

    const pattern = trigger.config;
    const regex = this.compilePattern(pattern);
    
    if (!regex) {
      console.warn(`[ScriptWatcher] Invalid pattern for ${script.name}: ${pattern}`);
      return;
    }

    this.watchers.set(id, {
      pattern,
      regex,
      scriptName: script.name,
      lastTriggered: null
    });

    // 确保监听器已启动
    if (!this.listening) {
      this.startListening();
    }

    console.log(`[ScriptWatcher] Watching: ${script.name} -> ${pattern}`);
  }

  /**
   * 移除页面匹配监听
   * @param {string} scriptId 
   */
  async unwatch(scriptId) {
    this.watchers.delete(scriptId);
    console.log(`[ScriptWatcher] Unwatched: ${scriptId}`);
    
    // 如果没有监听了，停止监听器
    if (this.watchers.size === 0 && this.listening) {
      this.stopListening();
    }
  }

  /**
   * 更新脚本的监听
   * @param {Object} script - 更新后的脚本对象
   */
  async update(script) {
    if (script.enabled && script.trigger?.type === 'pageMatch') {
      await this.watch(script);
    } else {
      await this.unwatch(script.id);
    }
  }

  /**
   * 编译 URL 匹配模式为正则表达式
   * @param {string} pattern - 匹配模式
   * @returns {RegExp|null}
   */
  compilePattern(pattern) {
    if (!pattern || typeof pattern !== 'string') {
      return null;
    }

    try {
      // 如果已经是正则表达式格式（以 / 开头和结尾）
      if (pattern.startsWith('/') && pattern.endsWith('/')) {
        return new RegExp(pattern.slice(1, -1));
      }

      // 转换为 glob 正则
      // * -> .* (匹配任意字符)
      // ? -> . (匹配单个字符)
      // 其他特殊字符需要转义
      let regexStr = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&') // 转义正则特殊字符（除了 * 和 ?）
        .replace(/\*/g, '.*') // * -> .*
        .replace(/\?/g, '.'); // ? -> .

      // 添加锚点（完整匹配）
      regexStr = '^' + regexStr + '$';

      return new RegExp(regexStr, 'i'); // 不区分大小写
    } catch (err) {
      console.error(`[ScriptWatcher] Failed to compile pattern: ${pattern}`, err);
      return null;
    }
  }

  /**
   * 启动页面导航监听
   */
  startListening() {
    if (this.listening) {
      return;
    }

    // 监听页面完成加载（使用缓存的函数引用，确保 removeListener 能正确移除）
    chrome.webNavigation.onCompleted.addListener(
      this._boundHandleNavigation,
      { url: [] } // 监听所有 URL
    );

    // 也监听 history API 变化（SPA 路由）
    chrome.webNavigation.onHistoryStateUpdated.addListener(
      this._boundHandleNavigation,
      { url: [] }
    );

    this.listening = true;
    console.log('[ScriptWatcher] Started listening for page navigation');
  }

  /**
   * 停止监听
   */
  stopListening() {
    if (!this.listening) {
      return;
    }

    // 移除监听器（使用与注册时相同的函数引用）
    chrome.webNavigation.onCompleted.removeListener(this._boundHandleNavigation);
    chrome.webNavigation.onHistoryStateUpdated.removeListener(this._boundHandleNavigation);

    this.listening = false;
    console.log('[ScriptWatcher] Stopped listening');
  }

  /**
   * 处理页面导航事件
   * @param {chrome.webNavigation.WebNavigationFramedCallbackDetails} details 
   */
  async handleNavigation(details) {
    // 只处理主框架
    if (details.frameId !== 0) {
      return;
    }

    const url = details.url;
    
    // 忽略扩展内部页面
    if (url.startsWith('chrome-extension://') || 
        url.startsWith('chrome://') ||
        url.startsWith('about:')) {
      return;
    }

    // 检查所有监听器
    for (const [scriptId, watcher] of this.watchers.entries()) {
      if (watcher.regex.test(url)) {
        console.log(`[ScriptWatcher] Match: ${watcher.scriptName} <- ${url}`);
        
        // 防止频繁触发（同一页面 5 秒内只触发一次）
        const now = Date.now();
        if (watcher.lastTriggered && (now - watcher.lastTriggered) < 5000) {
          console.log(`[ScriptWatcher] Throttled: ${watcher.scriptName}`);
          continue;
        }
        
        watcher.lastTriggered = now;

        try {
          const result = await this.scriptEngine.execute(scriptId, {
            trigger: 'pageMatch',
            matchedUrl: url,
            tabId: details.tabId,
            triggerTime: new Date().toISOString()
          });

          console.log(`[ScriptWatcher] Execution completed:`, result.status);
        } catch (err) {
          console.error(`[ScriptWatcher] Execution failed:`, err);
        }
      }
    }
  }

  /**
   * 获取所有监听信息
   */
  getWatchers() {
    return Array.from(this.watchers.entries()).map(([scriptId, watcher]) => ({
      scriptId,
      pattern: watcher.pattern,
      scriptName: watcher.scriptName,
      lastTriggered: watcher.lastTriggered
    }));
  }

  /**
   * 检查脚本是否在监听
   * @param {string} scriptId 
   */
  isWatching(scriptId) {
    return this.watchers.has(scriptId);
  }

  /**
   * 测试 URL 是否匹配某个模式
   * @param {string} url - 要测试的 URL
   * @param {string} pattern - 匹配模式
   * @returns {boolean}
   */
  testPattern(url, pattern) {
    const regex = this.compilePattern(pattern);
    return regex ? regex.test(url) : false;
  }
}
