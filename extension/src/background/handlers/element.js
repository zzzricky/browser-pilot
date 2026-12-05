/**
 * Element Handler - 元素交互指令
 * 支持元素点击、输入、选择、悬停、拖拽、属性操作等
 */

export class ElementHandler {
  /**
   * 点击元素
   */
  async click(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          element.click();
          return {
            success: true,
            clicked: true,
            tagName: element.tagName,
            text: element.innerText?.substring(0, 100)
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 输入文本
   */
  async input(payload) {
    const { tabId, selector, value, clear = true } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    if (value === undefined) {
      throw new Error('value is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector, value, clear) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          // 聚焦元素
          element.focus();
          
          // 清空现有值
          if (clear) {
            element.value = '';
          }
          
          // 设置新值
          element.value = value;
          
          // 触发事件
          element.dispatchEvent(new Event('input', { bubbles: true }));
          element.dispatchEvent(new Event('change', { bubbles: true }));
          
          return {
            success: true,
            inputted: true,
            value: element.value,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector, value, clear],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 选择下拉选项
   */
  async select(payload) {
    const { tabId, selector, value } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    if (value === undefined) {
      throw new Error('value is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector, value) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          if (element.tagName !== 'SELECT') {
            return { success: false, error: 'Element is not a SELECT' };
          }
          
          element.value = value;
          element.dispatchEvent(new Event('change', { bubbles: true }));
          
          return {
            success: true,
            selected: true,
            value: element.value,
            selectedIndex: element.selectedIndex
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector, value],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 悬停在元素上
   */
  async hover(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          // 触发鼠标进入和悬停事件
          element.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
          element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
          
          return {
            success: true,
            hovered: true,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 拖拽元素
   */
  async drag(payload) {
    const { tabId, sourceSelector, targetSelector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!sourceSelector || !targetSelector) {
      throw new Error('sourceSelector and targetSelector are required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (sourceSelector, targetSelector) => {
        try {
          const source = document.querySelector(sourceSelector);
          const target = document.querySelector(targetSelector);
          
          if (!source) {
            return { success: false, error: `Source element not found: ${sourceSelector}` };
          }
          if (!target) {
            return { success: false, error: `Target element not found: ${targetSelector}` };
          }
          
          // 创建拖拽事件
          const dataTransfer = new DataTransfer();
          
          source.dispatchEvent(new DragEvent('dragstart', {
            bubbles: true,
            dataTransfer
          }));
          
          target.dispatchEvent(new DragEvent('dragenter', {
            bubbles: true,
            dataTransfer
          }));
          
          target.dispatchEvent(new DragEvent('dragover', {
            bubbles: true,
            dataTransfer
          }));
          
          target.dispatchEvent(new DragEvent('drop', {
            bubbles: true,
            dataTransfer
          }));
          
          source.dispatchEvent(new DragEvent('dragend', {
            bubbles: true,
            dataTransfer
          }));
          
          return {
            success: true,
            dragged: true,
            source: sourceSelector,
            target: targetSelector
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [sourceSelector, targetSelector],
      world: 'MAIN'
    });

    return {
      tabId,
      sourceSelector,
      targetSelector,
      result: results[0]?.result
    };
  }

  /**
   * 获取元素属性
   */
  async getAttribute(payload) {
    const { tabId, selector, attribute } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    if (!attribute) {
      throw new Error('attribute is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector, attribute) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          const value = element.getAttribute(attribute);
          return {
            success: true,
            attribute: attribute,
            value: value,
            exists: value !== null
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector, attribute],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 设置元素属性
   */
  async setAttribute(payload) {
    const { tabId, selector, attribute, value } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    if (!attribute) {
      throw new Error('attribute is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector, attribute, value) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          element.setAttribute(attribute, value);
          return {
            success: true,
            attribute: attribute,
            value: value,
            set: true
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector, attribute, value || ''],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 获取元素值
   */
  async getValue(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          return {
            success: true,
            value: element.value,
            tagName: element.tagName,
            type: element.type
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 设置元素值
   */
  async setValue(payload) {
    const { tabId, selector, value } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    if (value === undefined) {
      throw new Error('value is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector, value) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          element.value = value;
          element.dispatchEvent(new Event('input', { bubbles: true }));
          element.dispatchEvent(new Event('change', { bubbles: true }));
          
          return {
            success: true,
            value: element.value,
            set: true
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector, value],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 聚焦元素
   */
  async focus(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          element.focus();
          return {
            success: true,
            focused: true,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }

  /**
   * 取消聚焦
   */
  async blur(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!selector) {
      throw new Error('selector is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          const element = document.querySelector(selector);
          if (!element) {
            return { success: false, error: `Element not found: ${selector}` };
          }
          
          element.blur();
          return {
            success: true,
            blurred: true,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [selector],
      world: 'MAIN'
    });

    return {
      tabId,
      selector,
      result: results[0]?.result
    };
  }
}
