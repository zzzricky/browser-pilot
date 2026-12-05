/**
 * Options Script - 设置页面逻辑
 *
 * 设备凭证由插件自动生成；本页面负责：
 * 1. 展示连接状态与失败原因
 * 2. 修改服务器地址
 * 3. 重新连接 / 重新生成密钥 / 清除配置
 */

/**
 * 显示 Toast 提示
 */
function showToast(message, type = 'success') {
  let toast = document.getElementById('optionsToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'optionsToast';
    toast.style.cssText = `
      position: fixed;
      bottom: 24px;
      left: 50%;
      transform: translateX(-50%) translateY(100px);
      padding: 12px 24px;
      background: var(--text-primary, #333);
      color: white;
      border-radius: 8px;
      font-size: 14px;
      z-index: 10000;
      opacity: 0;
      transition: all 0.3s;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
    `;
    document.body.appendChild(toast);
  }
  
  toast.textContent = message;
  toast.style.background = type === 'success' ? 'var(--success, #34C759)' : 
                           type === 'error' ? 'var(--error, #FF3B30)' : 
                           'var(--text-primary, #333)';
  toast.style.transform = 'translateX(-50%) translateY(0)';
  toast.style.opacity = '1';
  
  setTimeout(() => {
    toast.style.transform = 'translateX(-50%) translateY(100px)';
    toast.style.opacity = '0';
  }, 3000);
}

