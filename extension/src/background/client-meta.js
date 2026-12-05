/**
 * 客户端元信息
 *
 * 所有发往服务器的请求都带上扩展版本号，服务端据此记录与后续做强制升级。
 */

/** 当前扩展版本（来自 manifest） */
export function getClientVersion() {
  try {
    const manifest = chrome.runtime.getManifest();
    return manifest && manifest.version ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 请求头：客户端版本 */
export function clientVersionHeaders(extra = {}) {
  return { ...extra, 'X-BP-Client-Version': getClientVersion() };
}

export default { getClientVersion, clientVersionHeaders };
