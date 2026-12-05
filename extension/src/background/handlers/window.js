/**
 * Window Handler - 窗口管理指令
 * 支持窗口创建、调整大小、移动位置、最小化/最大化等操作
 */

export class WindowHandler {
  constructor() {
    // 记录 Agent 管理的窗口
    this.managedWindows = new Set();
  }

  /**
   * 创建新窗口
   */
  async create(payload) {
    const { 
      url = 'about:blank', 
      width, 
      height, 
      left, 
      top, 
      incognito = false,
      // 默认不抢焦点：Agent 建的窗口不应盖到用户当前工作窗口前面
      focused = false,
      type = 'normal'
    } = payload;

    const createData = {
      url,
      focused,
      type,
      incognito
    };

    // 可选参数
    if (width) createData.width = width;
    if (height) createData.height = height;
    if (left) createData.left = left;
    if (top) createData.top = top;

    const window = await chrome.windows.create(createData);
    
    // 记录管理的窗口
    this.managedWindows.add(window.id);

    return {
      windowId: window.id,
      tabs: window.tabs?.map(tab => ({
        id: tab.id,
        url: tab.url,
        title: tab.title
      })) || [],
      width: window.width,
      height: window.height,
      left: window.left,
      top: window.top,
      focused: window.focused,
      incognito: window.incognito,
      type: window.type,
      state: window.state,
      managed: true
    };
  }

  /**
   * 获取窗口信息
   */
  async getInfo(payload) {
    const { windowId } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    const window = await chrome.windows.get(windowId, { populate: true });

    return {
      windowId: window.id,
      tabs: window.tabs?.map(tab => ({
        id: tab.id,
        url: tab.url,
        title: tab.title,
        active: tab.active
      })) || [],
      width: window.width,
      height: window.height,
      left: window.left,
      top: window.top,
      focused: window.focused,
      incognito: window.incognito,
      type: window.type,
      state: window.state,
      managed: this.managedWindows.has(window.id)
    };
  }

  /**
   * 列出所有窗口
   */
  async list() {
    const windows = await chrome.windows.getAll({ populate: true });

    return windows.map(window => ({
      windowId: window.id,
      tabCount: window.tabs?.length || 0,
      width: window.width,
      height: window.height,
      left: window.left,
      top: window.top,
      focused: window.focused,
      incognito: window.incognito,
      type: window.type,
      state: window.state,
      managed: this.managedWindows.has(window.id)
    }));
  }

  /**
   * 调整窗口大小
   */
  async resize(payload) {
    const { windowId, width, height } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    if (!width && !height) {
      throw new Error('At least one of width or height is required');
    }

    const updateData = {};
    if (width) updateData.width = width;
    if (height) updateData.height = height;

    const window = await chrome.windows.update(windowId, updateData);

    return {
      windowId: window.id,
      width: window.width,
      height: window.height,
      resized: true
    };
  }

  /**
   * 移动窗口位置
   */
  async move(payload) {
    const { windowId, left, top } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    if (left === undefined && top === undefined) {
      throw new Error('At least one of left or top is required');
    }

    const updateData = {};
    if (left !== undefined) updateData.left = left;
    if (top !== undefined) updateData.top = top;

    const window = await chrome.windows.update(windowId, updateData);

    return {
      windowId: window.id,
      left: window.left,
      top: window.top,
      moved: true
    };
  }

  /**
   * 聚焦窗口
   */
  async focus(payload) {
    const { windowId } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    const window = await chrome.windows.update(windowId, { focused: true });

    return {
      windowId: window.id,
      focused: true
    };
  }

  /**
   * 最小化窗口
   */
  async minimize(payload) {
    const { windowId } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    const window = await chrome.windows.update(windowId, { state: 'minimized' });

    return {
      windowId: window.id,
      state: window.state,
      minimized: true
    };
  }

  /**
   * 最大化窗口
   */
  async maximize(payload) {
    const { windowId } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    const window = await chrome.windows.update(windowId, { state: 'maximized' });

    return {
      windowId: window.id,
      state: window.state,
      maximized: true
    };
  }

  /**
   * 恢复窗口（从最小化/最大化状态）
   */
  async restore(payload) {
    const { windowId } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    const window = await chrome.windows.update(windowId, { state: 'normal' });

    return {
      windowId: window.id,
      state: window.state,
      restored: true
    };
  }

  /**
   * 关闭窗口
   */
  async close(payload) {
    const { windowId, force = false } = payload;

    if (!windowId) {
      throw new Error('windowId is required');
    }

    // 检查是否是 Agent 管理的窗口
    const isManaged = this.managedWindows.has(windowId);
    
    if (!isManaged && !force) {
      throw new Error('Cannot close user windows - set force:true to override');
    }

    await chrome.windows.remove(windowId);
    this.managedWindows.delete(windowId);

    return {
      windowId,
      closed: true,
      wasManaged: isManaged
    };
  }

  /**
   * 获取 Agent 管理的窗口列表
   */
  async listManaged() {
    const managedWindowsList = [];
    
    for (const windowId of this.managedWindows) {
      try {
        const window = await chrome.windows.get(windowId, { populate: true });
        managedWindowsList.push({
          windowId: window.id,
          tabCount: window.tabs?.length || 0,
          width: window.width,
          height: window.height,
          left: window.left,
          top: window.top,
          focused: window.focused,
          state: window.state
        });
      } catch (err) {
        // 窗口已关闭，清理记录
        this.managedWindows.delete(windowId);
      }
    }

    return managedWindowsList;
  }

  /**
   * 关闭所有 Agent 管理的窗口
   */
  async closeAllManaged() {
    const windowIds = Array.from(this.managedWindows);
    
    if (windowIds.length === 0) {
      return { closed: 0, message: 'No managed windows to close' };
    }

    for (const windowId of windowIds) {
      try {
        await chrome.windows.remove(windowId);
      } catch (err) {
        // 窗口可能已关闭
      }
    }
    
    this.managedWindows.clear();

    return { closed: windowIds.length, windowIds };
  }
}
