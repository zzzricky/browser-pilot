/**
 * Content Script - 脚本执行悬浮面板
 *
 * 为什么存在：popup 只有 320px 宽，脚本执行日志和返回值根本展不开。
 * 这里在当前网页里用 Shadow DOM 挂一个悬浮面板，实时显示执行过程。
 *
 * 设计要点：
 * 1. Shadow DOM 隔离 —— 站点（如小红书）的全局 CSS 不会污染面板
 * 2. host 设 pointer-events:none，只有面板本体接收事件，不挡页面操作
 * 3. 所有动态文本走 textContent，脚本返回值不会被当作 HTML 解析
 * 4. 日志/结果都有上限，避免刷屏把页面卡死
 */

(function () {
  'use strict';

  // 防止重复注入（动态补注入与 manifest 声明注入可能同时发生）
  if (window.__browserPilotOverlayInjected) return;
  window.__browserPilotOverlayInjected = true;

  const HOST_ID = 'browser-pilot-overlay-host';
  const MAX_LOGS = 300;
  const MAX_RESULT_CHARS = 20000;
  const VIEWPORT_MARGIN = 8;

  // ============ 样式 ============

  const CSS = `
    :host { all: initial; }

    .bp-panel {
      position: fixed;
      top: 16px;
      right: 16px;
      width: 420px;
      max-width: calc(100vw - 24px);
      max-height: 70vh;
      display: flex;
      flex-direction: column;
      pointer-events: auto;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
      font-size: 12px;
      line-height: 1.5;
      color: rgba(0, 0, 0, 0.85);
      background: rgba(255, 255, 255, 0.92);
      -webkit-backdrop-filter: blur(20px) saturate(180%);
      backdrop-filter: blur(20px) saturate(180%);
      border: 1px solid rgba(60, 60, 67, 0.12);
      border-radius: 14px;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.16);
      overflow: hidden;
      transition: opacity 0.18s cubic-bezier(0.25, 0.1, 0.25, 1),
                  transform 0.18s cubic-bezier(0.25, 0.1, 0.25, 1);
    }

    .bp-panel[hidden] { display: none; }

    /* ========== 头部 ========== */

    .bp-header {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 9px 10px;
      cursor: grab;
      user-select: none;
      flex-shrink: 0;
      border-bottom: 1px solid rgba(60, 60, 67, 0.1);
    }

    .bp-header:active { cursor: grabbing; }

    .bp-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: #007AFF;
    }

    .bp-dot.running { background: #007AFF; animation: bp-pulse 1.2s ease-in-out infinite; }
    .bp-dot.success { background: #34C759; }
    .bp-dot.failed  { background: #FF3B30; }

    @keyframes bp-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.35; }
    }

    .bp-title {
      font-weight: 600;
      font-size: 12px;
      max-width: 170px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .bp-badge {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(120, 120, 128, 0.14);
      color: rgba(60, 60, 67, 0.7);
      flex-shrink: 0;
    }

    .bp-duration {
      font-size: 10px;
      color: rgba(60, 60, 67, 0.5);
      margin-left: auto;
      flex-shrink: 0;
      font-variant-numeric: tabular-nums;
    }

    .bp-btn {
      all: unset;
      width: 20px;
      height: 20px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 6px;
      cursor: pointer;
      color: rgba(60, 60, 67, 0.55);
      font-size: 13px;
      line-height: 1;
      flex-shrink: 0;
      transition: background 0.12s, color 0.12s;
    }

    .bp-btn:hover { background: rgba(120, 120, 128, 0.16); color: rgba(0, 0, 0, 0.85); }

    /* ========== 主体 ========== */

    .bp-body {
      display: flex;
      flex-direction: column;
      min-height: 0;
      overflow: hidden;
    }

    .bp-logs {
      overflow-y: auto;
      max-height: 240px;
      padding: 6px 2px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      line-height: 1.65;
    }

    .bp-log {
      display: flex;
      gap: 6px;
      padding: 1px 10px;
      word-break: break-word;
      white-space: pre-wrap;
    }

    .bp-log-time {
      color: rgba(60, 60, 67, 0.35);
      flex-shrink: 0;
      font-variant-numeric: tabular-nums;
    }

    .bp-log-msg { flex: 1; min-width: 0; }

    .bp-log.info  .bp-log-msg { color: rgba(0, 0, 0, 0.78); }
    .bp-log.warn  .bp-log-msg { color: #B26A00; }
    .bp-log.error .bp-log-msg { color: #D70015; }
    .bp-log.debug .bp-log-msg { color: rgba(60, 60, 67, 0.6); }

    .bp-log-empty {
      padding: 8px 10px;
      color: rgba(60, 60, 67, 0.4);
      font-style: italic;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    /* ========== 结果 / 错误 ========== */

    .bp-section {
      border-top: 1px solid rgba(60, 60, 67, 0.1);
      flex-shrink: 0;
    }

    .bp-section-label {
      padding: 5px 10px 3px;
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.4px;
      color: rgba(60, 60, 67, 0.45);
    }

    .bp-result,
    .bp-error {
      margin: 0;
      padding: 0 10px 8px;
      max-height: 180px;
      overflow: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      line-height: 1.55;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .bp-result { color: rgba(0, 0, 0, 0.78); }
    .bp-error  { color: #D70015; }

    /* ========== 最小化状态 ========== */

    .bp-panel.minimized {
      width: auto;
      max-width: 220px;
      max-height: none;
      border-radius: 999px;
    }

    .bp-panel.minimized .bp-body,
    .bp-panel.minimized .bp-duration,
    .bp-panel.minimized .bp-badge { display: none; }

    .bp-panel.minimized .bp-header {
      border-bottom: none;
      padding: 7px 12px;
    }

    .bp-panel.minimized .bp-title { max-width: 120px; }

    /* ========== 深色模式 ========== */

    @media (prefers-color-scheme: dark) {
      .bp-panel {
        color: rgba(255, 255, 255, 0.92);
        background: rgba(30, 30, 30, 0.92);
        border-color: rgba(255, 255, 255, 0.12);
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
      }

      .bp-header { border-bottom-color: rgba(255, 255, 255, 0.1); }
      .bp-badge { background: rgba(120, 120, 128, 0.28); color: rgba(255, 255, 255, 0.6); }
      .bp-duration { color: rgba(255, 255, 255, 0.45); }
      .bp-btn { color: rgba(255, 255, 255, 0.55); }
      .bp-btn:hover { background: rgba(120, 120, 128, 0.3); color: #fff; }
      .bp-log.info .bp-log-msg { color: rgba(255, 255, 255, 0.85); }
      .bp-log.debug .bp-log-msg { color: rgba(255, 255, 255, 0.5); }
      .bp-log.warn .bp-log-msg { color: #FFD60A; }
      .bp-log.error .bp-log-msg { color: #FF453A; }
      .bp-log-time { color: rgba(255, 255, 255, 0.3); }
      .bp-log-empty { color: rgba(255, 255, 255, 0.4); }
      .bp-section { border-top-color: rgba(255, 255, 255, 0.1); }
      .bp-section-label { color: rgba(255, 255, 255, 0.45); }
      .bp-result { color: rgba(255, 255, 255, 0.85); }
      .bp-error { color: #FF453A; }
    }
  `;

  // ============ 面板状态 ============

  let host = null;
  let shadow = null;
  let els = null;
  let logCount = 0;
  let dragging = null;

  const TRIGGER_LABEL = {
    manual: '手动',
    scheduled: '定时',
    pageMatch: '页面匹配',
  };

  // ============ 构建 DOM ============

  function ensurePanel() {
    if (host && host.isConnected) return els;

    // 清理可能残留的旧节点
    const stale = document.getElementById(HOST_ID);
    if (stale) stale.remove();

    host = document.createElement('div');
    host.id = HOST_ID;
    // 容器本身不接收事件，只有面板本体接收，避免遮挡页面
    host.style.cssText =
      'position:fixed;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483647;';

    shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.appendChild(style);

    const panel = document.createElement('div');
    panel.className = 'bp-panel';
    panel.setAttribute('hidden', '');
    panel.innerHTML = `
      <div class="bp-header">
        <span class="bp-dot"></span>
        <span class="bp-title"></span>
        <span class="bp-badge"></span>
        <span class="bp-duration"></span>
        <button class="bp-btn bp-min" title="最小化 / 展开">−</button>
        <button class="bp-btn bp-close" title="关闭面板">✕</button>
      </div>
      <div class="bp-body">
        <div class="bp-logs"><div class="bp-log-empty">等待日志…</div></div>
        <div class="bp-section bp-result-section" hidden>
          <div class="bp-section-label">返回结果</div>
          <pre class="bp-result"></pre>
        </div>
        <div class="bp-section bp-error-section" hidden>
          <div class="bp-section-label">错误</div>
          <pre class="bp-error"></pre>
        </div>
      </div>
    `;
    shadow.appendChild(panel);

    els = {
      panel,
      header: panel.querySelector('.bp-header'),
      dot: panel.querySelector('.bp-dot'),
      title: panel.querySelector('.bp-title'),
      badge: panel.querySelector('.bp-badge'),
      duration: panel.querySelector('.bp-duration'),
      min: panel.querySelector('.bp-min'),
      close: panel.querySelector('.bp-close'),
      logs: panel.querySelector('.bp-logs'),
      logEmpty: panel.querySelector('.bp-log-empty'),
      resultSection: panel.querySelector('.bp-result-section'),
      result: panel.querySelector('.bp-result'),
      errorSection: panel.querySelector('.bp-error-section'),
      error: panel.querySelector('.bp-error'),
    };

    els.close.addEventListener('click', hide);
    els.min.addEventListener('click', () => {
      const minimized = els.panel.classList.toggle('minimized');
      els.min.textContent = minimized ? '+' : '−';
      els.min.title = minimized ? '展开' : '最小化';
    });

    // 最小化状态下点击整条胶囊也能展开
    els.header.addEventListener('click', (e) => {
      if (dragging && dragging.moved) return;
      if (e.target === els.min || e.target === els.close) return;
      if (els.panel.classList.contains('minimized')) {
        els.panel.classList.remove('minimized');
        els.min.textContent = '−';
        els.min.title = '最小化';
      }
    });

    attachDrag();

    // 保证挂载点存在（document_start 极端情况下 body 还没好）
    const mount = document.body || document.documentElement;
    mount.appendChild(host);

    return els;
  }

  // ============ 拖拽 ============

  function attachDrag() {
    els.header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (e.target === els.min || e.target === els.close) return;

      const rect = els.panel.getBoundingClientRect();
      dragging = {
        startX: e.clientX,
        startY: e.clientY,
        origLeft: rect.left,
        origTop: rect.top,
        moved: false,
      };

      // 从 right 定位切换成 left 定位，才能自由拖动
      els.panel.style.left = rect.left + 'px';
      els.panel.style.top = rect.top + 'px';
      els.panel.style.right = 'auto';

      els.header.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    els.header.addEventListener('pointermove', (e) => {
      if (!dragging) return;

      const dx = e.clientX - dragging.startX;
      const dy = e.clientY - dragging.startY;

      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragging.moved = true;

      const rect = els.panel.getBoundingClientRect();
      const maxLeft = window.innerWidth - rect.width - VIEWPORT_MARGIN;
      const maxTop = window.innerHeight - rect.height - VIEWPORT_MARGIN;

      const left = Math.min(Math.max(VIEWPORT_MARGIN, dragging.origLeft + dx), Math.max(VIEWPORT_MARGIN, maxLeft));
      const top = Math.min(Math.max(VIEWPORT_MARGIN, dragging.origTop + dy), Math.max(VIEWPORT_MARGIN, maxTop));

      els.panel.style.left = left + 'px';
      els.panel.style.top = top + 'px';
    });

    const endDrag = (e) => {
      if (!dragging) return;
      try {
        els.header.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* 指针已释放，忽略 */
      }
      // 延迟清空，让 click 处理器能读到 moved
      const wasMoved = dragging.moved;
      setTimeout(() => {
        if (dragging && dragging.moved === wasMoved) dragging = null;
      }, 0);
      if (wasMoved) {
        // 拖动结束后抑制一次意外 click
        const suppress = (ev) => ev.stopPropagation();
        els.header.addEventListener('click', suppress, { capture: true, once: true });
      }
    };

    els.header.addEventListener('pointerup', endDrag);
    els.header.addEventListener('pointercancel', endDrag);
  }

  // ============ 渲染 ============

  function show() {
    const e = ensurePanel();
    if (!e.title.textContent) e.title.textContent = 'BrowserPilot';
    e.panel.removeAttribute('hidden');
  }

  function hide() {
    if (els && els.panel) {
      els.panel.setAttribute('hidden', '');
    }
  }

  function setStatus(status) {
    const e = ensurePanel();
    e.dot.className = 'bp-dot ' + status;
  }

  function formatTime(ts) {
    const d = ts ? new Date(ts) : new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function onRunStarted(data) {
    const e = ensurePanel();

    logCount = 0;
    e.logs.innerHTML = '';
    e.logEmpty = document.createElement('div');
    e.logEmpty.className = 'bp-log-empty';
    e.logEmpty.textContent = '等待日志…';
    e.logs.appendChild(e.logEmpty);

    e.resultSection.setAttribute('hidden', '');
    e.errorSection.setAttribute('hidden', '');
    e.result.textContent = '';
    e.error.textContent = '';

    e.duration.textContent = '';
    e.title.textContent = data.scriptName || '脚本';
    e.badge.textContent = TRIGGER_LABEL[data.trigger] || data.trigger || '手动';
    e.badge.removeAttribute('hidden');

    // 新执行开始时还原最小化状态并复位位置
    if (e.panel.classList.contains('minimized')) {
      e.panel.classList.remove('minimized');
      e.min.textContent = '−';
      e.min.title = '最小化';
    }

    setStatus('running');
    show();
  }

  function appendLog(entry) {
    const e = ensurePanel();
    if (!entry) return;

    if (e.logEmpty && e.logEmpty.parentNode) {
      e.logEmpty.remove();
    }

    const nearBottom =
      e.logs.scrollTop + e.logs.clientHeight >= e.logs.scrollHeight - 24;

    const row = document.createElement('div');
    row.className = 'bp-log ' + (entry.level || 'info');

    const time = document.createElement('span');
    time.className = 'bp-log-time';
    time.textContent = formatTime(entry.timestamp);

    const msg = document.createElement('span');
    msg.className = 'bp-log-msg';
    msg.textContent = entry.message === undefined ? String(entry) : String(entry.message);

    row.appendChild(time);
    row.appendChild(msg);
    e.logs.appendChild(row);

    // 超出上限时丢最旧的，避免 DOM 无限增长
    logCount++;
    while (logCount > MAX_LOGS && e.logs.firstChild) {
      e.logs.removeChild(e.logs.firstChild);
      logCount--;
    }

    if (nearBottom) {
      e.logs.scrollTop = e.logs.scrollHeight;
    }
  }

  function stringifyResult(result) {
    if (result === undefined) return '(无返回值)';
    if (result === null) return 'null';

    let text;
    if (typeof result === 'string') {
      text = result;
    } else {
      try {
        text = JSON.stringify(result, null, 2);
      } catch (_) {
        text = String(result);
      }
    }

    if (text && text.length > MAX_RESULT_CHARS) {
      text = text.slice(0, MAX_RESULT_CHARS) + `\n…（已截断，共 ${text.length} 字符）`;
    }
    return text;
  }

  function onRunFinished(data) {
    const e = ensurePanel();
    const status = data.status === 'success' ? 'success' : 'failed';

    setStatus(status);
    if (typeof data.duration === 'number') {
      e.duration.textContent = data.duration + 'ms';
    }

    if (status === 'success') {
      e.result.textContent = stringifyResult(data.result);
      e.resultSection.removeAttribute('hidden');
      e.errorSection.setAttribute('hidden', '');
    } else {
      e.error.textContent = data.error || '未知错误';
      e.errorSection.removeAttribute('hidden');
      e.resultSection.setAttribute('hidden', '');
    }

    // 失败时自动展开，避免用户漏看
    if (status === 'failed' && e.panel.classList.contains('minimized')) {
      e.panel.classList.remove('minimized');
      e.min.textContent = '−';
    }

    show();
  }

  // ============ 消息监听 ============

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg.action) {
      case 'overlay.ping':
        sendResponse({ pong: true });
        break;

      case 'overlay.show':
        show();
        sendResponse({ success: true });
        break;

      case 'overlay.hide':
        hide();
        sendResponse({ success: true });
        break;

      case 'overlay.runStarted':
        try {
          onRunStarted(msg.data || {});
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
        break;

      case 'overlay.log':
        try {
          appendLog(msg.data);
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
        break;

      case 'overlay.runFinished':
        try {
          onRunFinished(msg.data || {});
          sendResponse({ success: true });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
        break;

      // 批量转发 chrome.runtime 消息，供自检用。
      //
      // 为什么需要它：设置页/popup 是 chrome-extension:// 页面，扩展无法把
      // content script 注入自身页面，所以 UI 按钮走的那条消息链路
      // （chrome.runtime.sendMessage → SW onMessage switch）没法从外部驱动。
      // content script 活在 isolated world，天然有 chrome.runtime，可以代发。
      //
      // 刻意做成「声明式」而不是接受代码字符串：isolated world 受扩展 CSP
      // 约束（script-src 'self'，无 unsafe-eval），eval/new Function 会被拦。
      //
      // calls 里可用 "$N" 引用第 N 次调用的结果，例如 "scriptId": "$0.data.id"
      case 'overlay.uiCall': {
        const calls = Array.isArray(msg.calls) ? msg.calls : [];
        const responses = [];

        const resolveRef = (value) => {
          if (typeof value !== 'string' || !value.startsWith('$')) return value;
          const m = value.match(/^\$(\d+)((?:\.[\w$]+)*)$/);
          if (!m) return value;
          let cur = responses[Number(m[1])];
          for (const key of m[2].split('.').filter(Boolean)) {
            if (cur === null || cur === undefined) return undefined;
            cur = cur[key];
          }
          return cur;
        };

        (async () => {
          for (const raw of calls) {
            // 先解引用参数，再发消息
            const message = {};
            for (const [k, v] of Object.entries(raw || {})) {
              message[k] = resolveRef(v);
            }
            try {
              responses.push(await chrome.runtime.sendMessage(message));
            } catch (err) {
              responses.push({ success: false, error: 'sendMessage threw: ' + err.message });
            }
          }
          sendResponse({ success: true, responses });
        })();
        return true;
      }
    }
    return true;
  });

  // 暴露给自动化测试断言用（不依赖 chrome.* API）
  window.__browserPilotOverlay = {
    show,
    hide,
    onRunStarted,
    appendLog,
    onRunFinished,
    isMounted: () => !!(host && host.isConnected),
  };
})();
