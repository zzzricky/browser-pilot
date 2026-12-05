/**
 * ConnectionManager - 连接生命周期与重试的唯一负责人
 *
 * 设计要点：
 * 1. 单一职责：重连策略只在这里实现，WSClient 不再自带重连
 * 2. 状态持久化：Service Worker 会被销毁，状态必须写入 storage 才能被 Popup 读取
 * 3. 退避重试：网络类失败无限重试（3s → 60s 封顶，±20% 抖动）
 * 4. 失败分类：区分"可重试"与"需用户介入"，避免产生垃圾设备或永久卡死
 */

import { AuthManager } from './auth.js';
import { getClientVersion } from './client-meta.js';
import { WSClient } from './ws-client.js';
import { HeartbeatManager } from './heartbeat.js';
import { config } from '../../config.js';

export const STATUS = {
  IDLE: 'idle',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  ERROR: 'error'
};

export const REASON = {
  SERVER_UNREACHABLE: 'server_unreachable',
  BIND_FAILED: 'bind_failed',
  AUTH_FAILED: 'auth_failed',
  WS_FAILED: 'ws_failed',
  INVALID_CONFIG: 'invalid_config',
  MANUAL_DISCONNECT: 'manual_disconnect',
  NOT_LOGGED_IN: 'not_logged_in',
  UNKNOWN: 'unknown'
};

/** 失败原因的默认中文文案 */
const REASON_TEXT = {
  [REASON.SERVER_UNREACHABLE]: '无法连接服务器',
  [REASON.BIND_FAILED]: '设备绑定失败',
  [REASON.AUTH_FAILED]: '设备凭证无效',
  [REASON.WS_FAILED]: 'WebSocket 连接失败',
  [REASON.INVALID_CONFIG]: '设备凭证配置异常',
  [REASON.MANUAL_DISCONNECT]: '已手动断开',
  [REASON.NOT_LOGGED_IN]: '未登录账号',
  [REASON.UNKNOWN]: '未知错误'
};

const STATE_KEY = 'bp_connection_state';
const MANUAL_DISCONNECT_KEY = 'bp_manual_disconnect';

/** 退避参数 */
const RETRY_BASE_MS = 3000;
const RETRY_MAX_MS = 60000;
const SERVER_PROBE_TIMEOUT_MS = 5000;
/** 同一原因的通知去重窗口 */
const NOTIFY_COOLDOWN_MS = 5 * 60 * 1000;

export class ConnectionManager {
  constructor({ wsClient, heartbeat, auth } = {}) {
    this.auth = auth || new AuthManager();
    this.wsClient = wsClient || new WSClient();
    this.heartbeat = heartbeat || new HeartbeatManager(this.wsClient);

    this.retryTimer = null;
    this.inFlight = false;
    this.attempt = 0;
    /** 一轮连接中已自动重建凭证的次数（防止无限重建产生垃圾设备） */
    this.regenCount = 0;
    this.lastNotify = { reason: null, at: 0 };
    /** 最近一次旧设备清理结果（诊断用） */
    this.lastCleanup = null;
    /** 并发 connect 请求的合并槽 */
    this.pendingConnect = null;
    /** 连接成功回调列表 */
    this.onConnectedCallbacks = [];

    this.bindWsEvents();
  }

  /**
   * 注册连接成功回调
   * @param {Function} callback - 连接成功后执行的回调
   */
  onConnected(callback) {
    if (typeof callback === 'function') {
      this.onConnectedCallbacks.push(callback);
    }
  }

  // ============ 状态读写 ============

  /**
   * 写入状态并持久化
   */
  async setState(patch) {
    const prev = await this.getState();
    const next = {
      status: STATUS.IDLE,
      reason: null,
      message: '',
      detail: '',
      serverUrl: config.serverUrl,
      deviceId: '',
      attempt: 0,
      nextRetryAt: 0,
      history: [],
      ...prev,
      ...patch,
      updatedAt: Date.now()
    };

    // 状态或原因发生变化时记录一条历史，便于事后排查
    const changed = next.status !== prev.status || next.reason !== prev.reason;
    const prevHistory = Array.isArray(prev.history) ? prev.history : [];

    if (changed) {
      const entry = {
        status: next.status,
        reason: next.reason,
        message: next.message,
        detail: next.detail,
        attempt: next.attempt,
        at: next.updatedAt
      };
      next.history = [...prevHistory, entry].slice(-20);
    } else {
      next.history = prevHistory;
    }

    this.state = next;
    await chrome.storage.local.set({ [STATE_KEY]: next });
    return next;
  }

