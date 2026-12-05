/**
 * Content Script - 注入到所有页面
 * 负责页面级的登录检测、凭证匹配和自动/提醒填充
 * v4.0 - 支持多种元素匹配模式（CSS/XPath/文本/属性/智能）、动态字段、多步骤登录
 */

(function() {
  'use strict';

  // 标记已注入，避免重复注入
  if (window.__browserPilotInjected) return;
  window.__browserPilotInjected = true;

  console.log('[BrowserPilot] Content script v4.0 loaded on', location.href);

  // ============ 工具函数 ============

  /**
   * 将选择器统一为数组（向后兼容字符串格式）
   */
  function toArray(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') return val.split(',').map(s => s.trim()).filter(Boolean);
    return [];
  }

  /**
   * 检查元素是否可见
   */
  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden') return false;
    if (style.opacity === '0') return false;
    if (el.offsetWidth === 0 && el.offsetHeight === 0) return false;
    return true;
  }

  /**
   * 检查元素是否可交互
   */
  function isInteractive(el) {
    if (!el) return false;
    return !el.disabled && !el.readOnly;
  }

  /**
   * 根据 CSS 选择器数组查找第一个可见且可交互的元素
   * 支持多选择器优先级匹配
   */
  function findElementByCSS(selectors, root = document) {
    const selectorArr = toArray(selectors);
    for (const selector of selectorArr) {
      try {
        const elements = root.querySelectorAll(selector);
        for (const el of elements) {
          if (isVisible(el) && isInteractive(el)) {
            return el;
          }
        }
      } catch (e) {
        console.warn('[BrowserPilot] Invalid CSS selector:', selector, e.message);
      }
    }
    return null;
  }

  /**
   * 根据 XPath 表达式数组查找第一个可见且可交互的元素
   */
  function findElementByXPath(expressions, root = document) {
    const exprArr = toArray(expressions);
    for (const expr of exprArr) {
      try {
        const result = document.evaluate(
          expr,
          root,
          null,
          XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
          null
        );
        for (let i = 0; i < result.snapshotLength; i++) {
          const el = result.snapshotItem(i);
          if (el && el.nodeType === Node.ELEMENT_NODE && isVisible(el) && isInteractive(el)) {
            return el;
          }
        }
      } catch (e) {
        console.warn('[BrowserPilot] Invalid XPath:', expr, e.message);
      }
    }
    return null;
  }

  /**
   * 根据文本内容查找元素（通过 label、placeholder、aria-label、textContent 等）
   * @param {string[]} texts - 要匹配的文本列表
   * @param {object} options - { match: 'contains' | 'exact' | 'regex' }
   */
  function findElementByText(texts, options = {}, root = document) {
    const textArr = toArray(texts);
    const matchType = options.match || 'contains';

    for (const text of textArr) {
      if (!text) continue;

      // 1. 查找 label 包含文本的输入框
      const labels = root.querySelectorAll('label');
      for (const label of labels) {
        const labelText = (label.textContent || '').trim();
        const matches = matchText(labelText, text, matchType);
        if (matches) {
          // 查找 label 关联的输入框
          const forId = label.getAttribute('for');
          if (forId) {
            const input = root.getElementById(forId);
            if (input && isVisible(input) && isInteractive(input)) {
              return input;
            }
          }
          // 查找 label 内部的输入框
          const input = label.querySelector('input, select, textarea');
          if (input && isVisible(input) && isInteractive(input)) {
            return input;
          }
        }
      }

      // 2. 查找 placeholder 包含文本的输入框
      const inputs = root.querySelectorAll('input, textarea, select');
      for (const input of inputs) {
        const placeholder = input.getAttribute('placeholder') || '';
        if (matchText(placeholder, text, matchType)) {
          if (isVisible(input) && isInteractive(input)) {
            return input;
          }
        }
      }

      // 3. 查找 aria-label 包含文本的元素
      const ariaElements = root.querySelectorAll('[aria-label]');
      for (const el of ariaElements) {
        const ariaLabel = el.getAttribute('aria-label') || '';
        if (matchText(ariaLabel, text, matchType)) {
          if (isVisible(el) && isInteractive(el)) {
            return el;
          }
        }
      }

      // 4. 查找 title 包含文本的元素
      const titleElements = root.querySelectorAll('[title]');
      for (const el of titleElements) {
        const title = el.getAttribute('title') || '';
        if (matchText(title, text, matchType)) {
          if (isVisible(el) && isInteractive(el)) {
            return el;
          }
        }
      }

      // 5. 查找 name/id 包含文本的输入框
      for (const input of inputs) {
        const name = input.getAttribute('name') || '';
        const id = input.getAttribute('id') || '';
        if (matchText(name, text, matchType) || matchText(id, text, matchType)) {
          if (isVisible(input) && isInteractive(input)) {
            return input;
          }
        }
      }
    }

    return null;
  }

  /**
   * 文本匹配辅助函数
   */
  function matchText(actual, expected, matchType) {
    if (!actual || !expected) return false;
    const a = actual.toLowerCase();
    const e = expected.toLowerCase();

    switch (matchType) {
      case 'exact':
        return a === e;
      case 'regex':
        try {
          return new RegExp(expected, 'i').test(actual);
        } catch (e) {
          return false;
        }
      case 'contains':
      default:
        return a.includes(e);
    }
  }

  /**
   * 根据属性查找元素
   * @param {object} options - { attr: 'placeholder', value: '用户名', match: 'contains' }
   */
  function findElementByAttribute(options = {}, root = document) {
    const { attr, value, match: matchType = 'contains' } = options;
    if (!attr || !value) return null;

    // 查找所有带有该属性的元素
    const elements = root.querySelectorAll(`[${attr}]`);
    for (const el of elements) {
      const attrValue = el.getAttribute(attr) || '';
      if (matchText(attrValue, value, matchType)) {
        if (isVisible(el) && isInteractive(el)) {
          return el;
        }
      }
    }
    return null;
  }

  /**
   * 智能匹配：自动尝试多种方式查找元素
   * @param {object} options - { hints: ['username', 'user', '账号'] }
   */
  function findElementBySmart(options = {}, root = document) {
    const hints = options.hints || [];
    if (!hints.length) return null;

    // 1. 尝试文本匹配（placeholder、label、aria-label）
    const textResult = findElementByText(hints, { match: 'contains' }, root);
    if (textResult) return textResult;

    // 2. 尝试属性匹配（name、id）
    for (const hint of hints) {
      // name 属性
      const nameResult = findElementByAttribute({ attr: 'name', value: hint, match: 'contains' }, root);
      if (nameResult) return nameResult;

      // id 属性
      const idResult = findElementByAttribute({ attr: 'id', value: hint, match: 'contains' }, root);
      if (idResult) return idResult;

      // autocomplete 属性
      const autocompleteResult = findElementByAttribute({ attr: 'autocomplete', value: hint, match: 'exact' }, root);
      if (autocompleteResult) return autocompleteResult;
    }

    // 3. 尝试 CSS 选择器（如果 hint 看起来像选择器）
    for (const hint of hints) {
      if (hint.startsWith('#') || hint.startsWith('.') || hint.startsWith('[') || hint.startsWith('input')) {
        const cssResult = findElementByCSS([hint], root);
        if (cssResult) return cssResult;
      }
    }

    return null;
  }

  /**
   * 统一的元素查找函数：根据配置自动选择匹配模式
   * @param {object} fieldConfig - { match_mode, match_rules, match_options }
   * @param {Document|Element} root - 查找的根元素
   * @returns {Element|null}
   */
  function findElementByConfig(fieldConfig, root = document) {
    if (!fieldConfig) return null;

    const { match_mode = 'css', match_rules = [], match_options = {} } = fieldConfig;

    switch (match_mode) {
      case 'css':
        return findElementByCSS(match_rules, root);
      case 'xpath':
        return findElementByXPath(match_rules, root);
      case 'text':
        return findElementByText(match_rules, match_options, root);
      case 'attribute':
        return findElementByAttribute(match_options, root);
      case 'smart':
        return findElementBySmart(match_options, root);
      default:
        console.warn('[BrowserPilot] Unknown match_mode:', match_mode, ', falling back to CSS');
        return findElementByCSS(match_rules, root);
    }
  }

  /**
   * 向后兼容的 findElement 函数
   */
  function findElement(selectors, root = document) {
    return findElementByCSS(selectors, root);
  }

  /**
   * 等待元素出现（支持多种匹配模式）
   */
  function waitForElement(fieldConfigOrSelectors, root = document, timeout = 5000) {
    return new Promise((resolve) => {
      // 兼容旧格式（直接传选择器）
      let findFn;
      if (typeof fieldConfigOrSelectors === 'string' || Array.isArray(fieldConfigOrSelectors)) {
        findFn = () => findElementByCSS(fieldConfigOrSelectors, root);
      } else {
        findFn = () => findElementByConfig(fieldConfigOrSelectors, root);
      }

      const el = findFn();
      if (el) return resolve(el);

      const startTime = Date.now();
      const observer = new MutationObserver(() => {
        const el = findFn();
        if (el) {
          observer.disconnect();
          resolve(el);
        } else if (Date.now() - startTime > timeout) {
          observer.disconnect();
          resolve(null);
        }
      });

      observer.observe(root.body || root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden']
      });

      // 超时兜底
      setTimeout(() => {
        observer.disconnect();
        resolve(null);
      }, timeout);
    });
  }

  /**
   * 延迟函数
   */
  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * 模拟用户输入（触发 React/Vue 等框架的事件）
   */
  function simulateInput(el, value) {
    if (!el) return false;

    // 聚焦
    el.focus();
    el.dispatchEvent(new FocusEvent('focus', { bubbles: true }));

    // 清空现有值
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, 'value'
    )?.set || Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value'
    )?.set;

    if (nativeInputValueSetter) {
      nativeInputValueSetter.call(el, value);
    } else {
      el.value = value;
    }

    // 触发事件链
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

    return true;
  }

  /**
   * 获取元素的唯一 CSS 选择器
   */
  function getUniqueSelector(el) {
    if (!el) return null;
    if (el.id) return `#${el.id}`;
    if (el.name) return `[name="${el.name}"]`;

    // 尝试 data-* 属性
    for (const attr of el.attributes) {
      if (attr.name.startsWith('data-') && attr.value) {
        return `[${attr.name}="${attr.value}"]`;
      }
    }

    // 尝试 class
    if (el.className && typeof el.className === 'string') {
      const classes = el.className.trim().split(/\s+/).filter(c => c && !c.startsWith('!'));
      if (classes.length > 0) {
        return `.${classes[0]}`;
      }
    }

    // 回退到标签名
    return el.tagName.toLowerCase();
  }

  // ============ 登录页面检测 ============

  const loginDetector = {
    loginSelectors: [
      'input[type="password"]',
      'input[name*="password"]',
      'input[name*="passwd"]',
      'input[id*="password"]',
      'input[id*="passwd"]'
    ],

    isLoginPage(root = document) {
      for (const selector of this.loginSelectors) {
        const element = root.querySelector(selector);
        if (element && isVisible(element)) {
          return {
            isLogin: true,
            passwordField: selector,
            form: this.findLoginForm(element, root)
          };
        }
      }
      return { isLogin: false };
    },

    findLoginForm(passwordField, root = document) {
      let form = passwordField.closest('form');
      if (form) return form;
      return passwordField.parentElement?.parentElement;
    },

    /**
     * 自动检测登录表单字段
     * 返回检测到的选择器（新格式，包含 match_mode）
     */
    detectLoginForm(root = document) {
      const result = {
        detected: false,
        fields: [],
        // 向后兼容：保留旧格式的 selectors
        selectors: {
          username: null,
          password: null,
          submit: null
        },
        extraFields: []
      };

      // 检测密码字段
      const passwordField = root.querySelector('input[type="password"]');
      if (!passwordField || !isVisible(passwordField)) {
        return result;
      }

      result.detected = true;
      const passwordSelector = getUniqueSelector(passwordField);
      result.selectors.password = passwordSelector;

      // 生成密码字段配置（新格式）
      const passwordFieldConfig = {
        name: 'password',
        label: '密码',
        type: 'password',
        value: '',
        match_mode: 'css',
        match_rules: [passwordSelector],
        match_options: {}
      };

      // 查找表单容器
      const form = this.findLoginForm(passwordField, root);
      if (!form) {
        result.fields.push(passwordFieldConfig);
        return result;
      }

      // 检测用户名字段
      const usernameSelectors = [
        'input[type="text"]',
        'input[type="email"]',
        'input[name*="user"]',
        'input[name*="account"]',
        'input[name*="email"]',
        'input[name*="login"]',
        'input[id*="user"]',
        'input[id*="account"]',
        'input[id*="email"]',
        'input[id*="login"]'
      ];

      let usernameEl = null;
      for (const sel of usernameSelectors) {
        const el = form.querySelector(sel);
        if (el && isVisible(el) && el !== passwordField) {
          usernameEl = el;
          break;
        }
      }

      if (usernameEl) {
        const usernameSelector = getUniqueSelector(usernameEl);
        result.selectors.username = usernameSelector;

        result.fields.push({
          name: 'username',
          label: '用户名',
          type: 'text',
          value: '',
          match_mode: 'css',
          match_rules: [usernameSelector],
          match_options: {}
        });
      }

      result.fields.push(passwordFieldConfig);

      // 检测提交按钮
      const submitSelectors = [
        'button[type="submit"]',
        'input[type="submit"]',
        'button.login-btn',
        'button[type="button"]',
        '.login-btn',
        '.submit-btn',
        '#loginBtn',
        '#submitBtn'
      ];

      for (const sel of submitSelectors) {
        const el = form.querySelector(sel);
        if (el && isVisible(el)) {
          // 检查按钮文本是否包含登录相关关键词
          const text = (el.textContent || el.value || '').trim();
          const loginKeywords = ['登录', '登陆', 'login', 'sign in', 'signin', '提交', 'submit', '进入'];
          const isLoginBtn = loginKeywords.some(kw => text.toLowerCase().includes(kw));
          
          if (isLoginBtn || el.type === 'submit') {
            const submitSelector = getUniqueSelector(el);
            result.selectors.submit = submitSelector;

            result.fields.push({
              name: 'submit',
              label: '提交按钮',
              type: 'button',
              value: '',
              match_mode: 'css',
              match_rules: [submitSelector],
              match_options: {},
              text: text
            });
            break;
          }
        }
      }

      // 检测额外字段（验证码、记住我、域名选择等）
      const extraFieldSelectors = [
        // 验证码
        { type: 'captcha', label: '验证码', selectors: ['input[name*="captcha"]', 'input[name*="code"]', 'input[id*="captcha"]', 'input[id*="verify"]', 'input[placeholder*="验证码"]'] },
        // 记住我
        { type: 'checkbox', label: '记住我', selectors: ['input[type="checkbox"]', 'input[name*="remember"]'] },
        // 域名/组织选择
        { type: 'select', label: '域名', selectors: ['select[name*="domain"]', 'select[name*="org"]', 'select[id*="domain"]'] }
      ];

      for (const fieldDef of extraFieldSelectors) {
        for (const sel of fieldDef.selectors) {
          const el = form.querySelector(sel);
          if (el && isVisible(el) && el !== passwordField) {
            const selector = getUniqueSelector(el);
            result.extraFields.push({
              name: fieldDef.type,
              label: fieldDef.label,
              type: fieldDef.type === 'checkbox' ? 'checkbox' : 'text',
              value: '',
              match_mode: 'css',
              match_rules: [selector],
              match_options: {},
              // 向后兼容
              selector: selector,
              placeholder: el.placeholder || ''
            });
            break;
          }
        }
      }

      // 检测 iframe
      const iframes = root.querySelectorAll('iframe');
      for (const iframe of iframes) {
        if (isVisible(iframe)) {
          try {
            const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
            if (iframeDoc) {
              const iframeLogin = this.isLoginPage(iframeDoc);
              if (iframeLogin.isLogin) {
                result.iframe = getUniqueSelector(iframe);
              }
            }
          } catch (e) {
            // 跨域 iframe 无法访问
          }
        }
      }

      return result;
    }
  };

  // ============ 填充 UI ============

  const fillUI = {
    /**
     * 显示填充提示（提醒模式）
     */
    showPrompt(matches, settings, onFill) {
      // 检查是否已经显示过
      if (document.getElementById('browserpilot-fill-prompt')) {
        return;
      }

      const timeout = (settings.prompt_timeout || 30) * 1000;

      const prompt = document.createElement('div');
      prompt.id = 'browserpilot-fill-prompt';
      prompt.innerHTML = `
        <div style="
          position: fixed;
          top: 20px;
          right: 20px;
          background: white;
          border: 2px solid #3b82f6;
          border-radius: 10px;
          padding: 16px;
          box-shadow: 0 4px 16px rgba(59, 130, 246, 0.2);
          z-index: 999999;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
          max-width: 320px;
          min-width: 260px;
        ">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
            <div style="font-weight: 700; color: #3b82f6; font-size: 14px;">🔐 BrowserPilot</div>
            <button id="bp-prompt-close" style="
              background: none;
              border: none;
              font-size: 20px;
              cursor: pointer;
              color: #94a3b8;
              padding: 0;
              width: 24px;
              height: 24px;
              line-height: 1;
            ">&times;</button>
          </div>
          <div style="margin-bottom: 12px; color: #64748b; font-size: 13px;">
            检测到登录页面，选择凭证自动填充：
          </div>
          <div id="bp-credential-list" style="max-height: 200px; overflow-y: auto;">
            ${matches.map(match => `
              <div class="bp-credential-item" data-id="${match.id}" style="
                padding: 10px 12px;
                margin-bottom: 6px;
                border: 1px solid #e2e8f0;
                border-radius: 6px;
                cursor: pointer;
                transition: all 0.15s;
              ">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                  <div style="font-weight: 600; color: #1e293b; font-size: 13px;">${this.escapeHtml(match.name)}</div>
                  <div style="font-size: 11px; color: #94a3b8; background: #f1f5f9; padding: 2px 6px; border-radius: 3px;">${match.steps ? '多步骤' : match.match_type}</div>
                </div>
                <div style="font-size: 12px; color: #64748b; margin-top: 3px;">${this.escapeHtml(match.username)}</div>
              </div>
            `).join('')}
          </div>
          ${matches.length === 0 ? `
            <div style="text-align: center; color: #94a3b8; padding: 16px; font-size: 13px;">
              当前页面没有匹配的凭证
            </div>
          ` : ''}
          <div style="margin-top: 8px; padding-top: 8px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8; text-align: center;">
            提示将在 ${Math.round(timeout / 1000)} 秒后自动消失
          </div>
        </div>
      `;

      document.body.appendChild(prompt);

      // 绑定事件
      prompt.querySelector('#bp-prompt-close').addEventListener('click', () => {
        prompt.remove();
      });

      prompt.querySelectorAll('.bp-credential-item').forEach(item => {
        item.addEventListener('mouseover', () => {
          item.style.background = '#eff6ff';
          item.style.borderColor = '#3b82f6';
        });
        item.addEventListener('mouseout', () => {
          item.style.background = 'white';
          item.style.borderColor = '#e2e8f0';
        });
        item.addEventListener('click', () => {
          const id = item.dataset.id;
          const match = matches.find(m => m.id === id);
          if (match && onFill) {
            onFill(match);
            prompt.remove();
          }
        });
      });

      // 超时后自动隐藏
      setTimeout(() => {
        if (document.body.contains(prompt)) {
          prompt.style.opacity = '0';
          prompt.style.transition = 'opacity 0.3s';
          setTimeout(() => {
            if (document.body.contains(prompt)) {
              prompt.remove();
            }
          }, 300);
        }
      }, timeout);
    },

    /**
     * 显示自动填充指示器
     */
    showAutoFillIndicator(match) {
      const indicator = document.createElement('div');
      indicator.id = 'browserpilot-autofill-indicator';
      indicator.style.cssText = `
        position: fixed;
        top: 20px;
        right: 20px;
        background: #10b981;
        color: white;
        padding: 10px 16px;
        border-radius: 6px;
        box-shadow: 0 4px 12px rgba(16, 185, 129, 0.3);
        z-index: 999999;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        font-size: 13px;
        font-weight: 500;
        display: flex;
        align-items: center;
        gap: 8px;
      `;
      indicator.innerHTML = `
        <span>✓</span>
        <span>正在自动填充「${this.escapeHtml(match.name)}」${match.steps ? ` (${match.steps.length} 步骤)` : ''}</span>
      `;
      document.body.appendChild(indicator);

      setTimeout(() => {
        if (document.body.contains(indicator)) {
          indicator.style.opacity = '0';
          indicator.style.transition = 'opacity 0.3s';
          setTimeout(() => {
            if (document.body.contains(indicator)) {
              indicator.remove();
            }
          }, 300);
        }
      }, 3000);
    },

    escapeHtml(str) {
      if (!str) return '';
      const div = document.createElement('div');
      div.textContent = str;
      return div.innerHTML;
    }
  };

  // ============ 填充执行引擎 ============

  /**
   * 获取填充的根文档（支持 iframe）
   */
  function getFillRoot(match) {
    if (match.iframe) {
      try {
        const iframeEl = document.querySelector(match.iframe);
        if (iframeEl && iframeEl.contentDocument) {
          return iframeEl.contentDocument;
        }
      } catch (e) {
        console.warn('[BrowserPilot] Cannot access iframe:', e.message);
      }
    }
    return document;
  }

  /**
   * 填充单个字段（支持多种匹配模式）
   * @param {Document|Element} root - 根文档
   * @param {object|string} fieldConfig - 字段配置（新格式）或选择器（旧格式）
   * @param {string} value - 要填充的值
   */
  function fillField(root, fieldConfig, value) {
    let el;

    // 兼容旧格式（直接传选择器字符串）
    if (typeof fieldConfig === 'string' || Array.isArray(fieldConfig)) {
      el = findElementByCSS(fieldConfig, root);
    } else {
      el = findElementByConfig(fieldConfig, root);
    }

    if (!el) {
      console.warn('[BrowserPilot] Field not found:', fieldConfig);
      return false;
    }

    if (el.tagName === 'SELECT') {
      el.value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.type === 'checkbox') {
      el.checked = !!value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.type === 'radio') {
      el.checked = true;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      simulateInput(el, value);
    }

    return true;
  }

  /**
   * 执行单步填充（支持新格式的 credential_sets）
   */
  async function executeSimpleFill(match, root) {
    const results = { fields: [], auto_actions: [] };

    // 新格式：使用 credential_sets
    if (match.credential_sets && Array.isArray(match.credential_sets) && match.credential_sets.length > 0) {
      const defaultSet = match.credential_sets.find(s => s.is_default) || match.credential_sets[0];
      
      if (defaultSet.fields && Array.isArray(defaultSet.fields)) {
        for (const field of defaultSet.fields) {
          const fieldResult = {
            name: field.name,
            label: field.label,
            success: false
          };

          if (field.value !== undefined && field.value !== '') {
            fieldResult.success = fillField(root, field, field.value);
          }

          results.fields.push(fieldResult);
        }
      }
    } else {
      // 旧格式：使用 username/password 和 selectors
      const selectors = match.selectors || {};

      if (selectors.username) {
        results.fields.push({
          name: 'username',
          label: '用户名',
          success: fillField(root, selectors.username, match.username)
        });
      }

      if (selectors.password) {
        results.fields.push({
          name: 'password',
          label: '密码',
          success: fillField(root, selectors.password, match.password)
        });
      }

      // 旧格式的额外字段
      if (match.extra_fields && Array.isArray(match.extra_fields)) {
        for (const field of match.extra_fields) {
          if (field.selector && field.value !== undefined) {
            results.fields.push({
              name: field.name,
              label: field.name,
              success: fillField(root, field.selector, field.value)
            });
          }
        }
      }
    }

    // 执行自动操作（新格式）
    if (match.auto_actions && Array.isArray(match.auto_actions)) {
      for (const action of match.auto_actions) {
        const actionResult = {
          name: action.name,
          type: action.type,
          success: false
        };

        if (action.delay) {
          await sleep(action.delay);
        }

        if (action.type === 'click') {
          const el = findElementByConfig(action, root);
          if (el) {
            el.click();
            actionResult.success = true;
          }
        } else if (action.type === 'submit') {
          const el = findElementByConfig(action, root);
          if (el) {
            const form = el.closest('form');
            if (form) {
              form.submit();
              actionResult.success = true;
            }
          }
        } else if (action.type === 'wait') {
          // wait 类型不需要执行操作，只是延迟
          actionResult.success = true;
        }

        results.auto_actions.push(actionResult);
      }
    }

    // 旧格式的自动提交
    if (match.auto_submit && !match.auto_actions && match.selectors?.submit) {
      await sleep(500);
      const submitEl = findElementByCSS(match.selectors.submit, root);
      if (submitEl) {
        submitEl.click();
        results.auto_actions.push({
          name: '提交',
          type: 'click',
          success: true
        });
      }
    }

    return results;
  }

  /**
   * 执行多步骤填充
   */
  async function executeStepsFill(match, root) {
    const steps = match.steps || [];
    const results = [];

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepResult = { step: i + 1, name: step.name || `步骤 ${i + 1}`, fields: {}, action: false };

      console.log(`[BrowserPilot] Executing step ${i + 1}/${steps.length}: ${step.name || ''}`);

      // 等待目标元素出现
      if (step.wait_for) {
        const el = await waitForElement(step.wait_for, root, step.wait_timeout || 5000);
        if (!el) {
          console.warn(`[BrowserPilot] Step ${i + 1}: wait_for element not found:`, step.wait_for);
          stepResult.error = `等待元素超时: ${step.wait_for}`;
          results.push(stepResult);
          break;
        }
      }

      // 填充字段
      if (step.fields) {
        for (const [fieldType, selector] of Object.entries(step.fields)) {
          let value;
          if (fieldType === 'username') value = match.username;
          else if (fieldType === 'password') value = match.password;
          else value = match[fieldType]; // 支持自定义字段

          if (value !== undefined) {
            stepResult.fields[fieldType] = fillField(root, selector, value);
          }
        }
      }

      // 填充额外字段（步骤级别）
      if (step.extra_fields && Array.isArray(step.extra_fields)) {
        for (const field of step.extra_fields) {
          if (field.selector && field.value !== undefined) {
            stepResult.fields[field.name || 'extra'] = fillField(root, field.selector, field.value);
          }
        }
      }

      // 执行动作
      if (step.action) {
        await sleep(step.wait_before_action || 300);
        const actionEl = findElement(step.action.selector, root);
        if (actionEl) {
          if (step.action.type === 'click' || !step.action.type) {
            actionEl.click();
          } else if (step.action.type === 'submit') {
            actionEl.closest('form')?.submit();
          }
          stepResult.action = true;
        } else {
          console.warn(`[BrowserPilot] Step ${i + 1}: action element not found:`, step.action.selector);
        }
      }

      // 等待步骤间延迟
      if (step.wait_after) {
        await sleep(step.wait_after);
      } else if (step.action) {
        await sleep(500); // 默认等待动作执行
      }

      results.push(stepResult);
    }

    return results;
  }

  /**
   * 主填充入口
   */
  async function executeFill(match, testOnly = false) {
    const root = getFillRoot(match);

    try {
      let results;

      if (match.steps && match.steps.length > 0) {
        // 多步骤模式
        results = await executeStepsFill(match, root);
      } else {
        // 单步模式
        results = await executeSimpleFill(match, root);
      }

      return { success: true, results };
    } catch (err) {
      console.error('[BrowserPilot] Fill error:', err);
      return { success: false, error: err.message };
    }
  }

  // ============ 主逻辑 ============

  async function detectAndFill() {
    // 等待页面加载完成
    if (document.readyState === 'loading') {
      await new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve));
    }

    // 检测是否为登录页面
    const detection = loginDetector.isLoginPage();
    if (!detection.isLogin) {
      return;
    }

    console.log('[BrowserPilot] 检测到登录页面:', location.href);

    const currentUrl = window.location.href;

    try {
      // 向 background 请求匹配的凭证和设置
      const response = await chrome.runtime.sendMessage({
        action: 'GET_CREDENTIALS_FOR_PAGE',
        url: currentUrl
      });

      if (!response || !response.matches || response.matches.length === 0) {
        console.log('[BrowserPilot] 当前页面没有匹配的凭证');
        return;
      }

      const matches = response.matches;
      const settings = response.settings || {};

      // 检查全局设置是否启用自动检测
      if (settings.auto_detect_login === false) {
        console.log('[BrowserPilot] 自动检测已禁用');
        return;
      }

      // 分离自动填充和提醒模式的凭证
      const autoMatches = matches.filter(m => m.fill_mode === 'auto');
      const promptMatches = matches.filter(m => m.fill_mode === 'prompt');

      // 处理自动填充模式的凭证
      if (autoMatches.length > 0) {
        const autoMatch = autoMatches[0];
        console.log('[BrowserPilot] 自动填充模式:', autoMatch.name);

        fillUI.showAutoFillIndicator(autoMatch);
        await executeFill(autoMatch);
        return;
      }

      // 处理提醒模式的凭证
      if (promptMatches.length > 0) {
        console.log('[BrowserPilot] 提醒模式，显示选择提示');

        fillUI.showPrompt(promptMatches, settings, async (match) => {
          try {
            const fillResult = await executeFill(match);

            if (fillResult.success) {
              showSuccessMessage(`已填充「${match.name}」`);
            } else {
              showErrorMessage(`填充失败: ${fillResult.error}`);
            }
          } catch (err) {
            console.error('[BrowserPilot] 填充失败:', err);
            showErrorMessage(`填充失败: ${err.message}`);
          }
        });
      }
    } catch (err) {
      console.error('[BrowserPilot] 获取凭证失败:', err);
    }
  }

  // 显示成功消息
  function showSuccessMessage(message) {
    const toast = document.createElement('div');
    toast.style.cssText = `
      position: fixed;
      top: 20px;
      right: 20px;
      background: #10b981;
      color: white;
      padding: 12px 20px;
      border-radius: 6px;
      box-shadow: 0 4px 12px rgba(16, 185, 129, 0.3);
      z-index: 999999;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 14px;
      font-weight: 500;
    `;
    toast.textContent = `✓ ${message}`;
    document.body.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.3s';
      setTimeout(() => toast.remove(), 300);
    }, 2000);
  }

  // 显示错误消息
  function showErrorMessage(message) {
    const toast = document.createElement('div');
    toast.style.cssText = `
      position: fixed;
      top: 20px;
      right: 20px;
      background: #ef4444;
      color: white;
      padding: 12px 20px;
      border-radius: 6px;
      box-shadow: 0 4px 12px rgba(239, 68, 68, 0.3);
      z-index: 999999;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 14px;
      font-weight: 500;
    `;
    toast.textContent = `✗ ${message}`;
    document.body.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.3s';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  // 启动登录检测
  detectAndFill();

  // ============ 消息监听 ============

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg.action) {
      case 'ping':
        sendResponse({ pong: true, url: location.href });
        break;

      case 'getDOM':
        const dom = getDOM(msg.selector, msg.depth);
        sendResponse(dom);
        break;

      case 'executeJS':
        try {
          const result = new Function(msg.code)();
          sendResponse({ success: true, result });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
        break;

      case 'getMeta':
        sendResponse({
          url: location.href,
          title: document.title,
          charset: document.characterSet,
          referrer: document.referrer,
          cookies: document.cookie,
          userAgent: navigator.userAgent,
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight
          }
        });
        break;

      case 'fillCredentials':
        // 填充凭证（由 background 转发）
        (async () => {
          try {
            const result = await executeFill(msg.credential || msg);
            sendResponse(result);
          } catch (err) {
            sendResponse({ success: false, error: err.message });
          }
        })();
        return true; // 异步响应

      case 'testFill':
        // 测试填充（不提交）
        (async () => {
          try {
            const result = await executeFill(msg.credential, true);
            sendResponse(result);
          } catch (err) {
            sendResponse({ success: false, error: err.message });
          }
        })();
        return true; // 异步响应

      case 'detectLoginForm':
        // 自动检测登录表单
        try {
          const detection = loginDetector.detectLoginForm();
          sendResponse({ success: true, detection });
        } catch (err) {
          sendResponse({ success: false, error: err.message });
        }
        break;
    }
    return true;
  });

  /**
   * 获取 DOM 内容
   */
  function getDOM(selector = 'body', depth = -1) {
    const el = document.querySelector(selector);
    if (!el) {
      return { error: `Element not found: ${selector}` };
    }

    function serialize(node, currentDepth) {
      if (depth >= 0 && currentDepth > depth) {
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
      outerHTML: el.outerHTML.substring(0, 100000),
      title: document.title,
      url: location.href
    };
  }

  // 通知 Background 页面已加载
  chrome.runtime.sendMessage({
    action: 'pageLoaded',
    url: location.href,
    title: document.title
  });
})();
