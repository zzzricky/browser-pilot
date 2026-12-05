/**
 * Export Helper - 导出工具函数
 * 提供文件下载、格式转换等功能
 */

/**
 * 将 base64 字符串转换为 Blob
 * @param {string} base64 - Base64 编码的字符串
 * @param {string} mimeType - MIME 类型
 * @returns {Blob}
 */
export function base64ToBlob(base64, mimeType) {
  const byteCharacters = atob(base64);
  const byteNumbers = new Array(byteCharacters.length);
  
  for (let i = 0; i < byteCharacters.length; i++) {
    byteNumbers[i] = byteCharacters.charCodeAt(i);
  }
  
  const byteArray = new Uint8Array(byteNumbers);
  return new Blob([byteArray], { type: mimeType });
}

/**
 * 将文本安全编码为 base64（UTF-8 安全，分块避免栈溢出）
 * Service Worker 中无法使用 FileReader，需要手动编码。
 * @param {string} text
 * @returns {string}
 */
export function textToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * 将文本转换为 data URL。
 *
 * MV3 的 Service Worker 里没有 URL.createObjectURL，
 * 因此不能用 Blob URL 传递下载内容，必须使用 data URL。
 *
 * @param {string} text
 * @param {string} [mimeType='text/plain']
 * @returns {string}
 */
export function textToDataUrl(text, mimeType = 'text/plain') {
  return `data:${mimeType};base64,${textToBase64(text)}`;
}

/**
 * 生成默认文件名
 * @param {string} type - 文件类型（screenshot, pdf, console, network）
 * @param {string} extension - 文件扩展名
 * @param {string} customName - 自定义名称（可选）
 * @returns {string}
 */
export function generateFilename(type, extension, customName = null) {
  if (customName) {
    // 确保文件名有正确的扩展名
    if (!customName.endsWith(`.${extension}`)) {
      return `${customName}.${extension}`;
    }
    return customName;
  }
  
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
  const typePrefix = {
    screenshot: 'screenshot',
    pdf: 'page',
    console: 'console-log',
    network: 'network-log'
  };
  
  return `${typePrefix[type] || type}_${timestamp}.${extension}`;
}

/**
 * 根据子文件夹和扩展名推断文件类型
 * @param {string} subfolder - 子文件夹名称
 * @param {string} extension - 文件扩展名
 * @returns {string} 文件类型
 */
function inferFileType(subfolder, extension) {
  const folder = subfolder.toLowerCase();
  
  // 根据文件夹名称推断
  if (folder.includes('screenshot')) return 'screenshot';
  if (folder.includes('pdf')) return 'pdf';
  if (folder.includes('console')) return 'console';
  if (folder.includes('network') || folder.includes('har')) return 'network';
  
  // 根据扩展名推断
  if (extension === 'pdf') return 'pdf';
  if (extension === 'har') return 'network';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension)) return 'screenshot';
  if (['json', 'txt'].includes(extension)) return 'console';
  
  // 默认
  return 'export';
}

/**
 * 下载文件到本地（静默，不弹保存对话框）
 *
 * 刻意不提供「另存为」开关：每天每个导出都弹一次文件选择框太打断人，
 * 保存后改用系统通知告知「成功 + 保存路径」，用户需要时再点通知定位文件。
 *
 * @param {string} data - 数据（base64 字符串、data URL 或 blob URL）
 * @param {string} filename - 文件名（可选）
 * @param {string} subfolder - 子文件夹（相对于默认下载目录）
 * @param {string} extension - 文件扩展名（用于生成默认文件名）
 * @param {Object} options - 下载选项
 * @param {string} options.type - 文件类型（screenshot, pdf, console, network），用于生成文件名前缀
 * @param {boolean} options.notify - 保存成功后是否发系统通知（默认 true）
 * @returns {Promise<Object>} 下载结果
 */
