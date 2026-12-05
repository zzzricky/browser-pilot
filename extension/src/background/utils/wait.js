/**
 * 智能等待辅助工具
 * 提供多种等待策略，提升自动化稳定性
 */

/**
 * 等待选项
 * @typedef {Object} WaitOptions
 * @property {number} [timeout=30000] - 超时时间（毫秒）
 * @property {number} [interval=100] - 检查间隔（毫秒）
 * @property {boolean} [visible=true] - 是否要求元素可见
 * @property {boolean} [stable=false] - 是否要求元素稳定（不变化）
 * @property {string} [state='attached'] - 元素状态：attached|detached|visible|hidden|enabled
 */

/**
 * 等待辅助类
 */
class WaitHelper {
  /**
   * 等待元素出现
   * @param {string} selector - CSS 选择器
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<Element>} 找到的元素
   */
  static async waitForSelector(selector, options = {}) {
    const {
      timeout = 30000,
      interval = 100,
      visible = true
    } = options;

    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      const element = document.querySelector(selector);
      
      if (element) {
        if (!visible || this.isVisible(element)) {
          return element;
        }
      }

      await this.sleep(interval);
    }

    throw new Error(`Timeout waiting for selector: ${selector} (${timeout}ms)`);
  }

  /**
   * 等待元素消失
   * @param {string} selector - CSS 选择器
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<void>}
   */
  static async waitForSelectorToDisappear(selector, options = {}) {
    const {
      timeout = 30000,
      interval = 100
    } = options;

    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      const element = document.querySelector(selector);
      
      if (!element) {
        return;
      }

      await this.sleep(interval);
    }

    throw new Error(`Timeout waiting for selector to disappear: ${selector} (${timeout}ms)`);
  }

  /**
   * 等待文本出现
   * @param {string} text - 要等待的文本
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<Element>} 包含文本的元素
   */
  static async waitForText(text, options = {}) {
    const {
      timeout = 30000,
      interval = 100
    } = options;

    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      const element = this.findElementWithText(text);
      
      if (element) {
        return element;
      }

      await this.sleep(interval);
    }

    throw new Error(`Timeout waiting for text: "${text}" (${timeout}ms)`);
  }

  /**
   * 等待 URL 变化
   * @param {string|RegExp} urlPattern - URL 模式（字符串或正则）
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<string>} 当前 URL
   */
  static async waitForURL(urlPattern, options = {}) {
    const {
      timeout = 30000,
      interval = 100
    } = options;

    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      const currentURL = window.location.href;
      
      if (typeof urlPattern === 'string') {
        if (currentURL.includes(urlPattern)) {
          return currentURL;
        }
      } else if (urlPattern instanceof RegExp) {
        if (urlPattern.test(currentURL)) {
          return currentURL;
        }
      }

      await this.sleep(interval);
    }

    throw new Error(`Timeout waiting for URL pattern: ${urlPattern} (${timeout}ms)`);
  }

  /**
   * 等待网络空闲
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<void>}
   */
  static async waitForNetworkIdle(options = {}) {
    const {
      timeout = 30000,
      idleTime = 500
    } = options;

    return new Promise((resolve, reject) => {
      let activeRequests = 0;
      let idleTimer = null;
      const startTime = Date.now();

      const timeoutTimer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timeout waiting for network idle (${timeout}ms)`));
      }, timeout);

      const onRequestStart = () => {
        activeRequests++;
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const onRequestEnd = () => {
        activeRequests--;
        if (activeRequests === 0) {
          idleTimer = setTimeout(() => {
            cleanup();
            resolve();
          }, idleTime);
        }
      };

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        if (idleTimer) {
          clearTimeout(idleTimer);
        }
        // 注意：这里无法真正移除 fetch/XHR 拦截器
        // 实际使用时需要在注入脚本时设置
      };

      // 如果当前没有活动请求，立即返回
      if (activeRequests === 0) {
        idleTimer = setTimeout(() => {
          cleanup();
          resolve();
        }, idleTime);
      }
    });
  }

  /**
   * 等待元素可交互
   * @param {Element} element - 目标元素
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<Element>} 可交互的元素
   */
  static async waitForElementToBeInteractive(element, options = {}) {
    const {
      timeout = 30000,
      interval = 100
    } = options;

    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      if (this.isInteractive(element)) {
        return element;
      }

      await this.sleep(interval);
    }

    throw new Error(`Timeout waiting for element to be interactive (${timeout}ms)`);
  }

  /**
   * 等待元素稳定（不变化）
   * @param {Element} element - 目标元素
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<Element>} 稳定的元素
   */
  static async waitForElementToBeStable(element, options = {}) {
    const {
      timeout = 30000,
      stableTime = 500,
      interval = 100
    } = options;

    const startTime = Date.now();
    let lastBox = null;
    let stableStart = null;

    while (Date.now() - startTime < timeout) {
      const currentBox = element.getBoundingClientRect();
      
      if (lastBox && this.boxesEqual(lastBox, currentBox)) {
        if (!stableStart) {
          stableStart = Date.now();
        } else if (Date.now() - stableStart >= stableTime) {
          return element;
        }
      } else {
        stableStart = null;
      }

      lastBox = currentBox;
      await this.sleep(interval);
    }

    throw new Error(`Timeout waiting for element to be stable (${timeout}ms)`);
  }

  /**
   * 等待条件满足
   * @param {Function} condition - 条件函数（返回 true 表示满足）
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<any>} 条件函数的返回值
   */
  static async waitForCondition(condition, options = {}) {
    const {
      timeout = 30000,
      interval = 100,
      message = 'condition'
    } = options;

    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      try {
        const result = await condition();
        if (result) {
          return result;
        }
      } catch (error) {
        // 条件函数抛出异常，继续等待
      }

      await this.sleep(interval);
    }

    throw new Error(`Timeout waiting for ${message} (${timeout}ms)`);
  }

  /**
   * 等待页面加载完成
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<void>}
   */
  static async waitForPageLoad(options = {}) {
    const {
      timeout = 30000
    } = options;

    return new Promise((resolve, reject) => {
      const timeoutTimer = setTimeout(() => {
        reject(new Error(`Timeout waiting for page load (${timeout}ms)`));
      }, timeout);

      if (document.readyState === 'complete') {
        clearTimeout(timeoutTimer);
        resolve();
        return;
      }

      window.addEventListener('load', () => {
        clearTimeout(timeoutTimer);
        resolve();
      }, { once: true });
    });
  }

  /**
   * 等待动画结束
   * @param {Element} element - 目标元素
   * @param {WaitOptions} options - 等待选项
   * @returns {Promise<void>}
   */
  static async waitForAnimationEnd(element, options = {}) {
    const {
      timeout = 5000
    } = options;

    return new Promise((resolve, reject) => {
      const timeoutTimer = setTimeout(() => {
        reject(new Error(`Timeout waiting for animation end (${timeout}ms)`));
      }, timeout);

      const onEnd = () => {
        clearTimeout(timeoutTimer);
        resolve();
      };

      element.addEventListener('transitionend', onEnd, { once: true });
      element.addEventListener('animationend', onEnd, { once: true });

      // 如果没有动画，立即返回
      const computedStyle = window.getComputedStyle(element);
      const transitionDuration = parseFloat(computedStyle.transitionDuration);
      const animationDuration = parseFloat(computedStyle.animationDuration);

      if (transitionDuration === 0 && animationDuration === 0) {
        clearTimeout(timeoutTimer);
        resolve();
      }
    });
  }

  // ========== 辅助方法 ==========

  /**
   * 检查元素是否可见
   */
  static isVisible(element) {
    if (!element) return false;

    const style = window.getComputedStyle(element);
    
    // 检查 display 和 visibility
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }

    // 检查 opacity
    if (parseFloat(style.opacity) === 0) {
      return false;
    }

    // 检查尺寸
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return false;
    }

    return true;
  }

  /**
   * 检查元素是否可交互
   */
  static isInteractive(element) {
    if (!element) return false;

    // 检查是否可见
    if (!this.isVisible(element)) return false;

    // 检查是否禁用
    if (element.disabled) return false;

    // 检查是否有 pointer-events
    const style = window.getComputedStyle(element);
    if (style.pointerEvents === 'none') return false;

    // 检查是否被遮挡
    const rect = element.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const topElement = document.elementFromPoint(centerX, centerY);

    if (!topElement) return false;

    // 如果顶部元素是目标元素或其子元素，则可交互
    return element.contains(topElement) || topElement.contains(element);
  }

  /**
   * 查找包含指定文本的元素
   */
  static findElementWithText(text) {
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      null,
      false
    );

    let node;
    while (node = walker.nextNode()) {
      if (node.textContent && node.textContent.includes(text)) {
        return node.parentElement;
      }
    }

    return null;
  }

  /**
   * 比较两个矩形是否相等
   */
  static boxesEqual(box1, box2) {
    const threshold = 1; // 1px 容差
    return (
      Math.abs(box1.x - box2.x) < threshold &&
      Math.abs(box1.y - box2.y) < threshold &&
      Math.abs(box1.width - box2.width) < threshold &&
      Math.abs(box1.height - box2.height) < threshold
    );
  }

  /**
   * 休眠指定时间
   */
  static sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// 导出到全局
if (typeof window !== 'undefined') {
  window.WaitHelper = WaitHelper;
}

export default WaitHelper;
