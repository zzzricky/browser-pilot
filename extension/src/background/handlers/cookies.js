/**
 * Cookie Handler - Cookie 管理指令
 * 支持获取、设置、删除 Cookie
 */

export class CookieHandler {
  /**
   * 获取 Cookie
   * @param {Object} payload
   * @param {string} payload.url - 获取指定 URL 的 Cookie（可选）
   * @param {string} payload.domain - 获取指定域名的 Cookie（可选）
   * @param {string} payload.name - 获取指定名称的 Cookie（可选）
   * @param {string} payload.storeId - 获取指定 Cookie Store 的 Cookie（可选）
   */
  async get(payload = {}) {
    const { url, domain, name, storeId } = payload;

    const queryInfo = {};
    if (url) queryInfo.url = url;
    if (domain) queryInfo.domain = domain;
    if (name) queryInfo.name = name;
    if (storeId) queryInfo.storeId = storeId;

    const cookies = await chrome.cookies.getAll(queryInfo);

    return {
      count: cookies.length,
      cookies: cookies.map(c => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        expires: c.expirationDate ? new Date(c.expirationDate * 1000).toISOString() : 'Session',
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite,
        storeId: c.storeId
      }))
    };
  }

  /**
   * 设置 Cookie
   * @param {Object} payload
   * @param {string} payload.url - Cookie 的 URL（必填）
   * @param {string} payload.name - Cookie 名称（必填）
   * @param {string} payload.value - Cookie 值（必填）
   * @param {string} payload.domain - Cookie 域名（可选）
   * @param {string} payload.path - Cookie 路径（可选，默认 /）
   * @param {boolean} payload.secure - 是否仅 HTTPS（可选）
   * @param {boolean} payload.httpOnly - 是否 HttpOnly（可选）
   * @param {string} payload.sameSite - SameSite 策略（可选）
   * @param {number} payload.expirationDate - 过期时间（Unix 时间戳，可选）
   */
  async set(payload) {
    const { url, name, value, domain, path, secure, httpOnly, sameSite, expirationDate } = payload;

    if (!url || !name || value === undefined) {
      throw new Error('url, name, and value are required');
    }

    const cookieDetails = { url, name, value };
    if (domain) cookieDetails.domain = domain;
    if (path) cookieDetails.path = path;
    if (secure !== undefined) cookieDetails.secure = secure;
    if (httpOnly !== undefined) cookieDetails.httpOnly = httpOnly;
    if (sameSite) cookieDetails.sameSite = sameSite;
    if (expirationDate) cookieDetails.expirationDate = expirationDate;

    const cookie = await chrome.cookies.set(cookieDetails);

    return {
      success: true,
      cookie: {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        expires: cookie.expirationDate ? new Date(cookie.expirationDate * 1000).toISOString() : 'Session'
      }
    };
  }

  /**
   * 删除 Cookie
   * @param {Object} payload
   * @param {string} payload.url - Cookie 的 URL（必填）
   * @param {string} payload.name - Cookie 名称（必填）
   * @param {string} payload.storeId - Cookie Store ID（可选）
   */
  async remove(payload) {
    const { url, name, storeId } = payload;

    if (!url || !name) {
      throw new Error('url and name are required');
    }

    const details = { url, name };
    if (storeId) details.storeId = storeId;

    const result = await chrome.cookies.remove(details);

    return {
      success: true,
      removed: {
        name: result?.name || name,
        url: url
      }
    };
  }
}