export async function downloadFile(data, filename = null, subfolder = 'exports', extension = 'txt', options = {}) {
  const { type = null, notify = true } = options;
  
  try {
    // 确定文件类型（用于文件名前缀）
    const fileType = type || inferFileType(subfolder, extension);
    
    // 确定最终的 filename
    const finalFilename = generateFilename(
      fileType,
      extension,
      filename
    );
    
    // 构建完整路径（子文件夹/文件名）
    const fullPath = subfolder ? `${subfolder}/${finalFilename}` : finalFilename;
    
    // 确定 URL 类型
    let downloadUrl = data;
    if (data.startsWith('data:') || data.startsWith('blob:')) {
      downloadUrl = data;
    } else {
      // 传入的是裸 base64：直接拼成 data URL。
      // 注意：Service Worker 中没有 URL.createObjectURL，
      // 不能用 Blob URL，否则会抛 "URL.createObjectURL is not a function"。
      const mimeType = getMimeType(extension);
      downloadUrl = `data:${mimeType};base64,${data}`;
    }
    
    // 使用 chrome.downloads API 下载
    // saveAs 恒为 false：静默存到默认下载目录，不打断用户
    const downloadId = await chrome.downloads.download({
      url: downloadUrl,
      filename: fullPath,
      saveAs: false
    });
    
    // 等待下载完成（可选）
    const downloadItem = await waitForDownload(downloadId);
    
    // 如果是 blob URL，清理它（Service Worker 中不存在该 API，需判断）
    if (downloadUrl.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(downloadUrl);
    }
    
    const result = {
      success: true,
      downloadId,
      // 超时但仍在下载：文件已进入队列，路径先按预期给出
      pending: downloadItem._pending === true,
      filename: downloadItem.filename || fullPath,
      fileSize: downloadItem.fileSize,
      mimeType: downloadItem.mime,
      path: downloadItem.filename || fullPath
    };

    // 静默保存之后必须让用户知道「存成功了、存在哪」
    if (notify) {
      await notifySaved({ path: result.path, downloadId, type: fileType });
    }

    return result;
  } catch (err) {
    console.error('[ExportHelper] Download failed:', err);
    return {
      success: false,
      error: err.message
    };
  }
}

/**
 * 等待下载完成
 * @param {number} downloadId - 下载 ID
 * @param {number} timeout - 超时时间（毫秒，默认 30000）
 * @returns {Promise<Object>} 下载项信息
 */
function waitForDownload(downloadId, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const startTime = Date.now();
    
    const checkStatus = () => {
      chrome.downloads.search({ id: downloadId }, (results) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        
        if (!results || results.length === 0) {
          reject(new Error('Download not found'));
          return;
        }
        
        const item = results[0];
        
        if (item.state === 'complete') {
          resolve(item);
        } else if (item.state === 'interrupted') {
          reject(new Error(`Download interrupted: ${item.error}`));
        } else {
          // 检查超时
          if (Date.now() - startTime > timeout) {
            // 文件已经进入下载队列，只是还没落盘完成（慢盘、大文件、
            // 系统还挂着另存为对话框都可能拖过 30s）。这时判失败会误报：
            // 文件最后照样会出现，用户却看到「保存失败」。
            // 按「已接受」返回，让调用方照常提示文件位置。
            resolve({ ...item, _pending: true });
          } else {
            // 继续检查
            setTimeout(checkStatus, 500);
          }
        }
      });
    };
    
    checkStatus();
  });
}

/**
 * 根据扩展名获取 MIME 类型
 * @param {string} extension - 文件扩展名
 * @returns {string}
 */
function getMimeType(extension) {
  const mimeTypes = {
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'webp': 'image/webp',
    'pdf': 'application/pdf',
    'json': 'application/json',
    'txt': 'text/plain',
    'html': 'text/html',
    'har': 'application/json'
  };
  
  return mimeTypes[extension.toLowerCase()] || 'application/octet-stream';
}

/**
 * 确保下载目录存在（通过创建一个临时文件来触发目录创建）
 * @param {string} subfolder - 子文件夹路径
 * @returns {Promise<boolean>}
 */