document.addEventListener('DOMContentLoaded', async () => {
  const serverUrlInput = document.getElementById('serverUrl');
  const deviceIdInput = document.getElementById('deviceId');
  const deviceSecretInput = document.getElementById('deviceSecret');

  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');
  const reconnectBtn = document.getElementById('reconnectBtn');
  const regenerateBtn = document.getElementById('regenerateBtn');
  const clearBtn = document.getElementById('clearBtn');

  const alertEl = document.getElementById('alert');

  // 导出设置元素
  const exportFolderInput = document.getElementById('exportFolder');
  const screenshotFormatSelect = document.getElementById('screenshotFormat');
  const logFormatSelect = document.getElementById('logFormat');
  const consoleDurationSelect = document.getElementById('consoleDuration');
  const consoleReloadCheckbox = document.getElementById('consoleReload');
  const defaultDownloadPathInput = document.getElementById('defaultDownloadPath');
  const openDownloadsBtn = document.getElementById('openDownloadsBtn');
  const fullPathPreview = document.getElementById('fullPathPreview');

  // 状态卡片
  const statusChip = document.getElementById('statusChip');
  const statusPanel = document.getElementById('statusPanel');
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const statusDevice = document.getElementById('statusDevice');
  const statusDetail = document.getElementById('statusDetail');
  const statusError = document.getElementById('statusError');
  const statusErrorTitle = document.getElementById('statusErrorTitle');
  const statusErrorMsg = document.getElementById('statusErrorMsg');
  const statusErrorExtra = document.getElementById('statusErrorExtra');

  let latestState = null;
  let pollTimer = null;

  const STATUS_TEXT = {
    connected: '已连接',
    connecting: '连接中…',
    disconnected: '未连接',
    error: '连接失败',
    idle: '待连接'
  };

  const REASON_TITLE = {
    server_unreachable: '无法连接服务器',
    bind_failed: '设备绑定失败',
    auth_failed: '设备凭证无效',
    ws_failed: '连接已断开',
    invalid_config: '设备凭证配置异常',
    unknown: '连接失败'
  };

  // ============ 提示 ============

  function showAlert(msg, type = 'success', duration = 5000) {
    alertEl.textContent = msg;
    alertEl.className = `alert ${type} show`;
    if (duration > 0) {
      setTimeout(() => {
        alertEl.className = 'alert';
      }, duration);
    }
  }

  // ============ 状态渲染 ============

  // 工具分类折叠（事件委托，避免内联 onclick 触发 CSP 限制）
document.addEventListener('click', (e) => {
  const header = e.target.closest && e.target.closest('.tools-category-header[data-toggle-collapse]');
  if (header && header.parentElement) {
    header.parentElement.classList.toggle('collapsed');
  }
});

// ============ 页签切换 ============
  const TAB_STORAGE_KEY = 'bp_options_tab';
  const tabButtons = Array.from(document.querySelectorAll('.tab[data-tab]'));
  const tabPanels = {
    connect: document.getElementById('panelConnect'),
    export: document.getElementById('panelExport'),
    logs: document.getElementById('panelLogs'),
    credentials: document.getElementById('panelCredentials'),
    scripts: document.getElementById('panelScripts'),
    tools: document.getElementById('panelTools'),
    help: document.getElementById('panelHelp')
  };

  function normalizeTab(name) {
    return Object.prototype.hasOwnProperty.call(tabPanels, name) ? name : 'connect';
  }

  function activateTab(name, persist = true) {
    const target = normalizeTab(name);

    tabButtons.forEach((btn) => {
      const isActive = btn.dataset.tab === target;
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
      btn.tabIndex = isActive ? 0 : -1;
    });

    Object.entries(tabPanels).forEach(([key, panel]) => {
      if (!panel) return;
      panel.hidden = key !== target;
    });

    // 切到「日志」页签时自动拉取数据
    // 覆盖三种入口：点击、键盘方向键、URL hash 直达（popup 的「操作日志」跳转）
    if (target === 'logs') {
      loadLogsStats();
      loadLogs();
    }

    // 切到「表单」页签时自动拉取数据
    if (target === 'credentials') {
      loadCredentials();
    }

    // 切到「脚本」页签时自动拉取数据
    if (target === 'scripts') {
      loadScripts();
    }

    // 切到「工具」页签时渲染工具列表
    if (target === 'tools') {
      renderToolsList();
    }

    if (persist) {
      try { chrome.storage.local.set({ [TAB_STORAGE_KEY]: target }); } catch (e) {}
    }
    // 同步到 URL hash，便于直接定位
    if (location.hash !== `#${target}`) {
      history.replaceState(null, '', `#${target}`);
    }
  }

  tabButtons.forEach((btn, index) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));

    // 键盘导航：左右方向键切换，Home/End 跳到首尾
    btn.addEventListener('keydown', (e) => {
      let next = null;
      if (e.key === 'ArrowRight') next = (index + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') next = (index - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabButtons.length - 1;
      if (next === null) return;
      e.preventDefault();
      const target = tabButtons[next];
      activateTab(target.dataset.tab);
      target.focus();
    });
  });

  // 初始页签：URL hash > 上次选择 > 默认「连接」
  // 注意：延迟到脚本末尾调用，确保日志相关的 DOM 引用与状态已初始化
  async function initTabs() {
    const fromHash = location.hash.replace('#', '');
    if (fromHash && tabPanels[fromHash]) {
      activateTab(fromHash, false);
      return;
    }
    try {
      const stored = await chrome.storage.local.get(TAB_STORAGE_KEY);
      activateTab(stored?.[TAB_STORAGE_KEY] || 'connect', false);
    } catch (err) {
      activateTab('connect', false);
    }
  }

  // ============ 状态详情展开/收起 ============
  // 默认只显示一行状态胶囊，点击才展开设备 ID / 详情
  function setStatusPanelExpanded(expanded) {
    if (statusPanel) statusPanel.hidden = !expanded;
  }

  if (statusChip) {
    statusChip.addEventListener('click', () => {
      if (statusPanel) setStatusPanelExpanded(statusPanel.hidden);
    });
  }

  function renderState(payload) {
    const { connected, state, credentials } = payload || {};
    latestState = state || null;

    const status = state?.status || (connected ? 'connected' : 'disconnected');

    statusText.textContent = STATUS_TEXT[status] || '未知';

    if (connected || status === 'connected') {
      statusDot.className = 'status-dot online';
    } else if (status === 'connecting') {
      statusDot.className = 'status-dot connecting';
    } else {
      statusDot.className = 'status-dot offline';
    }

    // 设备 ID 摘要
    if (credentials?.deviceId) {
      statusDevice.textContent = credentials.deviceId;
      statusDevice.title = credentials.deviceName || '';
    } else {
      statusDevice.textContent = '未生成设备凭证';
    }

    // 详情行：服务器 + 重试信息
    const parts = [];
    if (credentials?.serverUrl) parts.push(credentials.serverUrl);
    if (state?.status === 'error') {
      parts.push('已停止自动重试，需要手动处理');
    } else if (state?.nextRetryAt && state.nextRetryAt > Date.now()) {
      const sec = Math.max(1, Math.ceil((state.nextRetryAt - Date.now()) / 1000));
      parts.push(`${sec} 秒后自动重试（第 ${state.attempt || 1} 次）`);
    }
    statusDetail.textContent = parts.join(' · ');

    // 错误块
    const isError =
      !connected &&
      state &&
      state.status !== 'connecting' &&
      state.reason &&
      state.reason !== 'manual_disconnect';

    if (isError) {
      statusError.style.display = 'block';
      // 出错时自动展开详情，方便查看设备与服务器
      setStatusPanelExpanded(true);
      statusErrorTitle.textContent = REASON_TITLE[state.reason] || '连接失败';
      statusErrorMsg.textContent = state.message || '';
      statusErrorExtra.textContent = state.detail ? `详情：${state.detail}` : '';
    } else {
      statusError.style.display = 'none';
    }

    // 按钮显隐：仅在未连接时提供「重新连接」与「重新生成密钥」
    // 「保存服务器地址」「测试连接」「清除配置」始终可用
    reconnectBtn.style.display = connected ? 'none' : '';
    regenerateBtn.style.display = connected ? 'none' : '';

    // 填充表单
    if (credentials) {
      if (!serverUrlInput.value) serverUrlInput.value = credentials.serverUrl || '';
      deviceIdInput.value = credentials.deviceId || '';
      deviceSecretInput.value = credentials.deviceSecret || '';
      
      // 更新 MCP 配置展示
      updateMcpConfigDisplay(credentials, connected);
    }
  }

  // ============ MCP 配置展示 ============
  
  const mcpConfigSection = document.getElementById('mcpConfigSection');
  const mcpConfigBox = document.getElementById('mcpConfigBox');
  const mcpConfigHint = document.getElementById('mcpConfigHint');
  const copyMcpConfigBtn = document.getElementById('copyMcpConfigBtn');
  const mcpRotateBtn = document.getElementById('mcpRotateBtn');
  
  function updateMcpConfigDisplay(credentials, connected) {
    if (!credentials || !credentials.deviceId || !credentials.serverUrl) {
      mcpConfigBox.style.display = 'none';
      copyMcpConfigBtn.style.display = 'none';
      if (mcpRotateBtn) mcpRotateBtn.style.display = 'none';
      mcpConfigHint.textContent = '连接服务器后将显示 MCP 配置信息';
      return;
    }
    
    // 构建 MCP 配置文本
    const mcpUrl = credentials.serverUrl.replace(/\/$/, '').replace(/:\d+$/, ':17100');
    // 新版本：设备绑定时服务端一次性下发 mcpToken；旧版本回退 user.apiKey
    const mcpToken = credentials.mcpToken || credentials.user?.apiKey || '';
    
    if (mcpToken) {
      // 有 MCP 凭证时使用简洁配置
      const configJson = JSON.stringify({
        mcpServers: {
          browserpilot: {
            transport: 'streamable-http',
            url: `${mcpUrl}/mcp`,
            headers: {
              'X-API-Key': mcpToken
            }
          }
        }
      }, null, 2);
      
      const configText = `# BrowserPilot MCP 配置

## 项目简介
BrowserPilot 是一个浏览器远程控制平台，通过 MCP 协议让 AI Agent 控制真实浏览器。
支持 105 个工具，覆盖标签页管理、页面操作、元素交互、表单填充、Cookie/存储管理、网络监控、书签/历史/下载等。

## 脚本库
内置脚本市场，提供开箱即用的自动化脚本：
- 🔍 网络抓包：实时捕获页面网络请求，支持 HAR 导出
- 📋 Console 监听：捕获页面控制台日志，支持错误过滤
- 🤖 自动填表：智能表单填充与提交
- 📸 批量截图：多页面自动截图并打包下载

用户可在脚本库浏览、安装、自定义脚本，也可发布自己的脚本分享给其他用户。

## 连接配置
${configJson}

## 使用提示
- 所有工具通过 MCP 协议调用，transport 为 streamable-http
- 认证通过 X-API-Key 请求头，已包含在上方配置中
- 常用工具：tabs_list（列出标签页）、browser_navigate（导航）、page_screenshot（截图）、element_click（点击）、input_type（输入）
- 操作浏览器前建议先 tabs_list 查看当前标签页状态
- 新标签页操作建议用 active:false 避免干扰用户`;
      
      mcpConfigBox.textContent = configText;
      mcpConfigBox.style.display = 'block';
      copyMcpConfigBtn.style.display = connected ? 'inline-block' : 'none';
      if (mcpRotateBtn) mcpRotateBtn.style.display = connected ? 'inline-block' : 'none';
      mcpConfigHint.textContent = connected 
        ? '✅ 已连接，可复制配置给 AI Agent 使用' 
        : '⚠️ 请先连接服务器';
    } else {
      // 没有 MCP 凭证时使用 Device Secret（兼容旧版）
      const deviceSecret = credentials.deviceSecret || '';
      if (!deviceSecret) {
        mcpConfigBox.style.display = 'none';
        copyMcpConfigBtn.style.display = 'none';
        if (mcpRotateBtn) mcpRotateBtn.style.display = 'none';
        mcpConfigHint.textContent = '缺少认证信息，请重新连接';
        return;
      }
      
      const configText = `MCP Server URL: ${mcpUrl}/mcp
Transport: streamable-http
Device ID: ${credentials.deviceId}
Device Secret: ${deviceSecret}`;
      
      mcpConfigBox.textContent = configText;
      mcpConfigBox.style.display = 'block';
      copyMcpConfigBtn.style.display = connected ? 'inline-block' : 'none';
      if (mcpRotateBtn) mcpRotateBtn.style.display = connected ? 'inline-block' : 'none';
      mcpConfigHint.textContent = connected 
        ? '✅ 已连接，可复制配置给 AI Agent 使用' 
        : '⚠️ 请先连接服务器';
    }
  }
  
  // 复制 MCP 配置
  if (copyMcpConfigBtn) {
    copyMcpConfigBtn.addEventListener('click', async () => {
      const configText = mcpConfigBox.textContent;
      if (!configText) return;
      
      try {
        await navigator.clipboard.writeText(configText);
        showAlert('MCP 配置已复制到剪贴板', 'success');
      } catch (err) {
        // 降级方案
        const textarea = document.createElement('textarea');
        textarea.value = configText;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
        showAlert('MCP 配置已复制到剪贴板', 'success');
      }
    });
  }

  // 重新生成 MCP 凭证（用设备密钥证明归属，旧凭证立即吊销）
  if (mcpRotateBtn) {
    mcpRotateBtn.addEventListener('click', async () => {
      const confirmed = confirm(
        '重新生成 MCP 凭证会立即吊销旧凭证：\n\n' +
          '· 已复制的 MCP 配置会立即失效\n' +
          '· 需要用新配置替换 AI Agent 中的旧配置\n\n' +
          '确定继续吗？'
      );
      if (!confirmed) return;

      const original = mcpRotateBtn.textContent;
      mcpRotateBtn.textContent = '生成中...';
      mcpRotateBtn.disabled = true;

      try {
        const result = await chrome.runtime.sendMessage({ action: 'user.mcpRotate' });
        if (result?.ok) {
          await refreshStatus();
          showAlert('✅ MCP 凭证已重新生成，请复制新配置');
        } else {
          showAlert('❌ 生成失败：' + (result?.message || result?.error || '未知错误'), 'error', 0);
        }
      } catch (err) {
        showAlert('❌ 生成失败：' + err.message, 'error', 0);
      } finally {
        mcpRotateBtn.textContent = original;
        mcpRotateBtn.disabled = false;
      }
    });
  }

  async function refreshStatus() {
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getStatus' });
      renderState(resp);
    } catch (err) {
      console.error('[Options] refreshStatus failed:', err);
    }
  }

  function startPolling() {
    refreshStatus();
    pollTimer = setInterval(refreshStatus, 1000);
  }

  window.addEventListener('unload', () => {
    if (pollTimer) clearInterval(pollTimer);
  });

  // ============ 保存服务器地址 ============

  saveBtn.addEventListener('click', async () => {
    const serverUrl = serverUrlInput.value.trim().replace(/\/$/, '');

    if (!serverUrl) {
      showAlert('请填写服务器地址', 'error');
      return;
    }
    if (!/^https?:\/\//.test(serverUrl)) {
      showAlert('服务器地址需以 http:// 或 https:// 开头', 'error');
      return;
    }

    const credsResp = await chrome.runtime.sendMessage({ action: 'getCredentials' });
    const current = credsResp?.credentials;

    if (current && current.serverUrl === serverUrl) {
      showAlert('服务器地址未变化');
      await refreshStatus();
      return;
    }

    if (current) {
      // 已有凭证：保存新地址后立即重连，由连接流程判断新服务器是否认可该凭证
      await chrome.runtime.sendMessage({
        action: 'saveCredentials',
        deviceId: current.deviceId,
        deviceSecret: current.deviceSecret,
        serverUrl,
        deviceName: current.deviceName || ''
      });
      showAlert('服务器地址已保存，正在重连…');
      await chrome.runtime.sendMessage({ action: 'reconnect' });
      await refreshStatus();
      return;
    }

    // 无凭证：只改地址，由连接流程自动生成并绑定
    await chrome.runtime.sendMessage({
      action: 'saveCredentials',
      deviceId: '',
      deviceSecret: '',
      serverUrl,
      deviceName: ''
    });
    showAlert('服务器地址已保存，正在生成凭证…');
    await chrome.runtime.sendMessage({ action: 'reconnect' });
    await refreshStatus();
  });

  // ============ 测试连接 ============

  testBtn.addEventListener('click', async () => {
    const serverUrl = serverUrlInput.value.trim().replace(/\/$/, '');
    if (!serverUrl) {
      showAlert('请先填写服务器地址', 'error');
      return;
    }

    showAlert('正在测试…');

    try {
      const checkResp = await chrome.runtime.sendMessage({
        action: 'checkServer',
        serverUrl
      });

      if (!checkResp?.reachable) {
        showAlert(`❌ 无法连接到服务器: ${serverUrl}`, 'error');
        return;
      }

      const res = await authFetch('/api/status');
      const data = await res.json();
      if (data.success) {
        showAlert(`✅ 连接成功！在线设备: ${data.data.onlineDevices}`);
      } else {
        showAlert('❌ 连接失败: ' + (data.error || 'Unknown error'), 'error');
      }
    } catch (err) {
      showAlert('❌ 无法连接到服务器: ' + err.message, 'error');
    }
  });

  // ============ 重新连接 ============

  reconnectBtn.addEventListener('click', async () => {
    const original = reconnectBtn.textContent;
    reconnectBtn.textContent = '连接中...';
    reconnectBtn.disabled = true;

    try {
      await chrome.runtime.sendMessage({ action: 'reconnect' });
      await refreshStatus();
      showAlert('已发起重连');
    } catch (err) {
      showAlert('重连失败: ' + err.message, 'error');
    } finally {
      reconnectBtn.textContent = original;
      reconnectBtn.disabled = false;
    }
  });

  // ============ 重新生成密钥 ============

  regenerateBtn.addEventListener('click', async () => {
    const serverUrl = serverUrlInput.value.trim().replace(/\/$/, '');

    const confirmed = confirm(
      '重新生成密钥会创建一台全新设备：\n\n' +
        '· 旧密钥立即失效\n' +
        '· 服务端旧设备记录会被清理\n' +
        '· 服务端保存的指令历史不会迁移\n\n' +
        '若服务器当前不可用，将保留原凭证不做修改。\n\n' +
        '确定继续吗？'
    );
    if (!confirmed) return;

    // 若用户改了服务器地址，先落盘再生成
    const credsResp = await chrome.runtime.sendMessage({ action: 'getCredentials' });
    const current = credsResp?.credentials;
    if (serverUrl && current && current.serverUrl !== serverUrl) {
      await chrome.runtime.sendMessage({
        action: 'saveCredentials',
        deviceId: current.deviceId,
        deviceSecret: current.deviceSecret,
        serverUrl,
        deviceName: current.deviceName || ''
      });
    }

    const original = regenerateBtn.textContent;
    regenerateBtn.textContent = '生成中...';
    regenerateBtn.disabled = true;

    try {
      const result = await chrome.runtime.sendMessage({ action: 'regenerateCredentials' });

      if (result?.ok) {
        deviceSecretInput.value = '';
        await refreshStatus();
        showAlert(`✅ 新密钥已生成并绑定：${String(result.deviceId).substring(0, 8)}...`);
      } else {
        showAlert('❌ 生成失败：' + (result?.message || result?.error || '未知错误'), 'error', 0);
      }
    } catch (err) {
      showAlert('❌ 生成失败：' + err.message, 'error', 0);
    } finally {
      regenerateBtn.textContent = original;
      regenerateBtn.disabled = false;
    }
  });

  // ============ 清除配置 ============

  clearBtn.addEventListener('click', async () => {
    if (!confirm('确定要清除本机所有凭证吗？清除后会重新生成一套新的密钥。')) {
      return;
    }

    await chrome.storage.local.remove([
      'bp_credentials',
      'bp_token',
      'bp_connection_state',
      'bp_manual_disconnect'
    ]);

    serverUrlInput.value = '';
    deviceIdInput.value = '';
    deviceSecretInput.value = '';

    showAlert('配置已清除，正在重新生成凭证…');
    await chrome.runtime.sendMessage({ action: 'reconnect' });
    await refreshStatus();
  });

  // ============ 导出设置 ============

  // 获取默认下载目录
  async function getDefaultDownloadPath() {
    // 说明：chrome.downloads 不直接暴露「默认下载目录」，
    // 只能从最近的下载记录里反推。而本插件的导出文件保存在
    // <下载根目录>/<exportFolder>/<分类>/ 下，若只去掉文件名，
    // 得到的是 <根目录>/<exportFolder>/<分类>，会让路径重复拼接。
    // 因此优先在下载记录里找到落在导出子目录下的文件，截断到子目录之前。
    try {
      const stored = await chrome.storage.local.get('bp_export_settings');
      const subfolder = (stored?.bp_export_settings?.exportFolder || 'browserpilot/exports')
        .replace(/^\/+|\/+$/g, '');
      const marker = '/' + subfolder + '/';

      const downloads = await new Promise((resolve) => {
        chrome.downloads.search({ limit: 50, orderBy: ['-startTime'] }, (results) => {
          resolve(results || []);
        });
      });

      // 1) 优先：命中导出子目录的记录，截断到根目录
      for (const item of downloads) {
        if (!item || !item.filename) continue;
        const p = item.filename.replace(/\\/g, '/');
        const idx = p.indexOf(marker);
        if (idx > 0) return p.substring(0, idx);
      }

      // 2) 退路：取最近一条下载文件所在目录
      const first = downloads.find((item) => item && item.filename);
      if (first) {
        const p = first.filename.replace(/\\/g, '/');
        const cut = p.lastIndexOf('/');
        if (cut > 0) return p.substring(0, cut);
      }
    } catch (err) {
      console.warn('[Options] Failed to get default download path:', err);
    }

    return '（请先下载任意文件以检测默认下载目录）';
  }

  // 更新路径预览
  function updatePathPreview() {
    const subfolder = (exportFolderInput.value.trim() || 'browserpilot/exports')
      .replace(/^\/+|\/+$/g, '');
    const downloadPath = defaultDownloadPathInput.value.replace(/[\/]+$/, '');
    
    if (downloadPath.startsWith('（')) {
      // 还未检测到下载目录
      fullPathPreview.textContent = `${downloadPath}（${subfolder}/...）`;
    } else {
      fullPathPreview.innerHTML = `
        <div>${downloadPath}/${subfolder}/</div>
        <div style="margin-top: 3px; color: var(--text-tertiary); font-size: 10px;">
          screenshots · pdfs · console · network
        </div>
      `;
    }
  }

  // 打开下载目录
  openDownloadsBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://downloads/' });
  });

  // 加载导出设置
  async function loadExportSettings() {
    const result = await chrome.storage.local.get('bp_export_settings');
    const settings = result.bp_export_settings || {
      exportFolder: 'browserpilot/exports',
      screenshotFormat: 'png',
      logFormat: 'json',
      consoleDuration: 5000,
      consoleReload: false
    };

    exportFolderInput.value = settings.exportFolder || 'browserpilot/exports';
    screenshotFormatSelect.value = settings.screenshotFormat || 'png';
    logFormatSelect.value = settings.logFormat || 'json';
    consoleDurationSelect.value = String(settings.consoleDuration || 5000);
    consoleReloadCheckbox.checked = settings.consoleReload === true;

    // 获取并显示默认下载目录
    const downloadPath = await getDefaultDownloadPath();
    defaultDownloadPathInput.value = downloadPath;
    
    // 更新路径预览
    updatePathPreview();
  }

  // 保存导出设置
  async function saveExportSettings() {
    const settings = {
      exportFolder: exportFolderInput.value.trim() || 'browserpilot/exports',
      screenshotFormat: screenshotFormatSelect.value,
      logFormat: logFormatSelect.value,
      consoleDuration: Number(consoleDurationSelect.value) || 5000,
      consoleReload: consoleReloadCheckbox.checked
    };

    // 验证文件夹路径
    if (settings.exportFolder.includes('..') || /[<>:"|?*]/.test(settings.exportFolder)) {
      showAlert('导出文件夹路径包含非法字符', 'error');
      return false;
    }

    await chrome.storage.local.set({ bp_export_settings: settings });
    return true;
  }

  // 监听导出设置变化，自动保存
  exportFolderInput.addEventListener('change', () => {
    saveExportSettings();
    updatePathPreview();
  });
  screenshotFormatSelect.addEventListener('change', saveExportSettings);
  logFormatSelect.addEventListener('change', saveExportSettings);
  consoleDurationSelect.addEventListener('change', saveExportSettings);
  consoleReloadCheckbox.addEventListener('change', saveExportSettings);

  // 加载导出设置
  await loadExportSettings();

  // ============ 日志页签 ============

  const refreshLogsBtn = document.getElementById('refreshLogsBtn');
  const logDeviceFilter = document.getElementById('logDeviceFilter');
  const logTypeFilter = document.getElementById('logTypeFilter');
  const logStatusFilter = document.getElementById('logStatusFilter');
  const logKeywordSearch = document.getElementById('logKeywordSearch');
  const logsTableBody = document.getElementById('logsTableBody');
  const prevPageBtn = document.getElementById('prevPageBtn');
  const nextPageBtn = document.getElementById('nextPageBtn');
  const pageInfo = document.getElementById('pageInfo');
  const logDetailModal = document.getElementById('logDetailModal');
  const logDetailBackdrop = document.getElementById('logDetailBackdrop');
  const logDetailClose = document.getElementById('logDetailClose');
  const logDetailTitle = document.getElementById('logDetailTitle');
  const logDetailBody = document.getElementById('logDetailBody');
  const maskEnabledCheckbox = document.getElementById('maskEnabled');
  const maskModeSelect = document.getElementById('maskMode');
  const maskFieldsInput = document.getElementById('maskFields');
  const maskMaxStringInput = document.getElementById('maskMaxString');
  const saveMaskConfigBtn = document.getElementById('saveMaskConfigBtn');
  const resetMaskConfigBtn = document.getElementById('resetMaskConfigBtn');

  let currentPage = 1;
  let currentLogs = [];
  let deviceFilterReady = false;
  let currentFilters = {
    deviceId: '',
    type: '',
    status: '',
    keyword: ''
  };

  // 取得后端地址：表单值 > 后台凭证 > 默认值
  // 注意：日志相关请求不能在顶层直接用 serverUrl（那是各事件回调里的局部变量）
  async function getServerUrl() {
    const fromInput = serverUrlInput?.value?.trim().replace(/\/$/, '');
    if (fromInput) return fromInput;

    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getCredentials' });
      const fromCreds = resp?.credentials?.serverUrl?.trim().replace(/\/$/, '');
      if (fromCreds) return fromCreds;
    } catch (e) {
      // 忽略，落回默认值
    }

    return 'http://43.138.237.36:17080';
  }

  /**
   * 带设备鉴权的请求
   * - 自动附加 Authorization: Bearer <token>
   * - 收到 401 时刷新 Token 并重试一次
   * 后端已启用设备隔离，日志类接口只能读取本设备数据
   */
  async function authFetch(path, options = {}) {
    const base = await getServerUrl();
    const url = path.startsWith('http') ? path : `${base}${path}`;

    async function call(token, deviceSecret) {
      const headers = { ...(options.headers || {}) };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      if (deviceSecret) headers['X-Device-Secret'] = deviceSecret;
      return fetch(url, { ...options, headers });
    }

    // 获取设备密钥（优先使用，更可靠）
    let deviceSecret = null;
    try {
      const credsResp = await chrome.runtime.sendMessage({ action: 'getCredentials' });
      deviceSecret = credsResp?.credentials?.deviceSecret || null;
    } catch (err) {
      // 忽略
    }

    let token = null;
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getToken' });
      token = resp && resp.token ? resp.token : null;
    } catch (err) {
      // 拿不到 token 也继续，交给后端返回 401
    }

    let res = await call(token, deviceSecret);

    if (res.status === 401) {
      try {
        const refreshed = await chrome.runtime.sendMessage({ action: 'refreshToken' });
        if (refreshed && refreshed.token) {
          res = await call(refreshed.token, deviceSecret);
        }
      } catch (err) {
        // 刷新失败，保留原始 401
      }
    }

    return res;
  }

  // 加载设备下拉选项；首次进入默认选中「当前设备」
  async function loadDeviceOptions(force = false) {
    if (deviceFilterReady && !force) return;

    try {
      const base = await getServerUrl();
      const res = await authFetch('/api/devices');
      const data = await res.json();
      if (!data.success) return;

      const devices = data.data || [];
      const currentId = (deviceIdInput?.value || '').trim();
      const prev = logDeviceFilter.value;

      logDeviceFilter.innerHTML = '<option value="">全部设备</option>' +
        devices.map((d) => {
          const name = d.name || '未命名设备';
          const shortId = String(d.id || '').slice(0, 8);
          const online = d.online ? '（在线）' : '';
          return `<option value="${esc(d.id)}">${esc(name)} · ${esc(shortId)}${esc(online)}</option>`;
        }).join('');

      // 首次默认当前设备，之后保留用户选择
      const desired = deviceFilterReady ? prev : currentId;
      logDeviceFilter.value = devices.some((d) => d.id === desired) ? desired : '';
      currentFilters.deviceId = logDeviceFilter.value;
      deviceFilterReady = true;
    } catch (err) {
      console.error('Failed to load devices:', err);
    }
  }

  // 加载日志统计
  async function loadLogsStats() {
    try {
      const base = await getServerUrl();
      const res = await authFetch('/api/logs/stats');
      const data = await res.json();
      
      if (data.success) {
        document.getElementById('statTodayCommands').textContent = data.data.todayCommands;
        document.getElementById('statSuccessRate').textContent = data.data.successRate + '%';
        document.getElementById('statExportFiles').textContent = data.data.exportFiles;
        document.getElementById('statActiveDevices').textContent = data.data.activeDevices;
      }
    } catch (err) {
      console.error('Failed to load logs stats:', err);
    }
  }

  // 加载日志列表
  async function loadLogs() {
    try {
      await loadDeviceOptions();
      const base = await getServerUrl();
      const params = new URLSearchParams({
        page: currentPage,
        pageSize: 20,
        ...currentFilters
      });
      
      const res = await authFetch(`/api/logs?${params}`);
      const data = await res.json();
      
      if (data.success) {
        renderLogsTable(data.data.logs);
        updatePagination(data.data);
      } else {
        logsTableBody.innerHTML = '<tr><td colspan="6" class="empty-message">加载失败</td></tr>';
      }
    } catch (err) {
      console.error('Failed to load logs:', err);
      logsTableBody.innerHTML = '<tr><td colspan="6" class="empty-message">加载失败</td></tr>';
    }
  }

  // HTML 转义，避免日志内容破坏表格结构
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 数据库用 SQLite datetime('now') 存 UTC，且不带时区标记。
  // 直接 new Date("YYYY-MM-DD HH:mm:ss") 会被当成【本地时间】解析，导致显示比实际早 8 小时。
  function formatLogTime(raw) {
    if (!raw) return '-';
    const iso = String(raw).includes('T')
      ? String(raw)
      : String(raw).replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(raw);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
           `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  // 渲染日志表格
  function renderLogsTable(logs) {
    currentLogs = logs || [];

    if (!currentLogs.length) {
      logsTableBody.innerHTML = '<tr><td colspan="6" class="empty-message">暂无日志</td></tr>';
      return;
    }

    logsTableBody.innerHTML = currentLogs.map((log, idx) => {
      const time = formatLogTime(log.created_at);
      const typeLabel = getTypeLabel(log.type);
      const statusLabel = log.status === 'success' ? '成功' : (log.status === 'pending' ? '进行中' : '失败');
      const duration = log.duration_ms != null ? `${log.duration_ms}ms` : '-';
      const message = log.message || '';
      const target = log.target || '';
      const isError = log.status === 'error';
      // 中文说明优先展示，命令名作为次要信息保留，方便排查
      const label = log.action_label || log.action || '-';
      const cmdName = log.action || '';

      return `
        <tr>
          <td>${esc(time)}</td>
          <td><span class="log-type ${esc(log.type)}">${esc(typeLabel)}</span></td>
          <td>
            <div class="op-main">${esc(label)}</div>
            <div class="op-target">${esc(cmdName)}${target ? ' · ' + esc(target) : ''}</div>
          </td>
          <td><span class="log-status ${esc(log.status)}">${esc(statusLabel)}</span></td>
          <td>${esc(duration)}</td>
          <td>
            <div class="detail-cell">
              <div class="detail-text${isError ? ' is-error' : ''}">${esc(message || '-')}</div>
              <button class="link-btn" type="button" data-log-index="${idx}">查看详情</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  // ========== 脱敏配置 ==========

  function fillMaskForm(cfg) {
    maskEnabledCheckbox.checked = !!cfg.maskEnabled;
    maskModeSelect.value = cfg.maskMode === 'full' ? 'full' : 'hint';
    maskFieldsInput.value = (cfg.maskFields || []).join(',');
    maskMaxStringInput.value = String(cfg.maxStringLength || 300);
  }

  async function loadMaskConfig() {
    try {
      const base = await getServerUrl();
      const res = await authFetch('/api/logs/config');
      const data = await res.json();
      if (data.success) fillMaskForm(data.data.effective);
    } catch (err) {
      console.error('Failed to load mask config:', err);
    }
  }

  async function saveMaskConfig(payload) {
    const base = await getServerUrl();
    const res = await authFetch('/api/logs/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return res.json();
  }

  saveMaskConfigBtn.addEventListener('click', async () => {
    const payload = {
      maskEnabled: maskEnabledCheckbox.checked,
      maskMode: maskModeSelect.value,
      maskFields: maskFieldsInput.value,
      maxStringLength: Number(maskMaxStringInput.value) || 300
    };

    saveMaskConfigBtn.disabled = true;
    try {
      const data = await saveMaskConfig(payload);
      if (data.success) {
        fillMaskForm(data.data);
        showAlert('✅ 脱敏配置已保存（仅对之后产生的日志生效）');
      } else {
        showAlert('❌ 保存失败: ' + (data.message || '未知错误'), 'error');
      }
    } catch (err) {
      showAlert('❌ 保存失败: ' + err.message, 'error');
    } finally {
      saveMaskConfigBtn.disabled = false;
    }
  });

  resetMaskConfigBtn.addEventListener('click', async () => {
    resetMaskConfigBtn.disabled = true;
    try {
      // 传空数组 + 默认值即可恢复默认规则
      const data = await saveMaskConfig({
        maskEnabled: true,
        maskMode: 'hint',
        maskFields: 'password,passwd,pwd,secret,token,cookie,authorization,apikey,api_key,credential,otp,pin,value,text',
        maxStringLength: 300
      });
      if (data.success) {
        fillMaskForm(data.data);
        showAlert('✅ 已恢复默认脱敏规则');
      }
    } catch (err) {
      showAlert('❌ 恢复失败: ' + err.message, 'error');
    } finally {
      resetMaskConfigBtn.disabled = false;
    }
  });

  document.getElementById('maskConfig').addEventListener('toggle', (e) => {
    if (e.target.open) loadMaskConfig();
  });

  // ========== 日志详情弹窗 ==========

  function formatJsonMaybe(raw) {
    if (raw == null || raw === '') return '';
    if (typeof raw === 'object') return JSON.stringify(raw, null, 2);
    try {
      return JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      return String(raw);
    }
  }

  function renderLogDetail(log) {
    const rows = [
      ['时间', formatLogTime(log.created_at)],
      ['类型', getTypeLabel(log.type)],
      ['操作说明', log.action_label || getTypeLabel(log.type)],
      ['命令名', log.action || '-'],
      ['目标', log.target || '-'],
      ['状态', log.status === 'success' ? '成功' : (log.status === 'pending' ? '进行中' : '失败')],
      ['耗时', log.duration_ms != null ? `${log.duration_ms} ms` : '-'],
      ['设备', log.device_id || '-'],
      ['命令 ID', log.command_id || '-'],
      ['来源 IP', log.ip_address || '-'],
      ['User-Agent', log.user_agent || '-'],
      ['消息', log.message || '-']
    ];

    const rowsHtml = rows.map(([k, v]) => `
      <div class="detail-row">
        <dt>${esc(k)}</dt>
        <dd>${esc(v == null || v === '' ? '-' : v)}</dd>
      </div>
    `).join('');

    const detailJson = formatJsonMaybe(log.details);

    return `
      <dl style="margin:0">
        ${rowsHtml}
      </dl>
      <div class="detail-section-title">完整参数（敏感字段已隐藏）</div>
      <pre class="details-json">${esc(detailJson || '（该日志没有记录参数）')}</pre>
    `;
  }

  function openLogDetail(log) {
    if (!log) return;
    logDetailTitle.textContent = `${log.action_label || log.action || '日志'} · 详情`;
    logDetailBody.innerHTML = renderLogDetail(log);
    logDetailModal.hidden = false;
  }

  function closeLogDetail() {
    logDetailModal.hidden = true;
  }

  logsTableBody.addEventListener('click', (e) => {
    const btn = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('.link-btn')
      : null;
    if (!btn) return;
    const idx = Number(btn.getAttribute('data-log-index'));
    openLogDetail(currentLogs[idx]);
  });

  logDetailClose.addEventListener('click', closeLogDetail);
  logDetailBackdrop.addEventListener('click', closeLogDetail);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !logDetailModal.hidden) closeLogDetail();
  });

  // 获取类型标签
  function getTypeLabel(type) {
    const labels = {
      command: '命令',
      export: '导出',
      network: '网络',
      connection: '连接',
      settings: '设置'
    };
    return labels[type] || type;
  }

  // 更新分页
  function updatePagination(data) {
    const { page, totalPages, total } = data;
    pageInfo.textContent = `第 ${page} / ${totalPages} 页，共 ${total} 条`;
    prevPageBtn.disabled = page <= 1;
    nextPageBtn.disabled = page >= totalPages;
  }

  // 刷新日志
  refreshLogsBtn.addEventListener('click', async () => {
    await loadDeviceOptions(true);
    loadLogsStats();
    loadLogs();
  });

  // 筛选器事件
  logDeviceFilter.addEventListener('change', () => {
    currentFilters.deviceId = logDeviceFilter.value;
    currentPage = 1;
    loadLogs();
  });

  logTypeFilter.addEventListener('change', () => {
    currentFilters.type = logTypeFilter.value;
    currentPage = 1;
    loadLogs();
  });

  logStatusFilter.addEventListener('change', () => {
    currentFilters.status = logStatusFilter.value;
    currentPage = 1;
    loadLogs();
  });

  let searchTimeout;
  logKeywordSearch.addEventListener('input', () => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      currentFilters.keyword = logKeywordSearch.value;
      currentPage = 1;
      loadLogs();
    }, 300);
  });

  // 分页按钮
  prevPageBtn.addEventListener('click', () => {
    if (currentPage > 1) {
      currentPage--;
      loadLogs();
    }
  });

  nextPageBtn.addEventListener('click', () => {
    currentPage++;
    loadLogs();
  });

  // 日志数据加载已在 activateTab() 中统一处理（点击 / 键盘 / hash 直达）

  // ============ 智能表单 ============

  const credTotalCount = document.getElementById('credTotalCount');
  const credEnabledCount = document.getElementById('credEnabledCount');
  const credDisabledCount = document.getElementById('credDisabledCount');
  const credentialsList = document.getElementById('credentialsList');
  const credAddBtn = document.getElementById('credAddBtn');
  const credExportBtn = document.getElementById('credExportBtn');
  const credImportBtn = document.getElementById('credImportBtn');
  const credModal = document.getElementById('credModal');
  const credModalClose = document.getElementById('credModalClose');
  const credModalBackdrop = document.getElementById('credModalBackdrop');
  const credCancelBtn = document.getElementById('credCancelBtn');
  const credModalTitle = document.getElementById('credModalTitle');
  const credentialForm = document.getElementById('credentialForm');

  let credEditingId = null;

  async function getServerUrlForCred() {
    try {
      const creds = await chrome.runtime.sendMessage({ action: 'getCredentials' });
      return creds?.credentials?.serverUrl || 'http://43.138.237.36:17080';
    } catch {
      return 'http://43.138.237.36:17080';
    }
  }


  // 智能表单凭证：只在本机存储，通过 background 访问
  function credStore(action, payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action: 'credLocal', credAction: action, payload: payload || {} }, (res) => {
        resolve(res || { success: false });
      });
    });
  }

  async function loadCredentials() {
    try {
      const data = await credStore('list', { showPassword: false });
      if (data.success) {
        renderCredentials(data.sites);
        updateCredStats(data.sites);
      } else {
        showCredError('加载表单失败');
      }
    } catch (err) {
      console.error('Load credentials failed:', err);
      showCredError('无法连接到服务器');
    }
  }

  function renderCredentials(credentials) {
    if (credentials.length === 0) {
      credentialsList.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon">🔐</div>
          <div class="empty-text">暂无表单</div>
          <button class="btn btn-primary" id="credAddFirstBtn">添加第一个表单</button>
        </div>
      `;
      document.getElementById('credAddFirstBtn').addEventListener('click', () => openCredModal());
      return;
    }

    credentialsList.innerHTML = credentials.map(cred => `
      <div class="credential-item" data-id="${cred.id}">
        <div class="credential-header">
          <div class="credential-info">
            <div class="credential-name">${esc(cred.name)}</div>
            <div class="credential-url">${esc(cred.url_pattern)}</div>
          </div>
          <div class="credential-actions">
            <button class="btn btn-secondary cred-edit-btn" data-id="${cred.id}" style="padding: 6px 12px; font-size: 12px;">编辑</button>
            <button class="btn btn-danger cred-delete-btn" data-id="${cred.id}" style="padding: 6px 12px; font-size: 12px;">删除</button>
          </div>
        </div>
        <div class="credential-meta">
          <div class="meta-item">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
              <circle cx="12" cy="7" r="4"></circle>
            </svg>
            ${esc(cred.username)}
          </div>
          <div class="meta-item">
            <span class="badge ${cred.enabled ? 'badge-success' : 'badge-warning'}">
              ${cred.enabled ? '已启用' : '已禁用'}
            </span>
          </div>
          <div class="meta-item">
            <span class="badge badge-success">
              ${cred.match_type === 'hostname' ? '域名匹配' : cred.match_type}
            </span>
          </div>
        </div>
      </div>
    `).join('');

    credentialsList.querySelectorAll('.cred-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => editCredential(btn.dataset.id));
    });

    credentialsList.querySelectorAll('.cred-delete-btn').forEach(btn => {
      btn.addEventListener('click', () => deleteCredential(btn.dataset.id));
    });
  }

  function updateCredStats(credentials) {
    const total = credentials.length;
    const enabled = credentials.filter(c => c.enabled).length;
    credTotalCount.textContent = total;
    credEnabledCount.textContent = enabled;
    credDisabledCount.textContent = total - enabled;
  }

  function showCredError(message) {
    credentialsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">⚠️</div>
        <div class="empty-text">${message}</div>
      </div>
    `;
  }

  // ---------- 字段 / 动作构建器状态 ----------

  // 字段结构：{ name, label, type, value, match_mode, match_rules, match_options }
  // 动作结构：{ name, type, delay, match_mode, match_rules, match_options }
  let credFields = [];
  let credActions = [];

  const FIELD_TYPES = [
    ['text', '文本'],
    ['email', '邮箱'],
    ['password', '密码'],
    ['tel', '电话'],
    ['number', '数字'],
    ['url', '网址'],
    ['textarea', '多行文本'],
    ['select', '下拉选择'],
    ['checkbox', '勾选框'],
    ['radio', '单选框']
  ];

  const MATCH_MODES = [
    ['css', 'CSS 选择器'],
    ['xpath', 'XPath'],
    ['text', '可见文本'],
    ['attribute', '属性'],
    ['smart', '智能关键词']
  ];

  const ACTION_TYPES = [
    ['click', '点击元素'],
    ['submit', '提交表单'],
    ['wait', '等待']
  ];

  // 场景模板：给出字段骨架，用户可自由增删
  const CRED_TEMPLATES = {
    login: {
      fields: [
        { name: 'username', label: '用户名', type: 'text', value: '', match_mode: 'css', match_rules: ['input[type="text"], input[type="email"]'], match_options: {} },
        { name: 'password', label: '密码', type: 'password', value: '', match_mode: 'css', match_rules: ['input[type="password"]'], match_options: {} }
      ],
      actions: [
        { name: '提交登录', type: 'click', delay: 500, match_mode: 'css', match_rules: ['button[type="submit"], input[type="submit"]'], match_options: {} }
      ]
    },
    register: {
      fields: [
        { name: 'username', label: '用户名', type: 'text', value: '', match_mode: 'css', match_rules: ['#username, input[name*="user"]'], match_options: {} },
        { name: 'email', label: '邮箱', type: 'email', value: '', match_mode: 'css', match_rules: ['input[type="email"]'], match_options: {} },
        { name: 'password', label: '密码', type: 'password', value: '', match_mode: 'css', match_rules: ['input[name="password"]'], match_options: {} },
        { name: 'confirm_password', label: '确认密码', type: 'password', value: '', match_mode: 'smart', match_rules: [], match_options: { hints: ['confirm', '重复密码', '确认密码'] } },
        { name: 'agree', label: '同意条款', type: 'checkbox', value: true, match_mode: 'css', match_rules: ['input[type="checkbox"][name*="agree"]'], match_options: {} }
      ],
      actions: [
        { name: '提交注册', type: 'click', delay: 500, match_mode: 'css', match_rules: ['button[type="submit"]'], match_options: {} }
      ]
    },
    payment: {
      fields: [
        { name: 'card_number', label: '卡号', type: 'text', value: '', match_mode: 'smart', match_rules: [], match_options: { hints: ['card', '卡号', 'cardnumber'] } },
        { name: 'expiry', label: '有效期', type: 'text', value: '', match_mode: 'css', match_rules: ['input[name*="exp"], input[autocomplete="cc-exp"]'], match_options: {} },
        { name: 'cvv', label: '安全码', type: 'password', value: '', match_mode: 'css', match_rules: ['input[name*="cvv"], input[name*="cvc"]'], match_options: {} },
        { name: 'holder', label: '持卡人', type: 'text', value: '', match_mode: 'smart', match_rules: [], match_options: { hints: ['holder', '持卡人', 'name'] } }
      ],
      actions: [
        { name: '确认支付', type: 'click', delay: 800, match_mode: 'css', match_rules: ['button[type="submit"]'], match_options: {} }
      ]
    },
    search: {
      fields: [
        { name: 'keyword', label: '搜索关键词', type: 'text', value: '', match_mode: 'css', match_rules: ['input[type="search"], input[name="q"]'], match_options: {} }
      ],
      actions: [
        { name: '执行搜索', type: 'submit', delay: 300, match_mode: 'css', match_rules: ['input[type="search"], input[name="q"]'], match_options: {} }
      ]
    },
    custom: { fields: [], actions: [] }
  };

  function cloneTpl(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function modeRulesPlaceholder(mode) {
    if (mode === 'xpath') return '//input[@name="user"]';
    if (mode === 'text') return '登录 / Sign in（多个用逗号分隔）';
    if (mode === 'attribute') return 'placeholder=用户名';
    if (mode === 'smart') return 'username, user, 账号（关键词，逗号分隔）';
    return '#username, input[name="user"]';
  }

  // 把内部结构转换成运行时认识的 match_rules / match_options
  function buildMatcher(mode, rawRules) {
    const raw = (rawRules || '').trim();
    const parts = raw.split(/[,，\n]/).map((v) => v.trim()).filter(Boolean);

    if (mode === 'attribute') {
      // 语法：attr=value，可写多条；额外支持 attr=value:match
      const rule = parts[0] || '';
      const eq = rule.indexOf('=');
      const attr = eq > 0 ? rule.slice(0, eq).trim() : 'placeholder';
      const rest = eq > 0 ? rule.slice(eq + 1).trim() : rule;
      const match = { contains: 'contains', exact: 'exact', regex: 'regex' };
      let value = rest;
      let matchType = 'contains';
      const colon = rest.lastIndexOf(':');
      if (colon > 0 && match[rest.slice(colon + 1).trim()]) {
        value = rest.slice(0, colon).trim();
        matchType = match[rest.slice(colon + 1).trim()];
      }
      return { match_rules: [], match_options: { attr, value, match: matchType } };
    }

    if (mode === 'smart') {
      return { match_rules: [], match_options: { hints: parts } };
    }

    if (mode === 'text') {
      return { match_rules: parts, match_options: { match: 'contains' } };
    }

    return { match_rules: parts, match_options: {} };
  }

  // 反向：把 match_rules / match_options 还原成可编辑的一行文本
  function rulesToText(field) {
    const mode = field.match_mode || 'css';
    const opts = field.match_options || {};
    const rules = field.match_rules || [];

    if (mode === 'attribute') {
      if (!opts.attr) return '';
      const suffix = opts.match && opts.match !== 'contains' ? `:${opts.match}` : '';
      return `${opts.attr}=${opts.value || ''}${suffix}`;
    }
    if (mode === 'smart') {
      return (opts.hints || []).join(', ');
    }
    return rules.join(', ');
  }

  function renderFieldItem(field, index) {
    const typeOptions = FIELD_TYPES
      .map(([v, t]) => `<option value="${v}"${field.type === v ? ' selected' : ''}>${t}</option>`)
      .join('');
    const modeOptions = MATCH_MODES
      .map(([v, t]) => `<option value="${v}"${(field.match_mode || 'css') === v ? ' selected' : ''}>${t}</option>`)
      .join('');
    const isSecret = field.type === 'password';
    const isBool = field.type === 'checkbox' || field.type === 'radio';
    const valueInput = isBool
      ? `<select data-k="value">
           <option value="true"${field.value === true || field.value === 'true' ? ' selected' : ''}>勾选 / 是</option>
           <option value="false"${field.value === false || field.value === 'false' ? ' selected' : ''}>不勾选 / 否</option>
         </select>`
      : (isSecret
        ? `<div class="pwd-cell">
             <input type="password" data-k="value"
                    value="${esc(field.value == null ? '' : String(field.value))}"
                    placeholder="密码值">
             <button type="button" class="icon-btn" data-act="eye" title="显示/隐藏">👁</button>
           </div>`
        : `<input type="text" data-k="value"
                value="${esc(field.value == null ? '' : String(field.value))}"
                placeholder="要填充的值">`);

    return `
      <div class="b-item" data-index="${index}">
        <div class="b-item-head">
          <div class="b-item-index">${index + 1}</div>
          <input type="text" class="b-item-label" data-k="label"
                 value="${esc(field.label || '')}" placeholder="字段显示名，如：用户名">
          <div class="b-item-tools">
            <button type="button" class="icon-btn" data-act="up" ${index === 0 ? 'disabled' : ''} title="上移">↑</button>
            <button type="button" class="icon-btn" data-act="down" ${index === credFields.length - 1 ? 'disabled' : ''} title="下移">↓</button>
            <button type="button" class="icon-btn danger" data-act="del" title="删除">✕</button>
          </div>
        </div>
        <div class="b-item-grid">
          <div class="b-sub">
            <span>类型</span>
            <select data-k="type">${typeOptions}</select>
          </div>
          <div class="b-sub">
            <span>匹配方式</span>
            <select data-k="match_mode">${modeOptions}</select>
          </div>
          <div class="b-sub">
            <span>匹配规则</span>
            <input type="text" class="mono-input" data-k="rules"
                   value="${esc(rulesToText(field))}"
                   placeholder="${modeRulesPlaceholder(field.match_mode || 'css')}">
          </div>
          <div class="b-sub">
            <span>填充值</span>
            ${valueInput}
          </div>
        </div>
        <div class="b-item-grid-2">
          <div class="b-sub">
            <span>内部键名（保存用，可留空自动生成）</span>
            <input type="text" class="mono-input" data-k="name" value="${esc(field.name || '')}" placeholder="username">
          </div>
          <div class="b-sub">
            <span>必填</span>
            <select data-k="required">
              <option value="false"${field.required ? '' : ' selected'}>否</option>
              <option value="true"${field.required ? ' selected' : ''}>是</option>
            </select>
          </div>
        </div>
      </div>
    `;
  }

  function renderActionItem(action, index) {
    const typeOptions = ACTION_TYPES
      .map(([v, t]) => `<option value="${v}"${action.type === v ? ' selected' : ''}>${t}</option>`)
      .join('');
    const modeOptions = MATCH_MODES
      .map(([v, t]) => `<option value="${v}"${(action.match_mode || 'css') === v ? ' selected' : ''}>${t}</option>`)
      .join('');

    return `
      <div class="b-item" data-index="${index}">
        <div class="b-item-head">
          <div class="b-item-index">${index + 1}</div>
          <input type="text" class="b-item-label" data-k="name"
                 value="${esc(action.name || '')}" placeholder="动作名称，如：提交登录">
          <div class="b-item-tools">
            <button type="button" class="icon-btn" data-act="up" ${index === 0 ? 'disabled' : ''} title="上移">↑</button>
            <button type="button" class="icon-btn" data-act="down" ${index === credActions.length - 1 ? 'disabled' : ''} title="下移">↓</button>
            <button type="button" class="icon-btn danger" data-act="del" title="删除">✕</button>
          </div>
        </div>
        <div class="b-item-grid">
          <div class="b-sub">
            <span>动作类型</span>
            <select data-k="type">${typeOptions}</select>
          </div>
          <div class="b-sub">
            <span>匹配方式</span>
            <select data-k="match_mode">${modeOptions}</select>
          </div>
          <div class="b-sub">
            <span>匹配规则</span>
            <input type="text" class="mono-input" data-k="rules"
                   value="${esc(rulesToText(action))}"
                   placeholder="${modeRulesPlaceholder(action.match_mode || 'css')}">
          </div>
          <div class="b-sub">
            <span>延迟（毫秒）</span>
            <input type="number" data-k="delay" value="${Number(action.delay) || 0}" min="0" step="100">
          </div>
        </div>
      </div>
    `;
  }

  function renderCredBuilder() {
    const fieldList = document.getElementById('credFieldList');
    const actionList = document.getElementById('credActionList');
    const fieldCount = document.getElementById('credFieldCount');
    const actionCount = document.getElementById('credActionCount');

    fieldList.innerHTML = credFields.length
      ? credFields.map(renderFieldItem).join('')
      : '<div class="builder-empty">还没有字段，点右上角「添加字段」或选一个场景模板</div>';

    actionList.innerHTML = credActions.length
      ? credActions.map(renderActionItem).join('')
      : '<div class="builder-empty">还没有提交动作（可选，不配就不自动提交）</div>';

    fieldCount.textContent = `${credFields.length} 个字段`;
    actionCount.textContent = `${credActions.length} 个动作`;
  }

  // 从 DOM 读回当前编辑值，保证重新渲染不丢输入
  function syncBuilderFromDom() {
    document.querySelectorAll('#credFieldList .b-item').forEach((el) => {
      const i = Number(el.dataset.index);
      if (!credFields[i]) return;
      const f = credFields[i];
      el.querySelectorAll('[data-k]').forEach((ctrl) => {
        const k = ctrl.dataset.k;
        if (k === 'rules') {
          const m = buildMatcher(f.match_mode || 'css', ctrl.value);
          f.match_rules = m.match_rules;
          f.match_options = m.match_options;
        } else if (k === 'value') {
          f.value = ctrl.value === 'true' ? true : ctrl.value === 'false' ? false : ctrl.value;
        } else {
          f[k] = ctrl.value;
        }
      });
    });

    document.querySelectorAll('#credActionList .b-item').forEach((el) => {
      const i = Number(el.dataset.index);
      if (!credActions[i]) return;
      const a = credActions[i];
      el.querySelectorAll('[data-k]').forEach((ctrl) => {
        const k = ctrl.dataset.k;
        if (k === 'rules') {
          const m = buildMatcher(a.match_mode || 'css', ctrl.value);
          a.match_rules = m.match_rules;
          a.match_options = m.match_options;
        } else if (k === 'delay') {
          a.delay = Number(ctrl.value) || 0;
        } else {
          a[k] = ctrl.value;
        }
      });
    });
  }

  // 字段列表上方的「重新渲染前先存值」保护
  function rerenderFields(mutator) {
    syncBuilderFromDom();
    mutator();
    renderCredBuilder();
  }

  document.getElementById('credFieldList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const item = btn.closest('.b-item');
    const i = Number(item.dataset.index);
    const act = btn.dataset.act;

    // 密码显示/隐藏：只切 input.type，不重渲染以免丢值
    if (act === 'eye') {
      const input = item.querySelector('[data-k="value"]');
      if (input) input.type = input.type === 'password' ? 'text' : 'password';
      return;
    }

    rerenderFields(() => {
      if (act === 'del') credFields.splice(i, 1);
      if (act === 'up' && i > 0) credFields.splice(i - 1, 0, credFields.splice(i, 1)[0]);
      if (act === 'down' && i < credFields.length - 1) credFields.splice(i + 1, 0, credFields.splice(i, 1)[0]);
    });
  });

  document.getElementById('credActionList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const item = btn.closest('.b-item');
    const i = Number(item.dataset.index);
    const act = btn.dataset.act;

    syncBuilderFromDom();
    if (act === 'del') credActions.splice(i, 1);
    if (act === 'up' && i > 0) credActions.splice(i - 1, 0, credActions.splice(i, 1)[0]);
    if (act === 'down' && i < credActions.length - 1) credActions.splice(i + 1, 0, credActions.splice(i, 1)[0]);
    renderCredBuilder();
  });

  // 切换匹配方式时刷新 placeholder 与内部结构
  document.getElementById('credFieldList').addEventListener('change', (e) => {
    if (e.target.dataset.k !== 'match_mode') return;
    const item = e.target.closest('.b-item');
    const i = Number(item.dataset.index);
    syncBuilderFromDom();
    credFields[i].match_mode = e.target.value;
    credFields[i].match_rules = [];
    credFields[i].match_options = {};
    renderCredBuilder();
  });

  document.getElementById('credActionList').addEventListener('change', (e) => {
    if (e.target.dataset.k !== 'match_mode') return;
    const item = e.target.closest('.b-item');
    const i = Number(item.dataset.index);
    syncBuilderFromDom();
    credActions[i].match_mode = e.target.value;
    credActions[i].match_rules = [];
    credActions[i].match_options = {};
    renderCredBuilder();
  });

  document.getElementById('credAddFieldBtn').addEventListener('click', () => {
    rerenderFields(() => {
      credFields.push({
        name: '', label: `字段 ${credFields.length + 1}`, type: 'text', value: '',
        match_mode: 'css', match_rules: [], match_options: {}
      });
    });
  });

  document.getElementById('credAddActionBtn').addEventListener('click', () => {
    syncBuilderFromDom();
    credActions.push({
      name: `动作 ${credActions.length + 1}`, type: 'click', delay: 500,
      match_mode: 'css', match_rules: [], match_options: {}
    });
    renderCredBuilder();
  });

  // 场景模板
  document.getElementById('credTemplates').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tpl]');
    if (!btn) return;
    const tpl = CRED_TEMPLATES[btn.dataset.tpl];
    if (!tpl) return;

    // 如果有已配置的内容，使用 toast 提示而不是 confirm
    if (credFields.length || credActions.length) {
      showToast('已应用场景模板', 'success');
    }

    // 保留用户已填的值：同名/同标签字段沿用旧值
    const oldByLabel = {};
    credFields.forEach((f) => { oldByLabel[(f.label || '').trim()] = f.value; });

    credFields = cloneTpl(tpl.fields).map((f) => ({
      ...f,
      value: oldByLabel[(f.label || '').trim()] !== undefined ? oldByLabel[(f.label || '').trim()] : f.value
    }));
    credActions = cloneTpl(tpl.actions);
    renderCredBuilder();
  });

  // ---------- 表单与字段结构互转 ----------

  // 旧格式（username/password/selectors）→ 字段列表
  function fieldsFromCredential(cred) {
    const out = [];

    // 优先使用 credential_sets
    const sets = cred.credential_sets;
    if (Array.isArray(sets) && sets.length) {
      const def = sets.find((x) => x.is_default) || sets[0];
      if (Array.isArray(def.fields) && def.fields.length) {
        return def.fields.map((f) => ({
          name: f.name || '',
          label: f.label || f.name || '',
          type: f.type || 'text',
          value: f.value == null ? '' : f.value,
          match_mode: f.match_mode || 'css',
          match_rules: f.match_rules || (f.selector ? [f.selector] : []),
          match_options: f.match_options || {},
          required: !!f.required
        }));
      }
    }

    const sel = cred.selectors || {};
    if (sel.username) {
      out.push({ name: 'username', label: '用户名', type: 'text', value: cred.username || '', match_mode: 'css', match_rules: [sel.username], match_options: {}, required: true });
    }
    if (sel.password) {
      out.push({ name: 'password', label: '密码', type: 'password', value: cred.password || '', match_mode: 'css', match_rules: [sel.password], match_options: {}, required: true });
    }
    if (Array.isArray(cred.extra_fields)) {
      cred.extra_fields.forEach((f) => {
        out.push({
          name: f.name || '', label: f.label || f.name || '',
          type: f.type || 'text', value: f.value == null ? '' : f.value,
          match_mode: f.match_mode || 'css',
          match_rules: f.match_rules || (f.selector ? [f.selector] : []),
          match_options: f.match_options || {}, required: !!f.required
        });
      });
    }

    // 一个字段都没有时，给个空骨架，避免弹窗空白
    if (!out.length) {
      out.push(
        { name: 'username', label: '用户名', type: 'text', value: cred.username || '', match_mode: 'css', match_rules: [], match_options: {} },
        { name: 'password', label: '密码', type: 'password', value: cred.password || '', match_mode: 'css', match_rules: [], match_options: {} }
      );
    }

    return out;
  }

  function actionsFromCredential(cred) {
    if (Array.isArray(cred.auto_actions) && cred.auto_actions.length) {
      return cred.auto_actions.map((a) => ({
        name: a.name || '',
        type: a.type || 'click',
        delay: Number(a.delay) || 0,
        match_mode: a.match_mode || 'css',
        match_rules: a.match_rules || (a.selector ? [a.selector] : []),
        match_options: a.match_options || {}
      }));
    }

    // 旧格式的 auto_submit + selectors.submit → 一条点击动作
    const sel = cred.selectors || {};
    if (cred.auto_submit && sel.submit) {
      return [{
        name: '提交', type: 'click', delay: 500,
        match_mode: 'css', match_rules: [sel.submit], match_options: {}
      }];
    }

    return [];
  }

  // 字段列表 → 提交给后端的载荷（同时写新格式与旧字段，保证兼容）
  function credentialPayloadFromForm() {
    syncBuilderFromDom();

    const fields = credFields.map((f, i) => {
      const m = buildMatcher(f.match_mode || 'css', rulesToText(f));
      const name = (f.name || '').trim() || `field_${i + 1}`;
      const entry = {
        name,
        label: f.label || name,
        type: f.type || 'text',
        value: f.value,
        match_mode: f.match_mode || 'css',
        match_rules: m.match_rules,
        match_options: m.match_options
      };
      if (f.required) entry.required = true;
      return entry;
    });

    const actions = credActions.map((a) => {
      const m = buildMatcher(a.match_mode || 'css', rulesToText(a));
      return {
        name: a.name || '动作',
        type: a.type || 'click',
        delay: Number(a.delay) || 0,
        match_mode: a.match_mode || 'css',
        match_rules: m.match_rules,
        match_options: m.match_options
      };
    });

    // 向后兼容：抽取 username / password / selectors
    const firstCss = (f) => {
      const list = f.match_rules || [];
      return list.length ? list.join(', ') : '';
    };
    const userField = fields.find((f) => ['text', 'email', 'tel'].includes(f.type));
    const pwdField = fields.find((f) => f.type === 'password');
    const submitAction = actions.find((a) => a.type === 'click' || a.type === 'submit');

    const payload = {
      name: document.getElementById('credName').value.trim(),
      url_pattern: document.getElementById('credUrlPattern').value.trim(),
      match_type: document.getElementById('credMatchType').value,
      fill_mode: document.getElementById('credFillMode').value,
      enabled: document.getElementById('credEnabled').checked,

      // 新格式
      credential_sets: [{
        name: '默认账号',
        is_default: true,
        fields
      }],
      auto_actions: actions,

      // 旧格式（保持兼容，老版本扩展/脚本仍可工作）
      username: userField ? String(userField.value == null ? '' : userField.value) : '',
      password: pwdField ? String(pwdField.value == null ? '' : pwdField.value) : '',
      selectors: {
        username: userField ? firstCss(userField) : '',
        password: pwdField ? firstCss(pwdField) : '',
        submit: submitAction ? firstCss(submitAction) : ''
      },
      auto_submit: !!submitAction,
      extra_fields: fields
        .filter((f) => !['text', 'email', 'tel', 'password'].includes(f.type) || (f !== userField && f !== pwdField))
        .map((f) => ({
          name: f.name,
          label: f.label,
          type: f.type,
          value: f.value,
          match_mode: f.match_mode,
          match_rules: f.match_rules,
          match_options: f.match_options
        }))
    };

    const iframe = document.getElementById('credIframe').value.trim();
    if (iframe) payload.iframe = iframe;

    const stepsRaw = document.getElementById('credSteps').value.trim();
    if (stepsRaw) {
      try {
        payload.steps = JSON.parse(stepsRaw);
      } catch (err) {
        throw new Error('多步骤流程 JSON 格式有误：' + err.message);
      }
    }

    return payload;
  }

  function openCredModal(credential = null) {
    if (credential) {
      credEditingId = credential.id;
      credModalTitle.textContent = '编辑表单';
      document.getElementById('credName').value = credential.name || '';
      document.getElementById('credUrlPattern').value = credential.url_pattern || '';
      document.getElementById('credMatchType').value = credential.match_type || 'hostname';
      document.getElementById('credFillMode').value = credential.fill_mode || 'auto';
      document.getElementById('credEnabled').checked = !!credential.enabled;
      document.getElementById('credAutoSubmit').checked = !!credential.auto_submit;
      document.getElementById('credIframe').value = credential.iframe || '';
      document.getElementById('credSteps').value = Array.isArray(credential.steps) && credential.steps.length
        ? JSON.stringify(credential.steps, null, 2)
        : '';

      credFields = fieldsFromCredential(credential);
      credActions = actionsFromCredential(credential);
    } else {
      credEditingId = null;
      credModalTitle.textContent = '添加表单';
      credentialForm.reset();
      document.getElementById('credEnabled').checked = true;
      document.getElementById('credIframe').value = '';
      document.getElementById('credSteps').value = '';

      // 新表单默认给登录模板（字段选择器留空，提示用户填写）
      credFields = cloneTpl(CRED_TEMPLATES.login.fields);
      credActions = cloneTpl(CRED_TEMPLATES.login.actions);
    }

    renderCredBuilder();
    credModal.hidden = false;
  }

  function closeCredModal() {
    credModal.hidden = true;
    credEditingId = null;
  }

  async function editCredential(id) {
    try {
      const data = await credStore('get', { id });
      if (data.success) {
        openCredModal(data.site);
      } else {
        showAlert('加载表单失败', 'error');
      }
    } catch (err) {
      console.error('Edit credential failed:', err);
      showAlert('无法连接到服务器', 'error');
    }
  }

  async function deleteCredential(id) {
    if (!confirm('确定要删除这个表单吗？此操作不可恢复。')) return;

    try {
      const data = await credStore('remove', { id });
      if (data.success) {
        showAlert('✅ 表单已删除');
        await loadCredentials();
      } else {
        showAlert('❌ 删除失败', 'error');
      }
    } catch (err) {
      console.error('Delete credential failed:', err);
      showAlert('❌ 无法连接到服务器', 'error');
    }
  }

  credentialForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    let formData;
    try {
      formData = credentialPayloadFromForm();
    } catch (err) {
      showAlert('❌ ' + err.message, 'error');
      return;
    }

    if (!formData.name || !formData.url_pattern) {
      showAlert('❌ 请填写表单名称与 URL 模式', 'error');
      return;
    }

    if (!credFields.length) {
      showAlert('❌ 至少需要配置一个字段', 'error');
      return;
    }

    try {
      const data = credEditingId
        ? await credStore('update', { id: credEditingId, patch: formData })
        : await credStore('add', { site: formData });
      if (data.success) {
        showAlert(credEditingId ? '✅ 表单已更新' : '✅ 表单已添加');
        closeCredModal();
        await loadCredentials();
      } else {
        showAlert('❌ ' + (data.error || '操作失败'), 'error');
      }
    } catch (err) {
      console.error('Submit failed:', err);
      showAlert('❌ 无法连接到服务器', 'error');
    }
  });

  credAddBtn.addEventListener('click', () => openCredModal());
  credModalClose.addEventListener('click', closeCredModal);
  credModalBackdrop.addEventListener('click', closeCredModal);
  credCancelBtn.addEventListener('click', closeCredModal);

  credExportBtn.addEventListener('click', async () => {
    try {
      const data = await credStore('export', {});
      if (data.success) {
        const blob = new Blob([JSON.stringify({ sites: data.sites, settings: data.settings }, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `browserpilot-credentials-${new Date().toISOString().split('T')[0]}.json`;
        a.click();
        URL.revokeObjectURL(url);
        showAlert('✅ 表单已导出');
      } else {
        showAlert('❌ 导出失败', 'error');
      }
    } catch (err) {
      console.error('Export failed:', err);
      showAlert('❌ 无法连接到服务器', 'error');
    }
  });

  credImportBtn.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'application/json';
    input.onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        const result = await credStore('import', { data });
        if (result.success) {
          showAlert(`✅ 成功导入 ${result.imported} 个表单`);
          await loadCredentials();
        } else {
          showAlert('❌ 导入失败: ' + result.error, 'error');
        }
      } catch (err) {
        console.error('Import failed:', err);
        showAlert('❌ 导入失败: ' + err.message, 'error');
      }
    };
    input.click();
  });

  // Esc 关闭弹窗
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !credModal.hidden) {
      closeCredModal();
    }
  });

  // ============ 脚本管理 ============

  // 脚本相关 DOM 元素
  const scriptListView = document.getElementById('scriptListView');
  const scriptEditorView = document.getElementById('scriptEditorView');
  const scriptExecutionView = document.getElementById('scriptExecutionView');
  const scriptList = document.getElementById('scriptList');
  const scriptListEmpty = document.getElementById('scriptListEmpty');
  const scriptListWrap = document.getElementById('scriptListWrap');
  const scriptCreateBtn = document.getElementById('scriptCreateBtn');
  const scriptImportBtn = document.getElementById('scriptImportBtn');
  const scriptMarketplaceBtn = document.getElementById('scriptMarketplaceBtn');
  const scriptImportInput = document.getElementById('scriptImportInput');
  const scriptBackBtn = document.getElementById('scriptBackBtn');
  const scriptEditorTitle = document.getElementById('scriptEditorTitle');
  const scriptValidateBtn = document.getElementById('scriptValidateBtn');
  const scriptSaveBtn = document.getElementById('scriptSaveBtn');
  const scriptRunBtn = document.getElementById('scriptRunBtn');
  const scriptName = document.getElementById('scriptName');
  const scriptDescription = document.getElementById('scriptDescription');
  const scriptTimeout = document.getElementById('scriptTimeout');
  const scriptTrigger = document.getElementById('scriptTrigger');
  const scriptTriggerConfig = document.getElementById('scriptTriggerConfig');
  const scriptTriggerConfigField = document.getElementById('scriptTriggerConfigField');
  const scriptPermissions = document.getElementById('scriptPermissions');
  const scriptCode = document.getElementById('scriptCode');
  const scriptInsertToolBtn = document.getElementById('scriptInsertToolBtn');
  const scriptToolPanel = document.getElementById('scriptToolPanel');
  const scriptCloseToolPanel = document.getElementById('scriptCloseToolPanel');
  const scriptToolSearch = document.getElementById('scriptToolSearch');
  const scriptToolList = document.getElementById('scriptToolList');
  const scriptExecBackBtn = document.getElementById('scriptExecBackBtn');
  const scriptExecTitle = document.getElementById('scriptExecTitle');
  const scriptClearExecBtn = document.getElementById('scriptClearExecBtn');
  const scriptExecutionList = document.getElementById('scriptExecutionList');

  let currentScriptId = null;
  let currentScript = null;
  let allTools = [];

  // 工具列表（从 script-permissions.js 复制）
  const TOOL_CATEGORIES = {
    high: {
      label: '🔐 敏感数据',
      tools: ['cookiesGet', 'cookiesSet', 'cookiesRemove', 'credentialsList', 'credentialsFill', 
              'credentialsAdd', 'credentialsRemove', 'storageGet', 'storageSet', 'storageRemove']
    },
    medium: {
      label: '🌐 页面控制',
      tools: ['tabOpen', 'tabClose', 'tabsActivate', 'windowCreate', 'windowClose', 
              'elementClick', 'elementInput', 'formSubmit', 'formFill', 'pageInjectJS']
    },
    low: {
      label: '📋 只读',
      tools: ['tabsList', 'pageScreenshot', 'pageGetDOM', 'pageGetText', 'browserGetInfo',
              'historySearch', 'bookmarksSearch', 'networkGetLog']
    }
  };

  // 加载脚本列表
  async function loadScripts() {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'script.list' });
      if (!response) {
        console.error('Failed to load scripts: No response from background script');
        return;
      }
      if (response.success) {
        renderScriptList(response.data || []);
      } else {
        console.error('Failed to load scripts:', response.error);
      }
    } catch (err) {
      console.error('Failed to load scripts:', err);
    }
  }

  // 渲染脚本列表
  async function renderScriptList(scripts) {
    if (!scripts || scripts.length === 0) {
      scriptListEmpty.style.display = 'block';
      scriptList.innerHTML = '';
      if (scriptListWrap) scriptListWrap.style.display = 'none';
      return;
    }

    // 置顶状态统一以脚本对象的 pinned 字段为准（Popup 读同一份数据）
    scriptListEmpty.style.display = 'none';
    if (scriptListWrap) scriptListWrap.style.display = 'block';

    const TRIGGER_LABEL = { manual: '手动', cron: '定时', pageMatch: '页面匹配' };

    // 一行一个脚本：状态灯 | 名称+描述+徽章 | 触发/执行 | 操作
    scriptList.innerHTML = scripts.map(script => {
      const isPinned = script.pinned === true;
      const isEnabled = script.enabled !== false;
      const triggerType = script.trigger?.type || 'manual';
      const triggerLabel = TRIGGER_LABEL[triggerType] || triggerType;
      const count = script.executionCount || 0;
      const lastRun = script.lastExecutedAt ? formatTime(script.lastExecutedAt) : '';

      const tags = [
        renderPermissionBadges(script.maxPermissionLevel),
        isEnabled ? '' : '<span class="tag-badge warn">已禁用</span>',
        isPinned ? '<span class="tag-badge">已置顶</span>' : '',
      ].filter(Boolean).join('');

      return `
        <div class="script-row ${isEnabled ? '' : 'script-row-disabled'}" data-id="${script.id}">
          <span class="script-row-state ${isEnabled ? '' : 'off'}" title="${isEnabled ? '已启用' : '已禁用'}"></span>

          <div class="script-row-main" data-role="edit-area" title="点击编辑：${escapeHtml(script.name)}">
            <div class="script-row-name">
              <span class="script-row-name-text">${escapeHtml(script.name)}</span>
              ${isPinned ? '<span class="script-row-pin" title="已置顶到 Popup">📌</span>' : ''}
            </div>
            <div class="script-row-desc">${escapeHtml(script.description || '无描述')}</div>
            ${tags ? `<div class="script-row-tags">${tags}</div>` : ''}
          </div>

          <div class="script-row-meta">
            <span title="触发方式">${triggerLabel}</span>
            <span title="执行次数">▶ ${count}</span>
            ${lastRun ? `<span title="最近执行">${lastRun}</span>` : ''}
          </div>

          <div class="script-row-actions">
            <button class="row-btn primary" data-action="run" data-script-id="${script.id}" title="立即执行，结果显示在页面悬浮面板">运行</button>
            <button class="row-btn" data-action="edit" data-script-id="${script.id}" title="编辑脚本">编辑</button>
            <button class="row-btn" data-action="logs" data-script-id="${script.id}" title="查看执行记录">日志</button>
            <span class="row-btn-sep"></span>
            <button class="row-btn" data-action="pin" data-script-id="${script.id}" title="${isPinned ? '从 Popup 快捷脚本移除' : '添加到 Popup 快捷脚本'}">${isPinned ? '取消置顶' : '置顶'}</button>
            <button class="row-btn" data-action="toggle" data-script-id="${script.id}" title="${isEnabled ? '禁用后不会被执行' : '重新启用这个脚本'}">${isEnabled ? '禁用' : '启用'}</button>
            <button class="row-btn" data-action="export" data-script-id="${script.id}" title="导出为 JSON 文件">导出</button>
            <button class="row-btn" data-action="publish" data-script-id="${script.id}" title="分享到脚本库">分享</button>
            <button class="row-btn danger" data-action="delete" data-script-id="${script.id}" title="删除这个脚本">删除</button>
          </div>
        </div>
      `;
    }).join('');

    // 绑定按钮事件（MV3 CSP 禁止内联 onclick）
    scriptList.querySelectorAll('[data-action]').forEach(btn => {
      const action = btn.dataset.action;
      const scriptId = btn.dataset.scriptId;

      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        switch (action) {
          case 'edit':
            await window.editScript(scriptId);
            break;
          case 'run':
            await window.runScript(scriptId);
            break;
          case 'logs':
            await window.viewScriptExecutions(scriptId);
            break;
          case 'pin':
            await window.togglePinScript(scriptId);
            break;
          case 'toggle':
            await window.toggleEnabledScript(scriptId);
            break;
          case 'export':
            await window.exportScript(scriptId);
            break;
          case 'publish':
            await window.publishScript(scriptId);
            break;
          case 'delete':
            await window.deleteScript(scriptId);
            break;
        }
      });
    });

    // 诊断：行数 + 操作列是否挤爆（列表布局最容易出问题的就是横向溢出）
    const rows = Array.from(scriptList.querySelectorAll('.script-row'));
    const overflowRows = rows.filter((r) => r.scrollWidth > r.clientWidth + 1).length;
    const actionWidths = rows.map((r) => {
      const act = r.querySelector('.script-row-actions');
      return act ? Math.round(act.getBoundingClientRect().width) : 0;
    });
    console.log(
      `[Scripts] 列表已渲染: ${rows.length} 行 | 视口 ${window.innerWidth}px` +
      ` | 操作列宽 ${actionWidths.join('/')}px` +
      (overflowRows > 0 ? ` | ⚠ 溢出 ${overflowRows} 行` : ' | 无溢出')
    );
    scriptList.querySelectorAll('[data-role="edit-area"]').forEach(area => {
      const row = area.closest('.script-row');
      const scriptId = row && row.dataset.id;
      if (!scriptId) return;
      area.addEventListener('click', () => window.editScript(scriptId));
    });
  }

  // 渲染权限徽章
  function renderPermissionBadges(level) {
    const badges = {
      high: '<span class="permission-badge high">🔐 敏感数据</span>',
      medium: '<span class="permission-badge medium">🌐 页面控制</span>',
      low: '<span class="permission-badge low">📋 只读</span>',
      none: ''
    };
    return badges[level] || badges.none;
  }

  // 创建新脚本
  scriptCreateBtn.addEventListener('click', () => {
    currentScriptId = null;
    currentScript = null;
    scriptEditorTitle.textContent = '新建脚本';
    scriptName.value = '';
    scriptDescription.value = '';
    scriptTimeout.value = '30000';
    scriptTrigger.value = 'manual';
    scriptTriggerConfig.value = '';
    scriptTriggerConfigField.style.display = 'none';
    scriptCode.value = '// 在这里编写脚本代码\n// 使用 ctx.tools.* 调用工具\n\nawait ctx.tools.tabOpen({ url: "https://example.com" });\nreturn { done: true };';
    updatePermissionsPreview();
    showScriptEditor();
  });

  // 导入脚本（JSON 文件）
  // 后端 script.import 会重新生成 id，所以重复导入同一文件不会互相覆盖
  scriptImportBtn.addEventListener('click', () => {
    scriptImportInput.value = '';
    scriptImportInput.click();
  });

  // 打开脚本库
  scriptMarketplaceBtn.addEventListener('click', () => {
    chrome.tabs.create({
      url: chrome.runtime.getURL('src/marketplace/marketplace.html')
    });
  });

  scriptImportInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;

    try {
      const text = await file.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch (err) {
        showAlert('❌ 文件不是合法的 JSON', 'error');
        return;
      }

      // 兼容两种格式：单个脚本对象，或 { scripts: [...] } 批量
      const items = Array.isArray(data) ? data : Array.isArray(data.scripts) ? data.scripts : [data];

      let ok = 0;
      const errors = [];
      for (const item of items) {
        if (!item || typeof item !== 'object' || !item.code) {
          errors.push('缺少 code 字段');
          continue;
        }
        const res = await chrome.runtime.sendMessage({ action: 'script.import', script: item });
        if (res && res.success) {
          ok++;
        } else {
          errors.push((res && res.error) || '未知错误');
        }
      }

      if (ok > 0) {
        showAlert(`✅ 已导入 ${ok} 个脚本${errors.length ? `，${errors.length} 个失败` : ''}`);
        await loadScripts();
      } else {
        showAlert('❌ 导入失败: ' + (errors[0] || '没有可用脚本'), 'error');
      }
    } catch (err) {
      console.error('Failed to import scripts:', err);
      showAlert('❌ 导入失败: ' + err.message, 'error');
    }
  });

  // 编辑脚本
  window.editScript = async (scriptId) => {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'script.get', scriptId });
      if (response.success && response.data) {
        currentScriptId = scriptId;
        currentScript = response.data;
        scriptEditorTitle.textContent = '编辑脚本';
        scriptName.value = response.data.name || '';
        scriptDescription.value = response.data.description || '';
        scriptTimeout.value = response.data.timeout || 30000;
        scriptTrigger.value = response.data.trigger?.type || 'manual';
        scriptTriggerConfig.value = response.data.trigger?.config || '';
        scriptTriggerConfigField.style.display = response.data.trigger?.type !== 'manual' ? 'block' : 'none';
        scriptCode.value = response.data.code || '';
        updatePermissionsPreview();
        showScriptEditor();
      }
    } catch (err) {
      console.error('Failed to load script:', err);
      showAlert('❌ 加载脚本失败', 'error');
    }
  };

  // 删除脚本
  window.deleteScript = async (scriptId) => {
    if (!confirm('确定要删除这个脚本吗？')) return;
    try {
      const response = await chrome.runtime.sendMessage({ action: 'script.delete', scriptId });
      if (response.success) {
        showAlert('✅ 脚本已删除');
        await loadScripts();
      } else {
        showAlert('❌ 删除失败: ' + response.error, 'error');
      }
    } catch (err) {
      console.error('Failed to delete script:', err);
      showAlert('❌ 删除失败', 'error');
    }
  };

  // 切换脚本启用/禁用状态
  // 禁用的脚本不会被执行（scriptEngine.execute 会直接抛错），
  // 定时与页面匹配触发也会跳过，适合临时关掉某个自动化。
  window.toggleEnabledScript = async (scriptId) => {
    try {
      const current = await chrome.runtime.sendMessage({ action: 'script.get', scriptId });
      const currentEnabled = !(current && current.data && current.data.enabled === false);
      const nextEnabled = !currentEnabled;

      const response = await chrome.runtime.sendMessage({
        action: 'script.update',
        scriptId,
        updates: { enabled: nextEnabled }
      });

      if (response && response.success) {
        showAlert(nextEnabled ? '✅ 已启用该脚本' : '✅ 已禁用该脚本');
        await loadScripts();
      } else {
        showAlert('❌ 操作失败: ' + ((response && response.error) || '未知错误'), 'error');
      }
    } catch (err) {
      console.error('Failed to toggle enabled:', err);
      showAlert('❌ 操作失败', 'error');
    }
  };

  // 导出单个脚本为 JSON 文件
  window.exportScript = async (scriptId) => {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'script.export', scriptId });
      if (!response || !response.success || !response.data) {
        showAlert('❌ 导出失败: ' + ((response && response.error) || '未知错误'), 'error');
        return;
      }

      const script = response.data;
      // 导出的字段够用就行，不把执行统计这类运行时数据带走
      const payload = {
        name: script.name,
        description: script.description,
        code: script.code,
        timeout: script.timeout,
        trigger: script.trigger,
        enabled: script.enabled,
        pinned: script.pinned,
      };

      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `browserpilot-script-${(script.name || 'script').replace(/[^\w\u4e00-\u9fa5-]/g, '_')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // 稍后再释放，避免下载还没开始就被回收
      setTimeout(() => URL.revokeObjectURL(url), 5000);

      showAlert('✅ 已导出');
    } catch (err) {
      console.error('Failed to export script:', err);
      showAlert('❌ 导出失败', 'error');
    }
  };

  // 分享脚本到脚本库
  window.publishScript = async (scriptId) => {
    try {
      // 先获取脚本信息
      const response = await chrome.runtime.sendMessage({ action: 'script.get', scriptId });
      if (!response || !response.success || !response.data) {
        showAlert('❌ 获取脚本失败: ' + ((response && response.error) || '未知错误'), 'error');
        return;
      }

      const script = response.data;

      // 显示确认对话框
      const visibility = confirm(`分享脚本「${script.name}」到脚本库？\n\n点击「确定」公开分享\n点击「取消」私有分享（仅自己可见）`);

      // 发布脚本
      const publishResponse = await chrome.runtime.sendMessage({
        action: 'script.publish',
        scriptId,
        options: { visibility: visibility ? 'public' : 'private' }
      });

      if (!publishResponse || !publishResponse.success) {
        showAlert('❌ 分享失败: ' + ((publishResponse && publishResponse.error) || '未知错误'), 'error');
        return;
      }

      showAlert(`✅ 已分享到脚本库（${visibility ? '公开' : '私有'}）`);
    } catch (err) {
      console.error('Failed to publish script:', err);
      showAlert('❌ 分享失败', 'error');
    }
  };

  // 切换脚本置顶状态
  // 只保留一份真相：脚本对象的 pinned 字段；Popup 通过 script.list 读取
  window.togglePinScript = async (scriptId) => {
    try {
      const current = await chrome.runtime.sendMessage({ action: 'script.get', scriptId });
      const nextPinned = !(current && current.data && current.data.pinned === true);

      const response = await chrome.runtime.sendMessage({
        action: 'script.update',
        scriptId,
        updates: { pinned: nextPinned }
      });

      if (response && response.success) {
        showAlert(nextPinned ? '✅ 已添加到 Popup 快捷脚本' : '✅ 已从 Popup 移除');
        await loadScripts();
      } else {
        showAlert('❌ 操作失败: ' + ((response && response.error) || '未知错误'), 'error');
      }
    } catch (err) {
      console.error('Failed to toggle pin:', err);
      showAlert('❌ 操作失败', 'error');
    }
  };

  // 运行脚本
  // 执行过程和结果统一展示在「当前活动网页」的悬浮面板里：设置页本身是
  // chrome-extension:// 页面，没法承载面板，只能借助用户正在浏览的那个页面。
  window.runScript = async (scriptId) => {
    try {
      showAlert('▶ 正在执行脚本...', 'success', 0);

      // 先在活动标签页打开面板，用户才能实时看到日志
      const opened = await chrome.runtime.sendMessage({ action: 'overlay.open' });
      const overlayReady = !!(opened && opened.success);

      // 页面目标由 UI 显式给出：面板所在页就是脚本要操作的页。
      // 引擎不再隐式回落到活动标签页，所以这里必须传。
      const response = await chrome.runtime.sendMessage({
        action: 'script.execute',
        scriptId,
        tabId: opened && opened.tabId
      });
      if (response.success) {
        const exec = response.data;
        if (exec.status === 'success') {
          if (overlayReady) {
            showAlert(`✅ 已执行 (${exec.duration}ms)，结果见页面悬浮面板`);
          } else {
            // 受限页面兜底：设置页自己弹完整结果
            let resultMsg = `✅ 脚本执行成功 (${exec.duration}ms)`;
            if (exec.result !== undefined && exec.result !== null) {
              const resultStr = typeof exec.result === 'object'
                ? JSON.stringify(exec.result, null, 2)
                : String(exec.result);
              resultMsg += `\n\n返回结果:\n${resultStr}`;
            }
            alert(resultMsg + '\n\n（当前页面不支持悬浮面板，已在此处展示）');
          }
        } else {
          showAlert(`❌ 脚本执行失败: ${exec.error}`, 'error');
        }
        await loadScripts();
      } else {
        showAlert('❌ 执行失败: ' + response.error, 'error');
      }
    } catch (err) {
      console.error('Failed to run script:', err);
      showAlert('❌ 执行失败', 'error');
    }
  };

  // 查看执行记录
  window.viewScriptExecutions = async (scriptId) => {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'script.getExecutions', scriptId, limit: 20 });
      if (response.success) {
        currentScriptId = scriptId;
        const scriptResponse = await chrome.runtime.sendMessage({ action: 'script.get', scriptId });
        scriptExecTitle.textContent = `${scriptResponse.data?.name || '脚本'} - 执行记录`;
        renderExecutionList(response.data || []);
        showExecutionView();
      }
    } catch (err) {
      console.error('Failed to load executions:', err);
    }
  };

  // 渲染执行记录
  function renderExecutionList(executions) {
    if (!executions || executions.length === 0) {
      scriptExecutionList.innerHTML = '<div class="empty-state"><p>暂无执行记录</p></div>';
      return;
    }

    scriptExecutionList.innerHTML = executions.map(exec => `
      <div class="execution-item">
        <div class="execution-header">
          <span class="execution-status ${exec.status}">${exec.status === 'success' ? '✓ 成功' : exec.status === 'failed' ? '✗ 失败' : '⏳ 运行中'}</span>
          <span class="execution-time">${formatTime(exec.startedAt)}</span>
          <span class="execution-duration">${exec.duration ? exec.duration + 'ms' : '-'}</span>
        </div>
        ${exec.logs && exec.logs.length > 0 ? `
          <div class="execution-logs">
            ${exec.logs.slice(-10).map(log => `
              <div class="execution-log-entry ${log.level}">${escapeHtml(log.message)}</div>
            `).join('')}
          </div>
        ` : ''}
        ${exec.result ? `
          <div class="execution-result">
            <div class="execution-result-label">返回结果:</div>
            <div class="execution-result-value">${escapeHtml(JSON.stringify(exec.result, null, 2))}</div>
          </div>
        ` : ''}
        ${exec.error ? `
          <div class="execution-result" style="background: rgba(198, 40, 40, 0.08);">
            <div class="execution-result-label">错误:</div>
            <div class="execution-result-value" style="color: #c62828;">${escapeHtml(exec.error)}</div>
          </div>
        ` : ''}
      </div>
    `).join('');
  }

  // 清空执行记录
  scriptClearExecBtn.addEventListener('click', async () => {
    if (!confirm('确定要清空所有执行记录吗？')) return;
    try {
      await chrome.runtime.sendMessage({ action: 'script.clearExecutions', scriptId: currentScriptId });
      showAlert('✅ 执行记录已清空');
      scriptExecutionList.innerHTML = '<div class="empty-state"><p>暂无执行记录</p></div>';
    } catch (err) {
      console.error('Failed to clear executions:', err);
    }
  });

  // 保存脚本
  scriptSaveBtn.addEventListener('click', async () => {
    const scriptData = {
      name: scriptName.value.trim() || '未命名脚本',
      description: scriptDescription.value.trim(),
      code: scriptCode.value,
      timeout: parseInt(scriptTimeout.value) || 30000,
      trigger: {
        type: scriptTrigger.value,
        config: scriptTriggerConfig.value
      }
    };

    try {
      let response;
      if (currentScriptId) {
        response = await chrome.runtime.sendMessage({ 
          action: 'script.update', 
          scriptId: currentScriptId, 
          updates: scriptData 
        });
      } else {
        response = await chrome.runtime.sendMessage({ 
          action: 'script.create', 
          script: scriptData 
        });
      }

      if (response.success) {
        showAlert('✅ 脚本已保存');
        if (!currentScriptId) {
          currentScriptId = response.data.id;
          currentScript = response.data;
        }
        await loadScripts();
      } else {
        showAlert('❌ 保存失败: ' + response.error, 'error');
      }
    } catch (err) {
      console.error('Failed to save script:', err);
      showAlert('❌ 保存失败', 'error');
    }
  });

  // 验证脚本
  scriptValidateBtn.addEventListener('click', async () => {
    try {
      const response = await chrome.runtime.sendMessage({ 
        action: 'script.validate', 
        code: scriptCode.value 
      });
      if (response.success) {
        const result = response.data;
        if (result.valid) {
          let msg = '✅ 语法正确';
          if (result.warnings && result.warnings.length > 0) {
            msg += `，但有 ${result.warnings.length} 个警告`;
          }
          showAlert(msg);
        } else {
          showAlert('❌ 语法错误: ' + result.syntaxError, 'error');
        }
        updatePermissionsPreview();
      }
    } catch (err) {
      console.error('Failed to validate script:', err);
    }
  });

  // 返回脚本列表
  scriptBackBtn.addEventListener('click', showScriptList);
  scriptExecBackBtn.addEventListener('click', showScriptList);

  // 触发方式切换
  scriptTrigger.addEventListener('change', () => {
    scriptTriggerConfigField.style.display = scriptTrigger.value !== 'manual' ? 'block' : 'none';
  });

  // 代码变化时更新权限预览
  scriptCode.addEventListener('input', debounce(updatePermissionsPreview, 500));

  // 更新权限预览
  function updatePermissionsPreview() {
    const code = scriptCode.value;
    // 简单的权限分析
    const permissions = [];
    if (/ctx\.tools\.(cookies|credentials|storage)/i.test(code)) {
      permissions.push({ level: 'high', label: '🔐 敏感数据' });
    }
    if (/ctx\.tools\.(tab|window|element|form|page|input)/i.test(code)) {
      permissions.push({ level: 'medium', label: '🌐 页面控制' });
    }
    if (/ctx\.tools\.(tabs|page|history|bookmarks|network|browser)/i.test(code)) {
      permissions.push({ level: 'low', label: '📋 只读' });
    }

    if (permissions.length > 0) {
      scriptPermissions.innerHTML = '<strong>此脚本需要以下权限：</strong> ' + 
        permissions.map(p => `<span class="permission-badge ${p.level}">${p.label}</span>`).join(' ');
      scriptPermissions.style.display = 'flex';
    } else {
      scriptPermissions.style.display = 'none';
    }
  }

  // 工具面板
  scriptInsertToolBtn.addEventListener('click', () => {
    scriptToolPanel.style.display = 'flex';
    renderToolList();
  });

  scriptCloseToolPanel.addEventListener('click', () => {
    scriptToolPanel.style.display = 'none';
  });

  scriptToolSearch.addEventListener('input', debounce(() => {
    renderToolList(scriptToolSearch.value);
  }, 300));

  function renderToolList(filter = '') {
    const filterLower = filter.toLowerCase();
    let html = '';
    
    for (const [level, category] of Object.entries(TOOL_CATEGORIES)) {
      const tools = category.tools.filter(t => t.toLowerCase().includes(filterLower));
      if (tools.length === 0) continue;
      
      html += `<div style="padding: 8px 12px; font-size: 11px; color: var(--text-secondary); text-transform: uppercase;">${category.label}</div>`;
      for (const tool of tools) {
        html += `
          <div class="tool-item" data-tool="${escapeHtml(tool)}">
            <div class="tool-item-icon ${level}">${level === 'high' ? '🔐' : level === 'medium' ? '🌐' : '📋'}</div>
            <div class="tool-item-info">
              <div class="tool-item-name">${tool}</div>
            </div>
          </div>
        `;
      }
    }
    
    scriptToolList.innerHTML = html || '<div class="empty-state">无匹配工具</div>';

    // 绑定事件（MV3 CSP 禁止内联 onclick，否则点了完全没反应）
    scriptToolList.querySelectorAll('.tool-item[data-tool]').forEach((el) => {
      el.addEventListener('click', () => {
        window.insertTool(el.dataset.tool);
      });
    });
  }

  window.insertTool = (tool) => {
    const snippet = `await ctx.tools.${tool}({});`;
    const pos = scriptCode.selectionStart;
    const before = scriptCode.value.substring(0, pos);
    const after = scriptCode.value.substring(pos);
    scriptCode.value = before + snippet + after;
    scriptCode.focus();
    scriptCode.setSelectionRange(pos + snippet.length, pos + snippet.length);
    scriptToolPanel.style.display = 'none';
    updatePermissionsPreview();
  };

  // 视图切换
  function showScriptList() {
    scriptListView.style.display = 'block';
    scriptEditorView.style.display = 'none';
    scriptExecutionView.style.display = 'none';
    loadScripts();
  }

  function showScriptEditor() {
    scriptListView.style.display = 'none';
    scriptEditorView.style.display = 'block';
    scriptExecutionView.style.display = 'none';
  }

  function showExecutionView() {
    scriptListView.style.display = 'none';
    scriptEditorView.style.display = 'none';
    scriptExecutionView.style.display = 'block';
  }

  // 工具函数
  function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function formatTime(dateStr) {
    if (!dateStr) return '';
    const date = new Date(dateStr);
    const now = new Date();
    const diff = now - date;
    
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    if (diff < 604800000) return Math.floor(diff / 86400000) + ' 天前';
    
    return date.toLocaleDateString('zh-CN');
  }

  function debounce(fn, delay) {
    let timer;
    return function(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), delay);
    };
  }

  // ============ 工具列表 ============
  const TOOLS_CATALOG = {
    '标签页管理': {
      'tab.open': '打开新标签页并导航到指定 URL',
      'tab.close': '关闭指定标签页',
      'tabs.list': '获取所有标签页列表',
      'tabs.listManaged': '获取扩展管理的标签页列表',
      'tabs.activate': '激活指定标签页',
      'tabs.getGroupInfo': '获取标签页分组信息',
      'tabs.closeAllManaged': '关闭所有扩展管理的标签页',
      'tabs.closeAll': '关闭所有标签页',
      'tabs.closeByPattern': '按 URL 模式批量关闭标签页'
    },
    '窗口管理': {
      'window.create': '创建新窗口',
      'window.getInfo': '获取窗口详细信息',
      'window.list': '获取所有窗口列表',
      'window.resize': '调整窗口大小',
      'window.move': '移动窗口位置',
      'window.focus': '聚焦窗口',
      'window.minimize': '最小化窗口',
      'window.maximize': '最大化窗口',
      'window.restore': '恢复窗口',
      'window.close': '关闭窗口',
      'window.listManaged': '获取扩展管理的窗口列表',
      'window.closeAllManaged': '关闭所有扩展管理的窗口'
    },
    '页面操作': {
      'page.injectJS': '在页面中执行 JavaScript 代码',
      'page.getDOM': '获取页面的 DOM 结构',
      'page.getText': '获取页面的文本内容',
      'page.find': '在页面中查找文本',
      'page.screenshot': '截取页面截图',
      'page.pdf': '将页面导出为 PDF',
      'page.print': '打印页面',
      'page.reload': '刷新页面',
      'page.navigateBack': '页面后退',
      'page.navigateForward': '页面前进',
      'page.scroll': '滚动页面到指定位置',
      'page.zoom': '设置页面缩放级别',
      'page.uploadFile': '上传文件到页面的 file input',
      'page.uploadFileFromUrl': '从 URL 下载并上传文件',
      'page.exportMarkdown': '将页面内容导出为 Markdown',
      'page.getConsole': '获取页面控制台日志',
      'page.getNetwork': '获取页面网络请求记录',
      'page.startNetworkMonitor': '启动网络监控',
      'page.stopNetworkMonitor': '停止网络监控',
      'page.getNetworkStatus': '获取网络监控状态'
    },
    '元素操作': {
      'element.click': '点击元素',
      'element.input': '向输入框输入文本',
      'element.select': '选择下拉框选项',
      'element.hover': '鼠标悬停在元素上',
      'element.drag': '拖拽元素到目标位置',
      'element.getAttribute': '获取元素属性',
      'element.setAttribute': '设置元素属性',
      'element.getValue': '获取表单元素值',
      'element.setValue': '设置表单元素值',
      'element.focus': '聚焦元素',
      'element.blur': '取消元素焦点'
    },
    '输入模拟': {
      'input.press': '按下指定按键',
      'input.type': '输入文本',
      'input.hotkey': '按下组合键',
      'input.mouseClick': '在指定位置点击',
      'input.mouseDoubleClick': '在指定位置双击',
      'input.mouseRightClick': '在指定位置右键点击',
      'input.mouseMove': '移动鼠标到指定位置',
      'input.mouseDrag': '从起点拖拽到终点'
    },
    '表单操作': {
      'form.submit': '提交表单',
      'form.reset': '重置表单',
      'form.fill': '批量填充表单字段',
      'form.getValues': '获取表单所有字段值'
    },
    'Cookie 管理': {
      'cookies.get': '获取指定 URL 的 Cookie',
      'cookies.set': '写入 Cookie',
      'cookies.remove': '删除指定 Cookie'
    },
    '存储管理': {
      'storage.get': '获取 LocalStorage / SessionStorage 数据',
      'storage.set': '写入存储数据',
      'storage.remove': '删除存储项'
    },
    '历史记录': {
      'history.search': '按关键词搜索浏览历史',
      'history.getVisits': '获取指定 URL 的访问记录',
      'history.delete': '删除指定的历史记录'
    },
    '书签管理': {
      'bookmarks.search': '按关键词搜索书签',
      'bookmarks.get': '获取完整的书签树',
      'bookmarks.create': '创建书签或文件夹',
      'bookmarks.remove': '删除书签或文件夹'
    },
    '下载管理': {
      'downloads.search': '获取下载列表',
      'downloads.pause': '暂停下载任务',
      'downloads.resume': '恢复暂停的下载',
      'downloads.cancel': '取消下载任务',
      'downloads.erase': '清除下载记录',
      'downloads.openDirectory': '打开下载文件目录',
      'downloads.showInFolder': '在文件夹中显示文件'
    },
    '扩展管理': {
      'extensions.list': '列出已安装的扩展',
      'extensions.enable': '启用扩展',
      'extensions.disable': '禁用扩展',
      'extensions.uninstall': '卸载扩展'
    },
    '网络监控': {
      'network.getLog': '获取网络请求日志',
      'network.getStats': '获取网络请求统计',
      'network.clearLog': '清空网络日志',
      'network.exportHAR': '导出网络请求为 HAR 格式',
      'network.addMock': '添加网络请求 Mock 规则',
      'network.removeMock': '删除指定的 Mock 规则',
      'network.updateMock': '更新 Mock 规则',
      'network.getMocks': '获取所有 Mock 规则',
      'network.clearMocks': '清除所有 Mock 规则',
      'network.setConditions': '设置网络条件（模拟慢速/离线）',
      'network.clearConditions': '清除网络条件',
      'network.getConditions': '获取当前网络条件',
      'network.getStatus': '获取网络监控状态'
    },
    '智能表单': {
      'credentials.add': '添加表单',
      'credentials.list': '列出所有表单',
      'credentials.remove': '删除表单',
      'credentials.fill': '自动填充表单到登录页面',
      'credentials.export': '导出表单',
      'credentials.import': '导入表单'
    },
    '浏览器信息': {
      'browser.getInfo': '获取浏览器详细信息',
      'browser.getVersion': '获取浏览器版本',
      'browser.getCapabilities': '获取浏览器支持的功能'
    },
    '系统管理': {
      'system.getInfo': '获取系统信息',
      'system.getStatus': '获取连接状态',
      'system.getBrowserInfo': '获取浏览器信息',
      'system.reconnect': '重新连接',
      'system.disconnect': '断开连接',
      'system.regenerateCredentials': '重新生成设备凭证',
      'system.reload': '重新加载扩展'
    }
  };

  let toolsRendered = false;
  function renderToolsList() {
    if (toolsRendered) return;
    toolsRendered = true;

    const container = document.getElementById('toolsList');
    if (!container) return;

    // 分类图标和颜色映射
    const categoryMeta = {
      '标签页管理': { icon: '📑', color: '#007AFF' },
      '窗口管理': { icon: '🪟', color: '#AF52DE' },
      '页面操作': { icon: '🖱️', color: '#34C759' },
      '元素操作': { icon: '🎯', color: '#FF9500' },
      '输入模拟': { icon: '⌨️', color: '#FF2D55' },
      '表单操作': { icon: '📝', color: '#FFCC00' },
      'Cookie 管理': { icon: '🍪', color: '#5856D6' },
      '存储管理': { icon: '💾', color: '#00C7BE' },
      '历史记录': { icon: '📜', color: '#8E8E93' },
      '书签管理': { icon: '🔖', color: '#FF3B30' },
      '下载管理': { icon: '📥', color: '#5AC8FA' },
      '扩展管理': { icon: '🧩', color: '#34C759' },
      '网络监控': { icon: '🌐', color: '#5856D6' },
      '智能表单': { icon: '🔐', color: '#FF9500' },
      '浏览器信息': { icon: 'ℹ️', color: '#00C7BE' },
      '系统管理': { icon: '⚙️', color: '#8E8E93' }
    };

    let totalTools = 0;
    let html = '';
    for (const [category, tools] of Object.entries(TOOLS_CATALOG)) {
      const count = Object.keys(tools).length;
      totalTools += count;
      const meta = categoryMeta[category] || { icon: '📦', color: '#999' };

      html += `<div class="tools-category" data-category="${esc(category)}">`;
      html += `<div class="tools-category-header" data-toggle-collapse="1">`;
      html += `<div class="tools-category-icon" style="background:${meta.color}15;">${meta.icon}</div>`;
      html += `<h3 class="tools-category-title">${esc(category)}</h3>`;
      html += `<span class="tools-category-count">${count}</span>`;
      html += `<span class="tools-category-toggle">▼</span>`;
      html += `</div>`;
      html += `<div class="tools-grid">`;
      for (const [name, desc] of Object.entries(tools)) {
        html += `
          <div class="tool-card" data-name="${esc(name)}" data-desc="${esc(desc)}">
            <div class="tool-card-icon" style="background:${meta.color};"></div>
            <div class="tool-card-body">
              <div class="tool-name">${esc(name)}</div>
              <p class="tool-desc">${esc(desc)}</p>
            </div>
          </div>
        `;
      }
      html += `</div></div>`;
    }
    container.innerHTML = html;

    // 更新总数
    const totalEl = document.getElementById('toolsTotalCount');
    if (totalEl) totalEl.textContent = totalTools;

    // 搜索功能
    const searchInput = document.getElementById('toolsSearchInput');
    const noResult = document.getElementById('toolsNoResult');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        const query = e.target.value.toLowerCase().trim();
        const cards = container.querySelectorAll('.tool-card');
        let visibleCount = 0;

        cards.forEach(card => {
          const name = (card.dataset.name || '').toLowerCase();
          const desc = (card.dataset.desc || '').toLowerCase();
          if (!query || name.includes(query) || desc.includes(query)) {
            card.classList.remove('hidden');
            visibleCount++;
          } else {
            card.classList.add('hidden');
          }
        });

        // 隐藏空分类
        container.querySelectorAll('.tools-category').forEach(cat => {
          const visibleCards = cat.querySelectorAll('.tool-card:not(.hidden)');
          cat.style.display = visibleCards.length === 0 ? 'none' : '';
        });

        // 显示无结果提示
        if (noResult) {
          noResult.style.display = visibleCount === 0 ? 'block' : 'none';
        }
      });
    }
  }

  // ============ 启动 ============

  /**
   * 直接从 storage.local 预填连接参数。
   * 背景 Service Worker 未启动/已崩溃时 getStatus 会失败，若只依赖它回填，
   * 设置页会显示成「参数全空」——容易误判为配置丢失（实际凭证还在 storage 里）。
   * 选项页本身有 storage 权限，直接读一次做兜底。
   */
  async function prefillCredentialsFromStorage() {
    try {
      const data = await chrome.storage.local.get('bp_credentials');
      const saved = data?.bp_credentials;
      if (!saved) return;
      if (!serverUrlInput.value && saved.serverUrl) serverUrlInput.value = saved.serverUrl;
      if (!deviceIdInput.value && saved.deviceId) deviceIdInput.value = saved.deviceId;
      if (!deviceSecretInput.value && saved.deviceSecret) deviceSecretInput.value = saved.deviceSecret;
    } catch (err) {
      console.warn('[Options] 从 storage 预填连接参数失败:', err);
    }
  }

  /**
   * 检测「上次重载没回来」。
   * system.reload 前会写入 bp_reload_pending 标记，SW 重新起来后自行清除。
   * 若标记超过阈值仍在，说明重载后后台可能没能启动（典型原因：改坏了代码导致语法错误），
   * 此时扩展无法自述，只能在这里提示用户手动重载——把静默失败变成可见告警。
   *
   * 判定用两个信号，避免误报：
   *   1. pending 标记残留超时；
   *   2. 后台真的不响应（getStatus 失败/超时）。
   * 若后台响应正常但标记残留（例如旧版本留下的脏数据），顺手把标记清掉，不再打扰用户。
   */
  async function checkReloadStalled() {
    const PENDING_KEY = 'bp_reload_pending';
    const STALE_MS = 60 * 1000;
    const banner = document.getElementById('reloadStallBanner');
    const msg = document.getElementById('reloadStallMsg');
    if (!banner || !msg) return;

    let pending = null;
    try {
      const data = await chrome.storage.local.get(PENDING_KEY);
      pending = data?.[PENDING_KEY];
    } catch (err) {
      console.warn('[Options] 读取重载标记失败:', err);
      return;
    }
    if (!pending || !pending.at) return;

    const age = Date.now() - pending.at;
    if (age < STALE_MS) return;

    // 信号 2：后台是否还活着
    const alive = await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, 3000);
      chrome.runtime
        .sendMessage({ action: 'getStatus' })
        .then((resp) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(!!resp);
        })
        .catch(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(false);
        });
    });

    if (alive) {
      // 后台正常，标记只是脏数据：清掉，避免下次误报
      try {
        await chrome.storage.local.remove(PENDING_KEY);
      } catch {
        /* 清理失败不影响使用 */
      }
      return;
    }

    const seconds = Math.round(age / 1000);
    msg.textContent = `重载请求已发起 ${seconds} 秒，但后台仍未响应（最近一次：${new Date(
      pending.at
    ).toLocaleString()}）。`;
    banner.style.display = 'block';
  }

  await prefillCredentialsFromStorage();
  await checkReloadStalled();
  await initTabs();
  startPolling();
});
