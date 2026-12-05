/**
 * 网络请求拦截和监控处理器
 * 提供网络请求拦截、日志记录、Mock 响应和网络条件模拟功能
 */

/**
 * 网络请求条目
 * @typedef {Object} NetworkEntry
 * @property {string} id - 请求唯一标识
 * @property {string} url - 请求 URL
 * @property {string} method - HTTP 方法
 * @property {Object} requestHeaders - 请求头
 * @property {string} requestBody - 请求体
 * @property {number} status - 响应状态码
 * @property {Object} responseHeaders - 响应头
 * @property {string} responseBody - 响应体
 * @property {number} startTime - 开始时间戳
 * @property {number} endTime - 结束时间戳
 * @property {number} duration - 持续时间（毫秒）
 * @property {number} size - 响应大小（字节）
 * @property {string} type - 资源类型（xhr, fetch, document, script, stylesheet, image, etc.）
 * @property {boolean} blocked - 是否被拦截
 * @property {boolean} mocked - 是否是 Mock 响应
 */

/**
 * Mock 规则
 * @typedef {Object} MockRule
 * @property {string} id - 规则唯一标识
 * @property {string|RegExp} pattern - URL 匹配模式
 * @property {string} method - HTTP 方法（可选，默认匹配所有）
 * @property {Object} response - Mock 响应配置
 * @property {number} response.status - 状态码
 * @property {Object} response.headers - 响应头
 * @property {string|Object} response.body - 响应体
 * @property {number} response.delay - 响应延迟（毫秒）
 * @property {boolean} enabled - 是否启用
 */

/**
 * 网络条件配置
 * @typedef {Object} NetworkConditions
 * @property {boolean} offline - 是否离线
 * @property {number} latency - 延迟（毫秒）
 * @property {number} downloadThroughput - 下载吞吐量（字节/秒）
 * @property {number} uploadThroughput - 上传吞吐量（字节/秒）
 */

class NetworkHandler {
  constructor() {
    /**
     * 网络请求日志
     * @type {Map<string, NetworkEntry>}
     */
    this.networkLog = new Map();
    
    /**
     * Mock 规则
     * @type {Map<string, MockRule>}
     */
    this.mockRules = new Map();
    
    /**
     * 网络条件
     * @type {NetworkConditions|null}
     */
    this.networkConditions = null;
    
    /**
     * 是否启用网络拦截
     * @type {boolean}
     */
    this.interceptionEnabled = false;
    
    /**
     * 请求计数器
     * @type {number}
     */
    this.requestCounter = 0;
    
    // 初始化
    this.init();
  }
  
  /**
   * 初始化网络拦截
   */
  init() {
    // 监听网络请求
    //
    // 注意：MV3 已取消 webRequest 的 'blocking' 能力（仅企业策略下可用），
    // 带 'blocking' 注册会直接抛错。这里只做观察（无 blocking），
    // 真正的抓包/改包能力走 CDP（debugger 权限）。
    if (typeof chrome !== 'undefined' && chrome.webRequest) {
      // 请求开始前
      chrome.webRequest.onBeforeRequest.addListener(
        (details) => this.handleBeforeRequest(details),
        { urls: ['<all_urls>'] },
        ['requestBody']
      );

      // 发送请求前
      chrome.webRequest.onBeforeSendHeaders.addListener(
        (details) => this.handleBeforeSendHeaders(details),
        { urls: ['<all_urls>'] },
        ['requestHeaders']
      );

      // 接收响应头
      chrome.webRequest.onHeadersReceived.addListener(
        (details) => this.handleHeadersReceived(details),
        { urls: ['<all_urls>'] },
        ['responseHeaders']
      );
      
      // 请求完成
      chrome.webRequest.onCompleted.addListener(
        (details) => this.handleCompleted(details),
        { urls: ['<all_urls>'] },
        ['responseHeaders']
      );
      
      // 请求错误
      chrome.webRequest.onErrorOccurred.addListener(
        (details) => this.handleErrorOccurred(details),
        { urls: ['<all_urls>'] }
      );
    }
  }
  
