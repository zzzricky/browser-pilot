/**
 * Browser Info Handler - 浏览器信息指令
 * 支持获取浏览器信息、版本、能力等
 */

export class BrowserInfoHandler {
  /**
   * 获取浏览器信息
   */
  async getInfo() {
    // 获取当前活动标签页
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || tabs.length === 0) {
      throw new Error('No active tab found');
    }
    const tabId = tabs[0].id;

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const userAgent = navigator.userAgent;
        const platform = navigator.platform;
        const language = navigator.language;
        const languages = Array.from(navigator.languages || []);
        const cookieEnabled = navigator.cookieEnabled;
        const onLine = navigator.onLine;
        const hardwareConcurrency = navigator.hardwareConcurrency;
        const deviceMemory = navigator.deviceMemory;
        const maxTouchPoints = navigator.maxTouchPoints;

        // 解析浏览器类型和版本
        let browserName = 'Unknown';
        let browserVersion = 'Unknown';

        if (userAgent.indexOf('Chrome') > -1) {
          browserName = 'Chrome';
          const match = userAgent.match(/Chrome\/(\d+\.\d+\.\d+\.\d+)/);
          if (match) browserVersion = match[1];
        } else if (userAgent.indexOf('Firefox') > -1) {
          browserName = 'Firefox';
          const match = userAgent.match(/Firefox\/(\d+\.\d+)/);
          if (match) browserVersion = match[1];
        } else if (userAgent.indexOf('Safari') > -1 && userAgent.indexOf('Chrome') === -1) {
          browserName = 'Safari';
          const match = userAgent.match(/Version\/(\d+\.\d+\.\d+)/);
          if (match) browserVersion = match[1];
        } else if (userAgent.indexOf('Edge') > -1) {
          browserName = 'Edge';
          const match = userAgent.match(/Edge\/(\d+\.\d+\.\d+\.\d+)/);
          if (match) browserVersion = match[1];
        }

        return {
          browserName,
          browserVersion,
          userAgent,
          platform,
          language,
          languages,
          cookieEnabled,
          onLine,
          hardwareConcurrency,
          deviceMemory,
          maxTouchPoints,
          screen: {
            width: screen.width,
            height: screen.height,
            colorDepth: screen.colorDepth,
            pixelDepth: screen.pixelDepth
          },
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight
          }
        };
      },
      world: 'MAIN'
    });

    return results[0]?.result || {};
  }

  /**
   * 获取浏览器版本
   */
  async getVersion() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || tabs.length === 0) {
      throw new Error('No active tab found');
    }
    const tabId = tabs[0].id;

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const userAgent = navigator.userAgent;
        
        let browserName = 'Unknown';
        let browserVersion = 'Unknown';
        let engineName = 'Unknown';
        let engineVersion = 'Unknown';

        // 解析浏览器
        if (userAgent.indexOf('Chrome') > -1) {
          browserName = 'Chrome';
          const match = userAgent.match(/Chrome\/(\d+\.\d+\.\d+\.\d+)/);
          if (match) browserVersion = match[1];
        } else if (userAgent.indexOf('Firefox') > -1) {
          browserName = 'Firefox';
          const match = userAgent.match(/Firefox\/(\d+\.\d+)/);
          if (match) browserVersion = match[1];
        } else if (userAgent.indexOf('Safari') > -1 && userAgent.indexOf('Chrome') === -1) {
          browserName = 'Safari';
          const match = userAgent.match(/Version\/(\d+\.\d+\.\d+)/);
          if (match) browserVersion = match[1];
        } else if (userAgent.indexOf('Edge') > -1) {
          browserName = 'Edge';
          const match = userAgent.match(/Edge\/(\d+\.\d+\.\d+\.\d+)/);
          if (match) browserVersion = match[1];
        }

        // 解析引擎
        if (userAgent.indexOf('AppleWebKit') > -1) {
          engineName = 'WebKit';
          const match = userAgent.match(/AppleWebKit\/(\d+\.\d+)/);
          if (match) engineVersion = match[1];
        } else if (userAgent.indexOf('Gecko') > -1) {
          engineName = 'Gecko';
          const match = userAgent.match(/rv:(\d+\.\d+)/);
          if (match) engineVersion = match[1];
        }

        return {
          browserName,
          browserVersion,
          engineName,
          engineVersion,
          userAgent
        };
      },
      world: 'MAIN'
    });

    return results[0]?.result || {};
  }

  /**
   * 获取浏览器能力
   */
  async getCapabilities() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tabs || tabs.length === 0) {
      throw new Error('No active tab found');
    }
    const tabId = tabs[0].id;

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        return {
          // 存储能力
          localStorage: typeof Storage !== 'undefined',
          sessionStorage: typeof Storage !== 'undefined',
          indexedDB: typeof indexedDB !== 'undefined',
          
          // 网络能力
          fetch: typeof fetch !== 'undefined',
          webSocket: typeof WebSocket !== 'undefined',
          webRTC: typeof RTCPeerConnection !== 'undefined',
          
          // 媒体能力
          getUserMedia: typeof navigator.mediaDevices?.getUserMedia !== 'undefined',
          webAudio: typeof AudioContext !== 'undefined' || typeof webkitAudioContext !== 'undefined',
          
          // 图形能力
          canvas: typeof HTMLCanvasElement !== 'undefined',
          webGL: (() => {
            try {
              const canvas = document.createElement('canvas');
              return !!(canvas.getContext('webgl') || canvas.getContext('experimental-webgl'));
            } catch (e) {
              return false;
            }
          })(),
          
          // API 能力
          notifications: typeof Notification !== 'undefined',
          geolocation: typeof navigator.geolocation !== 'undefined',
          serviceWorker: typeof navigator.serviceWorker !== 'undefined',
          webWorkers: typeof Worker !== 'undefined',
          
          // 新特性
          intersectionObserver: typeof IntersectionObserver !== 'undefined',
          resizeObserver: typeof ResizeObserver !== 'undefined',
          promise: typeof Promise !== 'undefined',
          
          // 安全特性
          crypto: typeof crypto !== 'undefined',
          secureContext: window.isSecureContext,
          
          // 扩展能力
          extensionAPI: typeof chrome !== 'undefined' && typeof chrome.runtime !== 'undefined'
        };
      },
      world: 'MAIN'
    });

    return results[0]?.result || {};
  }
}
