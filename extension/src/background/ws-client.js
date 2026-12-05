/**
 * WebSocket Client - 管理与后端的长连接
 *
 * 职责边界：只负责**单个连接**的建立、消息收发与事件上报。
 * 重连策略统一由 ConnectionManager 负责（避免两套重连逻辑互相竞争，
 * 也避免用已过期的 token 复用旧 URL 重连）。
 */

export class WSClient {
  constructor() {
    this.ws = null;
    this.url = null;
    this.listeners = new Map();
  }

  /**
   * 建立 WebSocket 连接
   * @returns {Promise<void>} 握手成功 resolve，失败 reject（不再自行重连）
   */
  connect(url) {
    return new Promise((resolve, reject) => {
      if (
        this.ws &&
        (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)
      ) {
        resolve();
        return;
      }

      this.url = url;
      console.log('[WSClient] Connecting to:', this.maskUrl(url));

      let settled = false;
      let socket;

      try {
        socket = new WebSocket(url);
      } catch (err) {
        reject(err);
        return;
      }

      this.ws = socket;

      socket.onopen = () => {
        console.log('[WSClient] ✅ Connection established');
        settled = true;
        this.emit('connected');
        resolve();
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          this.handleMessage(msg);
        } catch (err) {
          console.error('[WSClient] Failed to parse message:', err);
        }
      };

      socket.onclose = (event) => {
        console.log('[WSClient] Connection closed:', event.code, event.reason);
        if (this.ws === socket) {
          this.ws = null;
        }
        this.emit('disconnected', {
          code: event.code,
          reason: event.reason,
          wasClean: event.wasClean
        });
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket closed during handshake (code ${event.code})`));
        }
      };

      socket.onerror = () => {
        // WebSocket 的 error 事件不携带详情，真正的错误码在 close 事件中
        console.error('[WSClient] Connection error');
        this.emit('error');
        if (!settled) {
          settled = true;
          reject(new Error('WebSocket handshake failed'));
        }
      };
    });
  }

  /**
   * 隐藏 URL 中的 token，避免日志泄露
   */
  maskUrl(url) {
    try {
      return url.replace(/(token=)[^&]+/, '$1***');
    } catch (e) {
      return url;
    }
  }

  /**
   * 处理收到的消息
   */
  handleMessage(msg) {
    switch (msg.type) {
      case 'command':
        this.emit('command', msg);
        break;
      case 'event':
        this.emit('event', msg);
        break;
      case 'response':
        this.emit('response', msg);
        break;
      default:
        console.warn('[WSClient] Unknown message type:', msg.type);
    }
  }

  /**
   * 发送消息
   */
  send(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn('[WSClient] Cannot send: not connected');
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  /**
   * 发送响应
   */
  sendResponse(msgId, payload) {
    return this.send({
      msgId,
      type: 'response',
      payload,
      ts: Date.now(),
      from: 'client'
    });
  }

  /**
   * 发送事件
   */
  sendEvent(event, data) {
    return this.send({
      msgId: this.generateId(),
      type: 'event',
      payload: { event, data },
      ts: Date.now(),
      from: 'client'
    });
  }

  /**
   * 发送心跳
   */
  sendPing() {
    return this.send({
      msgId: this.generateId(),
      type: 'event',
      payload: { event: 'heartbeat', data: { ts: Date.now() } },
      ts: Date.now(),
      from: 'client'
    });
  }

  /**
   * 主动断开连接
   */
  disconnect() {
    const socket = this.ws;
    this.ws = null;
    this.url = null;

    if (socket) {
      try {
        socket.onclose = null;
        socket.onerror = null;
        socket.close(1000, 'Client disconnect');
      } catch (e) {
        // 忽略关闭异常
      }
    }
  }

  /**
   * 检查连接状态
   */
  isConnected() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * 事件监听
   */
  on(event, callback) {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    this.listeners.get(event).push(callback);
  }

  /**
   * 触发事件
   */
  emit(event, data) {
    const callbacks = this.listeners.get(event) || [];
    callbacks.forEach((cb) => {
      try {
        cb(data);
      } catch (err) {
        console.error(`[WSClient] Error in ${event} handler:`, err);
      }
    });
  }

  /**
   * 生成消息 ID
   */
  generateId() {
    return 'msg_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
  }
}