export async function ensureDownloadFolder(subfolder) {
  try {
    // Chrome 会自动创建子文件夹，不需要手动创建
    // 但我们可以检查路径是否有效
    if (!subfolder || typeof subfolder !== 'string') {
      return false;
    }
    
    // 检查路径是否包含非法字符
    const invalidChars = /[<>:"|?*]/;
    if (invalidChars.test(subfolder) || subfolder.includes('..')) {
      console.warn('[ExportHelper] Invalid folder path:', subfolder);
      return false;
    }
    
    return true;
  } catch (err) {
    console.error('[ExportHelper] Failed to ensure folder:', err);
    return false;
  }
}

/**
 * 获取默认下载目录
 * @returns {Promise<string>}
 */
export async function getDefaultDownloadFolder() {
  try {
    // Chrome 不提供直接获取默认下载目录的 API
    // 但我们可以通过下载一个测试文件来获取
    // 这里返回一个占位符，实际使用时由浏览器处理
    return 'Downloads';
  } catch (err) {
    console.error('[ExportHelper] Failed to get download folder:', err);
    return 'Downloads';
  }
}

// ============ 保存成功通知 ============

// 通知 id -> downloadId，点通知时用来定位文件
const savedNotifications = new Map();

// 同一条路径在这个窗口内不重复通知，避免脚本连发时刷屏
const NOTIFY_DEDUPE_MS = 3000;

// 通知停留多久后自动清掉，避免通知中心堆积
const NOTIFY_AUTO_CLEAR_MS = 12000;

let lastNotified = { path: null, at: 0 };

const TYPE_LABEL = {
  screenshot: '截图',
  pdf: 'PDF',
  console: '控制台日志',
  network: '网络日志',
  markdown: 'Markdown',
  export: '文件',
};

/**
 * 弹出「保存成功 + 路径」系统通知
 *
 * 用系统通知而不是页面 toast：脚本/定时/pageMatch 触发的保存发生时，
 * 用户可能根本不在扩展页面上，只有系统通知能确保他看得到。
 *
 * @param {{path: string, downloadId?: number, type?: string}} info
 */
export async function notifySaved(info) {
  const { path, downloadId, type } = info || {};
  if (!path) return;

  const now = Date.now();
  if (lastNotified.path === path && now - lastNotified.at < NOTIFY_DEDUPE_MS) {
    return;
  }
  lastNotified = { path, at: now };

  try {
    const fileName = String(path).split('/').pop() || path;
    const label = TYPE_LABEL[type] || '文件';
    const id = `bp-saved-${now}-${Math.random().toString(36).slice(2, 8)}`;

    if (downloadId) {
      savedNotifications.set(id, downloadId);
    }

    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: '/icons/icon128.png',
      title: `${label}已保存`,
      // 第一行给文件名（一眼能认出是哪个），后面给完整路径
      message: `${fileName}\n${path}`.slice(0, 400),
      silent: true,
      priority: 0,
      requireInteraction: false,
    });

    // 过一会儿清掉，避免通知中心越积越多
    setTimeout(() => {
      savedNotifications.delete(id);
      chrome.notifications.clear(id).catch(() => {});
    }, NOTIFY_AUTO_CLEAR_MS);
  } catch (err) {
    // 通知失败绝不能影响「文件已经保存成功」这个事实
    console.warn('[ExportHelper] notifySaved failed:', err && err.message);
  }
}

/**
 * 点通知时在系统文件夹里定位文件
 * @param {string} notificationId
 */
export async function handleSavedNotificationClick(notificationId) {
  const downloadId = savedNotifications.get(notificationId);
  savedNotifications.delete(notificationId);
  try {
    if (downloadId) {
      await chrome.downloads.show(downloadId);
    }
  } catch (err) {
    console.warn('[ExportHelper] reveal saved file failed:', err && err.message);
  }
}
