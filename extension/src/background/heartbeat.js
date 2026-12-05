/**
 * Heartbeat Manager - 心跳保活管理
 *
 * 实际心跳由 chrome.alarms（bp-keepalive）驱动，不依赖 setInterval。
 * MV3 Service Worker 空闲时会被终止，setInterval 会丢失，而 alarms 能唤醒 SW。
 * 本类仅提供 sendPing() 供 alarm handler 调用，start/stop 为兼容接口。
 */

export class HeartbeatManager {
  constructor(wsClient) {
    this.wsClient = wsClient;
  }

  /**
   * 启动心跳（兼容接口，实际由 chrome.alarms 驱动）
   */
  start() {
    // 心跳由 index.js 中的 bp-keepalive alarm 驱动，此处无需操作
    console.log('[Heartbeat] Started (alarm-driven)');
  }

  /**
   * 停止心跳（兼容接口）
   */
  stop() {
    // alarm 始终运行，但 sendPing 内部会检查连接状态
    console.log('[Heartbeat] Stopped');
  }

  /**
   * 发送心跳包
   */
  sendPing() {
    if (this.wsClient.isConnected()) {
      this.wsClient.sendPing();
    }
  }
}
