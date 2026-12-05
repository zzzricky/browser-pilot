/**
 * Downloads Handler - 下载管理指令
 * 支持查询、暂停、恢复、取消下载
 */

export class DownloadsHandler {
  /**
   * 查询下载列表
   * @param {Object} payload
   * @param {string} payload.query - 搜索关键词（可选）
   * @param {string} payload.state - 状态过滤：in_progress | interrupted | complete（可选）
   * @param {boolean} payload.orderByStartTime - 按开始时间排序（可选，默认 true）
   * @param {boolean} payload.orderByDescending - 降序排列（可选，默认 true）
   * @param {number} payload.limit - 最大结果数（可选，默认 50）
   */
  async search(payload = {}) {
    const { query, state, orderByStartTime = true, orderByDescending = true, limit = 50 } = payload;

    const queryInfo = {
      orderBy: [orderByDescending ? '-startTime' : 'startTime']
    };

    // Chrome 新版把 DownloadQuery.query 定义为「字符串数组」，
    // 传字符串会直接抛 Invalid type: expected array, found string（带关键词搜索全挂）。
    // 这里统一归一成数组；同时兼容调用方已传数组的情况。
    if (query) queryInfo.query = Array.isArray(query) ? query : [query];
    if (state) queryInfo.state = state;

    const downloads = await chrome.downloads.search(queryInfo);

    return {
      count: downloads.length,
      downloads: downloads.slice(0, limit).map(d => ({
        id: d.id,
        url: d.url,
        filename: d.filename,
        mime: d.mime,
        state: d.state,
        paused: d.paused,
        error: d.error,
        startTime: new Date(d.startTime).toISOString(),
        endTime: d.endTime ? new Date(d.endTime).toISOString() : null,
        totalBytes: d.totalBytes,
        bytesReceived: d.bytesReceived,
        exists: d.exists,
        byExtensionId: d.byExtensionId,
        referrer: d.referrer
      }))
    };
  }

  /**
   * 暂停下载
   * @param {Object} payload
   * @param {number} payload.downloadId - 下载 ID（必填）
   */
  async pause(payload) {
    const { downloadId } = payload;

    if (downloadId === undefined) {
      throw new Error('downloadId is required');
    }

    await chrome.downloads.pause(downloadId);
    return { success: true, downloadId, action: 'paused' };
  }

  /**
   * 恢复下载
   * @param {Object} payload
   * @param {number} payload.downloadId - 下载 ID（必填）
   */
  async resume(payload) {
    const { downloadId } = payload;

    if (downloadId === undefined) {
      throw new Error('downloadId is required');
    }

    await chrome.downloads.resume(downloadId);
    return { success: true, downloadId, action: 'resumed' };
  }

  /**
   * 取消下载
   * @param {Object} payload
   * @param {number} payload.downloadId - 下载 ID（必填）
   */
  async cancel(payload) {
    const { downloadId } = payload;

    if (downloadId === undefined) {
      throw new Error('downloadId is required');
    }

    await chrome.downloads.cancel(downloadId);
    return { success: true, downloadId, action: 'cancelled' };
  }

  /**
   * 打开下载文件所在目录
   * @param {Object} payload
   * @param {number} payload.downloadId - 下载 ID（必填）
   */
  async showInFolder(payload) {
    const { downloadId } = payload;

    if (downloadId === undefined) {
      throw new Error('downloadId is required');
    }

    chrome.downloads.show(downloadId);
    return { success: true, downloadId, action: 'showInFolder' };
  }

  /**
   * 打开下载目录
   * @param {Object} payload
   * @param {string} payload.id - 下载 ID（可选，不填则打开默认下载目录）
   */
  async openDirectory(payload) {
    const { id } = payload;

    if (id) {
      // 如果提供了下载ID，显示该文件所在目录
      chrome.downloads.show(parseInt(id));
      return { success: true, downloadId: id, action: 'openDirectory' };
    } else {
      // 否则打开默认下载目录
      // 通过创建一个指向下载目录的标签页来打开
      const downloadDir = 'chrome://downloads/';
      await chrome.tabs.create({ url: downloadDir });
      return { success: true, action: 'openDefaultDirectory' };
    }
  }

  /**
   * 清除下载记录
   * @param {Object} payload
   * @param {string} payload.state - 要清除的状态：complete | interrupted（必填）
   */
  async erase(payload) {
    const { state } = payload;

    if (!state) {
      throw new Error('state is required (complete or interrupted)');
    }

    const erasedIds = await chrome.downloads.erase({ state });
    return { success: true, erasedCount: erasedIds.length, state };
  }
}