  /**
   * 读取状态（优先内存，回落到 storage）
   */
  async getState() {
    if (this.state) return this.state;
    const data = await chrome.storage.local.get(STATE_KEY);
    return (
      data[STATE_KEY] || {
        status: STATUS.IDLE,
        reason: null,
        message: '尚未连接',
        detail: '',
        serverUrl: config.serverUrl,
        deviceId: '',
        attempt: 0,
        nextRetryAt: 0,
        history: [],
        updatedAt: 0
      }
    );
  }

  /**
   * 诊断快照：供 system.getStatus 指令 / 运维排查使用
   * 不返回密钥明文
   */
  async getDiagnostics() {
    const [state, creds] = await Promise.all([this.getState(), this.auth.getCredentials()]);
    return {
      connected: this.wsClient.isConnected(),
      inFlight: this.inFlight,
      hasPendingRetry: !!this.retryTimer,
      attempt: this.attempt,
      manualDisconnect: await this.isManualDisconnect(),
      lastCleanup: this.lastCleanup || null,
      state,
      credentials: creds
        ? {
            deviceId: creds.deviceId,
            deviceName: creds.deviceName || '',
            serverUrl: creds.serverUrl,
            registered: !!creds.registered,
            secretLength: (creds.deviceSecret || '').length,
            secretTail: (creds.deviceSecret || '').slice(-4)
          }
        : null
    };
  }

  // ============ WS 事件绑定 ============

  bindWsEvents() {
    this.wsClient.on('connected', async () => {
      console.log('[Connection] ✅ Connected');
      this.attempt = 0;
      this.regenCount = 0;
      this.heartbeat.start();

      const creds = await this.auth.getCredentials();
      await this.setState({
        status: STATUS.CONNECTED,
        reason: null,
        message: '已连接',
        detail: '',
        deviceId: creds ? creds.deviceId : '',
        serverUrl: creds ? creds.serverUrl : config.serverUrl,
        attempt: 0,
        nextRetryAt: 0
      });

      // 执行连接成功回调
      for (const callback of this.onConnectedCallbacks) {
        try {
          await callback();
        } catch (err) {
          console.error('[Connection] onConnected callback error:', err);
        }
      }
    });

    this.wsClient.on('disconnected', async (info) => {
      if (this.manualDisconnect) {
        console.log('[Connection] Disconnected by user, skip retry');
        return;
      }
      console.log('[Connection] ❌ Disconnected:', info);
      this.heartbeat.stop();

      const detail = info && info.code ? `close code ${info.code}${info.reason ? ' ' + info.reason : ''}` : '';
      await this.scheduleRetry(REASON.WS_FAILED, '连接已断开，正在重连', detail);
    });
  }

  /** 供外部（指令引擎）判断是否需要记录手动断开 */
  get manualDisconnect() {
    return this._manualDisconnect === true;
  }

  async isManualDisconnect() {
    if (this._manualDisconnect) return true;
    const data = await chrome.storage.local.get(MANUAL_DISCONNECT_KEY);
    this._manualDisconnect = data[MANUAL_DISCONNECT_KEY] === true;
    return this._manualDisconnect;
  }

  async setManualDisconnect(value) {
    this._manualDisconnect = value;
    await chrome.storage.local.set({ [MANUAL_DISCONNECT_KEY]: value });
  }

  // ============ 重试调度 ============

  /**
   * 计算退避时长：3s → 6s → 12s → 24s → 48s → 60s 封顶，±20% 抖动
   */
  delayForAttempt(attemptIndex) {
    const base = Math.min(RETRY_BASE_MS * Math.pow(2, attemptIndex), RETRY_MAX_MS);
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    return Math.max(1000, Math.round(base + jitter));
  }

  clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * 安排一次退避重试
   */
  async scheduleRetry(reason, message, detail) {
    this.attempt += 1;
    const delay = this.delayForAttempt(this.attempt - 1);
    const nextRetryAt = Date.now() + delay;

    await this.setState({
      status: STATUS.DISCONNECTED,
      reason,
      message: message || REASON_TEXT[reason] || '连接失败',
      detail: detail || '',
      attempt: this.attempt,
      nextRetryAt
    });

    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect().catch((err) => console.error('[Connection] Retry failed:', err));
    }, delay);

    console.log(`[Connection] Retry #${this.attempt} scheduled in ${delay}ms (${reason})`);
    await this.notifyOnce(reason, message, detail);
    return delay;
  }

  /**
   * 致命失败：停止自动重试，等待用户介入
   */
  async failFatal(reason, message, detail) {
    this.clearRetry();
    await this.setState({
      status: STATUS.ERROR,
      reason,
      message: message || REASON_TEXT[reason] || '连接失败',
      detail: detail || '',
      attempt: this.attempt,
      nextRetryAt: 0
    });
    console.warn(`[Connection] Fatal error: ${reason} - ${message} ${detail || ''}`);
    await this.notifyOnce(reason, message, detail);
  }

  /**
   * 同一原因 5 分钟内只通知一次，避免刷屏
   */
  async notifyOnce(reason, message, detail) {
    const now = Date.now();
    if (this.lastNotify.reason === reason && now - this.lastNotify.at < NOTIFY_COOLDOWN_MS) {
      return;
    }
    this.lastNotify = { reason, at: now };

    try {
      await chrome.notifications.create({
        type: 'basic',
        iconUrl: '/icons/icon128.png',
        title: 'BrowserPilot 连接失败',
        message: [message || REASON_TEXT[reason], detail].filter(Boolean).join('\n').slice(0, 200),
        priority: 1
      });
    } catch (err) {
      // 通知失败不影响主流程
    }
  }

  // ============ 服务器可达性探测 ============

  async checkServer(serverUrl) {
    try {
      const response = await fetch(`${serverUrl}/api/status`, {
        method: 'GET',
        signal: AbortSignal.timeout(SERVER_PROBE_TIMEOUT_MS)
      });
      // 探活只判断「服务端是否在运行」：
      // 401/403 说明服务端正常响应、只是需要鉴权，属于可达；
      // 只有网络错误或 5xx 才算不可达。
      return response.ok || response.status === 401 || response.status === 403;
    } catch (err) {
      return false;
    }
  }

  // ============ 连接主流程 ============

  /**
   * 发起连接（带重入保护）
   */
  async connect(options = {}) {
    if (this.inFlight) {
      // 合并并发请求而不是直接丢弃。
      // 典型场景：浏览器启动时 SW 顶层 connect() 与 onStartup 的 connect() 同时触发，
      // 顶层那次可能因为「手动断开」标记仍存在而放弃，若此处静默丢弃就会导致
      // 一直连不上（只能等 alarm 兜底）。
      this.pendingConnect = { ...(this.pendingConnect || {}), ...options };
      console.log('[Connection] Connect already in flight, queued a follow-up');
      return this.getState();
    }
    if (this.wsClient.isConnected()) {
      return this.getState();
    }

    this.inFlight = true;
    this.clearRetry();

    try {
      await this.attemptConnect(options);
    } catch (err) {
      console.error('[Connection] Unexpected error:', err);
      await this.scheduleRetry(REASON.UNKNOWN, '连接过程中发生异常', err.message);
    } finally {
      this.inFlight = false;
    }

    // 执行被合并的后续请求；若已安排退避重试，则交给退避处理，避免打断重试节奏
    if (this.pendingConnect && !this.retryTimer) {
      const next = this.pendingConnect;
      this.pendingConnect = null;
      console.log('[Connection] Running queued connect request');
      return this.connect(next);
    }
    this.pendingConnect = null;

    return this.getState();
  }

  /**
   * 单次连接尝试
   * @param {object} options.manual - 是否用户主动触发（会清除手动断开标记）
   * @param {boolean} options.allowRegen - 是否允许在凭证失效时自动重建
   */
  async attemptConnect({ manual = false, allowRegen = true } = {}) {
    if (manual) {
      await this.setManualDisconnect(false);
    } else if (await this.isManualDisconnect()) {
      await this.setState({
        status: STATUS.DISCONNECTED,
        reason: REASON.MANUAL_DISCONNECT,
        message: '已手动断开',
        detail: '',
        attempt: 0,
        nextRetryAt: 0
      });
      return;
    }

    // 1) 读取或生成凭证
    let creds = await this.auth.getCredentials();
    let serverUrl = creds
      ? creds.serverUrl
      : (await this.auth.getSavedServerUrl()) || config.serverUrl;

    await this.setState({
      status: STATUS.CONNECTING,
      reason: null,
      message: '正在连接…',
      detail: '',
      serverUrl,
      deviceId: creds ? creds.deviceId : ''
    });

    // 2) 服务器可达性
    if (!(await this.checkServer(serverUrl))) {
      await this.scheduleRetry(REASON.SERVER_UNREACHABLE, '无法连接服务器', serverUrl);
      return;
    }

    // 4) 无设备凭证则本地生成
    if (!creds) {
      console.log('[Connection] No credentials, generating locally...');
      creds = await this.auth.generateCredentials(serverUrl);
    }

    // 5) 绑定 / 认领设备
    //    - 未绑定：首次绑定
    //    - 已绑定但归属过别的账号（升级场景）：用 deviceSecret 认领到当前账号
    const needsBind = !creds.registered;

    if (needsBind) {
      const bindResult = await this.auth.bind(creds);
      if (!bindResult.ok) {
        // 仅当 deviceId 本身非法时才终止；密钥不匹配属于可自愈场景
        if (bindResult.error === 'INVALID_DEVICE_ID') {
          await this.failFatal(
            REASON.INVALID_CONFIG,
            '设备 ID 格式被服务器拒绝，请重新生成密钥',
            bindResult.error
          );
          return;
        }
        // 设备已存在 / 密钥对不上（典型场景：卸载重装且未从 Chrome 账号恢复成功）
        // 先试一次设备认证，能过说明只是本地 registered 标记丢了；
        // 仍失败则重建身份（新 deviceId 后缀 + 新密钥），只尝试一次，避免无限重试
        if (bindResult.error === 'DEVICE_EXISTS' || bindResult.error === 'INVALID_DEVICE_SECRET') {
          const probe = await this.auth.authenticateDetailed().catch(() => null);
          if (probe && probe.token) {
            await this.auth.saveCredentials({ ...creds, registered: true });
            creds = await this.auth.getCredentials();
          } else {
            console.warn('[Connection] 设备已存在但密钥不匹配，重建设备身份');
            const fresh = await this.auth.buildFreshCredentials(creds.serverUrl);
            // 服务端只接受标准 UUID v4，不能给指纹 ID 追加后缀
            const newId = crypto.randomUUID();
            const rebuilt = { ...fresh, deviceId: newId, registered: false };
            await this.auth.saveCredentials(rebuilt);
            const rebind = await this.auth.bind(rebuilt);
            if (!rebind.ok) {
              await this.failFatal(REASON.BIND_FAILED, '设备身份重建失败，请重新生成密钥');
              return;
            }
            const rebindToken =
              (rebind.user && rebind.user.mcpCredential && rebind.user.mcpCredential.token) ||
              (rebind.user && rebind.user.apiKey) ||
              null;
            await this.auth.saveCredentials({
              ...rebuilt,
              registered: true,
              ...(rebind.user ? { user: rebind.user } : {}),
              ...(rebindToken ? { mcpToken: rebindToken } : {})
            });
            creds = await this.auth.getCredentials();
          }
        } else {
          await this.scheduleRetry(REASON.BIND_FAILED, '设备绑定失败', bindResult.error);
          return;
        }
      }
      const updatedCreds = { ...creds, registered: true };
      if (bindResult.user) {
        updatedCreds.user = bindResult.user;
      }
      // 新版本：bind 返回一次性 mcpCredential.token（服务端不再存明文）
      // 兼容旧服务器：回退到 user.apiKey，作为升级过渡
      const bindMcpToken =
        (bindResult.user && bindResult.user.mcpCredential && bindResult.user.mcpCredential.token) ||
        (bindResult.user && bindResult.user.apiKey) ||
        null;
      if (bindMcpToken) {
        updatedCreds.mcpToken = bindMcpToken;
      }
      if (bindResult.claimed) {
        console.log('[Connection] Device claimed by current account');
      }
      await this.auth.saveCredentials(updatedCreds);
      creds = await this.auth.getCredentials();
    }

    // 5.5) 升级过渡：已绑定设备若还没有 MCP 凭证（旧版本安装），
    //      用 deviceSecret 静默重签一次。失败不阻断连接。
    if (creds && creds.registered && !creds.mcpToken) {
      const rotated = await this.auth.rotateMcpToken();
      if (rotated.ok) {
        creds = (await this.auth.getCredentials()) || creds;
      } else {
        console.warn('[Connection] 自动签发 MCP 凭证失败（不影响连接）:', rotated.error);
      }
    }

    // 6) 设备认证换 token
    const authResult = await this.auth.authenticateDetailed();

    if (!authResult.token) {
      const isInvalidSecret = authResult.error === 'INVALID_SECRET';

      if (isInvalidSecret && allowRegen && this.regenCount < 1) {
        this.regenCount += 1;
        console.log('[Connection] Credentials rejected, auto-regenerating once...');
        const regen = await this.regenerateInternal({ serverUrl });
        if (regen.ok) {
          return this.attemptConnect({ manual: true, allowRegen: false });
        }
        await this.failFatal(
          REASON.AUTH_FAILED,
          '设备凭证失效且重建失败，请点击「重新生成密钥」',
          regen.message
        );
        return;
      }

      if (isInvalidSecret) {
        await this.failFatal(
          REASON.AUTH_FAILED,
          '设备凭证无效，请点击「重新生成密钥」',
          'HTTP 401'
        );
        return;
      }

      console.warn(
        '[Connection] 认证失败详情:',
        JSON.stringify({ error: authResult.error, status: authResult.status, message: authResult.message })
      );
      await this.scheduleRetry(
        REASON.AUTH_FAILED,
        '认证失败',
        authResult.message || authResult.error
      );
      return;
    }

    // 6.5) 发送设备环境信息到服务端
    try {
      const deviceInfo = await this.auth.collectDeviceInfo();
      await this.auth.sendDeviceInfo(creds, deviceInfo);
      console.log('[Connection] Device info sent to server:', deviceInfo);
    } catch (err) {
      console.warn('[Connection] Failed to send device info (non-fatal):', err.message);
      // 不影响连接流程
    }

    // 7) 建立 WebSocket
    const wsUrl = `${serverUrl.replace(/^http/, 'ws')}/ws?deviceId=${creds.deviceId}&token=${authResult.token}&ver=${encodeURIComponent(getClientVersion())}`;

    try {
      await this.wsClient.connect(wsUrl);
    } catch (err) {
      await this.scheduleRetry(REASON.WS_FAILED, 'WebSocket 连接失败', err.message);
    }
  }

  // ============ 用户操作 ============

  /**
   * 登录态重试：账号未就绪时不走指数退避，固定 60 秒后重试一次
   * 避免服务端不可达时产生重试风暴与重复通知
   */
  async scheduleLoginRetry(message, detail) {
    const delay = 60 * 1000;

    this.clearRetry();
    await this.setState({
      status: STATUS.DISCONNECTED,
      reason: REASON.NOT_LOGGED_IN,
      message: message || '未登录账号',
      detail: detail || '请到「账号」页登录',
      attempt: 0,
      nextRetryAt: Date.now() + delay
    });

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect().catch((err) => console.error('[Connection] Login retry failed:', err));
    }, delay);

    await this.notifyOnce(REASON.NOT_LOGGED_IN, message, detail);
  }

  /**
   * 用户主动重连：清除手动断开标记 + 重置退避计数
   */
  async reconnect() {
    this.attempt = 0;
    this.regenCount = 0;
    this.lastNotify = { reason: null, at: 0 };
    /** 最近一次旧设备清理结果（诊断用） */
    this.lastCleanup = null;
    await this.setManualDisconnect(false);
    this.wsClient.disconnect();
    this.heartbeat.stop();
    return this.connect({ manual: true });
  }

  /**
   * 用户主动断开：之后不再自动重连
   */
  async disconnect() {
    this.clearRetry();
    await this.setManualDisconnect(true);
    this.wsClient.disconnect();
    this.heartbeat.stop();

    const creds = await this.auth.getCredentials();
    await this.setState({
      status: STATUS.DISCONNECTED,
      reason: REASON.MANUAL_DISCONNECT,
      message: '已手动断开',
      detail: '',
      deviceId: creds ? creds.deviceId : '',
      attempt: 0,
      nextRetryAt: 0
    });
  }

  /**
   * 重新生成密钥：本地生成 → 绑定 → 清理旧设备 → 重连
   * 服务器不可达或绑定失败时**不覆盖**原凭证（可回滚）
   */
  async regenerate() {
    if (this.inFlight) {
      return { ok: false, error: 'BUSY', message: '正在连接中，请稍后再试' };
    }

    this.inFlight = true;
    this.clearRetry();
    this.wsClient.disconnect();
    this.heartbeat.stop();

    try {
      const result = await this.regenerateInternal();
      if (!result.ok) {
        return result;
      }

      this.attempt = 0;
      this.regenCount = 0;
      this.lastNotify = { reason: null, at: 0 };
    /** 最近一次旧设备清理结果（诊断用） */
    this.lastCleanup = null;
      await this.setManualDisconnect(false);

      this.inFlight = false;
      await this.connect({ manual: true });

      return {
        ok: true,
        deviceId: result.deviceId,
        cleanup: result.cleanup || null
      };
    } catch (err) {
      return { ok: false, error: 'UNKNOWN', message: err.message };
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * 内部：生成新凭证并绑定（不重连）
   */
  async regenerateInternal({ serverUrl: overrideUrl } = {}) {
    const oldCreds = await this.auth.getCredentials();
    const serverUrl =
      overrideUrl ||
      (oldCreds ? oldCreds.serverUrl : null) ||
      (await this.auth.getSavedServerUrl()) ||
      config.serverUrl;

    if (!(await this.checkServer(serverUrl))) {
      return {
        ok: false,
        error: 'SERVER_UNREACHABLE',
        message: `无法连接服务器 ${serverUrl}，未生成新密钥`
      };
    }

    const fresh = await this.auth.buildFreshCredentials(serverUrl);
    const bindResult = await this.auth.bind(fresh);

    if (!bindResult.ok) {
      return {
        ok: false,
        error: bindResult.error || 'BIND_FAILED',
        message: '设备绑定失败，未生成新密钥（原凭证保留）'
      };
    }

    await this.auth.saveCredentials({ ...fresh, registered: true });
    console.log('[Connection] New credentials bound:', fresh.deviceId);

    // 清理旧设备（失败不影响新连接，但记录结果便于排查）
    let cleanup = null;
    if (oldCreds && oldCreds.deviceId && oldCreds.deviceId !== fresh.deviceId) {
      try {
        cleanup = await this.auth.removeRemote(oldCreds);
      } catch (err) {
        cleanup = { ok: false, error: err.message };
      }
      this.lastCleanup = {
        deviceId: oldCreds.deviceId,
        ...cleanup,
        at: Date.now()
      };
      console.log(
        `[Connection] Old device cleanup (${oldCreds.deviceId}):`,
        JSON.stringify(cleanup)
      );
    }

    return {
      ok: true,
      deviceId: fresh.deviceId,
      previousDeviceId: oldCreds ? oldCreds.deviceId : null,
      cleanup
    };
  }

  /**
   * alarm 兜底：SW 被销毁后定时器丢失，靠 alarm 唤醒补一次连接
   */
  async maybeReconnect() {
    if (this.inFlight || this.retryTimer || this.wsClient.isConnected()) return;
    if (await this.isManualDisconnect()) return;

    const state = await this.getState();
    if (state.status === STATUS.ERROR) return; // 需用户介入，不自动重试

    console.log('[Connection] Alarm fallback reconnect');
    await this.connect();
  }
}
