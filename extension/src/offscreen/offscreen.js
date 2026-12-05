/**
 * Offscreen Sandbox Host
 *
 * 职责：在离屏文档里承载沙箱 iframe，并在 Service Worker 与沙箱页面之间中继消息。
 *
 * 为什么需要它：MV3 的 Service Worker 没有 DOM，无法直接创建 iframe；
 * 而脚本用户代码必须在允许 eval 的沙箱页里执行。chrome.offscreen 是官方推荐的
 * 折中方案。
 *
 * 消息协议：
 *   SW → 本页       { action: 'sandbox.run',   runId, code, data }
 *                   { action: 'sandbox.abort', runId }
 *   本页 → iframe   { type: 'run', runId, code, data }
 *   iframe → 本页   { type: 'tool',   runId, callId, tool, payload }
 *                   { type: 'log',    runId, entry }
 *                   { type: 'done',   runId, ok, result, error }
 *   本页 → SW       { action: 'sandbox.toolCall' | 'sandbox.log' | 'sandbox.result' }
 *   本页 → iframe   { type: 'toolResult', callId, ok, data, error }
 */

const frame = document.getElementById('bp-sandbox');
const SANDBOX_SRC = '/src/sandbox/sandbox.html';

let frameReady = false;
let readyResolvers = [];

function waitFrameReady() {
  if (frameReady) return Promise.resolve();
  return new Promise((resolve) => readyResolvers.push(resolve));
}

/** 重建 iframe：清掉上一轮脚本可能残留的全局状态和死循环 */
function resetFrame() {
  frameReady = false;
  readyResolvers = [];
  frame.src = 'about:blank';
  setTimeout(() => {
    frame.src = SANDBOX_SRC;
  }, 0);
}

function toFrame(msg) {
  try {
    frame.contentWindow.postMessage(msg, '*');
  } catch (err) {
    console.error('[SandboxHost] postMessage to sandbox failed:', err);
  }
}

window.addEventListener('message', async (ev) => {
  if (ev.source !== frame.contentWindow) return;

  const msg = ev.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ready') {
    frameReady = true;
    const resolvers = readyResolvers;
    readyResolvers = [];
    resolvers.forEach((resolve) => resolve());
    return;
  }

  if (msg.type === 'tool') {
    let resp;
    try {
      resp = await chrome.runtime.sendMessage({
        action: 'sandbox.toolCall',
        runId: msg.runId,
        tool: msg.tool,
        payload: msg.payload
      });
    } catch (err) {
      resp = { success: false, error: err.message };
    }
    toFrame({
      type: 'toolResult',
      callId: msg.callId,
      ok: !!(resp && resp.success),
      data: resp && resp.data,
      error: resp && resp.error
    });
    return;
  }

  if (msg.type === 'log') {
    chrome.runtime
      .sendMessage({ action: 'sandbox.log', runId: msg.runId, entry: msg.entry })
      .catch(() => {});
    return;
  }

  if (msg.type === 'done') {
    chrome.runtime
      .sendMessage({
        action: 'sandbox.result',
        runId: msg.runId,
        ok: msg.ok,
        result: msg.result,
        error: msg.error
      })
      .catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.action !== 'string') return;

  if (msg.action === 'sandbox.run') {
    (async () => {
      try {
        resetFrame();
        await waitFrameReady();
        toFrame({ type: 'run', runId: msg.runId, code: msg.code, data: msg.data, trigger: msg.trigger, tabId: msg.tabId, matchedUrl: msg.matchedUrl, triggerTime: msg.triggerTime });
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg.action === 'sandbox.abort') {
    resetFrame();
    sendResponse({ success: true });
    return true;
  }
});

console.log('[SandboxHost] offscreen ready');