  /**
   * 处理请求开始前
   */
  handleBeforeRequest(details) {
    // 快速路径：没有 Mock 规则且没有网络条件时，仅记录基础信息后直接放行
    const needsInterception = this.mockRules.size > 0 || this.networkConditions;

    const entry = {
      id: details.requestId,
      url: details.url,
      method: details.method,
      type: details.type,
      startTime: Date.now(),
      timestamp: new Date().toISOString(),
      tabId: details.tabId,
      blocked: false,
      mocked: false
    };

    if (!needsInterception) {
      this.networkLog.set(details.requestId, entry);
      return { cancel: false };
    }

    // 检查是否匹配 Mock 规则
    const mockRule = this.findMockRule(details.url, details.method);
    if (mockRule) {
      entry.mocked = true;
      entry.mockRuleId = mockRule.id;
      this.networkLog.set(details.requestId, entry);
      return { cancel: false };
    }

    // 检查网络条件
    if (this.networkConditions && this.networkConditions.offline) {
      entry.blocked = true;
      this.networkLog.set(details.requestId, entry);
      return { cancel: true };
    }

    this.networkLog.set(details.requestId, entry);
    return { cancel: false };
  }
  
  /**
   * 处理发送请求头前
   */
  handleBeforeSendHeaders(details) {
    const entry = this.networkLog.get(details.requestId);
    if (entry) {
      entry.requestHeaders = this.headersArrayToObject(details.requestHeaders);
      
      // 如果有请求体，记录它
      if (details.requestBody && details.requestBody.formData) {
        entry.requestBody = JSON.stringify(details.requestBody.formData);
      }
    }
    
    return { requestHeaders: details.requestHeaders };
  }
  
  /**
   * 处理接收响应头
   */
  handleHeadersReceived(details) {
    const entry = this.networkLog.get(details.requestId);
    if (entry) {
      entry.status = details.statusCode;
      entry.responseHeaders = this.headersArrayToObject(details.responseHeaders);
    }
    
    return { responseHeaders: details.responseHeaders };
  }
  
  /**
   * 处理请求完成
   */
  handleCompleted(details) {
    const entry = this.networkLog.get(details.requestId);
    if (entry) {
      entry.endTime = Date.now();
      entry.duration = entry.endTime - entry.startTime;
      
      // 计算响应大小
      if (details.responseHeaders) {
        const contentLength = details.responseHeaders.find(
          h => h.name.toLowerCase() === 'content-length'
        );
        if (contentLength) {
          entry.size = parseInt(contentLength.value, 10);
        }
      }
      
      // 应用网络条件（延迟）
      if (this.networkConditions && this.networkConditions.latency > 0) {
        // 注意：这里只是记录，实际延迟需要在请求层面处理
        entry.simulatedLatency = this.networkConditions.latency;
      }
    }
  }
  
  /**
   * 处理请求错误
   */
  handleErrorOccurred(details) {
    const entry = this.networkLog.get(details.requestId);
    if (entry) {
      entry.endTime = Date.now();
      entry.duration = entry.endTime - entry.startTime;
      entry.error = details.error;
      entry.status = 0;
    }
  }
  
  /**
   * 查找匹配的 Mock 规则
   */
  findMockRule(url, method) {
    for (const rule of this.mockRules.values()) {
      if (!rule.enabled) continue;
      
      // 检查方法
      if (rule.method && rule.method !== method) continue;
      
      // 检查 URL 模式
      if (typeof rule.pattern === 'string') {
        if (url.includes(rule.pattern)) {
          return rule;
        }
      } else if (rule.pattern instanceof RegExp) {
        if (rule.pattern.test(url)) {
          return rule;
        }
      }
    }
    
    return null;
  }
  
  /**
   * 将请求头数组转换为对象
   */
  headersArrayToObject(headers) {
    if (!headers) return {};
    
    const obj = {};
    for (const header of headers) {
      obj[header.name] = header.value;
    }
    return obj;
  }
  
