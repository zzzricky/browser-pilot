/**
 * Auth Manager - 设备凭证管理与鉴权（多租户版）
 *
 * 设计原则：
 * 1. 设备 ID 基于机器指纹生成（IP + 平台 + 屏幕 + 时区 + 语言 + 时间戳），
 *    首次安装时生成并持久化到 chrome.storage.local，后续复用
 * 2. 设备密钥（deviceSecret）作为长期 token，每次请求携带 X-Device-Secret
 * 3. 服务端存储密钥哈希，明文不在网络传输
 * 4. 日志中绝不打印 deviceSecret
 */

import { clientVersionHeaders, getClientVersion } from './client-meta.js';

export class AuthManager {
  constructor() {
    this.storageKey = 'bp_credentials';
    this.tokenKey = 'bp_token';
    this.deviceIdKey = 'bp_device_id';  // 持久化设备 ID，避免 IP 变化导致 ID 变化
    this.identitySyncKey = 'bp_identity_v1'; // chrome.storage.sync 内的身份桶（跨重装恢复）
  }

  // ============ 设备指纹与密钥生成 ============

  /**
   * 生成设备指纹（基于机器环境信息）
   * 
   * 指纹组成：操作系统 + 屏幕分辨率 + 时区 + 语言（只用稳定特征）
   * 使用 SHA-256 哈希后生成 UUID v4 格式
   * 
   * @returns {Promise<string>} UUID v4 格式的设备 ID
   */
  async generateDeviceFingerprint() {
    // 1. 收集机器环境信息（不再请求第三方 IP 服务，避免泄露来源 IP）
    let os = 'unknown';
    try {
      const platform = await chrome.runtime.getPlatformInfo();
      os = platform.os || 'unknown';
    } catch (e) {
      console.warn('[Auth] Failed to get platform info:', e.message);
    }

    const screen = typeof window !== 'undefined' && window.screen
      ? `${window.screen.width}x${window.screen.height}`
      : '0x0';
    
    let timezone = 'unknown';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown';
    } catch (e) {
      // ignore
    }

    const language = (typeof navigator !== 'undefined' && navigator.language) || 'unknown';

    // 3. 组合指纹字符串
    //    只用「稳定」的机器特征：不含 IP（换网络就变）与时间戳（重装就变），
    //    否则同一台机器重装扩展会生成新身份，进而在服务端留下孤儿账号。
    //    极端情况下两台配置完全相同的机器会撞同一 ID，此时 bind 返回 DEVICE_EXISTS，
    //    由 connection.js 的恢复逻辑重新生成随机身份兜底。
    const fingerprint = `${os}|${screen}|${timezone}|${language}`;
    console.log('[Auth] Device fingerprint (stable traits only):', fingerprint);

    // 4. SHA-256 哈希
    const encoder = new TextEncoder();
    const data = encoder.encode(fingerprint);
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

    // 5. 格式化为 UUID v4（使用哈希值构造，确保格式合法）
    const deviceId = [
      hashHex.slice(0, 8),
      hashHex.slice(8, 12),
      '4' + hashHex.slice(13, 16),  // version 4
      ((parseInt(hashHex.slice(16, 17), 16) & 0x3) | 0x8).toString(16) + hashHex.slice(17, 20),
      hashHex.slice(20, 32)
    ].join('-');

