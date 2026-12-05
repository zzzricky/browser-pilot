/**
 * Form Handler - 表单操作指令
 * 支持表单提交、重置、批量填充、获取值等
 */

export class FormHandler {
  /**
   * 提交表单
   */
  async submit(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          let form;
          if (selector) {
            form = document.querySelector(selector);
            if (!form) {
              return { success: false, error: `Form not found: ${selector}` };
            }
          } else {
            // 查找第一个表单
            form = document.querySelector('form');
            if (!form) {
              return { success: false, error: 'No form found on page' };
            }
          }
          
          if (form.tagName !== 'FORM') {
            return { success: false, error: 'Element is not a FORM' };
          }
          
          form.submit();
          
          return {
            success: true,
            submitted: true,
            action: form.action,
            method: form.method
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
   * 重置表单
   */
  async reset(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          let form;
          if (selector) {
            form = document.querySelector(selector);
            if (!form) {
              return { success: false, error: `Form not found: ${selector}` };
            }
          } else {
            form = document.querySelector('form');
            if (!form) {
              return { success: false, error: 'No form found on page' };
            }
          }
          
          if (form.tagName !== 'FORM') {
            return { success: false, error: 'Element is not a FORM' };
          }
          
          form.reset();
          
          return {
            success: true,
            reset: true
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
   * 批量填充表单
   */
  async fill(payload) {
    const { tabId, data, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!data || typeof data !== 'object') {
      throw new Error('data object is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (data, selector) => {
        try {
          let form;
          if (selector) {
            form = document.querySelector(selector);
            if (!form) {
              return { success: false, error: `Form not found: ${selector}` };
            }
          } else {
            form = document.querySelector('form');
          }
          
          const filled = [];
          const errors = [];
          
          // 遍历数据对象
          for (const [name, value] of Object.entries(data)) {
            try {
              // 查找表单元素
              let element = form ? form.querySelector(`[name="${name}"]`) : document.querySelector(`[name="${name}"]`);
              
              if (!element) {
                // 尝试使用 ID
                element = document.getElementById(name);
              }
              
              if (!element) {
                errors.push({ name, error: 'Element not found' });
                continue;
              }
              
              // 设置值
              element.value = value;
              element.dispatchEvent(new Event('input', { bubbles: true }));
              element.dispatchEvent(new Event('change', { bubbles: true }));
              
              filled.push({ name, value });
            } catch (e) {
              errors.push({ name, error: e.message });
            }
          }
          
          return {
            success: true,
            filled: filled,
            errors: errors,
            total: Object.keys(data).length
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [data, selector || null],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 获取表单所有值
   */
  async getValues(payload) {
    const { tabId, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (selector) => {
        try {
          let form;
          if (selector) {
            form = document.querySelector(selector);
            if (!form) {
              return { success: false, error: `Form not found: ${selector}` };
            }
          } else {
            form = document.querySelector('form');
            if (!form) {
              return { success: false, error: 'No form found on page' };
            }
          }
          
          if (form.tagName !== 'FORM') {
            return { success: false, error: 'Element is not a FORM' };
          }
          
          // 获取所有表单元素
          const elements = form.elements;
          const values = {};
          
          for (let i = 0; i < elements.length; i++) {
            const element = elements[i];
            const name = element.name || element.id;
            
            if (!name) continue;
            
            // 处理不同类型的元素
            if (element.type === 'checkbox' || element.type === 'radio') {
              if (element.checked) {
                values[name] = element.value;
              }
            } else if (element.type === 'select-multiple') {
              const selected = [];
              for (let j = 0; j < element.options.length; j++) {
                if (element.options[j].selected) {
                  selected.push(element.options[j].value);
                }
              }
              values[name] = selected;
            } else {
              values[name] = element.value;
            }
          }
          
          return {
            success: true,
            values: values,
            count: Object.keys(values).length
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
}
