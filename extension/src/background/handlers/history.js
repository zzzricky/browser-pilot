/**
 * History Handler - 浏览器历史管理指令
 * 支持搜索、获取、删除浏览历史
 */

export class HistoryHandler {
  /**
   * 搜索浏览历史
   * @param {Object} payload
   * @param {string} payload.text - 搜索关键词（必填）
   * @param {number} payload.startTime - 开始时间（Unix 时间戳毫秒，可选）
   * @param {number} payload.maxResults - 最大结果数（可选，默认 100）
   */
  async search(payload) {
    const { text = '', startTime, maxResults = 100 } = payload;

    const searchInfo = {
      text,
      maxResults
    };

    if (startTime) {
      searchInfo.startTime = startTime;
    } else {
      // 默认搜索最近 7 天
      searchInfo.startTime = Date.now() - 7 * 24 * 60 * 60 * 1000;
    }

    const results = await chrome.history.search(searchInfo);

    return {
      count: results.length,
      history: results.map(item => ({
        id: item.id,
        url: item.url,
        title: item.title,
        lastVisitTime: new Date(item.lastVisitTime).toISOString(),
        visitCount: item.visitCount,
        typedCount: item.typedCount
      }))
    };
  }

  /**
   * 获取访问记录
   * @param {Object} payload
   * @param {string} payload.url - 要查询的 URL（必填）
   * @param {number} payload.startTime - 开始时间（可选）
   * @param {number} payload.endTime - 结束时间（可选）
   */
  async getVisits(payload) {
    const { url, startTime, endTime } = payload;

    if (!url) {
      throw new Error('url is required');
    }

    const queryInfo = { url };
    if (startTime) queryInfo.startTime = startTime;
    if (endTime) queryInfo.endTime = endTime;

    const visits = await chrome.history.getVisits(queryInfo);

    return {
      url,
      count: visits.length,
      visits: visits.map(v => ({
        visitId: v.visitId,
        referringVisitId: v.referringVisitId,
        visitTime: new Date(v.visitTime).toISOString(),
        transition: v.transition
      }))
    };
  }

  /**
   * 删除浏览历史
   * @param {Object} payload
   * @param {string} payload.url - 要删除的 URL（可选，与 timeRange 二选一）
   * @param {Object} payload.timeRange - 时间范围（可选）
   * @param {number} payload.timeRange.startTime - 开始时间
   * @param {number} payload.timeRange.endTime - 结束时间
   */
  async delete(payload) {
    const { url, timeRange } = payload;

    if (url) {
      await chrome.history.deleteUrl({ url });
      return { success: true, deleted: { url } };
    }

    if (timeRange) {
      await chrome.history.deleteRange({
        startTime: timeRange.startTime,
        endTime: timeRange.endTime || Date.now()
      });
      return { success: true, deleted: { timeRange } };
    }

    throw new Error('url or timeRange is required');
  }
}