  /**
   * 添加 Mock 规则
   */
  addMockRule(rule) {
    // 必填校验：pattern 缺失时直接报错，避免生成 pattern=undefined 的废规则
    if (!rule || typeof rule !== 'object') {
      throw new Error('缺少规则参数');
    }
    if (!rule.pattern || typeof rule.pattern !== 'string') {
      throw new Error('pattern 必填：URL 匹配模式，例如 *://api.example.com/user/*');
    }
    if (rule.response !== undefined && (typeof rule.response !== 'object' || rule.response === null)) {
      throw new Error('response 必须是对象，例如 { status: 200, body: "{}" }');
    }

    const id = rule.id || `mock_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    
    const mockRule = {
      id,
      pattern: rule.pattern,
      method: rule.method,
      response: {
        status: rule.response.status || 200,
        headers: rule.response.headers || { 'Content-Type': 'application/json' },
        body: rule.response.body || '',
        delay: rule.response.delay || 0
      },
      enabled: rule.enabled !== false
    };
    
    this.mockRules.set(id, mockRule);
    
    return { success: true, id, rule: mockRule };
  }
  
  /**
   * 移除 Mock 规则
   */
  removeMockRule(id) {
    if (!id || typeof id !== 'string') {
      throw new Error('id 必填：请传 network.getMocks 返回的规则 id');
    }
    const removed = this.mockRules.delete(id);
    if (!removed) {
      throw new Error(`未找到 Mock 规则: ${id}`);
    }
    return { success: true, id };
  }
  
  /**
   * 更新 Mock 规则
   */
  updateMockRule(id, updates) {
    if (!id || typeof id !== 'string') {
      throw new Error('id 必填：请传 network.getMocks 返回的规则 id');
    }
    if (!updates || typeof updates !== 'object') {
      throw new Error('updates 必须是对象');
    }
    if (updates.pattern !== undefined && (!updates.pattern || typeof updates.pattern !== 'string')) {
      throw new Error('pattern 不能为空字符串');
    }
    const rule = this.mockRules.get(id);
    if (!rule) {
      return { success: false, error: 'Rule not found' };
    }
    
    if (updates.pattern !== undefined) rule.pattern = updates.pattern;
    if (updates.method !== undefined) rule.method = updates.method;
    if (updates.response !== undefined) {
      rule.response = { ...rule.response, ...updates.response };
    }
    if (updates.enabled !== undefined) rule.enabled = updates.enabled;
    
    this.mockRules.set(id, rule);
    
    return { success: true };
  }
  
  /**
   * 获取所有 Mock 规则
   */
  getMockRules() {
    return Array.from(this.mockRules.values());
  }
  
  /**
   * 清空所有 Mock 规则
   */
  clearMockRules() {
    this.mockRules.clear();
    return { success: true };
  }
  
  /**
   * 设置网络条件
   */
  setNetworkConditions(conditions) {
    this.networkConditions = {
      offline: conditions.offline || false,
      latency: conditions.latency || 0,
      downloadThroughput: conditions.downloadThroughput || -1,
      uploadThroughput: conditions.uploadThroughput || -1
    };
    
    return { success: true, conditions: this.networkConditions };
  }
  
  /**
   * 清除网络条件
   */
  clearNetworkConditions() {
    this.networkConditions = null;
    return { success: true };
  }
  
  /**
   * 获取当前网络条件
   */
  getNetworkConditions() {
    return this.networkConditions;
  }
  
  /**
   * 获取网络日志
   */
  getNetworkLog(options = {}) {
    const {
      limit = 100,
      offset = 0,
      urlPattern = null,
      method = null,
      status = null,
      type = null,
      tabId = null
    } = options;
    
    let entries = Array.from(this.networkLog.values());
    
    // 过滤
    if (urlPattern) {
      entries = entries.filter(e => e.url.includes(urlPattern));
    }
    if (method) {
      entries = entries.filter(e => e.method === method);
    }
    if (status) {
      entries = entries.filter(e => e.status === status);
    }
    if (type) {
      entries = entries.filter(e => e.type === type);
    }
    if (tabId !== null) {
      entries = entries.filter(e => e.tabId === tabId);
    }
    
    // 排序（按时间倒序）
    entries.sort((a, b) => b.startTime - a.startTime);
    
    // 分页
    const total = entries.length;
    entries = entries.slice(offset, offset + limit);
    
    return {
      entries,
      total,
      limit,
      offset
    };
  }
  
  /**
   * 清空网络日志
   */
  clearNetworkLog() {
    this.networkLog.clear();
    return { success: true };
  }
  
  /**
   * 获取网络统计
   */
  getNetworkStats() {
    const entries = Array.from(this.networkLog.values());
    
    const stats = {
      totalRequests: entries.length,
      totalSize: 0,
      averageDuration: 0,
      byStatus: {},
      byType: {},
      byMethod: {},
      errors: 0,
      mocked: 0,
      blocked: 0
    };
    
    let totalDuration = 0;
    
    for (const entry of entries) {
      // 统计大小
      if (entry.size) {
        stats.totalSize += entry.size;
      }
      
      // 统计持续时间
      if (entry.duration) {
        totalDuration += entry.duration;
      }
      
      // 统计状态码
      const status = entry.status || 0;
      stats.byStatus[status] = (stats.byStatus[status] || 0) + 1;
      
      // 统计类型
      const type = entry.type || 'unknown';
      stats.byType[type] = (stats.byType[type] || 0) + 1;
      
      // 统计方法
      stats.byMethod[entry.method] = (stats.byMethod[entry.method] || 0) + 1;
      
      // 统计错误
      if (entry.error || status >= 400) {
        stats.errors++;
      }
      
      // 统计 Mock
      if (entry.mocked) {
        stats.mocked++;
      }
      
      // 统计拦截
      if (entry.blocked) {
        stats.blocked++;
      }
    }
    
    // 计算平均持续时间
    if (entries.length > 0) {
      stats.averageDuration = totalDuration / entries.length;
    }
    
    return stats;
  }
  
  /**
   * 启用网络拦截
   */
  enableInterception() {
    this.interceptionEnabled = true;
    return { success: true };
  }
  
  /**
   * 禁用网络拦截
   */
  disableInterception() {
    this.interceptionEnabled = false;
    return { success: true };
  }
  
  /**
   * 获取拦截状态
   */
  getInterceptionStatus() {
    return {
      enabled: this.interceptionEnabled,
      mockRulesCount: this.mockRules.size,
      networkLogCount: this.networkLog.size,
      networkConditions: this.networkConditions
    };
  }
  
  /**
   * 导出网络日志为 HAR 格式
   */
  exportAsHAR() {
    const entries = Array.from(this.networkLog.values());
    
    const har = {
      log: {
        version: '1.2',
        creator: {
          name: 'BrowserPilot',
          version: '1.0.0'
        },
        entries: entries.map(entry => ({
          startedDateTime: new Date(entry.startTime).toISOString(),
          time: entry.duration || 0,
          request: {
            method: entry.method,
            url: entry.url,
            httpVersion: 'HTTP/1.1',
            headers: Object.entries(entry.requestHeaders || {}).map(([name, value]) => ({
              name,
              value
            })),
            queryString: [],
            bodySize: entry.requestBody ? entry.requestBody.length : 0,
            postData: entry.requestBody ? {
              mimeType: entry.requestHeaders['content-type'] || 'application/json',
              text: entry.requestBody
            } : undefined
          },
          response: {
            status: entry.status || 0,
            statusText: '',
            httpVersion: 'HTTP/1.1',
            headers: Object.entries(entry.responseHeaders || {}).map(([name, value]) => ({
              name,
              value
            })),
            content: {
              size: entry.size || 0,
              mimeType: entry.responseHeaders?.['content-type'] || 'application/octet-stream',
              text: entry.responseBody || ''
            },
            bodySize: entry.size || 0
          },
          cache: {},
          timings: {
            send: 0,
            wait: entry.duration || 0,
            receive: 0
          }
        }))
      }
    };
    
    return har;
  }
}

// 创建全局实例
const networkHandler = new NetworkHandler();

// 导出
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { NetworkHandler, networkHandler };
}

if (typeof window !== 'undefined') {
  window.NetworkHandler = NetworkHandler;
  window.networkHandler = networkHandler;
}

export { NetworkHandler, networkHandler };
export default networkHandler;
