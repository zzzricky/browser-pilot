/**
 * Input Handler - 键盘/鼠标输入指令
 * 支持键盘按键、组合键、鼠标点击、移动、拖拽等
 */

export class InputHandler {
  /**
   * 按键
   */
  async press(payload) {
    const { tabId, key, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!key) {
      throw new Error('key is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (key, selector) => {
        try {
          let element = document.activeElement;
          if (selector) {
            element = document.querySelector(selector);
            if (!element) {
              return { success: false, error: `Element not found: ${selector}` };
            }
            element.focus();
          }
          
          // 创建键盘事件
          const event = new KeyboardEvent('keydown', {
            key: key,
            code: key,
            keyCode: key.charCodeAt(0),
            bubbles: true,
            cancelable: true
          });
          
          element.dispatchEvent(event);
          
          // 触发 keyup
          const upEvent = new KeyboardEvent('keyup', {
            key: key,
            code: key,
            keyCode: key.charCodeAt(0),
            bubbles: true,
            cancelable: true
          });
          
          element.dispatchEvent(upEvent);
          
          return {
            success: true,
            pressed: true,
            key: key,
            element: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [key, selector || null],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 输入文本（模拟键盘输入）
   */
  async type(payload) {
    const { tabId, text, selector, delay = 0 } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!text) {
      throw new Error('text is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (text, selector, delay) => {
        try {
          let element = document.activeElement;
          if (selector) {
            element = document.querySelector(selector);
            if (!element) {
              return { success: false, error: `Element not found: ${selector}` };
            }
            element.focus();
          }
          
          // 清空现有值
          if (element.value !== undefined) {
            element.value = '';
          }
          
          // 逐字符输入
          for (let i = 0; i < text.length; i++) {
            const char = text[i];
            
            const downEvent = new KeyboardEvent('keydown', {
              key: char,
              bubbles: true,
              cancelable: true
            });
            element.dispatchEvent(downEvent);
            
            const pressEvent = new KeyboardEvent('keypress', {
              key: char,
              bubbles: true,
              cancelable: true
            });
            element.dispatchEvent(pressEvent);
            
            // 更新值
            if (element.value !== undefined) {
              element.value += char;
            }
            
            const upEvent = new KeyboardEvent('keyup', {
              key: char,
              bubbles: true,
              cancelable: true
            });
            element.dispatchEvent(upEvent);
            
            element.dispatchEvent(new Event('input', { bubbles: true }));
          }
          
          element.dispatchEvent(new Event('change', { bubbles: true }));
          
          return {
            success: true,
            typed: true,
            length: text.length,
            value: element.value
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [text, selector || null, delay],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 组合键
   */
  async hotkey(payload) {
    const { tabId, keys, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    if (!keys || !Array.isArray(keys) || keys.length === 0) {
      throw new Error('keys array is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (keys, selector) => {
        try {
          let element = document.activeElement;
          if (selector) {
            element = document.querySelector(selector);
            if (!element) {
              return { success: false, error: `Element not found: ${selector}` };
            }
            element.focus();
          }
          
          // 按下所有键
          for (const key of keys) {
            const event = new KeyboardEvent('keydown', {
              key: key,
              bubbles: true,
              cancelable: true,
              ctrlKey: keys.includes('Control'),
              shiftKey: keys.includes('Shift'),
              altKey: keys.includes('Alt'),
              metaKey: keys.includes('Meta')
            });
            element.dispatchEvent(event);
          }
          
          // 释放所有键（反序）
          for (const key of keys.reverse()) {
            const event = new KeyboardEvent('keyup', {
              key: key,
              bubbles: true,
              cancelable: true
            });
            element.dispatchEvent(event);
          }
          
          return {
            success: true,
            hotkey: true,
            keys: keys
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [keys, selector || null],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 鼠标点击
   */
  async mouseClick(payload) {
    const { tabId, x, y, selector, button = 'left' } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y, selector, button) => {
        try {
          let element = document.elementFromPoint(x, y);
          if (selector) {
            element = document.querySelector(selector);
            if (!element) {
              return { success: false, error: `Element not found: ${selector}` };
            }
          }
          
          if (!element) {
            return { success: false, error: 'No element at coordinates' };
          }
          
          const event = new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            button: button === 'right' ? 2 : 0
          });
          
          element.dispatchEvent(event);
          
          return {
            success: true,
            clicked: true,
            x: x,
            y: y,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [x, y, selector || null, button],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 鼠标双击
   */
  async mouseDoubleClick(payload) {
    const { tabId, x, y, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y, selector) => {
        try {
          let element = document.elementFromPoint(x, y);
          if (selector) {
            element = document.querySelector(selector);
            if (!element) {
              return { success: false, error: `Element not found: ${selector}` };
            }
          }
          
          if (!element) {
            return { success: false, error: 'No element at coordinates' };
          }
          
          const event = new MouseEvent('dblclick', {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y
          });
          
          element.dispatchEvent(event);
          
          return {
            success: true,
            doubleClicked: true,
            x: x,
            y: y,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [x, y, selector || null],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 鼠标右键点击
   */
  async mouseRightClick(payload) {
    const { tabId, x, y, selector } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y, selector) => {
        try {
          let element = document.elementFromPoint(x, y);
          if (selector) {
            element = document.querySelector(selector);
            if (!element) {
              return { success: false, error: `Element not found: ${selector}` };
            }
          }
          
          if (!element) {
            return { success: false, error: 'No element at coordinates' };
          }
          
          const event = new MouseEvent('contextmenu', {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            button: 2
          });
          
          element.dispatchEvent(event);
          
          return {
            success: true,
            rightClicked: true,
            x: x,
            y: y,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [x, y, selector || null],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 鼠标移动
   */
  async mouseMove(payload) {
    const { tabId, x, y } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (x, y) => {
        try {
          const element = document.elementFromPoint(x, y);
          
          if (!element) {
            return { success: false, error: 'No element at coordinates' };
          }
          
          const event = new MouseEvent('mousemove', {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y
          });
          
          element.dispatchEvent(event);
          
          return {
            success: true,
            moved: true,
            x: x,
            y: y,
            tagName: element.tagName
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [x, y],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }

  /**
   * 鼠标拖拽
   */
  async mouseDrag(payload) {
    const { tabId, startX, startY, endX, endY } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (startX, startY, endX, endY) => {
        try {
          const startElement = document.elementFromPoint(startX, startY);
          const endElement = document.elementFromPoint(endX, endY);
          
          if (!startElement || !endElement) {
            return { success: false, error: 'No element at coordinates' };
          }
          
          // mousedown
          startElement.dispatchEvent(new MouseEvent('mousedown', {
            bubbles: true,
            clientX: startX,
            clientY: startY,
            button: 0
          }));
          
          // mousemove
          startElement.dispatchEvent(new MouseEvent('mousemove', {
            bubbles: true,
            clientX: endX,
            clientY: endY
          }));
          
          // mouseup
          endElement.dispatchEvent(new MouseEvent('mouseup', {
            bubbles: true,
            clientX: endX,
            clientY: endY,
            button: 0
          }));
          
          return {
            success: true,
            dragged: true,
            startX: startX,
            startY: startY,
            endX: endX,
            endY: endY
          };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      args: [startX, startY, endX, endY],
      world: 'MAIN'
    });

    return {
      tabId,
      result: results[0]?.result
    };
  }
}
