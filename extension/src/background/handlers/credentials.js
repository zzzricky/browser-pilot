/**
 * Credentials Handler - 账号密码管理指令
 * 支持自动填充各种网站的登录表单
 * v3.0 - 支持多选择器、多步骤登录、额外字段、iframe
 */

import { config } from '../../../config.js';

import { CredentialStore } from '../credential-store.js';
import { clientVersionHeaders } from '../client-meta.js';

export class CredentialsHandler {
  constructor(wsClient, auth = null) {
    this.wsClient = wsClient;
    this.auth = auth;
    this.serverUrl = config.serverUrl;
  }

  /**
   * 带设备鉴权的请求（后端已启用设备隔离）
   * 401 时刷新 Token 重试一次
   */
  async authFetch(url, options = {}) {
    const call = async (token) => {
      const headers = { ...(options.headers || {}) };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      return fetch(url, { ...options, headers });
    };

    let token = null;
    if (this.auth) {
      try {
        token = await this.auth.getToken();
        if (!token) {
          const r = await this.auth.authenticateDetailed();
          token = r && r.token ? r.token : null;
        }
      } catch (err) {
        // 忽略，交由后端判 401
      }
    }

    let res = await call(token);

    if (res.status === 401 && this.auth) {
      try {
        const r = await this.auth.authenticateDetailed();
        if (r && r.token) res = await call(r.token);
      } catch (err) {
        // 保留原 401
      }
    }

    return res;
  }

  /**
   * 从服务器加载凭证列表
   */
  async loadCredentials(showPassword = false) {
    // 凭证只存在本机，不再请求服务器
    try {
      return await CredentialStore.list(showPassword);
    } catch (err) {
      console.error('[CredentialsHandler] Failed to load local credentials:', err);
      return { sites: [], count: 0 };
    }
  }

  /**
   * 根据 URL 匹配凭证
   */
  async matchByUrl(pageUrl) {
    try {
      return await CredentialStore.matchByUrl(pageUrl);
    } catch (err) {
      console.error('[CredentialsHandler] Failed to match local credentials:', err);
      return { matches: [], count: 0 };
    }
  }

  /**
   * 获取全局设置
   */
  async getSettings() {
    try {
      const result = await CredentialStore.getSettings();
      return result.settings || {};
    } catch (err) {
      console.error('[CredentialsHandler] Failed to get local settings:', err);
      return {};
    }
  }

  /**
   * 添加站点凭证
   */
  async add(payload) {
    const { name, url_pattern, username } = payload || {};
    if (!name || !url_pattern || !username) {
      throw new Error('name, url_pattern, username are required');
    }
    try {
      return await CredentialStore.add(payload);
    } catch (err) {
      console.error('[CredentialsHandler] Failed to add local credential:', err);
      throw err;
    }
  }

  /**
   * 列出所有站点凭证
   */
  async list(payload = {}) {
    const { showPassword = false } = payload;
    try {
      return await CredentialStore.list(showPassword);
    } catch (err) {
      console.error('[CredentialsHandler] Failed to list local credentials:', err);
      throw err;
    }
  }

  /**
   * 删除站点凭证
   */
  async remove(payload) {
    const { id, name } = payload;

    if (!id && !name) {
      throw new Error('id or name is required');
    }

    try {
      let targetId = id;
      if (!targetId && name) {
        const listData = await this.list();
        const site = (listData.sites || []).find(s => s.name === name);
        if (site) targetId = site.id;
      }

      if (!targetId) {
        return { success: false, error: '凭证不存在' };
      }

      return await CredentialStore.remove({ id: targetId });
    } catch (err) {
      console.error('[CredentialsHandler] Failed to remove local credential:', err);
      throw err;
    }
  }

  /**
   * 向 content script 发送消息并等待响应
   */
  async sendToContentScript(tabId, message) {
    return new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(tabId, message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(response);
        }
      });
    });
  }

  /**
   * 自动填充凭证（通过指令调用）
   * 委托给 content script 处理所有填充逻辑
   */
  async fill(payload) {
    const { tabId, name, url, autoSubmit = false } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const tabs = await chrome.tabs.query({});
    const currentTab = tabs.find(t => t.id === tabId);

    if (!currentTab) {
      throw new Error('Tab not found');
    }

    const currentUrl = currentTab.url;

    // 通过 URL 匹配获取凭证
    const matchData = await this.matchByUrl(currentUrl);
    const matches = matchData.matches || [];

    // 查找匹配的站点配置
    let siteConfig = null;
    if (name) {
      siteConfig = matches.find(site => site.name === name);
    } else if (matches.length > 0) {
      siteConfig = matches[0];
    }

    if (!siteConfig) {
      return {
        success: false,
        error: '未找到匹配的凭证配置',
        currentUrl
      };
    }

    // 委托给 content script 执行填充
    try {
      const result = await this.sendToContentScript(tabId, {
        action: 'fillCredentials',
        credential: siteConfig
      });

      return {
        success: true,
        site: {
          name: siteConfig.name,
          url_pattern: siteConfig.url_pattern,
          username: siteConfig.username
        },
        result
      };
    } catch (err) {
      return {
        success: false,
        error: err.message,
        site: {
          name: siteConfig.name,
          url_pattern: siteConfig.url_pattern,
          username: siteConfig.username
        }
      };
    }
  }

  /**
   * 测试填充（不提交）
   */
  async testFill(payload) {
    const { tabId, credential } = payload;

    if (!tabId || !credential) {
      throw new Error('tabId and credential are required');
    }

    try {
      const result = await this.sendToContentScript(tabId, {
        action: 'testFill',
        credential
      });
      return result || { success: false, error: 'No response from content script' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  /**
   * 检测登录表单
   */
  async detectLoginForm(payload) {
    const { tabId } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    try {
      const result = await this.sendToContentScript(tabId, {
        action: 'detectLoginForm'
      });
      return result || { success: false, error: 'No response from content script' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  /**
   * 导出凭证
   */
  async export(payload) {
    try {
      // 导出含明文密码，仅用于用户自行备份；文件只写到本机下载目录
      return await CredentialStore.exportAll();
    } catch (err) {
      console.error('[CredentialsHandler] Failed to export local credentials:', err);
      throw err;
    }
  }

  /**
   * 导入凭证
   */
  async import(payload) {
    const { data } = payload || {};
    try {
      const parsed = typeof data === 'string' ? JSON.parse(data) : data;
      return await CredentialStore.importAll(parsed);
    } catch (err) {
      console.error('[CredentialsHandler] Failed to import local credentials:', err);
      throw err;
    }
  }
}
