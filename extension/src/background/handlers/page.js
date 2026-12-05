/**
 * Page Handler - 页面操作指令
 * 包含 DOM 采集、JS 注入、截图、PDF、Console、Network
 */

import { downloadFile, generateFilename, textToDataUrl } from '../utils/export-helper.js';
import { pageToMarkdown } from '../utils/markdown.js';

// 预览内容暂存在 chrome.storage.session（默认配额 10MB），超出就不做预览
const PREVIEW_MAX_CHARS = 8 * 1024 * 1024;

// 预览内容存活时间：用户没点预览就过期，避免占着 session storage
const PREVIEW_TTL_MS = 5 * 60 * 1000;

// 单个请求体最多记录多少字符。大文件上传的 body 可能几 MB，
// 全塞进 HAR 会让导出文件不可用，这里截断并打标记。
const POST_DATA_MAX_CHARS = 256 * 1024;

// ExtraInfo 暂存表的容量上限，防止长会话无限增长
const PENDING_EXTRA_MAX = 500;

// 网络监控请求数组上限，防止长时间监听导致内存无限增长
const MAX_NETWORK_ENTRIES = 5000;

/**
 * 将 Blob 转为 base64（Service Worker 中无 FileReader，需手动分块编码）
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
async function blobToBase64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < buf.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export class PageHandler {
  constructor(wsClient) {
    this.wsClient = wsClient;
    this.debuggerTabs = new Map(); // tabId -> { logs, requests }

    // 标签页关闭、或调试器被外部夺走（用户打开 DevTools 等）时清掉本地状态。
    // 否则 networkMonitor 标记会一直挂着，下次再点「获取网络日志」就会
    // 直接报「Network monitor already started」，用户彻底卡死。
    try {
      chrome.tabs.onRemoved.addListener((tabId) => this.forgetTab(tabId));
      chrome.debugger.onDetach.addListener((source) => {
        if (source && typeof source.tabId === 'number') this.forgetTab(source.tabId);
      });
    } catch (err) {
      // 非扩展环境（Node 单元测试）没有这些 API，忽略
    }
  }

  /**
   * 丢弃某个标签页的调试器状态
   * @param {number} tabId
   */
  forgetTab(tabId) {
    const state = this.debuggerTabs.get(tabId);
    if (state && state.networkHandler) {
      try {
        chrome.debugger.onEvent.removeListener(state.networkHandler);
      } catch (err) {
        /* 已经移除了 */
      }
    }
    this.debuggerTabs.delete(tabId);
  }

  // ============ 预览支持 ============
  //
  // 截图/PDF 这类二进制产物，popup 想给用户看预览。直接把几 MB base64 塞进
  // runtime 消息不合适，data: URL 又被 Chrome 禁止做顶层导航，file:// 需要用户
  // 手动开「允许访问文件网址」。所以走扩展自己的 viewer 页：
  // 内容暂存 chrome.storage.session，URL 里只带一个 token。
  //
  // 用 session storage 而不是内存 Map，是为了不依赖 Service Worker 存活。

  /**
   * 暂存预览内容并返回可在扩展内打开的 URL
   *
   * @param {'image'|'pdf'|'text'} kind
   * @param {string} dataUrl 已经拼好的 data URL
   * @param {string} filename 展示用文件名
   * @param {{downloadPath?: string, downloadId?: number, sourceUrl?: string}} [extra]
   * @returns {Promise<{previewUrl?: string, previewToken?: string, previewError?: string}>}
   */
  async makePreview(kind, dataUrl, filename, extra = {}) {
    if (!dataUrl) {
      return { previewError: '没有可预览的内容' };
    }

    // chrome.storage.session 默认配额 10MB，留出余量，超了就不做预览
    if (dataUrl.length > PREVIEW_MAX_CHARS) {
      return { previewError: '内容过大，已跳过预览' };
    }

    try {
      await this.sweepExpiredPreviews();

      const token = crypto.randomUUID();
      await chrome.storage.session.set({
        [`preview:${token}`]: {
          kind,
          dataUrl,
          filename: filename || 'preview',
          downloadPath: extra.downloadPath || null,
          downloadId: extra.downloadId || null,
          sourceUrl: extra.sourceUrl || null,
          createdAt: Date.now(),
        },
      });

      return {
        previewToken: token,
        previewUrl: chrome.runtime.getURL(`src/viewer/viewer.html?token=${token}`),
      };
    } catch (err) {
      // 预览失败不能影响主流程（文件已经存好了）
      return { previewError: `预览准备失败: ${err.message}` };
    }
  }

  /**
   * 清理过期预览，避免用户从不点预览导致 session storage 涨满
   */
  async sweepExpiredPreviews() {
    try {
      const all = await chrome.storage.session.get(null);
      const now = Date.now();
      const stale = Object.keys(all).filter((key) => {
        if (!key.startsWith('preview:')) return false;
        const item = all[key];
        return !item || !item.createdAt || now - item.createdAt > PREVIEW_TTL_MS;
      });
      if (stale.length > 0) {
        await chrome.storage.session.remove(stale);
      }
    } catch (err) {
      // 清理失败无所谓，下次还会再试
    }
  }

  /**
   * 获取导出设置
   * @returns {Promise<Object>}
   */
  async getExportSettings() {
    try {
      const result = await chrome.storage.local.get('bp_export_settings');
      return result.bp_export_settings || {
        exportFolder: 'browserpilot/exports',
        screenshotFormat: 'png',
        logFormat: 'json',
      };
    } catch (err) {
      console.warn('[PageHandler] Failed to load export settings:', err);
      return {
        exportFolder: 'browserpilot/exports',
        screenshotFormat: 'png',
        logFormat: 'json',
      };
    }
  }

  /**
   * 注入 JS 到指定页面
   *
   * world 参数：
   * - 'MAIN'（默认）：页面主世界，能读写页面自己的 JS 变量，但与页面脚本共享
   *   全局，页面可以篡改内建对象
   * - 'ISOLATED'：扩展隔离世界，看不到页面变量，但拥有 chrome.* API、
   *   且不受页面 monkey-patch 影响，读 DOM 更可靠
   */
  async injectJS(payload) {
    const { tabId, code, file, world = 'MAIN' } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!code && !file) {
      throw new Error('code or file is required');
    }

    if (world !== 'MAIN' && world !== 'ISOLATED') {
      throw new Error(`world 只能是 MAIN 或 ISOLATED，收到: ${world}`);
    }

    // 如果有 code，使用 scripting API 执行
    if (code) {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          func: async (codeStr) => {
            // 兼容两种写法：
            // 1) 表达式/IIFE：`document.title`、`(function(){...})()`
            // 2) 语句体：`const i=..; return true`（可含顶层 await）
            const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
            let fn;
            try {
              fn = new AsyncFunction('return (' + codeStr + ')');
            } catch (e1) {
              try {
                fn = new AsyncFunction(codeStr);
              } catch (e2) {
                return { __bpInjectError: 'SyntaxError: ' + e2.message };
              }
            }
            try {
              return await fn();
            } catch (e3) {
              // executeScript 对 async func 的拒绝不稳定（可能解析为 result:null），
              // 这里在页面内捕获并用标记带回，由 handler 判定 success:false
              return { __bpInjectError: String((e3 && e3.message) || e3) };
            }
          },
          args: [code],
          world
        });

        const inner = results[0]?.result;
        if (inner && typeof inner === 'object' && inner.__bpInjectError) {
          // 求值/运行错误如实上报，不再包成正常 result（避免上层拿到 success:true 的假阳性）
          return {
            success: false,
            error: inner.__bpInjectError,
            tabId
          };
        }

        return {
          success: true,
          tabId,
          result: inner
        };
      } catch (err) {
        // 求值/运行错误如实上报，不再包成正常 result（避免上层拿到 success:true 的假阳性）
        return {
          success: false,
          error: err.message,
          tabId
        };
      }
    }

    // 如果有 file，使用 scripting API
    const injectProps = {
      target: { tabId },
      files: [file]
    };

    const results = await chrome.scripting.executeScript(injectProps);
    return {
      injected: true,
      tabId,
      results: results.map(r => ({
        frameId: r.frameId,
        result: r.result
      }))
    };
  }

  /**
   * 在页面中执行 JavaScript 表达式（使用 debugger API）
   */
  async evaluate(tabId, expression) {
    const attached = await this.attachDebugger(tabId);
    if (!attached) {
      throw new Error('Failed to attach debugger');
    }

    try {
      const result = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression: expression,
        returnByValue: true,
        awaitPromise: false
      });

      // 处理结果
      if (result.exceptionDetails) {
        return {
          success: false,
          error: result.exceptionDetails.text,
          tabId
        };
      }

      return {
        success: true,
        tabId,
        result: result.result.value
      };
    } finally {
      await this.detachDebugger(tabId);
    }
  }

  /**
   * 获取页面 DOM
   */
  async getDOM(payload) {
    const { tabId, selector = 'body', depth = -1 } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sel, maxDepth) => {
        const el = document.querySelector(sel);
        if (!el) return { error: `Element not found: ${sel}` };

        function serialize(node, currentDepth) {
          if (maxDepth >= 0 && currentDepth > maxDepth) {
            return node.nodeType === 1 ? `<${node.tagName.toLowerCase()} .../>` : '';
          }

          if (node.nodeType === 3) return node.textContent.trim();
          if (node.nodeType !== 1) return '';

          const tag = node.tagName.toLowerCase();
          const attrs = Array.from(node.attributes)
            .map(a => `${a.name}="${a.value}"`)
            .join(' ');

          if (['br', 'hr', 'img', 'input', 'link', 'meta'].includes(tag)) {
            return `<${tag}${attrs ? ' ' + attrs : ''}/>`;
          }

          const children = Array.from(node.childNodes)
            .map(c => serialize(c, currentDepth + 1))
            .filter(Boolean)
            .join('');

          return `<${tag}${attrs ? ' ' + attrs : ''}>${children}</${tag}>`;
        }

        return {
          html: serialize(el, 0),
          outerHTML: el.outerHTML.substring(0, 100000), // 限制大小
          title: document.title,
          url: location.href
        };
      },
      args: [selector, depth]
    });

    return {
      tabId,
      selector,
      data: results[0]?.result || { error: 'No result' }
    };
  }

  /**
   * 查找页面中真正承载滚动的主容器（内层滚动容器）。
   *
   * SPA（聊天界面、在线文档、后台系统）常把滚动放在内层 div 上，
   * body/document 高度恒等于视口高度。此时全页导出必须针对这个内层容器处理。
   *
   * 选中的元素会被打上 data-bp-scroller 标记，供后续滚动定位。
   *
   * @param {number} tabId
   * @param {Object} [opts]
   * @param {number} [opts.minHeight=40] 忽略高度过小的滚动容器
   * @returns {Promise<Object|null>} 容器几何信息，或 null（无内层滚动）
   */
  async findInnerScroller(tabId, opts = {}) {
    const minHeight = opts.minHeight || 40;
    const expression = `(function(){
      document.querySelectorAll('[data-bp-scroller]').forEach(function(e){ e.removeAttribute('data-bp-scroller'); });

      var MIN_H = ${minHeight};
      var best = null, bestDelta = -1;

      document.querySelectorAll('*').forEach(function(el){
        var cs = getComputedStyle(el);
        var oy = cs.overflowY;
        if (oy !== 'auto' && oy !== 'scroll') return;
        if (el.scrollHeight <= el.clientHeight + 20) return;
        if (el.clientHeight < MIN_H) return;
        var r = el.getBoundingClientRect();
        if (r.width < 50 || r.height < 50) return;
        var d = el.scrollHeight - el.clientHeight;
        if (d > bestDelta) { bestDelta = d; best = el; }
      });

      if (!best) return null;

      best.setAttribute('data-bp-scroller', '1');
      var rect = best.getBoundingClientRect();
      return {
        scrollHeight: best.scrollHeight,
        clientHeight: best.clientHeight,
        clientWidth: best.clientWidth,
        clientTop: best.clientTop,
        clientLeft: best.clientLeft,
        scrollTop: best.scrollTop,
        // 容器在视口中的位置（含边框）
        x: rect.x, y: rect.y,
        width: rect.width, height: rect.height,
        // 整个视口尺寸，用于保留固定侧栏 / 顶栏 / 底栏
        vpWidth: window.innerWidth,
        vpHeight: window.innerHeight,
        // 页面真实内容的底边（CSS px），用于裁掉容器下方多余空白
        visualBottom: (function(){
          var maxBottom = 0;
          var bodyChildren = document.body ? document.body.children : [];
          for (var i = 0; i < bodyChildren.length; i++) {
            var node = bodyChildren[i];
            var cs = getComputedStyle(node);
            if (cs.display === 'none' || cs.visibility === 'hidden') continue;
            if (cs.position === 'fixed') continue;
            var rr = node.getBoundingClientRect();
            if (rr.height <= 0 || rr.width <= 0) continue;
            maxBottom = Math.max(maxBottom, rr.bottom);
          }
          return maxBottom > 0 ? maxBottom : window.innerHeight;
        })(),
        dpr: window.devicePixelRatio || 1,
        cls: (best.className || '').toString().slice(0, 60)
      };
    })()`;

    const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false
    });
    if (res && res.exceptionDetails) {
      console.warn('[PageHandler] findInnerScroller exception:', res.exceptionDetails.text);
      return null;
    }
    return res && res.result ? res.result.value : null;
  }

  /**
   * 把内层滚动容器滚动到指定位置。
   * @param {number} tabId
   * @param {number} top
   * @returns {Promise<number|null>} 实际 scrollTop
   */
  async scrollInnerTo(tabId, top) {
    const expression = `(function(){
      var el = document.querySelector('[data-bp-scroller]');
      if (!el) return null;
      el.scrollTop = ${Math.max(0, Math.round(top))};
      return el.scrollTop;
    })()`;
    const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false
    });
    return res && res.result ? res.result.value : null;
  }

  /**
   * 清理内层滚动容器的标记与滚动位置。
   * @param {number} tabId
   * @param {number} [restoreScrollTop]
   */
  async cleanupInnerScroller(tabId, restoreScrollTop) {
    const restore = Number.isFinite(restoreScrollTop) ? Math.round(restoreScrollTop) : 0;
    const expression = `(function(){
      var el = document.querySelector('[data-bp-scroller]');
      if (!el) return null;
      el.scrollTop = ${restore};
      el.removeAttribute('data-bp-scroller');
      return el.scrollTop;
    })()`;
    try {
      await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: false
      });
    } catch (err) {
      console.warn('[PageHandler] cleanupInnerScroller failed:', err.message);
    }
  }

  /**
   * 标记并临时隐藏滚动容器内的粘性/固定元素。
   *
   * 这类元素（如聊天输入框、表格吸顶表头）在每一屏都固定在同一位置，
   * 若逐屏截图会每片重复出现一次，输出图上就变成一条条重复的 UI 条。
   *
   * 这里按「贴顶部 / 贴底部」分组标记，并注入样式默认全部隐藏；
   * 拼接时只在第一片显示贴顶部组、最后一片显示贴底部组，从而各出现一次。
   *
   * @param {number} tabId
   * @returns {Promise<Object|null>} { top, bottom }
   */
  async suppressStickyOverlays(tabId) {
    const expression = `(function(){
      var STYLE_ID = '__bp_sticky_style';
      var old = document.getElementById(STYLE_ID);
      if (old) old.remove();
      document.querySelectorAll('[data-bp-sticky-group]').forEach(function(e){
        e.removeAttribute('data-bp-sticky-group');
        e.removeAttribute('data-bp-sticky-show');
      });

      var sc = document.querySelector('[data-bp-scroller]');
      if (!sc) return { top: 0, bottom: 0 };

      var r0 = sc.getBoundingClientRect();
      var top = 0, bottom = 0;

      sc.querySelectorAll('*').forEach(function(el){
        var cs = getComputedStyle(el);
        if (cs.position !== 'sticky' && cs.position !== 'fixed') return;
        var r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 10) return;
        if (r.bottom <= r0.top || r.top >= r0.bottom) return;
        var distTop = Math.abs(r.top - r0.top);
        var distBottom = Math.abs(r.bottom - r0.bottom);
        if (distBottom <= distTop) { el.setAttribute('data-bp-sticky-group', 'bottom'); bottom++; }
        else { el.setAttribute('data-bp-sticky-group', 'top'); top++; }
      });

      if (top + bottom > 0) {
        var st = document.createElement('style');
        st.id = STYLE_ID;
        st.textContent = '[data-bp-sticky-group]:not([data-bp-sticky-show]){visibility:hidden !important;}';
        document.head.appendChild(st);
      }
      return { top: top, bottom: bottom };
    })()`;

    try {
      const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: false
      });
      return res && res.result ? res.result.value : null;
    } catch (err) {
      console.warn('[PageHandler] suppressStickyOverlays failed:', err.message);
      return null;
    }
  }

  /**
   * 显示指定分组的粘性元素（其余保持隐藏）。
   * @param {number} tabId
   * @param {string} group - 'top' | 'bottom'
   */
  async showStickyGroup(tabId, group) {
    const expression = `(function(){
      document.querySelectorAll('[data-bp-sticky-show]').forEach(function(e){
        e.removeAttribute('data-bp-sticky-show');
      });
      var n = 0;
      document.querySelectorAll('[data-bp-sticky-group="${group}"]').forEach(function(e){
        e.setAttribute('data-bp-sticky-show', '1');
        n++;
      });
      return n;
    })()`;
    try {
      const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: false
      });
      return res && res.result ? res.result.value : 0;
    } catch (err) {
      return 0;
    }
  }

  /**
   * 隐藏全部粘性元素。
   * @param {number} tabId
   */
  async hideAllSticky(tabId) {
    const expression = `(function(){
      var n = 0;
      document.querySelectorAll('[data-bp-sticky-show]').forEach(function(e){
        e.removeAttribute('data-bp-sticky-show');
        n++;
      });
      return n;
    })()`;
    try {
      await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: false
      });
    } catch (err) { /* ignore */ }
  }

  /**
   * 清理粘性元素的标记与注入样式。
   * @param {number} tabId
   */
  async cleanupStickyOverlays(tabId) {
    const expression = `(function(){
      var STYLE_ID = '__bp_sticky_style';
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
      var n = 0;
      document.querySelectorAll('[data-bp-sticky-group]').forEach(function(e){
        e.removeAttribute('data-bp-sticky-group');
        e.removeAttribute('data-bp-sticky-show');
        n++;
      });
      return n;
    })()`;
    try {
      await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: false
      });
    } catch (err) {
      console.warn('[PageHandler] cleanupStickyOverlays failed:', err.message);
    }
  }

  /**
   * 滚动分片 + 画布拼接，导出内层滚动容器的全部内容。
   *
   * 与「展开容器」方案不同，此方案完全不修改页面布局，
   * 因此导出的宽度与用户浏览器所见完全一致，不会出现样式错乱。
   *
   * @param {number} tabId
   * @param {Object} scroller - findInnerScroller 的返回值
   * @param {Object} [opts]
   * @param {string} [opts.format='png'] - png / jpeg
   * @param {number} [opts.maxHeight=16000] - 输出高度上限（CSS px），防止超大图片
   * @returns {Promise<Object>} { data(base64), width, height, tiles, capped }
   */
  async captureInnerScrollStitched(tabId, scroller, opts = {}) {
    const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
    const maxHeight = opts.maxHeight || 16000;

    if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
      throw new Error('OffscreenCanvas/createImageBitmap unavailable in this runtime');
    }

    const originalScrollTop = scroller.scrollTop;

    // 冻结动画/过渡，避免两次截图之间内容还在变化造成错位
    await this.freezePageForCapture(tabId);

    // 逐屏重复的粘性元素（输入框、吸顶表头）先整体隐藏
    let stickyGroups = null;
    try {
      stickyGroups = await this.suppressStickyOverlays(tabId);
    } catch (err) {
      stickyGroups = null;
    }
    const hasSticky = !!(stickyGroups && (stickyGroups.top > 0 || stickyGroups.bottom > 0));

    const captureBitmap = async () => {
      const shot = await this.sendDebuggerCommand(tabId, 'Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false
      });
      if (!shot || !shot.data) return null;
      const blob = await (await fetch(`data:image/png;base64,${shot.data}`)).blob();
      return await createImageBitmap(blob);
    };

    const vpWidthCss = scroller.vpWidth || scroller.width;
    const vpHeightCss = scroller.vpHeight || scroller.height;

    let canvas = null;
    let ctx = null;
    let canvasW = 0;
    let canvasH = 0;
    let tileCount = 1;
    let drawn = 0;
    let stepCss = 0;
    let visibleH = 0;
    let topBand = 0;
    let bottomBandActual = 0;
    let scaleY = 1;

    try {
      // ---- 第一步：探测第一片，用「实际截图像素」反推 CSS→像素 比例 ----
      // 不能直接用 devicePixelRatio：浏览器真实可视区与 innerHeight 常常不一致，
      // 取景比例只能由实际截图得出。这样「每片画多少行」与「滚动多少」才严格相等，
      // 否则片间会留下未填充的空行，看起来就是内容断裂。
      if (hasSticky) await this.showStickyGroup(tabId, 'top');
      await this.scrollInnerTo(tabId, 0);
      await new Promise(r => setTimeout(r, 220));

      const probe = await captureBitmap();
      if (!probe) throw new Error('Failed to capture probe screenshot');

      const bitmapW = probe.width;
      const bitmapH = probe.height;

      // CSS → 截图设备像素 的实际比例（分轴计算，避免非等比缩放）
      const scaleX = vpWidthCss > 0 ? bitmapW / vpWidthCss : (scroller.dpr || 1);
      scaleY = vpHeightCss > 0 ? bitmapH / vpHeightCss : (scroller.dpr || 1);

      canvasW = bitmapW;

      // 容器客户区在截图坐标系中的位置与尺寸
      const cX = (scroller.x + (scroller.clientLeft || 0)) * scaleX;
      const cY = (scroller.y + (scroller.clientTop || 0)) * scaleY;
      const cW = (scroller.clientWidth || scroller.width) * scaleX;
      const cH = (scroller.clientHeight || scroller.height) * scaleY;

      // 每片实际可用于容器的像素高度
      visibleH = Math.max(1, Math.min(cH, bitmapH - cY));
      stepCss = visibleH / scaleY;

      topBand = Math.max(0, Math.min(cY, bitmapH));

      // 底栏：只取「容器底边 → 页面真实内容底边」这一段，
      // 不要把容器下方整块可见空白都计入，否则输出尾部会出现大片空白。
      const containerBottomCss = scroller.y + (scroller.clientTop || 0) +
        (scroller.clientHeight || scroller.height);
      const visualBottomCss = Math.min(
        scroller.visualBottom && scroller.visualBottom > 0 ? scroller.visualBottom : vpHeightCss,
        vpHeightCss
      );
      const bottomBandCss = Math.max(0, visualBottomCss - containerBottomCss);
      const bottomStart = Math.min(bitmapH, cY + cH);
      bottomBandActual = Math.max(0, Math.min(Math.round(bottomBandCss * scaleY), bitmapH - bottomStart));

      const outHeight = Math.min(scroller.scrollHeight, maxHeight);
      const capped = scroller.scrollHeight > outHeight;
      const outH = Math.round(outHeight * scaleY);

      canvasH = topBand + outH + bottomBandActual;
      tileCount = Math.max(1, Math.ceil(outHeight / Math.max(1, stepCss)));

      // 画布先铺白：任何意外未覆盖区域显示白色，而不是黑色
      canvas = new OffscreenCanvas(canvasW, canvasH);
      ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Failed to get 2d context from OffscreenCanvas');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvasW, canvasH);

      // ---- 第二步：逐片拼接 ----
      for (let i = 0; i < tileCount; i++) {
        const wantTop = i * stepCss;
        const top = Math.min(wantTop, Math.max(0, outHeight - stepCss));

        let bitmap;
        if (i === 0) {
          bitmap = probe;
        } else {
          // 粘性元素：首片显示贴顶组，末片显示贴底组，中间全部隐藏
          if (hasSticky) {
            if (i === tileCount - 1) await this.showStickyGroup(tabId, 'bottom');
            else await this.hideAllSticky(tabId);
          }
          await this.scrollInnerTo(tabId, top);
          await new Promise(r => setTimeout(r, 220));
          bitmap = await captureBitmap();
          if (!bitmap) continue;
        }

        const by = Math.max(0, Math.round(cY));

        const destY = topBand + Math.round(top * scaleY);
        const available = (topBand + outH) - destY;
        if (available <= 0) {
          if (bitmap !== probe && bitmap.close) bitmap.close();
          continue;
        }

        // 多画 1 行做重叠：宁可重叠 1px，也绝不留缝
        const sh = Math.min(Math.round(visibleH) + 1, available, Math.max(0, bitmap.height - by));
        // 关键：按「整视口宽度」搬运，而不是只搬运容器区域。
        // 容器左右两侧的固定区域（左侧导航栏等）随每片一起绘制，
        // 才能在纵向形成连续的一整列；只画容器会把侧栏整块裁掉。
        const sw = Math.min(canvasW, bitmap.width);
        if (sh > 0 && sw > 0) {
          ctx.drawImage(bitmap, 0, by, sw, sh, 0, destY, sw, sh);
          drawn += sh;
        }

        // 顶栏（容器上方）只画一次
        if (i === 0 && topBand > 0) {
          const th = Math.min(Math.round(topBand), bitmap.height);
          if (th > 0) ctx.drawImage(bitmap, 0, 0, bitmap.width, th, 0, 0, bitmap.width, th);
        }

        // 底栏（容器下方）只画一次
        if (i === tileCount - 1 && bottomBandActual > 0) {
          const bhSrc = Math.min(Math.round(bottomBandActual), bitmap.height - by - sh);
          if (bhSrc > 0) {
            ctx.drawImage(
              bitmap,
              0, by + sh, bitmap.width, bhSrc,
              0, topBand + outH, bitmap.width, bhSrc
            );
          }
        }

        if (bitmap !== probe && bitmap.close) bitmap.close();
      }

      if (probe.close) probe.close();

      this._lastStitchDebug = {
        bitmap: [bitmapW, bitmapH],
        scale: [Math.round(scaleX * 1000) / 1000, Math.round(scaleY * 1000) / 1000],
        vpCss: [vpWidthCss, vpHeightCss],
        box: [Math.round(cX), Math.round(cY), Math.round(cW), Math.round(cH)],
        visibleH, stepCss: Math.round(stepCss * 100) / 100,
        tileCount, canvas: [canvasW, canvasH], capped
      };

      let outBlob;
      if (format === 'jpeg') {
        outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
      } else {
        outBlob = await canvas.convertToBlob({ type: 'image/png' });
      }
      const base64 = await blobToBase64(outBlob);

      return {
        data: base64,
        width: canvasW,
        height: canvasH,
        cssWidth: Math.round(canvasW / scaleX),
        cssHeight: Math.round(canvasH / scaleY),
        tiles: tileCount,
        stepCss: Math.round(stepCss * 100) / 100,
        visibleHeightCss: Math.round(visibleH / scaleY),
        capped,
        totalHeight: scroller.scrollHeight,
        contentOnly: false,
        drawnHeight: Math.round(drawn / scaleY)
      };
    } finally {
      // 无论成功失败，都恢复滚动位置、页面动画与粘性元素
      await this.cleanupStickyOverlays(tabId);
      await this.cleanupInnerScroller(tabId, originalScrollTop);
      await this.unfreezePageForCapture(tabId);
    }
  }

  /**
   * 读取当前视口信息（CSS 像素 + 设备像素比）。
   * @param {number} tabId
   */
  async getViewportInfo(tabId) {
    const expression = `(function(){
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1
      };
    })()`;
    const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: false
    });
    return (res && res.result && res.result.value) || null;
  }

  /**
   * 显式固定截图用的视口尺寸。
   *
   * 浏览器真实的「可视区」高度常常小于 window.innerHeight（窗口装饰、滚动条等），
   * 于是 Page.captureScreenshot 返回的图片高 ≠ innerHeight × dpr。
   * 若不先固定视口，就会出现「每片画的行数」与「滚动步进」不一致，
   * 拼接结果里出现未填充的空行（横向黑带）。
   *
   * 固定之后：截图尺寸恒等于 width×dpr 与 height×dpr，滚动步进可精确等于容器可视高度。
   *
   * @param {number} tabId
   * @param {number} width  CSS 像素
   * @param {number} height CSS 像素
   * @param {number} dpr
   */
  async setCaptureViewport(tabId, width, height, dpr) {
    await this.sendDebuggerCommand(tabId, 'Emulation.setDeviceMetricsOverride', {
      width: Math.round(width),
      height: Math.round(height),
      deviceScaleFactor: dpr || 1,
      mobile: false
    });
  }

  /**
   * 清除截图用的视口固定。
   * @param {number} tabId
   */
  async clearCaptureViewport(tabId) {
    try {
      await this.sendDebuggerCommand(tabId, 'Emulation.clearDeviceMetricsOverride');
    } catch (err) {
      console.warn('[PageHandler] clearCaptureViewport failed:', err.message);
    }
  }

  /**
   * 冻结页面动画与过渡，减少两次截图之间的内容变化。
   * @param {number} tabId
   */
  async freezePageForCapture(tabId) {
    const expression = `(function(){
      var STYLE_ID = '__bp_freeze_style';
      var old = document.getElementById(STYLE_ID);
      if (old) old.remove();
      var st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = '*,*::before,*::after{animation-play-state:paused !important;transition:none !important;scroll-behavior:auto !important;caret-color:transparent !important;}';
      document.head.appendChild(st);
      document.documentElement.style.setProperty('scroll-behavior','auto','important');
      // 等待已存在的图片加载完成（最多 2 秒）
      var pending = [];
      document.querySelectorAll('img').forEach(function(img){
        if (!img.complete) {
          pending.push(new Promise(function(res){
            img.addEventListener('load', res, { once: true });
            img.addEventListener('error', res, { once: true });
          }));
        }
      });
      var timeout = new Promise(function(res){ setTimeout(res, 2000); });
      return Promise.race([Promise.all(pending), timeout]).then(function(){ return true; });
    })()`;
    try {
      await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true
      });
    } catch (err) {
      console.warn('[PageHandler] freezePageForCapture failed:', err.message);
    }
  }

  /**
   * 解除页面冻结。
   * @param {number} tabId
   */
  async unfreezePageForCapture(tabId) {
    const expression = `(function(){
      var st = document.getElementById('__bp_freeze_style');
      if (st) st.remove();
      document.documentElement.style.removeProperty('scroll-behavior');
      return true;
    })()`;
    try {
      await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: false
      });
    } catch (err) { /* ignore */ }
  }

  /**
   * 展开内层滚动容器，让整页内容一次性渲染出来。
   *
   * 很多 SPA（聊天界面、在线文档、后台系统）的滚动发生在外层容器被 overflow:hidden
   * 裁切后、由内层 div 承载的滚动区域里。此时 document.scrollHeight 恒等于视口高度，
   * 于是全页截图 / 全页 PDF 只能拿到当前一屏内容。
   *
   * 本方法找出这些内层滚动容器，把它们的祖先链上的固定高度与 overflow 限制临时解除，
   * 并把容器高度设为完整内容高度，使 document 真正包含全部内容。
   *
   * @param {number} tabId
   * @param {Object} [opts]
   * @param {number} [opts.minHeight=40] - 忽略高度小于此值的滚动容器，避免误伤代码块等小组件
   * @param {boolean} [opts.all=false] - 是否展开全部滚动容器（默认只展开主容器，保持布局宽度）
   * @returns {Promise<Object|null>} { expanded, docHeightBefore, docHeightAfter }
   */
  async expandInnerScroll(tabId, opts = {}) {
    const minHeight = opts.minHeight || 40;
    const expandAll = opts.all === true;
    const expression = `(function(){
      var MIN_H = ${minHeight};
      var EXPAND_ALL = ${expandAll ? 'true' : 'false'};
      var MARK = 'data-bp-expand-orig';
      var STYLE_ID = '__browserpilot-expand';

      // 先清理上一次可能残留的状态
      var oldStyle = document.getElementById(STYLE_ID);
      if (oldStyle) oldStyle.remove();
      document.querySelectorAll('[' + MARK + ']').forEach(function(el){
        try {
          var orig = JSON.parse(el.getAttribute(MARK) || '{}');
          ['height','max-height','overflow','overflow-y','flex'].forEach(function(p){
            if (orig[p]) el.style.setProperty(p, orig[p]); else el.style.removeProperty(p);
          });
          el.removeAttribute(MARK);
        } catch (e) {}
      });

      var docHeightBefore = document.documentElement.scrollHeight;

      // 1. 找出被内容撑满的内层滚动容器
      var scrollables = [];
      document.querySelectorAll('*').forEach(function(el){
        var cs = getComputedStyle(el);
        var oy = cs.overflowY;
        if ((oy === 'auto' || oy === 'scroll') &&
            el.scrollHeight > el.clientHeight + 20 &&
            el.clientHeight >= MIN_H) {
          var r = el.getBoundingClientRect();
          if (r.width >= 50 && r.height >= 50) {
            scrollables.push(el);
          }
        }
      });

      if (!scrollables.length) {
        return { expanded: 0, docHeightBefore: docHeightBefore, docHeightAfter: docHeightBefore };
      }

      // 2. 默认只展开「主内容容器」（内容溢出量最大的那个）。
      //    同时展开所有容器会连带释放被裁切的侧栏/预览面板，改变 flex 分配，
      //    导致导出宽度与用户所见不一致。只展开主容器可以把宽度保持在视口宽度。
      var chosen = scrollables;
      if (!EXPAND_ALL) {
        var bestEl = null, bestDelta = -1;
        scrollables.forEach(function(el){
          var d = el.scrollHeight - el.clientHeight;
          if (d > bestDelta) { bestDelta = d; bestEl = el; }
        });
        chosen = bestEl ? [bestEl] : [];
      }

      // 3. 记录每个要展开容器的完整内容高度
      var targets = chosen.map(function(el){
        return { el: el, fullHeight: el.scrollHeight };
      });

      // 3. 收集从滚动容器到 body 之间的全部祖先节点（这些节点可能限制高度）
      var ancestors = new Set();
      targets.forEach(function(t){
        var n = t.el;
        while (n && n !== document.documentElement && n !== document.body) {
          ancestors.add(n);
          n = n.parentElement;
        }
      });

      // 4. 生成祖先选择器（只放宽「受限」的祖先：overflow 非 visible 或高度非 auto）
      //    注意：绝对不要覆盖 flex 属性，否则会破坏横向布局，导致宽度爆炸。
      var selectors = [];
      ancestors.forEach(function(n){
        var cs = getComputedStyle(n);
        var limited = false;
        if (cs.overflow !== 'visible' || cs.overflowY !== 'visible') limited = true;
        if (cs.height !== 'auto' && cs.height !== '0px') limited = true;
        if (!limited) return;
        if (n.id) {
          selectors.push('#' + CSS.escape(n.id));
        } else if (n.className && n.className.toString().trim()) {
          n.className.toString().trim().split(/\\s+/).forEach(function(c){
            selectors.push('.' + CSS.escape(c));
          });
        }
      });

      // 5. 注入解除限制的样式（仅高度与溢出，不动 flex / width）
      var style = document.createElement('style');
      style.id = STYLE_ID;
      var css = '';
      if (selectors.length) {
        css += selectors.join(',') +
          '{height:auto !important;max-height:none !important;min-height:0 !important;' +
          'overflow:visible !important;overflow-y:visible !important;}';
      }
      css += 'html,body{height:auto !important;max-height:none !important;overflow:visible !important;}';
      style.textContent = css;
      document.head.appendChild(style);

      // 6. 把每个滚动容器的高度固定为完整内容高度，让其内容全部铺开
      targets.forEach(function(t){
        var el = t.el;
        var orig = {
          'height': el.style.getPropertyValue('height'),
          'max-height': el.style.getPropertyValue('max-height'),
          'overflow': el.style.getPropertyValue('overflow'),
          'overflow-y': el.style.getPropertyValue('overflow-y'),
          'flex': el.style.getPropertyValue('flex')
        };
        el.setAttribute(MARK, JSON.stringify(orig));
        el.style.setProperty('height', t.fullHeight + 'px', 'important');
        el.style.setProperty('max-height', 'none', 'important');
        el.style.setProperty('overflow', 'visible', 'important');
        el.style.setProperty('overflow-y', 'visible', 'important');
      });

      return {
        expanded: targets.length,
        docHeightBefore: docHeightBefore,
        docHeightAfter: document.documentElement.scrollHeight,
        containers: targets.map(function(t){
          return { cls: (t.el.className || '').toString().slice(0, 60), fullHeight: t.fullHeight };
        })
      };
    })()`;

    try {
      const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: false
      });
      if (res && res.exceptionDetails) {
        console.warn('[PageHandler] expandInnerScroll exception:', res.exceptionDetails.text);
        return null;
      }
      return res && res.result ? res.result.value : null;
    } catch (err) {
      console.warn('[PageHandler] expandInnerScroll failed:', err.message);
      return null;
    }
  }

  /**
   * 恢复被 expandInnerScroll 修改的样式，避免影响页面后续正常浏览。
   * @param {number} tabId
   */
  async restoreInnerScroll(tabId) {
    const expression = `(function(){
      var MARK = 'data-bp-expand-orig';
      var STYLE_ID = '__browserpilot-expand';
      var restored = 0;

      var style = document.getElementById(STYLE_ID);
      if (style) { style.remove(); restored++; }

      document.querySelectorAll('[' + MARK + ']').forEach(function(el){
        try {
          var orig = JSON.parse(el.getAttribute(MARK) || '{}');
          ['height','max-height','overflow','overflow-y','flex'].forEach(function(p){
            if (orig[p]) el.style.setProperty(p, orig[p]); else el.style.removeProperty(p);
          });
          el.removeAttribute(MARK);
          restored++;
        } catch (e) {}
      });

      return { restored: restored, docHeight: document.documentElement.scrollHeight };
    })()`;

    try {
      const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: false
      });
      return res && res.result ? res.result.value : null;
    } catch (err) {
      console.warn('[PageHandler] restoreInnerScroll failed:', err.message);
      return null;
    }
  }

  /**
   * 获取页面真实可导出高度。
   *
   * 若 document 自身的高度仅等于视口高度（说明内容被内层滚动容器裁切），
   * 则展开内层滚动容器后重新测量；否则直接返回文档内容尺寸。
   *
   * @param {number} tabId
   * @param {boolean} expand - 是否允许展开内层滚动容器（默认 true）
   * @returns {Promise<Object>} { width, height, expanded, expandedInfo }
   */
  async measureFullPageSize(tabId, expand = true) {
    const metrics = await this.sendDebuggerCommand(tabId, 'Page.getLayoutMetrics');
    const contentSize = metrics.cssContentSize || metrics.contentSize;
    const viewport = metrics.cssVisualViewport || metrics.layoutViewport;
    const viewportHeight = viewport.clientHeight || viewport.height;

    let width = contentSize.width;
    let height = contentSize.height;
    let expanded = false;
    let expandedInfo = null;

    // 文档自身高度≈视口高度，说明内容被内层容器裁切
    const docLikelyClipped = expand && height <= viewportHeight + 2;

    if (docLikelyClipped) {
      expandedInfo = await this.expandInnerScroll(tabId);
      if (expandedInfo && expandedInfo.expanded > 0) {
        // 等待布局稳定，再迭代一次以覆盖懒加载/ResizeObserver 引发的高度变化
        await new Promise(r => setTimeout(r, 300));
        const metrics2 = await this.sendDebuggerCommand(tabId, 'Page.getLayoutMetrics');
        const contentSize2 = metrics2.cssContentSize || metrics2.contentSize;
        width = contentSize2.width;
        height = contentSize2.height;
        expanded = true;
      }
    }

    return { width, height, expanded, expandedInfo, viewportHeight };
  }

  /**
   * 页面截图（使用 CDP，不抢占焦点）
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   * @param {boolean} payload.fullPage - 是否截取整个页面（默认 false，只截可见区域）
   * @param {string} payload.format - 图片格式：png 或 jpeg（默认 png）
   * @param {boolean} payload.save - 是否直接保存到本地（默认 false）
   * @param {string} payload.filename - 自定义文件名（可选）
   * @param {string} payload.subfolder - 保存子文件夹（默认使用用户配置的 exportFolder）
   */
  async screenshot(payload) {
    const settings = await this.getExportSettings();
    const { 
      tabId, 
      fullPage = false, 
      format = settings.screenshotFormat || 'png',
      save = false,
      preview = false,
      filename = null,
      expandScroll = true,
      expandAll = false,
      maxCaptureHeight = 16000,
      subfolder = (settings.exportFolder || 'browserpilot/exports') + '/screenshots'
    } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    // 使用 CDP 截图，不需要激活标签页
    const attached = await this.attachDebugger(tabId);
    if (!attached) {
      throw new Error('Failed to attach debugger for screenshot');
    }

    try {
      let result;
      let width, height;
      
      if (!fullPage) {
        // 截取当前可见视口：不要传 clip！
        // clip 使用文档坐标，页面滚动后会导致截到空白区域。
        // 不传 clip 时，Page.captureScreenshot 会截取当前可见视口（与用户所见一致）。
        const metrics = await this.sendDebuggerCommand(tabId, 'Page.getLayoutMetrics');
        const viewport = metrics.cssVisualViewport || metrics.layoutViewport;
        width = viewport.clientWidth || viewport.width;
        height = viewport.clientHeight || viewport.height;

        result = await this.sendDebuggerCommand(tabId, 'Page.captureScreenshot', {
          format: format === 'jpeg' ? 'jpeg' : 'png',
          quality: format === 'jpeg' ? 85 : undefined,
          captureBeyondViewport: false
        });
      } else {
        // 截取整个页面
        const metrics = await this.sendDebuggerCommand(tabId, 'Page.getLayoutMetrics');
        const viewport = metrics.cssVisualViewport || metrics.layoutViewport;
        const originalWidth = viewport.clientWidth || viewport.width;
        const originalHeight = viewport.clientHeight || viewport.height;
        const docContentHeight = (metrics.cssContentSize || metrics.contentSize).height;
        const docContentWidth = (metrics.cssContentSize || metrics.contentSize).width;

        // 文档自身高度≈视口高度 → 滚动发生在内层容器（SPA / 后台系统 / 聊天界面）
        const docLikelyClipped = expandScroll !== false &&
          docContentHeight <= (viewport.clientHeight || viewport.height) + 2;

        let stitched = null;
        let expandedSize = null;   // 展开成功后的整页尺寸
        let expandedInfo = null;

        if (docLikelyClipped) {
          // 首选：滚动分片拼接。
          // 输出保留「整个视口宽度」：容器内容按滚动位置纵向延展，
          // 容器左右两侧的固定区域（左侧导航等）连续绘制，页头/页脚只保留一次。
          // 这样既包含全部页面元素，又完全不修改页面布局。
          try {
            const scroller = await this.findInnerScroller(tabId);
            if (scroller && scroller.scrollHeight > scroller.clientHeight + 20) {
              console.log('[PageHandler] Inner scroller detected, stitching:', scroller);
              stitched = await this.captureInnerScrollStitched(tabId, scroller, {
                format,
                maxHeight: maxCaptureHeight
              });
            }
          } catch (err) {
            console.warn('[PageHandler] Inner scroll stitching failed, fallback to expand:', err.message);
            stitched = null;
          }

          // 回退：无内层滚动容器或拼接失败时，展开主容器后整页截取
          if (!stitched) {
            try {
              const info = await this.expandInnerScroll(tabId, { all: expandAll === true });
              if (info && info.expanded > 0) {
                await new Promise(r => setTimeout(r, 350));
                const m2 = await this.sendDebuggerCommand(tabId, 'Page.getLayoutMetrics');
                const s2 = m2.cssContentSize || m2.contentSize;
                if (s2.height <= maxCaptureHeight) {
                  expandedSize = { width: s2.width, height: s2.height };
                  expandedInfo = info;
                } else {
                  await this.restoreInnerScroll(tabId);
                }
              }
            } catch (err) {
              console.warn('[PageHandler] expandInnerScroll failed:', err.message);
              try { await this.restoreInnerScroll(tabId); } catch (e) {}
            }
          }
        }

        if (stitched) {
          // 拼接结果（含完整页面宽度）
          result = { data: stitched.data };
          width = stitched.width;
          height = stitched.height;
          this.__lastExpandInfo = {
            mode: 'stitched',
            contentOnly: stitched.contentOnly === true,
            tiles: stitched.tiles,
            totalHeight: stitched.totalHeight,
            outputWidth: stitched.width,
            outputHeight: stitched.height,
            capped: stitched.capped
          };
        } else {
          // 整页截取：文档级滚动页面直接用文档尺寸；
          // 内层滚动页面用展开后的整页尺寸
          const contentWidth = expandedSize ? expandedSize.width : docContentWidth;
          const contentHeight = expandedSize ? expandedSize.height : docContentHeight;

          try {
            // 扩展视口到整个页面大小
            await this.sendDebuggerCommand(tabId, 'Emulation.setDeviceMetricsOverride', {
              width: Math.ceil(contentWidth),
              height: Math.ceil(contentHeight),
              deviceScaleFactor: 1,
              mobile: false
            });
            
            // 等待页面重新渲染
            await new Promise(r => setTimeout(r, 500));
            
            // 截图 - 使用 captureBeyondViewport 参数
            result = await this.sendDebuggerCommand(tabId, 'Page.captureScreenshot', {
              format: format === 'jpeg' ? 'jpeg' : 'png',
              quality: format === 'jpeg' ? 85 : undefined,
              captureBeyondViewport: true  // 允许捕获超出视口的内容
            });
            
            width = contentWidth;
            height = contentHeight;
          } finally {
            // 恢复原始视口设置
            try {
              await this.sendDebuggerCommand(tabId, 'Emulation.setDeviceMetricsOverride', {
                width: Math.ceil(originalWidth),
                height: Math.ceil(originalHeight),
                deviceScaleFactor: 1,
                mobile: false
              });
            } catch (err) {
              // 如果恢复失败，清除设备指标覆盖
              await this.sendDebuggerCommand(tabId, 'Emulation.clearDeviceMetricsOverride');
            }

            // 恢复内层滚动容器的原始样式
            if (expandedSize) {
              try {
                await this.restoreInnerScroll(tabId);
              } catch (err) {
                console.warn('[PageHandler] restoreInnerScroll failed:', err.message);
              }
            }
          }

          if (expandedSize) {
            this.__lastExpandInfo = {
              mode: 'expanded',
              contentOnly: false,
              expandInfo: expandedInfo
            };
          }
        }
      }

      const dataUrl = `data:image/${format};base64,${result.data}`;
      const response = {
        tabId,
        fullPage,
        format,
        dataUrl,
        width,
        height,
        timestamp: Date.now()
      };

      // 若本次为全页截图且展开了内层滚动容器，回调展开信息便于排查
      if (fullPage && this.__lastExpandInfo) {
        response.expandedInnerScroll = true;
        response.expandInfo = this.__lastExpandInfo;
        this.__lastExpandInfo = null;
      }

      // 如果需要直接保存
      if (save) {
        console.log('[PageHandler] Saving screenshot locally:', { filename, subfolder, format });
        const downloadResult = await downloadFile(
          dataUrl,
          filename,
          subfolder,
          format === 'jpeg' ? 'jpg' : format,
          { type: 'screenshot' }
        );
        console.log('[PageHandler] Download result:', downloadResult);
        response.saved = downloadResult.success;
        response.downloadPath = downloadResult.path;
        response.downloadId = downloadResult.downloadId;
        if (!downloadResult.success) {
          response.saveError = downloadResult.error;
        }
      }

      // 预览：把图片暂存到 session storage，返回扩展内可打开的 URL
      if (preview) {
        const previewInfo = await this.makePreview(
          'image',
          dataUrl,
          (response.downloadPath || '').split('/').pop() || filename || 'screenshot',
          { downloadPath: response.downloadPath, downloadId: response.downloadId }
        );
        Object.assign(response, previewInfo);
      }

      return response;
    } finally {
      await this.detachDebugger(tabId);
    }
  }

  /**
   * 页面导出 PDF（需要 debugger 权限）
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   * @param {boolean} payload.fullPage - 是否导出整个页面（默认 true，导出全页）
   * @param {Object} payload.options - PDF 选项
   * @param {boolean} payload.save - 是否直接保存到本地（默认 false）
   * @param {string} payload.filename - 自定义文件名（可选）
   * @param {string} payload.subfolder - 保存子文件夹（默认使用用户配置的 exportFolder/pdfs）
   */
  async pdf(payload) {
    const settings = await this.getExportSettings();
    const { 
      tabId, 
      fullPage = true, 
      options = {},
      save = false,
      preview = false,
      filename = null,
      expandScroll = true,
      subfolder = (settings.exportFolder || 'browserpilot/exports') + '/pdfs'
    } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const attached = await this.attachDebugger(tabId);
    if (!attached) {
      throw new Error('Failed to attach debugger');
    }

    try {
      // 如果 fullPage=false，使用 CDP 注入样式限制页面高度
      if (!fullPage) {
        // 使用 Runtime.evaluate 注入样式
        await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
          expression: `
            (function() {
              const viewportHeight = window.innerHeight;
              const style = document.createElement('style');
              style.id = '__browserpilot-pdf-clip';
              style.textContent = \`
                html, body {
                  height: \${viewportHeight}px !important;
                  max-height: \${viewportHeight}px !important;
                  overflow: hidden !important;
                }
              \`;
              document.head.appendChild(style);
            })()
          `,
          returnByValue: true
        });

        await new Promise(r => setTimeout(r, 300));
      }

      // 先测量真实可导出尺寸。若文档高度≈视口高度（SPA 内层滚动），
      // 会自动展开内层滚动容器，让整页内容一次性铺开，否则 PDF 只有一屏。
      let pdfExpandInfo = null;
      let pdfExpanded = false;
      if (fullPage && expandScroll !== false) {
        try {
          const sizeInfo = await this.measureFullPageSize(tabId, true);
          pdfExpanded = !!sizeInfo.expanded;
          pdfExpandInfo = sizeInfo.expandedInfo || null;
          if (pdfExpanded) {
            // 让展开后的布局稳定下来
            await new Promise(r => setTimeout(r, 300));
          }
        } catch (err) {
          console.warn('[PageHandler] pdf measureFullPageSize failed:', err.message);
        }
      }

      // 获取用户浏览器的实际视口尺寸
      const metrics = await this.sendDebuggerCommand(tabId, 'Page.getLayoutMetrics');
      const viewport = metrics.cssVisualViewport || metrics.layoutViewport;
      const viewportWidthPx = viewport.clientWidth || viewport.width;
      const viewportHeightPx = viewport.clientHeight || viewport.height;

      // 将像素转换为英寸（1 英寸 = 96 像素）
      const viewportWidthInches = viewportWidthPx / 96;
      const viewportHeightInches = viewportHeightPx / 96;

      // 关键修复 1：强制使用 screen 媒体渲染 PDF。
      // 很多网站自带 @media print 样式表（会隐藏侧栏、改变字号/列宽），
      // 这是 PDF 样式与浏览器所见不一致的主因。强制 screen 媒体后，
      // PDF 排版与用户当前看到的画面完全一致。
      const forceScreenMedia = options.forceScreenMedia !== false;
      if (forceScreenMedia) {
        await this.sendDebuggerCommand(tabId, 'Emulation.setEmulatedMedia', {
          media: 'screen'
        });
        await new Promise(r => setTimeout(r, 200));
      }

      // 关键修复 2：打印时浏览器会按「纸张宽度 - 左右边距」重新排版。
      // 为了让 PDF 的排版宽度与用户浏览器视口宽度完全一致（避免响应式布局变化导致的样式错乱），
      // 默认边距设为 0，使可排版宽度 == 视口宽度 == 纸张宽度。
      // 用户可以显式传 options.marginX 覆盖（此时交给浏览器重新排版）。
      const marginTop = options.marginTop !== undefined ? options.marginTop : 0;
      const marginBottom = options.marginBottom !== undefined ? options.marginBottom : 0;
      const marginLeft = options.marginLeft !== undefined ? options.marginLeft : 0;
      const marginRight = options.marginRight !== undefined ? options.marginRight : 0;

      // 纸张宽度 = 可排版宽度 + 左右边距，保证可排版宽度恒等于视口宽度
      const paperWidth = options.paperWidth !== undefined
        ? options.paperWidth
        : viewportWidthInches + marginLeft + marginRight;
      // 纸张高度 = 视口高度 + 上下边距，使每页高度与一屏内容对应，分页位置稳定
      const paperHeight = options.paperHeight !== undefined
        ? options.paperHeight
        : viewportHeightInches + marginTop + marginBottom;

      // 使用用户浏览器的实际视口尺寸生成 PDF
      const result = await this.sendDebuggerCommand(tabId, 'Page.printToPDF', {
        landscape: options.landscape || false,
        displayHeaderFooter: options.displayHeaderFooter || false,
        printBackground: options.printBackground !== false,
        scale: options.scale || 1,
        paperWidth,
        paperHeight,
        marginTop,
        marginBottom,
        marginLeft,
        marginRight,
        preferCSSPageSize: false,  // 不使用 CSS 页面大小，让浏览器自动分页
        generateTaggedPDF: true,   // 生成带标签的 PDF
        generateDocumentOutline: false,
        ...options
      });

      // 清理样式
      if (!fullPage) {
        await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
          expression: `
            (function() {
              const style = document.getElementById('__browserpilot-pdf-clip');
              if (style) style.remove();
            })()
          `,
          returnByValue: true
        });
      }

      // 恢复媒体类型，避免影响页面后续正常浏览
      if (forceScreenMedia) {
        try {
          await this.sendDebuggerCommand(tabId, 'Emulation.setEmulatedMedia', { media: '' });
        } catch (err) {
          console.warn('[PageHandler] Failed to reset emulated media:', err.message);
        }
      }

      // 恢复内层滚动容器的原始样式
      if (pdfExpanded) {
        try {
          await this.restoreInnerScroll(tabId);
        } catch (err) {
          console.warn('[PageHandler] restoreInnerScroll failed:', err.message);
        }
      }

      const response = {
        tabId,
        fullPage,
        data: result.data,
        timestamp: Date.now()
      };

      if (pdfExpanded) {
        response.expandedInnerScroll = true;
        response.expandInfo = pdfExpandInfo;
      }

      // 如果需要直接保存
      if (save) {
        const dataUrl = `data:application/pdf;base64,${result.data}`;
        const downloadResult = await downloadFile(
          dataUrl,
          filename,
          subfolder,
          'pdf',
          { type: 'pdf' }
        );
        response.saved = downloadResult.success;
        response.downloadPath = downloadResult.path;
        response.downloadId = downloadResult.downloadId;
        if (!downloadResult.success) {
          response.saveError = downloadResult.error;
        }
      }

      // 预览：PDF 不走内联渲染（扩展页 CSP 对 blob PDF 不确定），
      // viewer 里给「用默认程序打开」和「在文件夹中显示」
      if (preview) {
        const previewInfo = await this.makePreview(
          'pdf',
          `data:application/pdf;base64,${result.data}`,
          (response.downloadPath || '').split('/').pop() || filename || 'export.pdf',
          { downloadPath: response.downloadPath, downloadId: response.downloadId }
        );
        Object.assign(response, previewInfo);
      }

      return response;
    } finally {
      await this.detachDebugger(tabId);
    }
  }

  /**
   * 获取 Console 日志
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID（必填）
   * @param {string} payload.level - 日志级别：all/log/warn/error/info/debug（默认 all）
   * @param {number} payload.limit - 最大日志条数（默认 100）
   * @param {number} payload.duration - 监听时长（毫秒，默认 5000）
   * @param {boolean} payload.reload - 是否刷新页面以捕获加载时的日志（默认 false）
   * @param {boolean} payload.save - 是否直接保存到本地（默认 false）
   * @param {string} payload.filename - 自定义文件名（可选）
   * @param {string} payload.subfolder - 保存子文件夹（默认 logs）
   * @param {string} payload.format - 保存格式：json 或 txt（默认 json）
   */
  /**
   * 深度解析失败时的兜底渲染
   *
   * 优先用 CDP 给的 description：Error / 特殊对象会在这带上完整堆栈或说明，
   * 比预览里的字段拼装有用得多。没有再退回普通渲染。
   */
  fallbackConsoleArg(arg) {
    if (!arg) return '';
    if (arg.description && (arg.subtype === 'error' || arg.className === 'Error')) {
      return arg.description;
    }
    if (arg.description && !arg.preview) return arg.description;
    return this.formatConsoleArg(arg);
  }

    /**
   * 把 CDP 的 RemoteObject 还原成可读文本。
   *
   * 直接取 a.value || a.description 会把对象显示成 "Object"、数组显示成 "Array"，
   * 日志基本失去意义，这里尽量展开对象/数组/函数。
   * @param {Object} a - Runtime.RemoteObject
   * @returns {string}
   */
  /**
   * 渲染 RemoteObject.preview 里的单个属性
   *
   * 以前的写法对 getter 属性直接打印类型名，于是控制台出现
   * `{stack: accessor, message: }` 这种垃圾。这里做明确区分：
   * - accessor（getter/setter）：显示 `(...)`，与 DevTools 一致
   * - string：加引号，值为空串时显示 ""，不再是空白
   * - 对象/数组：显示 `{…}` / `[…]`，而不是干巴巴的 object / array
   */
  formatPreviewProp(p) {
    if (!p) return 'undefined';

    if (p.type === 'accessor') return '(...)';
    if (p.type === 'function') return 'ƒ';
    if (p.type === 'undefined') return 'undefined';
    if (p.subtype === 'null') return 'null';

    if (p.type === 'string') {
      return JSON.stringify(p.value !== undefined ? p.value : p.description || '');
    }

    if (p.value !== undefined) {
      if (typeof p.value === 'object') {
        try {
          return JSON.stringify(p.value);
        } catch (e) {
          return String(p.value);
        }
      }
      return String(p.value);
    }

    if (p.subtype === 'array') return '[…]';
    if (p.type === 'object') return '{…}';

    // 兜底：优先用描述文本，绝不把内部类型名当值输出
    return p.description || '(...)';
  }

    formatConsoleArg(a) {
    if (!a) return '';
    if (a.type === 'undefined') return 'undefined';
    if (a.type === 'string') return a.value !== undefined ? a.value : (a.description || '');
    if (a.type === 'object' && a.subtype === 'null') return 'null';
    if (a.type === 'function') return a.description || 'function';

    if (a.value !== undefined && a.value !== null) {
      if (typeof a.value === 'object') {
        try { return JSON.stringify(a.value); } catch (e) { return String(a.value); }
      }
      return String(a.value);
    }

    // 对象/数组：优先用 preview 展开
    if (a.preview) {
      const props = a.preview.properties || [];
      const isArray = a.subtype === 'array';
      if (isArray) {
        const items = props
          .filter(p => p.type !== 'function' && p.subtype !== 'null')
          .map(p => this.formatPreviewProp(p));
        const suffix = a.preview.overflow ? ', …' : '';
        return '[' + items.join(', ') + suffix + ']';
      }
      const pairs = props.map(p => `${p.name}: ${this.formatPreviewProp(p)}`);
      const suffix = a.preview.overflow ? ', …' : '';
      return '{' + pairs.join(', ') + suffix + '}';
    }

    if (a.description) return a.description;
    return '';
  }

  /**
   * 批量深度解析控制台参数，把嵌套对象/数组还原成可读 JSON。
   *
   * CDP 的 RemoteObject.preview 只展开一层，`{user:{id:7}}` 会显示成 `{user: Object}`。
   * 这里对带 objectId 的参数调用 Runtime.callFunctionOn 取其 JSON 表示。
   *
   * @param {number} tabId
   * @param {Array} logs
   */
  async resolveConsoleArgs(tabId, logs) {
    const MAX_LEN = 2000;

    const resolveOne = async (arg) => {
      if (!arg) return '';
      const needsDeep = arg.type === 'object' && arg.objectId &&
        arg.subtype !== 'null' && arg.subtype !== 'node';
      if (!needsDeep) return this.formatConsoleArg(arg);

      try {
        const res = await this.sendDebuggerCommand(tabId, 'Runtime.callFunctionOn', {
          objectId: arg.objectId,
          functionDeclaration: `function() {
            try {
              // Error 的可枚举属性为空，JSON.stringify 只会得到 {}，
              // 必须先把堆栈取出来，否则控制台只剩一句 "
              if (this instanceof Error) return this.stack || (this.name + ': ' + this.message);
              var seen = new WeakSet();
              var out = JSON.stringify(this, function(k, v) {
                if (typeof v === 'function') return '[Function]';
                if (typeof v === 'bigint') return String(v);
                if (v && typeof v === 'object') {
                  if (seen.has(v)) return '[Circular]';
                  seen.add(v);
                }
                return v;
              });
              return out;
            } catch (e) {
              try { return String(this); } catch (e2) { return '[Unserializable]'; }
            }
          }`,
          returnByValue: true,
          silent: true
        });
        let text = res && res.result ? res.result.value : null;
        if (typeof text !== 'string') return this.fallbackConsoleArg(arg);

        // 序列化不出内容（例如只有 getter 的对象），换更有信息量的兜底
        if (text === '{}' || text === '[]' || text === '""') {
          return this.fallbackConsoleArg(arg);
        }

        if (text.length > MAX_LEN) text = text.slice(0, MAX_LEN) + '…';
        return text;
      } catch (err) {
        return this.formatConsoleArg(arg);
      }
    };

    for (const entry of logs) {
      if (!entry.args || !entry.args.length) continue;
      const parts = [];
      for (const a of entry.args) {
        parts.push(await resolveOne(a));
      }
      entry.text = parts.join(' ');
      delete entry.args;   // 不要把原始 RemoteObject 写进导出文件
    }
  }

  /**
   * 确保调试器会话真正可用。
   *
   * 扩展刚重载时，旧 Service Worker 的 debugger 会话可能尚未被 Chrome 释放，
   * 此时 chrome.debugger.attach 看似成功，但事件不会推送到新会话，
   * 表现为「命令都成功、却一条事件也收不到」。
   *
   * 这里通过一次 Runtime.evaluate 探活，失败则强制重新 attach，最多重试数次。
   *
   * @param {number} tabId
   * @param {Object} [opts]
   * @param {number} [opts.attempts=3]
   * @param {string[]} [opts.domains] - 需要使能的域，如 ['Runtime','Log']
   * @returns {Promise<boolean>}
   */
  async ensureDebuggerReady(tabId, opts = {}) {
    const attempts = opts.attempts || 3;
    const domains = opts.domains || ['Runtime'];

    for (let attempt = 1; attempt <= attempts; attempt++) {
      let attached = false;
      try {
        attached = await this.attachDebugger(tabId);
      } catch (err) {
        attached = false;
      }

      if (!attached) {
        // 旧会话可能仍占用，强制清理后重试
        try { await chrome.debugger.detach({ tabId }); } catch (e) {}
        this.debuggerTabs.delete(tabId);
        await new Promise(r => setTimeout(r, 250 * attempt));
        continue;
      }

      try {
        for (const d of domains) {
          await this.sendDebuggerCommand(tabId, d + '.enable');
        }

        // 探活：能正常求值说明会话是活的
        const ping = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
          expression: '1 + 1',
          returnByValue: true
        });
        if (ping && ping.result && ping.result.value === 2) {
          return true;
        }
      } catch (err) {
        console.warn('[PageHandler] debugger ping failed (attempt %s):', attempt, err && err.message);
      }

      // 会话不可用：清理后重试
      try { await this.detachDebugger(tabId); } catch (e) {}
      try { await chrome.debugger.detach({ tabId }); } catch (e) {}
      this.debuggerTabs.delete(tabId);
      await new Promise(r => setTimeout(r, 250 * attempt));
    }

    return false;
  }

  async getConsole(payload) {
    const settings = await this.getExportSettings();
    const { 
      tabId, 
      level = 'all', 
      limit = 100, 
      // 采集时长与「重载后采集」默认取设置页配置
      duration = settings.consoleDuration || 5000, 
      reload = payload.reload !== undefined ? payload.reload : (settings.consoleReload === true),
      save = false,
      filename = null,
      subfolder = (settings.exportFolder || 'browserpilot/exports') + '/console',
      format = settings.logFormat || 'json'
    } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const logs = [];

    // 用探活方式确保调试器真正可用（仅 attach 成功不代表事件能送达）
    const ready = await this.ensureDebuggerReady(tabId, {
      attempts: 3,
      domains: ['Runtime', 'Log']
    });
    if (!ready) {
      throw new Error('Failed to attach debugger (session not responsive)');
    }

    // 域使能到开始接收事件之间有短暂延迟，先沉降再进入采集窗口
    await new Promise(r => setTimeout(r, 200));

    // 监听 console 事件
    const handler = (debuggee, method, params) => {
      // 检查是否是目标标签页
      if (debuggee.tabId !== tabId) return;

      try {
      
      // 处理 Runtime.consoleAPICalled
      if (method === 'Runtime.consoleAPICalled') {
        const entry = {
          level: params.type,
          text: params.args.map(a => this.formatConsoleArg(a)).join(' '),
          args: params.args,   // 保留原始参数，稍后做深度解析
          timestamp: params.timestamp,
          url: params.stackTrace?.callFrames?.[0]?.url
        };

        if (level === 'all' || level === entry.level) {
          logs.push(entry);
        }
      }
      
      // 处理 Log.entryAdded
      if (method === 'Log.entryAdded') {
        const entry = {
          level: params.entry.level,
          text: params.entry.text,
          timestamp: params.entry.timestamp,
          url: params.entry.url
        };

        if (level === 'all' || level === entry.level) {
          logs.push(entry);
        }
      }

      if (logs.length >= limit) {
        cleanup();
      }
      } catch (err) {
        console.warn('[PageHandler] console event handling failed:', err && err.message);
      }
    };

    const cleanup = () => {
      chrome.debugger.onEvent.removeListener(handler);
    };

    chrome.debugger.onEvent.addListener(handler);

    // 如果需要刷新页面
    if (reload) {
      await chrome.tabs.reload(tabId, { bypassCache: true });
    }

    // 等待指定时间收集日志
    await new Promise(r => setTimeout(r, duration));
    cleanup();

    // 深度解析对象参数（CDP 的 preview 只有一层，嵌套对象只会显示 "Object"）
    try {
      await this.resolveConsoleArgs(tabId, logs);
    } catch (err) {
      console.warn('[PageHandler] resolveConsoleArgs failed:', err && err.message);
    }

    await this.detachDebugger(tabId);

    const response = {
      tabId,
      logs: logs.slice(0, limit),
      count: logs.length,
      duration,
      reload
    };

    // 构建导出内容（save 和 preview 共用）
    let content, mimeType, ext;
    
    if (format === 'txt') {
      // 纯文本格式
      content = logs.slice(0, limit).map(l => {
        const time = new Date(l.timestamp).toISOString();
        return `[${time}] [${l.level.toUpperCase()}] ${l.text}${l.url ? ` (${l.url})` : ''}`;
      }).join('\n');
      mimeType = 'text/plain';
      ext = 'txt';
    } else {
      // JSON 格式（默认）
      content = JSON.stringify({
        metadata: {
          tabId,
          level,
          duration,
          reload,
          timestamp: new Date().toISOString(),
          count: logs.length
        },
        logs: logs.slice(0, limit)
      }, null, 2);
      mimeType = 'application/json';
      ext = 'json';
    }

    // 如果需要直接保存
    if (save) {
      // Service Worker 无 URL.createObjectURL，用 data URL 传递下载内容
      const url = textToDataUrl(content, mimeType);
      const downloadResult = await downloadFile(
        url,
        filename,
        subfolder,
        ext,
        { type: 'console' }
      );
      
      response.saved = downloadResult.success;
      response.downloadPath = downloadResult.path;
      response.downloadId = downloadResult.downloadId;
      if (!downloadResult.success) {
        response.saveError = downloadResult.error;
      }
    }

    // 预览：把日志内容暂存到 session storage，返回扩展内可打开的 URL
    if (payload.preview) {
      const dataUrl = textToDataUrl(content, mimeType);
      const previewFilename = (response.downloadPath || '').split('/').pop()
        || filename
        || `console-log.${ext}`;
      const previewInfo = await this.makePreview(
        'text',
        dataUrl,
        previewFilename,
        { downloadPath: response.downloadPath, downloadId: response.downloadId }
      );
      Object.assign(response, previewInfo);
    }

    return response;
  }

  /**
   * 获取 Network 请求（快照式）
   * 获取页面当前已加载的所有网络请求
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   * @param {Object} payload.filter - 过滤条件
   * @param {boolean} payload.save - 是否直接保存到本地（默认 false）
   * @param {string} payload.filename - 自定义文件名（可选）
   * @param {string} payload.subfolder - 保存子文件夹（默认 logs）
   */
  async getNetwork(payload) {
    const settings = await this.getExportSettings();
    const { 
      tabId, 
      filter = {}, 
      save = false,
      filename = null,
      subfolder = (settings.exportFolder || 'browserpilot/exports') + '/network'
    } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    // 使用 Performance API 获取网络请求信息
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        // 获取所有资源请求
        const resources = performance.getEntriesByType('resource');
        
        // 获取导航请求
        const navigation = performance.getEntriesByType('navigation');
        
        const allEntries = [...navigation, ...resources];
        
        return allEntries.map(entry => ({
          name: entry.name,
          type: entry.initiatorType || 'navigation',
          startTime: entry.startTime,
          duration: entry.duration,
          transferSize: entry.transferSize,
          encodedBodySize: entry.encodedBodySize,
          decodedBodySize: entry.decodedBodySize,
          responseStatus: entry.responseStatus || 200,
          nextHopProtocol: entry.nextHopProtocol
        }));
      }
    });

    const requests = results[0]?.result || [];

    // 构建 HAR 格式
    const entries = requests.map(req => ({
      startedDateTime: new Date(Date.now() - req.startTime).toISOString(),
      time: req.duration,
      request: {
        method: 'GET',
        url: req.name,
        headers: [],
        queryString: [],
        cookies: [],
        headersSize: -1,
        bodySize: -1
      },
      response: {
        status: req.responseStatus,
        statusText: '',
        httpVersion: req.nextHopProtocol || 'HTTP/1.1',
        headers: [],
        cookies: [],
        content: {
          size: req.encodedBodySize,
          mimeType: req.type
        },
        redirectURL: '',
        headersSize: -1,
        bodySize: req.encodedBodySize
      },
      cache: {},
      timings: {
        send: 0,
        wait: req.duration,
        receive: 0
      }
    }));

    const har = {
      log: {
        version: '1.2',
        creator: {
          name: 'BrowserPilot',
          version: '1.0.0'
        },
        entries: entries
      }
    };

    const response = {
      tabId,
      har,
      requestCount: entries.length,
      mode: 'snapshot'
    };

    // 如果需要直接保存
    if (save) {
      const content = JSON.stringify(har, null, 2);
      const url = textToDataUrl(content, 'application/json');
      const downloadResult = await downloadFile(
        url,
        filename,
        subfolder,
        'har',
        { type: 'network' }
      );
      
      response.saved = downloadResult.success;
      response.downloadPath = downloadResult.path;
      response.downloadId = downloadResult.downloadId;
      if (!downloadResult.success) {
        response.saveError = downloadResult.error;
      }
    }

    return response;
  }

  /**
   * 查询某个标签页的网络监听状态
   *
   * popup 每次打开都要问一次，才能把按钮显示成「开始」还是「停止」。
   * 之前 popup 用自己的局部变量记状态，关掉 popup 就忘了，
   * 而 Service Worker 那边还在监听，于是再点就报「已经在监听」。
   *
   * @param {Object} payload
   * @param {number} payload.tabId
   */
  async getNetworkStatus(payload) {
    const { tabId } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const state = this.debuggerTabs.get(tabId);
    const monitored = !!(state && state.networkMonitor);

    return {
      tabId,
      monitored,
      requestCount: monitored ? (state.networkRequests || []).length : 0,
      startedAt: monitored ? state.networkStartTime || null : null,
      duration: monitored && state.networkStartTime ? Date.now() - state.networkStartTime : 0,
      // CDP 事件计数，用于排查某类事件是否真的到达
      methodCounts: (state && state.methodCounts) || {},
      pendingExtra: state
        ? {
            request: (state.pendingReqExtra || new Map()).size,
            response: (state.pendingRespExtra || new Map()).size,
          }
        : null,
    };
  }

  /**
   * 开始监听网络请求（持续监听模式 - 增强版）
   * 使用 Chrome Debugger API 监听网络请求，捕获完整信息
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   */
  // ============ 网络采集辅助 ============

  /**
   * 把 URL 里的查询参数解析成 HAR 的 queryString 结构
   *
   * 之前这里恒为 []，导致导出文件在标准工具里没法按参数过滤。
   */
  parseQueryString(url) {
    try {
      const parsed = new URL(url);
      const out = [];
      for (const [name, value] of parsed.searchParams.entries()) {
        out.push({ name, value });
      }
      return out;
    } catch (err) {
      return [];
    }
  }

  /**
   * 把 CDP 的 cookie 规范成 HAR 形状
   *
   * HAR 要求 expires 是 ISO 时间字符串；CDP 给的是秒级数字，
   * -1 / 0 表示会话 cookie，此时应省略 expires 字段。
   */
  normalizeHarCookies(cookies) {
    if (!Array.isArray(cookies)) return [];
    return cookies.map((c) => {
      const item = {
        name: c.name || '',
        value: c.value || '',
        path: c.path || '/',
        domain: c.domain || '',
        httpOnly: c.httpOnly === true,
        secure: c.secure === true,
      };
      if (typeof c.expires === 'number' && c.expires > 0) {
        item.expires = new Date(c.expires * 1000).toISOString();
      }
      return item;
    });
  }

  /**
   * 主动取请求体
   *
   * CDP 的 requestWillBeSent 只在部分情况下附带 postData，经常是只给
   * hasPostData: true。这时候必须单独调 Network.getRequestPostData，
   * 而且要在请求结束前调，否则内容就没了。
   *
   * @param {number} tabId
   * @param {Object} requestData 请求记录（会被就地补充 postData）
   */
  async attachPostData(tabId, requestData) {
    try {
      const res = await this.sendDebuggerCommand(tabId, 'Network.getRequestPostData', {
        requestId: requestData.requestId
      });

      const text = res && res.postData;
      if (typeof text !== 'string' || !text) {
        requestData.postDataUnavailable = true;
        return;
      }

      if (text.length > POST_DATA_MAX_CHARS) {
        requestData.postData = text.slice(0, POST_DATA_MAX_CHARS);
        requestData.postDataTruncated = true;
      } else {
        requestData.postData = text;
        requestData.postDataTruncated = false;
      }
    } catch (err) {
      // 请求已结束、无 body、或该类型不支持取 body：都属正常，不刷日志
      requestData.postDataUnavailable = true;
      requestData.postDataError = err && err.message ? err.message : String(err);
    }
  }

  /**
   * 从 requestWillBeSentExtraInfo 里取出请求携带的 cookie
   *
   * 新版 Chrome 用 associatedCookies（[{cookie, blockedReasons}]），
   * 老版本才有 cookies 字段，两个都兼容。
   * 被拦截的 cookie（blockedReasons 非空）也保留，但打上 blocked 标记，
   * 排查「为什么这个 cookie 没生效」时正好需要。
   */
  extractRequestCookies(params) {
    const out = [];

    if (Array.isArray(params.associatedCookies)) {
      for (const item of params.associatedCookies) {
        if (!item || !item.cookie) continue;
        const cookie = { ...item.cookie };
        if (Array.isArray(item.blockedReasons) && item.blockedReasons.length > 0) {
          cookie.blocked = true;
          cookie.blockedReasons = item.blockedReasons;
        }
        out.push(cookie);
      }
      return out;
    }

    if (Array.isArray(params.cookies)) {
      return params.cookies.slice();
    }

    return out;
  }

  /**
   * 从 responseReceivedExtraInfo 里取出 Set-Cookie
   *
   * 该事件没有 cookies 字段，Set-Cookie 混在 headers 里，
   * 多条之间用换行分隔（不能用逗号切，Expires 里含逗号）。
   */
  extractResponseCookies(params) {
    const out = [];

    if (Array.isArray(params.cookies)) {
      return params.cookies.slice();
    }

    const raw = params.headers && (params.headers['set-cookie'] || params.headers['Set-Cookie']);
    if (!raw) return out;

    for (const line of String(raw).split('\n')) {
      const cookie = this.parseSetCookieLine(line);
      if (cookie) out.push(cookie);
    }

    return out;
  }

  /**
   * 解析单条 Set-Cookie 字符串
   *
   * @param {string} line 形如 `name=value; Path=/; Domain=.x.com; Expires=...; HttpOnly; Secure`
   * @returns {Object|null}
   */
  parseSetCookieLine(line) {
    const text = String(line || '').trim();
    if (!text) return null;

    const parts = text.split(';');
    const first = parts.shift() || '';
    const eq = first.indexOf('=');
    if (eq <= 0) return null;

    const cookie = {
      name: first.slice(0, eq).trim(),
      value: first.slice(eq + 1).trim(),
      path: '/',
      domain: '',
      httpOnly: false,
      secure: false,
      // 与 CDP 的 cookie.expires 保持一致：秒级时间戳，0 表示会话 cookie
      expires: 0,
    };

    for (const attrRaw of parts) {
      const attr = attrRaw.trim();
      if (!attr) continue;
      const lower = attr.toLowerCase();

      if (lower.startsWith('path=')) {
        cookie.path = attr.slice(5).trim();
      } else if (lower.startsWith('domain=')) {
        cookie.domain = attr.slice(7).trim();
      } else if (lower.startsWith('expires=')) {
        const ts = Date.parse(attr.slice(8).trim());
        if (!Number.isNaN(ts)) cookie.expires = Math.floor(ts / 1000);
      } else if (lower.startsWith('max-age=')) {
        const sec = parseInt(attr.slice(8).trim(), 10);
        if (!Number.isNaN(sec)) cookie.expires = Math.floor(Date.now() / 1000) + sec;
      } else if (lower === 'httponly') {
        cookie.httpOnly = true;
      } else if (lower === 'secure') {
        cookie.secure = true;
      } else if (lower.startsWith('samesite=')) {
        cookie.sameSite = attr.slice(9).trim();
      }
    }

    return cookie;
  }

  /**
   * 应用请求侧 ExtraInfo（cookies + headers）
   *
   * 合并 headers 时跳过 undefined，避免用空值覆盖已有的 Cookie / Authorization。
   */
  applyRequestExtra(request, extra) {
    if (!request || !extra) return;

    if (Array.isArray(extra.cookies)) {
      request.cookies = extra.cookies;
    }

    if (extra.headers) {
      request.extraHeaders = extra.headers;
      if (!request.requestHeaders) request.requestHeaders = {};
      for (const [name, value] of Object.entries(extra.headers)) {
        if (value === undefined || value === null) continue;
        request.requestHeaders[name] = value;
      }
    }
  }

  /**
   * 应用响应侧 ExtraInfo（set-cookie + headers）
   */
  applyResponseExtra(request, extra) {
    if (!request || !extra) return;

    if (Array.isArray(extra.cookies)) {
      request.responseCookies = extra.cookies;
    }

    if (extra.headers) {
      if (!request.responseHeaders) request.responseHeaders = {};
      for (const [name, value] of Object.entries(extra.headers)) {
        if (value === undefined || value === null) continue;
        request.responseHeaders[name] = value;
      }
    }
  }

  /**
   * 暂存先到的 ExtraInfo
   *
   * 表有容量上限：长会话里若某些请求始终没等到主事件，不能让它无限增长。
   * Map 保持插入顺序，超出上限时丢最旧的一条。
   */
  stashExtra(map, requestId, extra) {
    if (!map || !requestId) return;
    map.set(requestId, extra);
    while (map.size > PENDING_EXTRA_MAX) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  async startNetworkMonitor(payload) {
    const { tabId } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    // 已经在监听就返回当前状态，而不是抛错。
    // 用户关掉 popup 后本地状态就丢了，但这边还在监听；
    // 抛错会让用户既开不了新的、也停不掉旧的，只能干等或重开标签页。
    if (this.debuggerTabs.has(tabId) && this.debuggerTabs.get(tabId).networkMonitor) {
      const running = this.debuggerTabs.get(tabId);
      return {
        tabId,
        success: true,
        alreadyStarted: true,
        message: 'Network monitor is already running for this tab',
        startTime: running.networkStartTime || null,
        requestCount: (running.networkRequests || []).length,
        duration: running.networkStartTime ? Date.now() - running.networkStartTime : 0,
        features: ['full_headers', 'cookies', 'post_data', 'response_body']
      };
    }

    // 附加 debugger
    const attached = await this.attachDebugger(tabId);
    if (!attached) {
      throw new Error('Failed to attach debugger for network monitoring');
    }

    // 启用 Network 域，增加缓冲区大小
    await this.sendDebuggerCommand(tabId, 'Network.enable', {
      maxTotalBufferSize: 10000000,
      maxResourceBufferSize: 5000000
    });

    // 初始化监听状态
    if (!this.debuggerTabs.has(tabId)) {
      this.debuggerTabs.set(tabId, { logs: [], requests: [] });
    }
    
    const tabState = this.debuggerTabs.get(tabId);
    tabState.networkMonitor = true;
    tabState.networkRequests = [];
    tabState.networkStartTime = Date.now();

    // CDP 的 ExtraInfo 事件与主事件没有先后保证，可能先于主事件到达。
    // 先到的信息暂存在这里，等主事件创建记录后再补上，否则 cookies 会一直为空。
    tabState.pendingReqExtra = new Map();
    tabState.pendingRespExtra = new Map();

    // 事件计数：排查「某类 CDP 事件到底有没有到」时非常有用，
    // 也用于判断 ExtraInfo 是否真的会发出来
    tabState.methodCounts = {};

    // 创建网络事件监听器（增强版）
    const networkHandler = async (source, method, params) => {
      // 只处理来自目标标签页的事件
      if (source.tabId !== tabId) return;
      if (!tabState.networkMonitor) return;

      try {
        if (tabState.methodCounts) {
          tabState.methodCounts[method] = (tabState.methodCounts[method] || 0) + 1;
        }

        if (method === 'Network.requestWillBeSent') {
          // 捕获基本请求信息
          const requestData = {
            requestId: params.requestId,
            url: params.request.url,
            method: params.request.method,
            requestHeaders: params.request.headers || {},
            postData: params.request.postData || null,
            hasPostData: params.request.hasPostData || false,
            startTime: Date.now(),
            type: params.type,
            initiator: params.initiator
          };

          tabState.networkRequests.push(requestData);

          // 超过上限时丢弃最早的条目，防止长时间监听导致内存无限增长
          if (tabState.networkRequests.length > MAX_NETWORK_ENTRIES) {
            tabState.networkRequests.splice(0, tabState.networkRequests.length - MAX_NETWORK_ENTRIES);
          }

          // ExtraInfo 可能已经先到了，这里补上
          const stashedReq = tabState.pendingReqExtra.get(params.requestId);
          if (stashedReq) {
            this.applyRequestExtra(requestData, stashedReq);
            tabState.pendingReqExtra.delete(params.requestId);
          }

          // CDP 对请求体是按需提供的：hasPostData 为 true 但没给 postData 时
          // 必须主动取，否则只能碰运气。请求结束后就取不到了，所以立刻拿。
          if (requestData.hasPostData && !requestData.postData) {
            await this.attachPostData(tabId, requestData);
          }

        } else if (method === 'Network.requestWillBeSentExtraInfo') {
          // 额外的请求信息（含 cookies）。此时主记录可能还不存在，先暂存。
          //
          // 注意：新版 Chrome 这里给的是 associatedCookies（[{cookie, blockedReasons}]），
          // 早期的 cookies 字段已经没有了。只读 cookies 会一直是空的。
          const request = tabState.networkRequests.find(r => r.requestId === params.requestId);
          const extra = {
            cookies: this.extractRequestCookies(params),
            headers: params.headers || null
          };

          if (request) {
            this.applyRequestExtra(request, extra);
          } else {
            this.stashExtra(tabState.pendingReqExtra, params.requestId, extra);
          }

        } else if (method === 'Network.responseReceived') {
          // 捕获响应基本信息
          const request = tabState.networkRequests.find(r => r.requestId === params.requestId);
          if (request) {
            request.status = params.response.status;
            request.statusText = params.response.statusText;
            request.responseHeaders = params.response.headers || {};
            request.mimeType = params.response.mimeType;
            request.remoteIPAddress = params.response.remoteIPAddress;
            request.remotePort = params.response.remotePort;
            request.protocol = params.response.protocol;
            request.responseTime = Date.now();

            // ExtraInfo 同样可能先到
            const stashedResp = tabState.pendingRespExtra.get(params.requestId);
            if (stashedResp) {
              this.applyResponseExtra(request, stashedResp);
              tabState.pendingRespExtra.delete(params.requestId);
            }
          }

        } else if (method === 'Network.responseReceivedExtraInfo') {
          // 额外的响应信息（含 set-cookie）。先到的同样暂存。
          // 这个事件的 params 里没有 cookies 字段，Set-Cookie 在 headers 中。
          const request = tabState.networkRequests.find(r => r.requestId === params.requestId);
          const extra = {
            cookies: this.extractResponseCookies(params),
            headers: params.headers || null
          };

          if (request) {
            this.applyResponseExtra(request, extra);
          } else {
            this.stashExtra(tabState.pendingRespExtra, params.requestId, extra);
          }

        } else if (method === 'Network.loadingFinished') {
          // 请求完成，尝试获取响应体
          const request = tabState.networkRequests.find(r => r.requestId === params.requestId);
          // 无论主记录在不在，暂存表都该清掉，避免长会话下堆积
          tabState.pendingReqExtra.delete(params.requestId);
          tabState.pendingRespExtra.delete(params.requestId);
          if (request) {
            request.endTime = Date.now();
            request.encodedDataLength = params.encodedDataLength;
            
            // 尝试获取响应体（对于小文件）
            if (params.encodedDataLength < 1000000) { // 小于 1MB
              try {
                const responseBody = await this.sendDebuggerCommand(tabId, 'Network.getResponseBody', {
                  requestId: params.requestId
                });
                request.responseBody = responseBody.body;
                request.responseBase64Encoded = responseBody.base64Encoded;
              } catch (err) {
                // 某些响应体可能无法获取（如流式响应），忽略错误
                console.warn('[PageHandler] Failed to get response body:', err.message);
              }
            }
          }
          
        } else if (method === 'Network.loadingFailed') {
          // 请求失败
          tabState.pendingReqExtra.delete(params.requestId);
          tabState.pendingRespExtra.delete(params.requestId);
          const request = tabState.networkRequests.find(r => r.requestId === params.requestId);
          if (request) {
            request.endTime = Date.now();
            request.failed = true;
            request.errorText = params.errorText;
            request.blockedReason = params.blockedReason;
          }
        }
      } catch (err) {
        console.error('[PageHandler] Network handler error:', err);
      }
    };

    // 注册事件监听器
    chrome.debugger.onEvent.addListener(networkHandler);
    
    // 存储事件处理器以便后续清理
    tabState.networkHandler = networkHandler;

    return {
      tabId,
      success: true,
      message: 'Enhanced network monitoring started',
      startTime: tabState.networkStartTime,
      features: ['full_headers', 'cookies', 'post_data', 'response_body']
    };
  }

  /**
   * 停止监听网络请求并获取结果（增强版）
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   * @param {boolean} payload.save - 是否直接保存到本地（默认 false）
   * @param {string} payload.filename - 自定义文件名（可选）
   * @param {string} payload.subfolder - 保存子文件夹（默认 logs）
   * @param {boolean} payload.includeCurl - 是否生成 curl 命令（默认 true）
   */
  async stopNetworkMonitor(payload) {
    const settings = await this.getExportSettings();
    const { 
      tabId, 
      save = false,
      filename = null,
      subfolder = (settings.exportFolder || 'browserpilot/exports') + '/network',
      includeCurl = true
    } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    // 没在监听就返回空结果，不抛错：popup 的状态可能已经过期
    //（例如换了标签页、或监听在别处被停掉了），
    // 抛错会让按钮彻底点不动，反而更难恢复。
    if (!this.debuggerTabs.has(tabId) || !this.debuggerTabs.get(tabId).networkMonitor) {
      return {
        tabId,
        har: {
          log: {
            version: '1.2',
            creator: { name: 'BrowserPilot', version: '1.0.0' },
            entries: []
          }
        },
        curlCommands: [],
        requestCount: 0,
        duration: 0,
        mode: 'monitor',
        notMonitoring: true,
        features: ['full_headers', 'cookies', 'post_data', 'response_body']
      };
    }

    const tabState = this.debuggerTabs.get(tabId);
    
    // 停止监听
    tabState.networkMonitor = false;
    const endTime = Date.now();
    const duration = endTime - tabState.networkStartTime;

    // 构建 HAR 格式（增强版）
    const entries = tabState.networkRequests.map(req => {
      // 构建完整的请求 headers
      const requestHeaders = Object.entries(req.requestHeaders || {}).map(([name, value]) => ({
        name,
        value
      }));

      // 构建 postData（如果有）
      const postData = req.postData ? {
        mimeType:
          (req.requestHeaders && (req.requestHeaders['content-type'] || req.requestHeaders['Content-Type'])) ||
          'application/octet-stream',
        text: req.postDataTruncated ? req.postData + '…（已截断）' : req.postData,
        params: []
      } : undefined;

      // 构建响应 headers
      const responseHeaders = Object.entries(req.responseHeaders || {}).map(([name, value]) => ({
        name,
        value
      }));

      // 构建响应内容
      const responseContent = {
        size: req.responseBody ? req.responseBody.length : 0,
        mimeType: req.mimeType || 'unknown'
      };
      
      // 如果有响应体，添加到 content
      if (req.responseBody) {
        if (req.responseBase64Encoded) {
          responseContent.encoding = 'base64';
        }
        responseContent.text = req.responseBody;
      }

      const entry = {
        startedDateTime: new Date(req.startTime).toISOString(),
        time: req.endTime ? (req.endTime - req.startTime) : 0,
        request: {
          method: req.method,
          url: req.url,
          httpVersion: 'HTTP/1.1',
          headers: requestHeaders,
          queryString: this.parseQueryString(req.url),
          cookies: this.normalizeHarCookies(req.cookies),
          headersSize: -1,
          bodySize: req.postData ? req.postData.length : 0
        },
        response: {
          status: req.status || 0,
          statusText: req.statusText || '',
          httpVersion: req.protocol || 'HTTP/1.1',
          headers: responseHeaders,
          cookies: this.normalizeHarCookies(req.responseCookies),
          content: responseContent,
          redirectURL: '',
          headersSize: -1,
          bodySize: req.encodedDataLength || -1
        },
        cache: {},
        timings: {
          send: 0,
          wait: req.endTime ? (req.endTime - req.startTime) : 0,
          receive: 0
        },
        serverIPAddress: req.remoteIPAddress || '',
        connection: req.remotePort ? String(req.remotePort) : ''
      };

      // 添加 postData
      if (postData) {
        entry.request.postData = postData;
      }

      // 添加错误信息
      if (req.failed) {
        entry._error = req.errorText || 'Request failed';
      }

      return entry;
    });

    const har = {
      log: {
        version: '1.2',
        creator: {
          name: 'BrowserPilot',
          version: '1.0.0'
        },
        entries: entries
      }
    };

    // 生成 curl 命令
    const curlCommands = includeCurl ? this.generateCurlCommands(tabState.networkRequests) : [];

    const response = {
      tabId,
      har,
      curlCommands,
      requestCount: entries.length,
      duration: duration,
      mode: 'monitor',
      features: ['full_headers', 'cookies', 'post_data', 'response_body', 'curl_commands']
    };

    // 如果需要直接保存
    const harContent = JSON.stringify(har, null, 2);
    const harBase64 = btoa(unescape(encodeURIComponent(harContent)));
    const harDataUrl = `data:application/json;base64,${harBase64}`;

    if (save) {
      const downloadResult = await downloadFile(
        harDataUrl,
        filename,
        subfolder,
        'har',
        { type: 'network' }
      );
      
      response.saved = downloadResult.success;
      response.downloadPath = downloadResult.path;
      response.downloadId = downloadResult.downloadId;
      if (!downloadResult.success) {
        response.saveError = downloadResult.error;
      }

      // 同时保存 curl 命令
      if (includeCurl && curlCommands.length > 0) {
        const curlContent = curlCommands.map(cmd => cmd.command).join('\n\n');
        const curlBase64 = btoa(unescape(encodeURIComponent(curlContent)));
        const curlDataUrl = `data:text/plain;base64,${curlBase64}`;
        
        const curlDownloadResult = await downloadFile(
          curlDataUrl,
          filename ? `${filename}_curl` : null,
          subfolder,
          'sh',
          { type: 'network-curl' }
        );
        
        response.curlSaved = curlDownloadResult.success;
        response.curlDownloadPath = curlDownloadResult.path;
      }
    }

    // 预览：把 HAR 内容暂存到 session storage，返回扩展内可打开的 URL
    if (payload.preview) {
      const previewFilename = (response.downloadPath || '').split('/').pop()
        || filename
        || 'network-log.har';
      const previewInfo = await this.makePreview(
        'text',
        harDataUrl,
        previewFilename,
        { downloadPath: response.downloadPath, downloadId: response.downloadId }
      );
      Object.assign(response, previewInfo);
    }

    // 清理监听状态
    try {
      await this.sendDebuggerCommand(tabId, 'Network.disable', {});
      
      // 移除事件监听器
      if (tabState.networkHandler) {
        chrome.debugger.onEvent.removeListener(tabState.networkHandler);
        tabState.networkHandler = null;
      }
      
      await this.detachDebugger(tabId);
    } catch (err) {
      console.warn('[PageHandler] Failed to cleanup network monitor:', err);
    }

    tabState.networkRequests = [];
    tabState.networkMonitor = false;

    return response;
  }

  /**
   * 生成 curl 命令
   * @param {Array} requests - 捕获的请求列表
   * @returns {Array} curl 命令列表
   */
  generateCurlCommands(requests) {
    return requests.map(req => {
      const parts = ['curl'];
      
      // 添加方法
      if (req.method !== 'GET') {
        parts.push(`-X ${req.method}`);
      }
      
      // 添加 URL（需要转义）
      parts.push(`'${req.url.replace(/'/g, "'\\''")}'`);
      
      // 添加 headers
      if (req.requestHeaders) {
        for (const [name, value] of Object.entries(req.requestHeaders)) {
          // 跳过一些自动生成的 headers
          if (['host', 'content-length', 'connection'].includes(name.toLowerCase())) {
            continue;
          }
          parts.push(`-H '${name}: ${value.replace(/'/g, "'\\''")}'`);
        }
      }
      
      // 添加 cookies
      if (req.cookies && req.cookies.length > 0) {
        const cookieString = req.cookies.map(c => `${c.name}=${c.value}`).join('; ');
        parts.push(`-b '${cookieString.replace(/'/g, "'\\''")}'`);
      }
      
      // 添加 POST data
      if (req.postData) {
        parts.push(`-d '${req.postData.replace(/'/g, "'\\''")}'`);
      }
      
      // 添加压缩支持
      parts.push('--compressed');
      
      return {
        url: req.url,
        method: req.method,
        command: parts.join(' \\\n  '),
        status: req.status
      };
    });
  }

  /**
   * 上传文件到页面的 file input（使用 CDP DOM.setFileInputFiles）
   * 绕过系统文件选择对话框，直接设置文件
   *
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   * @param {string} payload.selector - file input 的 CSS 选择器
   * @param {string[]} payload.files - 文件绝对路径数组（Chrome 所在机器的路径）
   * @param {string} payload.frameSelector - 可选，iframe 的 CSS 选择器（若 input 在 iframe 内）
   * @param {boolean} payload.triggerChange - 是否派发 change 事件（默认 true）
   */
  async uploadFile(payload) {
    const { tabId, selector, files, frameSelector, triggerChange = true } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }
    if (!selector) {
      throw new Error('selector is required (CSS selector of the file input)');
    }
    if (!files || !Array.isArray(files) || files.length === 0) {
      throw new Error('files is required (array of absolute file paths)');
    }

    const attached = await this.attachDebugger(tabId);
    if (!attached) {
      throw new Error('Failed to attach debugger');
    }

    try {
      await this.sendDebuggerCommand(tabId, 'DOM.enable');

      // 构造在页面中查找 file input 的表达式
      // 未指定 frameSelector 时：先在主文档找，再递归搜索所有同源 iframe
      const expression = `(function(){
        var sel = ${JSON.stringify(selector)};
        var frameSel = ${JSON.stringify(frameSelector || null)};

        function fromRoot(root) {
          try { return root ? root.querySelector(sel) : null; } catch (e) { return null; }
        }

        if (frameSel) {
          var f = fromRoot(document);
          if (!f) return null;
          var d = null;
          try { d = f.contentDocument || (f.contentWindow && f.contentWindow.document); } catch (e) {}
          return fromRoot(d);
        }

        var el = fromRoot(document);
        if (el) return el;

        // 兜底：递归搜索同源 iframe
        var frames = document.querySelectorAll('iframe');
        for (var i = 0; i < frames.length; i++) {
          var doc = null;
          try { doc = frames[i].contentDocument; } catch (e) { continue; }
          if (!doc) continue;
          var found = fromRoot(doc);
          if (found) return found;
          // 二级 iframe
          var inner = doc.querySelectorAll('iframe');
          for (var j = 0; j < inner.length; j++) {
            var d2 = null;
            try { d2 = inner[j].contentDocument; } catch (e) { continue; }
            var f2 = fromRoot(d2);
            if (f2) return f2;
          }
        }
        return null;
      })()`;

      const evalResult = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression,
        returnByValue: false
      });

      if (evalResult.exceptionDetails) {
        throw new Error('Evaluate failed: ' + (evalResult.exceptionDetails.text || 'unknown'));
      }

      const objectId = evalResult.result && evalResult.result.objectId;
      if (!objectId) {
        throw new Error(`File input not found by selector: ${selector}`);
      }

      // 检查元素类型
      const tagInfo = await this.sendDebuggerCommand(tabId, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function(){ return { tag: this.tagName, type: this.type, multiple: !!this.multiple, disabled: !!this.disabled }; }',
        returnByValue: true
      });

      const info = (tagInfo.result && tagInfo.result.value) || {};

      // 设置文件：依次尝试 objectId → backendNodeId → nodeId
      // 每次尝试后都校验 files.length，因为部分场景下 CDP 会返回成功但实际未生效
      let setResult = null;
      const attempts = [];

      const verifyFiles = async () => {
        try {
          const v = await this.sendDebuggerCommand(tabId, 'Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: 'function(){ return this.files ? this.files.length : 0; }',
            returnByValue: true
          });
          return (v.result && v.result.value) || 0;
        } catch (e) {
          return 0;
        }
      };

      // 1) 直接用 objectId
      try {
        await this.sendDebuggerCommand(tabId, 'DOM.setFileInputFiles', { files, objectId });
        const n = await verifyFiles();
        attempts.push(`objectId: ok (${n} files)`);
        if (n > 0) setResult = 'objectId';
      } catch (e1) {
        attempts.push('objectId: ' + e1.message);
      }

      // 2) 用 backendNodeId
      if (!setResult) {
        try {
          const desc = await this.sendDebuggerCommand(tabId, 'DOM.describeNode', { objectId });
          const backendNodeId = desc.node && desc.node.backendNodeId;
          if (!backendNodeId) throw new Error('no backendNodeId');
          await this.sendDebuggerCommand(tabId, 'DOM.setFileInputFiles', { files, backendNodeId });
          const n = await verifyFiles();
          attempts.push(`backendNodeId: ok (${n} files)`);
          if (n > 0) setResult = 'backendNodeId';
        } catch (e2) {
          attempts.push('backendNodeId: ' + e2.message);
        }
      }

      // 3) 回退到 nodeId（需先拉取文档树，pierce 穿透 iframe）
      if (!setResult) {
        try {
          await this.sendDebuggerCommand(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
          const nodeResp = await this.sendDebuggerCommand(tabId, 'DOM.requestNode', { objectId });
          if (!nodeResp.nodeId) throw new Error('no nodeId');
          await this.sendDebuggerCommand(tabId, 'DOM.setFileInputFiles', {
            files,
            nodeId: nodeResp.nodeId
          });
          const n = await verifyFiles();
          attempts.push(`nodeId: ok (${n} files)`);
          if (n > 0) setResult = 'nodeId';
        } catch (e3) {
          attempts.push('nodeId: ' + e3.message);
        }
      }

      if (!setResult) {
        throw new Error(
          'Failed to attach files via CDP. Attempts: ' + attempts.join(' | ') +
          '. Hint: for iframe content use page.uploadFileFromUrl instead.'
        );
      }

      // 派发 change 事件（部分 UI 框架需要）
      let changeResult = null;
      if (triggerChange) {
        const changeResp = await this.sendDebuggerCommand(tabId, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function(){
            var el = this;
            var count = el.files ? el.files.length : 0;
            var names = [];
            if (el.files) { for (var i = 0; i < el.files.length; i++) names.push(el.files[i].name); }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { fileCount: count, fileNames: names };
          }`,
          returnByValue: true
        });
        changeResult = (changeResp.result && changeResp.result.value) || null;
      }

      return {
        tabId,
        selector,
        files,
        element: info,
        method: setResult,
        attempts,
        result: changeResult,
        success: true
      };
    } finally {
      await this.detachDebugger(tabId);
    }
  }

  /**
   * 通过 URL 上传文件到页面的 file input
   * 原理：先在页面上下文 fetch 文件（要求同源或目标服务器允许 CORS），
   * 构造 File 对象后用 DataTransfer 赋给 input.files 并派发 change 事件。
   * 相比 CDP，这种方式不依赖 DOM 节点解析，对 iframe 内控件更可靠。
   *
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   * @param {string} payload.selector - file input 的 CSS 选择器
   * @param {string} payload.fileUrl - 可被页面 fetch 的文件 URL
   * @param {string} payload.fileName - 保存的文件名
   * @param {string} payload.frameSelector - 可选，iframe 的 CSS 选择器
   */
  async uploadFileFromUrl(payload) {
    const { tabId, selector, fileUrl, fileName, frameSelector } = payload;

    if (!tabId) throw new Error('tabId is required');
    if (!selector) throw new Error('selector is required');
    if (!fileUrl) throw new Error('fileUrl is required');

    const script = `(async function(){
      var sel = ${JSON.stringify(selector)};
      var frameSel = ${JSON.stringify(frameSelector || null)};
      var fileUrl = ${JSON.stringify(fileUrl)};
      var fileName = ${JSON.stringify(fileName || 'upload.bin')};

      function fromRoot(root) {
        try { return root ? root.querySelector(sel) : null; } catch (e) { return null; }
      }

      function findInput() {
        if (frameSel) {
          var f = fromRoot(document);
          if (!f) return null;
          var d = null;
          try { d = f.contentDocument || (f.contentWindow && f.contentWindow.document); } catch (e) {}
          return fromRoot(d);
        }
        var el = fromRoot(document);
        if (el) return el;
        var frames = document.querySelectorAll('iframe');
        for (var i = 0; i < frames.length; i++) {
          var doc = null;
          try { doc = frames[i].contentDocument; } catch (e) { continue; }
          if (!doc) continue;
          var found = fromRoot(doc);
          if (found) return found;
          var inner = doc.querySelectorAll('iframe');
          for (var j = 0; j < inner.length; j++) {
            var d2 = null;
            try { d2 = inner[j].contentDocument; } catch (e) { continue; }
            var f2 = fromRoot(d2);
            if (f2) return f2;
          }
        }
        return null;
      }

      var input = findInput();
      if (!input) return { success: false, error: 'file input not found: ' + sel };

      // 关键：必须使用 input 所属窗口（realm）的 File/DataTransfer 构造函数，
      // 否则跨 realm 赋值会被静默忽略（files.length 仍为 0）
      var win = (input.ownerDocument && input.ownerDocument.defaultView) || window;

      var resp;
      try {
        resp = await fetch(fileUrl);
      } catch (e) {
        return { success: false, error: 'fetch failed: ' + e.message };
      }
      if (!resp.ok) {
        return { success: false, error: 'fetch HTTP ' + resp.status };
      }

      var blob = await resp.blob();
      var FileCtor = win.File || File;
      var DTCtor = win.DataTransfer || DataTransfer;

      var file = new FileCtor([blob], fileName, { type: blob.type || 'application/octet-stream' });

      var dt = new DTCtor();
      dt.items.add(file);
      input.files = dt.files;

      input.dispatchEvent(new win.Event('input', { bubbles: true }));
      input.dispatchEvent(new win.Event('change', { bubbles: true }));

      return {
        success: input.files.length > 0,
        fileCount: input.files.length,
        fileName: file.name,
        size: file.size,
        mimeType: file.type,
        sameRealm: win === window
      };
    })()`;

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (codeStr) => {
        try {
          return eval(codeStr);
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [script],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      fileUrl,
      fileName,
      result: results[0] ? results[0].result : null
    };
  }

  // ============ 页面增强方法 ============

  /**
   * 页面滚动
   */
  async scroll(payload) {
    const { tabId, x = 0, y = 0, behavior = 'smooth' } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y, behavior) => {
        try {
          window.scrollTo({
            left: x,
            top: y,
            behavior: behavior
          });
          return {
            success: true,
            scrollX: window.scrollX,
            scrollY: window.scrollY,
            maxScrollX: document.documentElement.scrollWidth - window.innerWidth,
            maxScrollY: document.documentElement.scrollHeight - window.innerHeight
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [x, y, behavior],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 页面缩放
   */
  async zoom(payload) {
    const { tabId, zoomLevel = 1.0 } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (zoomLevel < 0.25 || zoomLevel > 5.0) {
      throw new Error('zoomLevel must be between 0.25 and 5.0');
    }

    await chrome.tabs.setZoom(tabId, zoomLevel);
    const currentZoom = await chrome.tabs.getZoom(tabId);

    return {
      tabId,
      zoomLevel: currentZoom,
      zoomed: true
    };
  }

  /**
   * 打印页面
   */
  async print(payload) {
    const { tabId } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    // window.print() 会同步阻塞注入函数直到用户处理完对话框，
    // 直接调用会让命令永远等不到返回（此前表现就是超时/假死）。
    // 这里改为异步触发：命令立即返回，对话框随后弹出（会阻塞该页后续脚本类调用，
    // 自动化场景导出文件请用 page.pdf）。
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        try {
          setTimeout(() => {
            try {
              window.print();
            } catch (e) {
              /* 对话框失败不影响命令返回 */
            }
          }, 50);
          return { success: true, triggered: true };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 页面内查找
   */
  async find(payload) {
    const { tabId, keyword, caseSensitive = false } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!keyword) {
      throw new Error('keyword is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (keyword, caseSensitive) => {
        try {
          // 使用 window.find API
          const found = window.find(keyword, caseSensitive, false, true, false, false, false);
          
          // 统计匹配数量
          let count = 0;
          const bodyText = document.body.innerText;
          const regex = new RegExp(keyword, caseSensitive ? 'g' : 'gi');
          const matches = bodyText.match(regex);
          if (matches) {
            count = matches.length;
          }
          
          return {
            success: true,
            found: found,
            count: count,
            keyword: keyword
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [keyword, caseSensitive],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 获取页面文本内容
   */
  /**
   * 导出前预热页面：滚动一遍以触发懒加载。
   *
   * 很多站点（MDN、掘金、Medium 等）的代码块 / 图片要等进入视口才渲染，
   * 不先滚一遍，导出的 Markdown 里这些内容会直接缺失。
   *
   * 会同时处理文档级滚动与内层滚动容器，结束后恢复原始位置。
   *
   * @param {number} tabId
   * @param {Object} [opts]
   * @param {number} [opts.stepDelay=60] - 每步停留毫秒
   * @param {number} [opts.maxSteps=60] - 最大滚动步数
   */
  async warmUpPageForExtraction(tabId, opts = {}) {
    const stepDelay = opts.stepDelay || 60;
    const maxSteps = opts.maxSteps || 60;

    // 第一步：先滚文档，触发文档级懒加载
    const docExpr = `(function(){
      var h = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
      var vh = window.innerHeight || 800;
      var step = Math.max(200, Math.floor(vh * 0.8));
      var maxSteps = ${maxSteps};
      var positions = [];
      for (var y = 0; y < h && positions.length < maxSteps; y += step) positions.push(y);
      return { height: h, positions: positions, original: window.scrollY };
    })()`;

    try {
      const res = await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
        expression: docExpr, returnByValue: true, awaitPromise: false
      });
      const info = res && res.result ? res.result.value : null;
      if (info && info.positions && info.positions.length > 1) {
        for (const y of info.positions) {
          await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
            expression: `window.scrollTo(0, ${Math.round(y)}); 1`,
            returnByValue: true, awaitPromise: false
          });
          await new Promise(r => setTimeout(r, stepDelay));
        }
        // 滚到底再回顶，确保底部懒加载也触发
        await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
          expression: `window.scrollTo(0, document.documentElement.scrollHeight); 1`,
          returnByValue: true, awaitPromise: false
        });
        await new Promise(r => setTimeout(r, Math.max(stepDelay, 120)));
        await this.sendDebuggerCommand(tabId, 'Runtime.evaluate', {
          expression: `window.scrollTo(0, ${Math.round(info.original || 0)}); 1`,
          returnByValue: true, awaitPromise: false
        });
      }
    } catch (err) {
      console.warn('[PageHandler] warmUpPageForExtraction (document) failed:', err.message);
    }

    // 第二步：处理内层滚动容器（SPA）
    try {
      const scroller = await this.findInnerScroller(tabId);
      if (scroller && scroller.scrollHeight > scroller.clientHeight + 20) {
        const originalTop = scroller.scrollTop || 0;
        const step = scroller.clientHeight || 600;
        const total = scroller.scrollHeight;
        let steps = 0;
        for (let y = 0; y < total && steps < maxSteps; y += step) {
          await this.scrollInnerTo(tabId, y);
          await new Promise(r => setTimeout(r, stepDelay));
          steps++;
        }
        await this.scrollInnerTo(tabId, originalTop);
      }
    } catch (err) {
      console.warn('[PageHandler] warmUpPageForExtraction (inner) failed:', err.message);
    }

    // 给异步渲染一点收尾时间
    await new Promise(r => setTimeout(r, 250));
  }

  /**
   * 导出页面内容为 Markdown 文档  /**
   * 导出页面内容为 Markdown 文档
   *
   * 自动挑选页面主体内容（article / main / 正文容器），
   * 转换为 Markdown 并保存到 {exportFolder}/markdown/ 下。
   *
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID
   * @param {string} [payload.selector] - 指定内容根选择器
   * @param {boolean} [payload.includeImages=true] - 是否输出图片
   * @param {boolean} [payload.includeLinks=true] - 是否保留链接
   * @param {boolean} [payload.clean=true] - 是否剔除导航/页脚/侧栏
   * @param {boolean} [payload.includeFrontMatter=true] - 是否写入 YAML 头部
   * @param {boolean} [payload.save=true] - 是否直接保存
   * @param {string} [payload.filename] - 自定义文件名
   * @param {string} [payload.subfolder] - 保存子目录
   */
  async exportMarkdown(payload) {
    const settings = await this.getExportSettings();
    const {
      tabId,
      selector = null,
      includeImages = true,
      includeLinks = true,
      clean = true,
      includeFrontMatter = true,
      lazyLoad = true,
      maxChars = 2000000,
      save = true,
      filename = null,
      subfolder = (settings.exportFolder || 'browserpilot/exports') + '/markdown'
    } = payload || {};

    if (!tabId) {
      throw new Error('tabId is required');
    }

    // 先滚一遍触发懒加载（代码块、图片等），否则内容会缺失
    if (lazyLoad !== false) {
      const attached = await this.attachDebugger(tabId);
      if (attached) {
        try {
          await this.warmUpPageForExtraction(tabId, {
            stepDelay: Number(payload.stepDelay) || 60,
            maxSteps: Number(payload.maxSteps) || 60
          });
        } catch (err) {
          console.warn('[PageHandler] warm-up failed:', err.message);
        } finally {
          await this.detachDebugger(tabId);
        }
      }
    }

    // 用 chrome.scripting 注入转换函数（不受 debugger 限制，页面即时执行）
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId },
        func: pageToMarkdown,
        args: [{
          selector,
          includeImages,
          includeLinks,
          clean,
          maxChars
        }]
      });
    } catch (err) {
      throw new Error('Failed to extract page content: ' + err.message);
    }

    const data = results && results[0] ? results[0].result : null;
    if (!data || typeof data.markdown !== 'string') {
      throw new Error('Page content extraction returned no data');
    }

    // 组装最终文档
    const exportedAt = new Date().toISOString();
    const parts = [];

    if (includeFrontMatter) {
      const esc = (v) => String(v || '').replace(/"/g, '\\"').replace(/\n/g, ' ');
      parts.push('---');
      parts.push('title: "' + esc(data.title) + '"');
      parts.push('source: "' + esc(data.url) + '"');
      parts.push('exported_at: "' + exportedAt + '"');
      if (data.description) parts.push('description: "' + esc(data.description) + '"');
      parts.push('---');
      parts.push('');
    }

    if (data.title) {
      parts.push('# ' + data.title.trim());
      parts.push('');
    }

    parts.push(data.markdown);
    parts.push('');

    const document_ = parts.join('\n');

    const response = {
      tabId,
      title: data.title,
      url: data.url,
      markdown: document_,
      charCount: document_.length,
      contentChars: data.charCount,
      rootTag: data.rootTag,
      rootReason: data.rootReason,
      truncated: !!data.truncated,
      timestamp: Date.now()
    };

    if (save) {
      const base64Content = btoa(unescape(encodeURIComponent(document_)));
      const dataUrl = `data:text/markdown;base64,${base64Content}`;

      const downloadResult = await downloadFile(
        dataUrl,
        filename,
        subfolder,
        'md',
        { type: 'markdown' }
      );

      response.saved = downloadResult.success;
      response.downloadPath = downloadResult.path;
      response.downloadId = downloadResult.downloadId;
      if (!downloadResult.success) {
        response.saveError = downloadResult.error;
      }
    }

    // 预览：把 Markdown 内容暂存到 session storage，返回扩展内可打开的 URL
    if (payload.preview) {
      const base64Content = btoa(unescape(encodeURIComponent(document_)));
      const dataUrl = `data:text/markdown;base64,${base64Content}`;
      const previewFilename = (response.downloadPath || '').split('/').pop()
        || filename
        || `${(data.title || 'page').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.md`;
      const previewInfo = await this.makePreview(
        'text',
        dataUrl,
        previewFilename,
        { downloadPath: response.downloadPath, downloadId: response.downloadId }
      );
      Object.assign(response, previewInfo);
    }

    return response;
  }

  async getText(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          let element;
          if (selector) {
            element = document.querySelector(selector);
            if (!element) {
              return { success: false, error: `Element not found: ${selector}` };
            }
          } else {
            element = document.body;
          }
          
          return {
            success: true,
            text: element.innerText,
            length: element.innerText.length,
            selector: selector || 'body'
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector || null],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 刷新页面
   */
  async reload(payload) {
    const { tabId, bypassCache = false } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    await chrome.tabs.reload(tabId, { bypassCache });

    return {
      tabId,
      reloaded: true,
      bypassCache
    };
  }

  /**
   * 后退
   */
  async navigateBack(payload) {
    const { tabId } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        window.history.back();
      },
      world: 'MAIN'
    });

    return {
      tabId,
      navigated: true,
      direction: 'back'
    };
  }

  /**
   * 前进
   */
  async navigateForward(payload) {
    const { tabId } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        window.history.forward();
      },
      world: 'MAIN'
    });

    return {
      tabId,
      navigated: true,
      direction: 'forward'
    };
  }

  // ============ Debugger 辅助方法 ============

  async attachDebugger(tabId) {
    try {
      const existing = this.debuggerTabs.get(tabId);
      if (existing) {
        // 增加引用计数
        existing.refCount = (existing.refCount || 1) + 1;
        return true;
      }

      await chrome.debugger.attach({ tabId }, '1.3');
      this.debuggerTabs.set(tabId, { attached: true, refCount: 1 });
      return true;
    } catch (err) {
      console.error('[PageHandler] Failed to attach debugger:', err);
      return false;
    }
  }

  async detachDebugger(tabId) {
    try {
      const existing = this.debuggerTabs.get(tabId);
      if (!existing) return;

      // 减少引用计数
      existing.refCount = (existing.refCount || 1) - 1;
      
      // 只有当引用计数为 0 时才真正 detach
      if (existing.refCount <= 0) {
        await chrome.debugger.detach({ tabId });
        this.debuggerTabs.delete(tabId);
      }
    } catch (err) {
      // 可能已经 detach 了
      this.debuggerTabs.delete(tabId);
    }
  }

  sendDebuggerCommand(tabId, method, params = {}) {
    return chrome.debugger.sendCommand({ tabId }, method, params);
  }
}
