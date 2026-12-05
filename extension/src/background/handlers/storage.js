/**
 * Storage Handler - LocalStorage / SessionStorage 管理指令
 * 支持读取、写入、删除页面存储数据
 */

export class StorageHandler {
  /**
   * 获取页面存储数据
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID（必填）
   * @param {string} payload.type - 存储类型：localStorage 或 sessionStorage（默认 localStorage）
   * @param {string} payload.key - 指定 key（可选，不传则返回所有）
   */
  async get(payload) {
    const { tabId, type = 'localStorage', key } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (storageType, storageKey) => {
        const storage = storageType === 'sessionStorage' ? sessionStorage : localStorage;

        if (storageKey) {
          return {
            key: storageKey,
            value: storage.getItem(storageKey),
            exists: storage.getItem(storageKey) !== null
          };
        }

        const all = {};
        for (let i = 0; i < storage.length; i++) {
          const k = storage.key(i);
          all[k] = storage.getItem(k);
        }
        return { keys: Object.keys(all), data: all, count: storage.length };
      },
      args: [type, key || null]
    });

    return {
      tabId,
      type,
      data: results[0]?.result || {}
    };
  }

  /**
   * 设置页面存储数据
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID（必填）
   * @param {string} payload.type - 存储类型：localStorage 或 sessionStorage（默认 localStorage）
   * @param {string} payload.key - 键名（必填）
   * @param {string} payload.value - 键值（必填）
   */
  async set(payload) {
    const { tabId, type = 'localStorage', key, value } = payload;

    if (!tabId || !key || value === undefined) {
      throw new Error('tabId, key, and value are required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (storageType, k, v) => {
        const storage = storageType === 'sessionStorage' ? sessionStorage : localStorage;
        storage.setItem(k, v);
        return { success: true, key: k, value: storage.getItem(k) };
      },
      args: [type, key, value]
    });

    return {
      tabId,
      type,
      data: results[0]?.result || {}
    };
  }

  /**
   * 删除页面存储数据
   * @param {Object} payload
   * @param {number} payload.tabId - 标签页 ID（必填）
   * @param {string} payload.type - 存储类型：localStorage 或 sessionStorage（默认 localStorage）
   * @param {string} payload.key - 要删除的键名（必填，传 "*" 清空所有）
   */
  async remove(payload) {
    const { tabId, type = 'localStorage', key } = payload;

    if (!tabId || !key) {
      throw new Error('tabId and key are required');
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (storageType, k) => {
        const storage = storageType === 'sessionStorage' ? sessionStorage : localStorage;

        if (k === '*') {
          const count = storage.length;
          storage.clear();
          return { success: true, cleared: count };
        }

        const existed = storage.getItem(k) !== null;
        storage.removeItem(k);
        return { success: true, key: k, existed };
      },
      args: [type, key]
    });

    return {
      tabId,
      type,
      data: results[0]?.result || {}
    };
  }
}