    return deviceId;
  }

  /**
   * 获取或创建设备 ID
   * 
   * 首次调用时生成指纹 ID 并持久化，后续直接返回保存的 ID。
   * 这样即使 IP 变化，设备 ID 也保持不变。
   * 
   * @returns {Promise<string>} 设备 ID（UUID v4 格式）
   */
  async getOrCreateDeviceId() {
    // 1. 检查是否已有保存的设备 ID
    const saved = await chrome.storage.local.get(this.deviceIdKey);
    if (saved[this.deviceIdKey]) {
      console.log('[Auth] Using persisted device ID');
      return saved[this.deviceIdKey];
    }

    // 2. 首次安装：生成指纹 ID
    console.log('[Auth] First installation, generating device fingerprint...');
    const deviceId = await this.generateDeviceFingerprint();

    // 3. 持久化保存
    await chrome.storage.local.set({ [this.deviceIdKey]: deviceId });
    console.log('[Auth] Device ID generated and persisted:', deviceId);

    return deviceId;
  }

  /**
   * 生成设备密钥（32 字节随机数 → 64 位小写 hex）
   */
  generateDeviceSecret() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * 生成可读的设备名，例如 "Chrome · mac"
   */
  async buildDeviceName() {
    try {
      const platform = await chrome.runtime.getPlatformInfo();
      const ua = navigator.userAgent || '';
      let browser = 'Chrome';
      if (/Edg\//.test(ua)) browser = 'Edge';
      else if (/Firefox\//.test(ua)) browser = 'Firefox';
      else if (/OPR\//.test(ua)) browser = 'Opera';
      return `${browser} · ${platform.os}`;
    } catch (err) {
      return 'BrowserPilot Extension';
    }
  }

  /**
   * 构造一套新凭证（**不落盘**，便于失败回滚）
   * 
   * 设备 ID 基于机器指纹生成（首次安装时），后续复用已保存的 ID
   */
  async buildFreshCredentials(serverUrl) {
    const deviceId = await this.getOrCreateDeviceId();
    const deviceSecret = this.generateDeviceSecret();
    const deviceName = await this.buildDeviceName();

    return {
      deviceId,
      deviceSecret,
      serverUrl,
      deviceName,
      registered: false
    };
  }

  /**
   * 本地生成并保存一套新的凭证（尚未绑定服务器）
   * 设备 ID 基于机器指纹，首次安装时生成，后续复用
   */
  async generateCredentials(serverUrl) {
    const credentials = await this.buildFreshCredentials(serverUrl);
    await this.saveCredentials(credentials);
    console.log('[Auth] Credentials generated locally (fingerprint-based):', credentials.deviceId);
    return credentials;
  }

  // ============ 凭证读写 ============

  /**
   * 保存完整凭证
   */
  async saveCredentials(credentials) {
    await chrome.storage.local.set({ [this.storageKey]: credentials });
    await this.mirrorIdentityToSync(credentials);
  }

  /**
   * 把身份三元组镜像到 chrome.storage.sync
   *
   * sync 跟随 Chrome 账号，卸载扩展不会清空，重装后可据此恢复同一身份。
   * 多台机器共用一个 Chrome 账号时按 machineKey 分桶，避免互相覆盖。
   */
  async mirrorIdentityToSync(credentials) {
    try {
      if (!chrome.storage.sync || !credentials?.deviceId || !credentials?.deviceSecret) return;
      const machineKey = await this.getMachineKey();
      const stored = await chrome.storage.sync.get(this.identitySyncKey);
      const buckets = stored[this.identitySyncKey] || {};

      buckets[machineKey] = {
        deviceId: credentials.deviceId,
        deviceSecret: credentials.deviceSecret,
        userId: credentials.user?.id || credentials.userId || null,
        serverUrl: credentials.serverUrl || null,
        // MCP 凭证也随身份同步，重装后可继续使用（服务端只存元数据，泄露面有限）
        mcpToken: credentials.mcpToken || null,
        lastUsedAt: Date.now()
      };

      // 只保留最近 5 台机器
      const entries = Object.entries(buckets).sort((a, b) => (b[1].lastUsedAt || 0) - (a[1].lastUsedAt || 0));
      await chrome.storage.sync.set({ [this.identitySyncKey]: Object.fromEntries(entries.slice(0, 5)) });
    } catch (e) {
      // sync 不可用（未登录 Chrome、配额超限等）时静默降级为仅本地
      console.warn('[Auth] 身份同步到 Chrome 账号失败（降级为仅本地）:', e.message);
    }
  }

  /** 本机标识：用于 sync 分桶，避免多机互相覆盖 */
  async getMachineKey() {
    try {
      const info = await chrome.runtime.getPlatformInfo();
      const raw = [info.os, info.arch, info.nacl_arch, Intl.DateTimeFormat().resolvedOptions().timeZone,
                   navigator.language, `${screen?.width || 0}x${screen?.height || 0}`].join('|');
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
      return Array.from(new Uint8Array(buf)).slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return 'default';
    }
  }

  /**
   * 局部更新凭证
   */
  async updateCredentials(patch) {
    const current = await this.getCredentials();
    if (!current) return null;
    const next = { ...current, ...patch };
    await this.saveCredentials(next);
    return next;
  }

  /**
   * 读取凭证；不完整时返回 null
   */
  async getCredentials() {
    const data = await chrome.storage.local.get(this.storageKey);
    const credentials = data[this.storageKey];

    if (
      credentials &&
      credentials.deviceId &&
      credentials.deviceSecret &&
      credentials.serverUrl
    ) {
      // 兼容旧版本存储结构（无 registered 字段时视为已注册）
      if (typeof credentials.registered === 'undefined') {
        credentials.registered = true;
      }
      return credentials;
    }

    return null;
  }

  /**
   * 只读取已保存的服务器地址（即使凭证不完整）
   * 用于「用户只修改了服务器地址、凭证待生成」的场景
   */
  async getSavedServerUrl() {
    const data = await chrome.storage.local.get(this.storageKey);
    const credentials = data[this.storageKey];
    return (credentials && credentials.serverUrl) || null;
  }

  /**
   * 清除凭证
   * @param {boolean} resetDeviceId - 是否同时重置设备 ID（默认 false）
   *   重置后下次连接会生成新的设备指纹 ID
   */
  async clearCredentials(resetDeviceId = false) {
    const keysToRemove = [this.storageKey, this.tokenKey];
    if (resetDeviceId) {
      keysToRemove.push(this.deviceIdKey);
      console.log('[Auth] Clearing credentials AND device ID');
    } else {
      console.log('[Auth] Clearing credentials (device ID preserved)');
    }
    await chrome.storage.local.remove(keysToRemove);
  }

  // ============ 服务端交互 ============

  /**
   * 绑定服务：把本地生成的凭证提交给服务器
   * 注意：本方法**不修改本地存储**，由调用方决定何时持久化（便于失败回滚）
   * @param {Object} credentials - 设备凭证
   * @param {string} credentials.deviceId - 设备 ID
   * @param {string} credentials.deviceSecret - 设备密钥
   * @param {string} credentials.serverUrl - 服务器地址
   * @param {string} credentials.deviceName - 设备名称
   * @param {string} [apiKey] - 可选，用户 API Key（用于关联用户）
   * @returns {Promise<{ok: boolean, error?: string, status?: number, alreadyBound?: boolean, user?: Object}>}
   */
  async bind(credentials, userToken = null) {
    const { deviceId, deviceSecret, serverUrl, deviceName } = credentials;

    try {
      const body = { deviceId, deviceSecret, name: deviceName };

      const headers = { 'Content-Type': 'application/json' };
      if (userToken) {
        headers['Authorization'] = `Bearer ${userToken}`;
      }

      const response = await fetch(`${serverUrl}/api/devices/bind`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      });

      let payload = null;
      try {
        payload = await response.json();
      } catch (e) {
        payload = null;
      }

      // 409：该设备已绑定（幂等视为成功）
      if (response.status === 409) {
        console.log('[Auth] Device already bound, treating as success');
        return { ok: true, alreadyBound: true };
      }

      if (!response.ok) {
        return {
          ok: false,
          error: (payload && payload.error) || `HTTP ${response.status}`,
          status: response.status
        };
      }

      console.log('[Auth] Device bound successfully:', deviceId);
      const result = { ok: true };
      if (payload && payload.data && payload.data.claimed) {
        result.claimed = true;
      }
      result.alreadyBound = Boolean(payload && payload.data && payload.data.alreadyBound);
      
      // 保存返回的用户信息
      if (payload && payload.data && payload.data.user) {
        result.user = payload.data.user;
        console.log('[Auth] User info received:', result.user.username || result.user.id);
      }
      
      return result;
    } catch (err) {
      // 网络层失败（服务器不可达、超时等）
      return { ok: false, error: err.message || 'NETWORK_ERROR', status: 0 };
    }
  }

  /**
   * 重新签发 MCP 凭证
   *
   * 用本地 deviceId + deviceSecret 证明设备归属，服务端据此推导账号；
   * 成功后写回 creds.mcpToken 并同步到 Chrome 账号身份桶。
   * 注意：服务端只返回一次明文，日志里绝不打印 token。
   */
  async rotateMcpToken() {
    const creds = await this.getCredentials();
    if (!creds) return { ok: false, error: 'NO_CREDENTIALS' };

    const { deviceId, deviceSecret, serverUrl, deviceName } = creds;

    try {
      const response = await fetch(`${serverUrl}/api/users/mcp-credentials`, {
        method: 'POST',
        headers: clientVersionHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          deviceId,
          deviceSecret,
          name: deviceName ? `${deviceName} · MCP` : 'MCP 凭证'
        })
      });

      let payload = null;
      try {
        payload = await response.json();
      } catch (e) {
        payload = null;
      }

      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          error: (payload && payload.error) || `HTTP ${response.status}`,
          message: (payload && payload.message) || ''
        };
      }

      const token = payload && payload.data && payload.data.token;
      if (!token) return { ok: false, error: 'MALFORMED_RESPONSE' };

      const credential = {
        jti: payload.data.jti || null,
        last4: payload.data.last4 || '',
        createdAt: payload.data.created_at || null,
        expiresAt: payload.data.expiresAt || null
      };

      await this.updateCredentials({ mcpToken: token, mcpCredential: credential });
      console.log('[Auth] MCP 凭证已重新签发:', credential.jti || credential.last4);

      return { ok: true, token, credential };
    } catch (err) {
      return { ok: false, error: 'NETWORK', message: err.message };
    }
  }

  /**
   * 删除服务端上的设备记录（尽力而为）
   */
  async removeRemote(credentials) {
    const { deviceId, deviceSecret, serverUrl } = credentials;
    if (!deviceId || !deviceSecret || !serverUrl) return { ok: false };

    try {
      const response = await fetch(`${serverUrl}/api/devices/${deviceId}`, {
        method: 'DELETE',
        headers: clientVersionHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ deviceSecret })
      });
      return { ok: response.ok, status: response.status };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  /**
   * 向后端请求 Token
   * @returns { token } | { error: 'NO_CREDENTIALS' | 'INVALID_SECRET' | 'NETWORK' | 'UNKNOWN' }
   */
  async authenticateDetailed() {
    const creds = await this.getCredentials();
    if (!creds) return { error: 'NO_CREDENTIALS' };

    const { deviceId, deviceSecret, serverUrl } = creds;

    try {
      const response = await fetch(`${serverUrl}/api/devices/auth`, {
        method: 'POST',
        headers: clientVersionHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ deviceId, deviceSecret })
      });

      if (response.status === 401) {
        return { error: 'INVALID_SECRET', status: 401 };
      }

      let payload = null;
      try {
        payload = await response.json();
      } catch (e) {
        payload = null;
      }

      if (!response.ok) {
        return { error: 'UNKNOWN', status: response.status, message: payload && payload.error };
      }

      if (payload && payload.success && payload.data && payload.data.token) {
        await chrome.storage.local.set({ [this.tokenKey]: payload.data.token });
        // 认证成功说明服务端已认可这对凭证
        if (!creds.registered) {
          await this.updateCredentials({ registered: true });
        }
        return { token: payload.data.token };
      }

      return { error: 'UNKNOWN', message: 'Malformed auth response' };
    } catch (err) {
      return { error: 'NETWORK', message: err.message };
    }
  }

  /**
   * 兼容旧调用：只返回 token 或 null
   */
  async authenticate() {
    const result = await this.authenticateDetailed();
    return result.token || null;
  }

  /**
   * 获取已缓存的 Token
   */
  async getToken() {
    const data = await chrome.storage.local.get(this.tokenKey);
    return data[this.tokenKey] || null;
  }

  /**
   * 收集设备环境信息
   * @returns {Promise<{os: string, screen: string, timezone: string, language: string}>}
   */
  async collectDeviceInfo() {
    // 说明：来源 IP 由服务端从请求中读取（req.ip / X-Forwarded-For），
    // 扩展不再请求第三方 IP 服务，避免额外泄露与外网依赖。

    // 1. 获取操作系统
    let os = 'unknown';
    try {
      const platform = await chrome.runtime.getPlatformInfo();
      os = platform.os || 'unknown';
    } catch (e) {
      console.warn('[Auth] Failed to get platform info:', e.message);
    }

    // 3. 获取屏幕分辨率（通过活动标签页获取）
    let screen = '0x0';

    // 首选：chrome.system.display（Service Worker 内可用，不依赖活动标签页）
    try {
      if (chrome.system && chrome.system.display && chrome.system.display.getInfo) {
        const displays = await chrome.system.display.getInfo();
        const primary = displays.find((d) => d.isPrimary) || displays[0];
        const bounds = primary && primary.bounds;
        if (bounds && bounds.width && bounds.height) {
          screen = `${Math.round(bounds.width)}x${Math.round(bounds.height)}`;
        }
      }
    } catch (e) {
      console.warn('[Auth] system.display failed, will fallback:', e.message);
    }

    // 回退：向活动标签页注入，读取 window.screen
    try {
      const tabs = screen === '0x0'
        ? await chrome.tabs.query({ active: true, currentWindow: true })
        : [];
      if (tabs.length > 0 && tabs[0].id) {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tabs[0].id },
          func: () => {
            return {
              width: window.screen.width,
              height: window.screen.height
            };
          }
        });
        if (results && results[0] && results[0].result) {
          screen = `${results[0].result.width}x${results[0].result.height}`;
        }
      }
    } catch (e) {
      console.warn('[Auth] Failed to get screen info:', e.message);
    }

    // 4. 获取时区
    let timezone = 'unknown';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown';
    } catch (e) {
      // ignore
    }

    // 5. 获取语言
    const language = (typeof navigator !== 'undefined' && navigator.language) || 'unknown';

    return {
      os: os,
      screen: screen,
      timezone: timezone,
      language: language
    };
  }

  /**
   * 发送设备信息到服务端
   * @param {Object} credentials - 设备凭证
   * @param {Object} deviceInfo - 设备环境信息
   */
  async sendDeviceInfo(credentials, deviceInfo) {
    const { deviceId, deviceSecret, serverUrl } = credentials;
    if (!deviceId || !deviceSecret || !serverUrl) return { ok: false };

    try {
      const response = await fetch(`${serverUrl}/api/devices/${deviceId}/info`, {
        method: 'POST',
        headers: clientVersionHeaders({
          'Content-Type': 'application/json',
          'X-Device-Secret': deviceSecret
        }),
        body: JSON.stringify({ ...deviceInfo, version: getClientVersion() })
      });

      return { ok: response.ok, status: response.status };
    } catch (err) {
      console.warn('[Auth] Failed to send device info:', err.message);
      return { ok: false, error: err.message };
    }
  }
}
