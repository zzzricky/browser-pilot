/**
 * Popup Script - 控制面板
 *
 * 展示连接状态与**失败原因**，提供「重新连接 / 断开 / 重新生成密钥」操作。
 */

document.addEventListener('DOMContentLoaded', async () => {
  // 状态区
  const statusDot = document.getElementById('statusDot');
  const statusChip = document.getElementById('statusChip');
  const detailsPanel = document.getElementById('detailsPanel');
  const statusText = document.getElementById('statusText');
  const deviceIdEl = document.getElementById('deviceId');
  const serverUrlEl = document.getElementById('serverUrl');
  const popupAccountEl = document.getElementById('popupAccount');

  // 错误提示区
  const errorCard = document.getElementById('errorCard');
  const errorTitle = document.getElementById('errorTitle');
  const errorMessage = document.getElementById('errorMessage');
  const errorDetail = document.getElementById('errorDetail');
  const errorRetry = document.getElementById('errorRetry');

  // 操作按钮
  const reconnectBtn = document.getElementById('reconnectBtn');
  const disconnectBtn = document.getElementById('disconnectBtn');
  const regenerateBtn = document.getElementById('regenerateBtn');
  const actionConnected = document.getElementById('actionConnected');
  const actionDisconnected = document.getElementById('actionDisconnected');

  // 链接
  const openOptions = document.getElementById('openOptions');
  const openCredentials = document.getElementById('openCredentials');

  // 快捷操作
  const quickActions = document.getElementById('quickActions');
  const screenshotVisibleBtn = document.getElementById('screenshotVisibleBtn');
  const screenshotFullBtn = document.getElementById('screenshotFullBtn');
  const exportPdfBtn = document.getElementById('exportPdfBtn');
  const getNetworkBtn = document.getElementById('getNetworkBtn');
  const getConsoleBtn = document.getElementById('getConsoleBtn');
  const exportMarkdownBtn = document.getElementById('exportMarkdownBtn');
  const actionStatus = document.getElementById('actionStatus');
  const actionExtra = document.getElementById('actionExtra');

  // MCP 配置
  const mcpConfig = document.getElementById('mcpConfig');
  const copyMcpConfig = document.getElementById('copyMcpConfig');

  let latestState = null;
  let latestCredentials = null;
  let refreshTimer = null;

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

  // ============ 悬浮提示 ============
  // 用统一的浮层代替原生 title：原生 title 有约 1 秒延迟、样式不可控，
  // 而 popup 空间小，提示太慢用户基本看不到。
  const tooltipEl = document.getElementById('tooltip');
  let tipTarget = null;

  function showTip(target) {
    const text = target?.getAttribute?.('data-tip');
    if (!text || !tooltipEl) return;

    tipTarget = target;
    tooltipEl.textContent = text;
    tooltipEl.classList.add('show');

    // 先渲染再测量，避免取到 0 宽高
    const tipW = tooltipEl.offsetWidth;
    const tipH = tooltipEl.offsetHeight;
    const rect = target.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;

    // 水平居中于目标，并限制在窗口内
    let left = rect.left + rect.width / 2 - tipW / 2;
    left = Math.max(6, Math.min(left, vw - tipW - 6));

    // 优先显示在上方，空间不足则显示在下方
    let top = rect.top - tipH - 6;
    if (top < 4) top = rect.bottom + 6;
    if (top + tipH > vh - 4) top = Math.max(4, vh - tipH - 4);

    tooltipEl.style.left = left + 'px';
    tooltipEl.style.top = top + 'px';
  }

  function hideTip() {
    tipTarget = null;
    if (tooltipEl) tooltipEl.classList.remove('show');
  }

  document.querySelectorAll('[data-tip]').forEach((el) => {
    el.addEventListener('mouseenter', () => showTip(el));
    el.addEventListener('mouseleave', hideTip);
    // 键盘聚焦时也显示，方便无障碍使用
    el.addEventListener('focus', () => showTip(el));
    el.addEventListener('blur', hideTip);
  });

  // 页面滚动或尺寸变化时收起，避免浮层停在错位置
  window.addEventListener('scroll', hideTip, true);
  window.addEventListener('resize', hideTip);

  // ============ 详情面板展开/收起 ============
  // 默认收起，只显示一行状态；点击状态胶囊才展开设备 ID / 服务器 / 连接操作
  function setDetailsExpanded(expanded) {
    if (!detailsPanel) return;
    detailsPanel.hidden = !expanded;
    if (statusChip) statusChip.classList.toggle('expanded', expanded);
  }

  function toggleDetails() {
    if (!detailsPanel) return;
    setDetailsExpanded(detailsPanel.hidden);
  }

  if (statusChip) {
    statusChip.addEventListener('click', toggleDetails);
  }

  // ============ 状态渲染 ============

  function renderState(payload) {
    const { connected, state } = payload || {};
    latestState = state || null;
    latestCredentials = payload?.credentials || null;

    const status = state?.status || (connected ? 'connected' : 'disconnected');

    // 状态点与文案
    if (connected || status === 'connected') {
      statusDot.className = 'status-dot online';
      statusText.textContent = STATUS_TEXT.connected;
    } else if (status === 'connecting') {
      statusDot.className = 'status-dot offline';
      statusText.textContent = STATUS_TEXT.connecting;
    } else {
      statusDot.className = 'status-dot offline';
      statusText.textContent = STATUS_TEXT[status] || '未连接';
    }

    // 按钮显隐：已连接只显示「断开连接」，未连接显示「重新连接」+「重新生成密钥」
    const isConnected = Boolean(connected);
    actionConnected.style.display = isConnected ? 'flex' : 'none';
    actionDisconnected.style.display = isConnected ? 'none' : 'block';
    
    // 快捷操作区域：已连接时显示
    quickActions.style.display = isConnected ? 'block' : 'none';

    // 设备信息
    const creds = payload?.credentials;
    if (creds) {
      deviceIdEl.textContent = creds.deviceId ? creds.deviceId.substring(0, 8) + '...' : '未生成';
      deviceIdEl.title = creds.deviceId || '';
      serverUrlEl.textContent = creds.serverUrl || '未配置';
      serverUrlEl.title = creds.serverUrl || '';
      
      // 更新 MCP 配置
      updateMcpConfig(creds, isConnected);
    }

    renderAccount();

    renderError(connected, state);
  }

  /** 渲染当前登录账号 */
  async function renderAccount() {
    if (!popupAccountEl) return;
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'user.get' });
      const user = resp?.user;
      popupAccountEl.textContent = user?.loggedIn ? user.username : '未登录';
      popupAccountEl.title = user?.loggedIn ? `用户 ID：${user.userId}` : '首次连接会自动创建账号';
    } catch (err) {
      popupAccountEl.textContent = '未登录';
    }
  }

  // 更新 MCP 配置显示
  function updateMcpConfig(creds, isConnected) {
    if (!mcpConfig) return;
    
    // 只有在已连接且已有 MCP 凭证时显示 MCP 配置
    const hasCredential = Boolean(creds && (creds.mcpToken || creds.user?.apiKey));
    if (isConnected && hasCredential) {
      mcpConfig.style.display = 'block';
    } else {
      mcpConfig.style.display = 'none';
    }
  }

  function renderError(connected, state) {
    if (!state || connected || state.status === 'connected') {
      errorCard.style.display = 'none';
      return;
    }

    const reason = state.reason;

    // 手动断开不是错误，正常展示即可
    if (reason === 'manual_disconnect' || state.status === 'idle') {
      errorCard.style.display = 'none';
      return;
    }

    // 连接中不显示错误
    if (state.status === 'connecting') {
      errorCard.style.display = 'none';
      return;
    }

    errorCard.style.display = 'block';
    // 出错时自动展开详情，方便查看设备 ID / 服务器
    setDetailsExpanded(true);
    errorTitle.textContent = REASON_TITLE[reason] || '连接失败';
    errorMessage.textContent = state.message || '';
    errorDetail.textContent = state.detail ? `详情：${state.detail}` : '';

    // 重试提示
    errorRetry.className = 'error-retry';
    if (state.status === 'error') {
      errorRetry.className = 'error-retry manual';
      errorRetry.textContent = '已停止自动重试，请点击「重新连接」或「重新生成密钥」';
    } else if (state.nextRetryAt && state.nextRetryAt > Date.now()) {
      const seconds = Math.max(1, Math.ceil((state.nextRetryAt - Date.now()) / 1000));
      errorRetry.textContent = `将在 ${seconds} 秒后自动重试（第 ${state.attempt || 1} 次）`;
    } else {
      errorRetry.textContent = '';
    }
  }

  // 每秒刷新一次倒计时
  function startRefreshLoop() {
    refreshStatus();
    refreshTimer = setInterval(() => {
      if (!latestState) {
        refreshStatus();
        return;
      }
      // 只更新倒计时文案，避免频繁请求
      if (latestState.nextRetryAt && latestState.nextRetryAt > Date.now()) {
        const seconds = Math.max(1, Math.ceil((latestState.nextRetryAt - Date.now()) / 1000));
        errorRetry.textContent = `将在 ${seconds} 秒后自动重试（第 ${latestState.attempt || 1} 次）`;
      }
      refreshStatus();
    }, 1000);
  }

  // ============ 状态加载 ============

  async function refreshStatus() {
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getStatus' });
      renderState(resp);
    } catch (err) {
      console.error('[Popup] refreshStatus failed:', err);
    }
  }

  // ============ 操作按钮 ============

  // 重新连接
  reconnectBtn.addEventListener('click', async () => {
    reconnectBtn.textContent = '连接中...';
    reconnectBtn.disabled = true;

    try {
      await chrome.runtime.sendMessage({ action: 'reconnect' });
      await refreshStatus();
    } finally {
      reconnectBtn.textContent = '重新连接';
      reconnectBtn.disabled = false;
    }
  });

  // 断开连接
  disconnectBtn.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ action: 'disconnect' });
    await refreshStatus();
  });

  // 重新生成密钥
  regenerateBtn.addEventListener('click', async () => {
    const confirmed = confirm(
      '重新生成密钥会创建一台全新设备：\n\n' +
        '· 旧密钥立即失效\n' +
        '· 服务端旧设备记录会被清理\n' +
        '· 服务端保存的指令历史不会迁移\n\n' +
        '确定继续吗？'
    );
    if (!confirmed) return;

    const originalText = regenerateBtn.textContent;
    regenerateBtn.textContent = '生成中...';
    regenerateBtn.disabled = true;

    try {
      const result = await chrome.runtime.sendMessage({ action: 'regenerateCredentials' });

      if (result?.ok) {
        await refreshStatus();
      } else {
        alert('生成失败：' + (result?.message || result?.error || '未知错误'));
      }
    } catch (err) {
      alert('生成失败：' + err.message);
    } finally {
      regenerateBtn.textContent = originalText;
      regenerateBtn.disabled = false;
    }
  });

  // ============ 链接 ============

  openOptions.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });

  // ============ MCP 配置复制 ============

  // 复制辅助函数
  async function copyToClipboard(text, button) {
    try {
      await navigator.clipboard.writeText(text);
      const originalHTML = button.innerHTML;
      button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"></polyline></svg>';
      button.style.color = 'var(--success)';
      setTimeout(() => {
        button.innerHTML = originalHTML;
        button.style.color = '';
      }, 1500);
    } catch (err) {
      console.error('[Popup] Copy failed:', err);
    }
  }

  // 复制完整配置（含项目描述）
  if (copyMcpConfig) {
    copyMcpConfig.addEventListener('click', async () => {
      const creds = latestCredentials;
      if (!creds || !creds.serverUrl) return;

      const serverUrl = creds.serverUrl.replace(/\/$/, '');
      const mcpUrlValue = serverUrl.replace(/:\d+$/, ':17100') + '/mcp';
      // 新版本：设备绑定时服务端一次性下发的 MCP 凭证；旧版本回退 user.apiKey
      const mcpToken = creds.mcpToken || creds.user?.apiKey || '';
      if (!mcpToken) return;

      const configJson = JSON.stringify({
        mcpServers: {
          browserpilot: {
            transport: 'streamable-http',
            url: mcpUrlValue,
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
- 认证通过 X-API-Key 请求头（值即当前登录用户的 token），已包含在上方配置中
- 常用工具：tabs_list（列出标签页）、browser_navigate（导航）、page_screenshot（截图）、element_click（点击）、input_type（输入）
- 操作浏览器前建议先 tabs_list 查看当前标签页状态
- 新标签页操作建议用 active:false 避免干扰用户`;

      await copyToClipboard(configText, copyMcpConfig);
    });
  }

  openCredentials.addEventListener('click', async (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html#credentials') });
  });

  const openLogs = document.getElementById('openLogs');
  openLogs.addEventListener('click', async (e) => {
    e.preventDefault();
    // 打开设置页并自动切换到说明页签
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html#help') });
  });

  // ============ 快捷操作 ============

  // 显示操作状态
  function showActionStatus(message, type = 'info') {
    hideTip();
    actionStatus.textContent = message;
    actionStatus.className = `action-status ${type}`;
    clearActionExtra();

    // 3秒后自动隐藏（成功状态）
    if (type === 'success') {
      setTimeout(() => {
        actionStatus.className = 'action-status';
        clearActionExtra();
      }, 3000);
    }
  }

  // 在状态栏下方给一个可点的补充动作，例如「在文件夹中显示」
  function showActionExtra(label, handler) {
    clearActionExtra();
    if (!actionExtra) return;

    const link = document.createElement('a');
    link.href = '#';
    link.className = 'action-extra-link';
    link.textContent = label;
    link.addEventListener('click', async (e) => {
      e.preventDefault();
      await handler();
    });

    actionExtra.replaceChildren(link);
    actionExtra.style.display = 'block';
  }

  function clearActionExtra() {
    if (!actionExtra) return;
    actionExtra.replaceChildren();
    actionExtra.style.display = 'none';
  }

  // 统一解析「保存结果」
  //
  // save:true 走的是扩展本地下载，真实字段是 saved / downloadPath / downloadId；
  // savedFile 只出现在由服务端落盘的旧链路里，保留作兜底。
  // 之前几处直接读 savedFile，导致本地链路下预览/定位分支永远进不去。
  function resolveSaved(payload) {
    if (!payload) return null;
    if (payload.saved && payload.downloadPath) {
      return { local: true, path: payload.downloadPath, downloadId: payload.downloadId };
    }
    if (payload.savedFile) {
      return { local: false, url: payload.savedFile.url };
    }
    return null;
  }

  // 把绝对路径缩短成 exports/xxx，避免撑爆 320px 宽的状态栏
  function shortPath(path) {
    if (!path) return '';
    return String(path).split('/exports/').pop();
  }

  // 在系统文件夹中定位文件；失败则退化为提示路径
  async function revealInFolder(downloadId, path) {
    try {
      if (!downloadId) throw new Error('缺少下载记录');
      await chrome.downloads.show(downloadId);
    } catch (err) {
      showActionStatus(`文件位置：${path || '未知'}`, 'info');
    }
  }

  // 打开扩展内预览页（图片 / PDF）
  function openPreview(previewUrl) {
    if (!previewUrl) return false;
    chrome.tabs.create({ url: previewUrl });
    return true;
  }

  // 从设置里取服务器地址（旧的服务器落盘链路兜底用）
  async function getServerUrl() {
    try {
      const credsResp = await chrome.runtime.sendMessage({ action: 'getCredentials' });
      return (credsResp?.credentials?.serverUrl || 'http://43.138.237.36:17080').replace(/\/$/, '');
    } catch (err) {
      return 'http://43.138.237.36:17080';
    }
  }

  async function buildServerUrl(pathPart) {
    return (await getServerUrl()) + pathPart;
  }

  /**
   * 统一处理「保存了文件」类命令的结果（截图 / PDF）
   *
   * 三条出路，优先级从上到下：
   * 1. 有 previewUrl → 开扩展内预览页，并在状态栏给定位入口
   * 2. 本地已保存 → 状态栏显示短路径 + 「在文件夹中显示」
   * 3. 旧的服务端落盘链路 → 用服务器地址打开
   */
  async function handleSavedArtifact(data, hooks) {
    // 保存失败要明确报错，不能假装成功
    if (data.saveError) {
      showActionStatus('✗ 保存失败：' + data.saveError, 'error');
      return;
    }

    const saved = resolveSaved(data);

    if (openPreview(data.previewUrl)) {
      hooks.onPreview();
      if (saved && saved.local) {
        showActionExtra('在文件夹中显示', () => revealInFolder(saved.downloadId, saved.path));
      }
      return;
    }

    if (saved && saved.local) {
      hooks.onSaved(saved);
      showActionExtra('在文件夹中显示', () => revealInFolder(saved.downloadId, saved.path));
      // 预览本身失败（例如内容过大）时补一句原因
      if (data.previewError) {
        showActionStatus(`${hooks.label}已保存 → ${shortPath(saved.path)}（${data.previewError}）`, 'info');
      }
      return;
    }

    if (saved && !saved.local) {
      chrome.tabs.create({ url: await buildServerUrl(saved.url) });
      hooks.onPreview();
      return;
    }

    hooks.onNothing();
  }

  // 禁用/启用所有操作按钮
  function setActionsDisabled(disabled) {
    const buttons = [screenshotVisibleBtn, screenshotFullBtn, exportPdfBtn, getNetworkBtn, getConsoleBtn, exportMarkdownBtn];
    buttons.forEach(btn => btn.disabled = disabled);
  }

  // 获取当前活动标签页
  async function getActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

  // 截取当前屏幕
  screenshotVisibleBtn.addEventListener('click', async () => {
    try {
      setActionsDisabled(true);
      showActionStatus('正在截取当前屏幕...', 'info');
      
      const tab = await getActiveTab();
      const result = await chrome.runtime.sendMessage({
        action: 'executeCommand',
        cmd: 'page.screenshot',
        payload: {
          tabId: tab.id,
          fullPage: false,
          save: true
        }
      });

      if (!result?.success || !result.data) {
        showActionStatus('✗ 截图失败：' + (result?.error || '未知错误'), 'error');
        return;
      }

      await handleSavedArtifact(result.data, {
        // 有预览就开预览页；没有就说明存哪了并给定位入口
        onPreview: () => showActionStatus('✓ 截图已保存，正在打开预览...', 'success'),
        onSaved: (saved) => showActionStatus(`✓ 已保存 → ${shortPath(saved.path)}`, 'success'),
        onNothing: () => showActionStatus('✓ 截图完成（未保存）', 'success'),
        label: '截图',
      });
    } catch (err) {
      showActionStatus('✗ 截图失败：' + err.message, 'error');
    } finally {
      setActionsDisabled(false);
    }
  });

  // 截取整个页面
  screenshotFullBtn.addEventListener('click', async () => {
    try {
      setActionsDisabled(true);
      showActionStatus('正在截取整个页面...', 'info');
      
      const tab = await getActiveTab();
      const result = await chrome.runtime.sendMessage({
        action: 'executeCommand',
        cmd: 'page.screenshot',
        payload: {
          tabId: tab.id,
          fullPage: true,
          save: true
        }
      });

      if (!result?.success || !result.data) {
        showActionStatus('✗ 截图失败：' + (result?.error || '未知错误'), 'error');
        return;
      }

      await handleSavedArtifact(result.data, {
        onPreview: () => showActionStatus('✓ 全屏截图已保存，正在打开预览...', 'success'),
        onSaved: (saved) => showActionStatus(`✓ 已保存 → ${shortPath(saved.path)}`, 'success'),
        onNothing: () => showActionStatus('✓ 全屏截图完成（未保存）', 'success'),
        label: '全屏截图',
      });
    } catch (err) {
      showActionStatus('✗ 截图失败：' + err.message, 'error');
    } finally {
      setActionsDisabled(false);
    }
  });

  // 导出 PDF
  exportPdfBtn.addEventListener('click', async () => {
    try {
      setActionsDisabled(true);
      showActionStatus('正在导出 PDF...', 'info');
      
      const tab = await getActiveTab();
      const result = await chrome.runtime.sendMessage({
        action: 'executeCommand',
        cmd: 'page.pdf',
        payload: {
          tabId: tab.id,
          save: true,
          preview: true
        }
      });

      if (!result?.success || !result.data) {
        showActionStatus('✗ 导出失败：' + (result?.error || '未知错误'), 'error');
        return;
      }

      await handleSavedArtifact(result.data, {
        onPreview: () => showActionStatus('✓ PDF 已保存，正在打开预览...', 'success'),
        onSaved: (saved) => showActionStatus(`✓ PDF 已保存 → ${shortPath(saved.path)}`, 'success'),
        onNothing: () => showActionStatus('✓ PDF 导出完成（未保存）', 'success'),
        label: 'PDF',
      });
    } catch (err) {
      showActionStatus('✗ 导出失败：' + err.message, 'error');
    } finally {
      setActionsDisabled(false);
    }
  });

  // 获取网络日志（开始/停止监听模式）
  //
  // 状态以 Service Worker 为准，不能只信这里的局部变量：
  // popup 一关就销毁，但后台的监听还在跑。用户再打开 popup 时必须问一次
  // 真实状态，否则按钮显示成「开始」，一点就报「已经在监听」，进退两难。
  let isNetworkMonitoring = false;
  let monitoringTabId = null;

  function applyNetworkUi(monitoring, status) {
    isNetworkMonitoring = monitoring;
    if (!monitoring) {
      monitoringTabId = null;
      getNetworkBtn.textContent = '📡 获取网络日志';
      getNetworkBtn.style.background = '';
      return;
    }

    monitoringTabId = status && typeof status.tabId === 'number' ? status.tabId : monitoringTabId;
    getNetworkBtn.textContent = '⏹ 停止监听';
    getNetworkBtn.style.background = '#ff6b6b';
  }

  // 打开 popup 时对齐一次真实状态
  async function syncNetworkState() {
    try {
      const tab = await getActiveTab();
      if (!tab || typeof tab.id !== 'number') return;

      const resp = await chrome.runtime.sendMessage({
        action: 'executeCommand',
        cmd: 'page.getNetworkStatus',
        payload: { tabId: tab.id }
      });

      const status = resp && resp.success ? resp.data : null;
      if (status && status.monitored) {
        applyNetworkUi(true, { tabId: tab.id });
        showActionStatus(
          `正在监听（已捕获 ${status.requestCount || 0} 条请求），再点一次可停止并导出`,
          'info'
        );
      } else {
        applyNetworkUi(false);
      }
    } catch (err) {
      // 查不到状态就按未监听处理，点一下会走 start 的幂等分支
    }
  }

  getNetworkBtn.addEventListener('click', async () => {
    try {
      const tab = await getActiveTab();

      // 点之前再确认一次：可能在别处被停掉、或换了标签页
      if (typeof tab?.id === 'number') {
        try {
          const st = await chrome.runtime.sendMessage({
            action: 'executeCommand',
            cmd: 'page.getNetworkStatus',
            payload: { tabId: tab.id }
          });
          if (st && st.success && st.data) {
            applyNetworkUi(!!st.data.monitored, { tabId: tab.id });
          }
        } catch (err) {
          /* 忽略，按原状态继续 */
        }
      }
      
      if (!isNetworkMonitoring) {
        // 开始监听
        setActionsDisabled(true);
        showActionStatus('正在启动网络监听...', 'info');
        
        const result = await chrome.runtime.sendMessage({
          action: 'executeCommand',
          cmd: 'page.startNetworkMonitor',
          payload: {
            tabId: tab.id
          }
        });

        if (result?.success) {
          const data = result.data || {};
          applyNetworkUi(true, { tabId: tab.id });

          // start 现在幂等：如果后台本来就在监听，返回 alreadyStarted
          if (data.alreadyStarted) {
            showActionStatus(
              `✓ 已在监听中（已捕获 ${data.requestCount || 0} 条请求），再点一次停止并导出`,
              'info'
            );
          } else {
            showActionStatus('✓ 网络监听已启动，正在记录请求；再点一次停止并导出', 'success');
          }
        } else {
          // 启动失败时把按钮状态拉回真实值，避免卡在错误状态
          applyNetworkUi(false);
          showActionStatus('✗ 启动失败：' + (result?.error || '未知错误'), 'error');
        }
      } else {
        // 停止监听并导出
        setActionsDisabled(true);
        showActionStatus('正在停止监听并导出数据...', 'info');
        
        const result = await chrome.runtime.sendMessage({
          action: 'executeCommand',
          cmd: 'page.stopNetworkMonitor',
          payload: {
            tabId: monitoringTabId,
            save: true,
            preview: true
          }
        });

        if (result?.success && result.data) {
          const data = result.data;
          const count = data.requestCount || 0;
          const duration = data.duration || 0;
          const summary = `已捕获 ${count} 条请求（${(duration/1000).toFixed(1)}秒）`;

          await handleSavedArtifact(data, {
            onPreview: () => showActionStatus(`✓ ${summary}，正在打开预览...`, 'success'),
            onSaved: (saved) => showActionStatus(`✓ ${summary} → ${shortPath(saved.path)}`, 'success'),
            onNothing: () => showActionStatus(`✓ ${summary}`, 'success'),
            label: '网络日志',
          });
        } else {
          showActionStatus('✗ 停止失败：' + (result?.error || '未知错误'), 'error');
        }
        
        // 重置状态
        applyNetworkUi(false);
      }
    } catch (err) {
      showActionStatus('✗ 操作失败：' + err.message, 'error');
      // 出错也以真实状态为准，不要盲目重置
      await syncNetworkState();
    } finally {
      setActionsDisabled(false);
    }
  });

  // 获取控制台日志
  // ===== 控制台采集配置统一从设置页读取（bp_export_settings）=====
  async function getConsoleSettings() {
    try {
      const result = await chrome.storage.local.get('bp_export_settings');
      const s = result?.bp_export_settings || {};
      return {
        duration: Number(s.consoleDuration) || 5000,
        reload: s.consoleReload === true
      };
    } catch (err) {
      return { duration: 5000, reload: false };
    }
  }

  getConsoleBtn.addEventListener('click', async () => {
    try {
      setActionsDisabled(true);

      const { duration, reload } = await getConsoleSettings();
      const seconds = Math.round(duration / 1000);

      showActionStatus(
        reload
          ? `正在刷新页面并采集控制台日志（${seconds} 秒）...`
          : `正在获取控制台日志（${seconds} 秒）...`,
        'info'
      );

      const tab = await getActiveTab();
      const result = await chrome.runtime.sendMessage({
        action: 'executeCommand',
        cmd: 'page.getConsole',
        payload: {
          tabId: tab.id,
          duration,
          reload,
          level: 'all',
          save: true,
          preview: true
        }
      });

      if (result?.success && result.data) {
        const data = result.data.data || result.data;
        const count = (data.logs?.length) || data.count || 0;

        await handleSavedArtifact(data, {
          onPreview: () => showActionStatus(`✓ 已采集 ${count} 条日志，正在打开预览...`, 'success'),
          onSaved: (saved) => showActionStatus(`✓ 已保存 ${count} 条日志 → ${shortPath(saved.path)}`, 'success'),
          onNothing: () => showActionStatus(count > 0 ? `✓ 获取到 ${count} 条日志` : '✓ 已采集控制台日志', 'success'),
          label: '控制台日志',
        });
      } else {
        showActionStatus('✗ 获取失败：' + (result?.error || '未知错误'), 'error');
      }
    } catch (err) {
      showActionStatus('✗ 获取失败：' + err.message, 'error');
    } finally {
      setActionsDisabled(false);
    }
  });

  // 导出页面内容为 Markdown
  exportMarkdownBtn.addEventListener('click', async () => {
    try {
      setActionsDisabled(true);
      showActionStatus('正在提取页面内容…', 'info');

      const tab = await getActiveTab();
      const result = await chrome.runtime.sendMessage({
        action: 'executeCommand',
        cmd: 'page.exportMarkdown',
        payload: {
          tabId: tab.id,
          save: true,
          preview: true
        }
      });

      if (result?.success && result.data) {
        const data = result.data.data || result.data;
        const chars = data.charCount || 0;
        const sizeLabel = `${(chars / 1024).toFixed(1)} KB`;

        await handleSavedArtifact(data, {
          onPreview: () => showActionStatus(`✓ Markdown 已保存（${sizeLabel}），正在打开预览...`, 'success'),
          onSaved: (saved) => showActionStatus(`✓ Markdown 已保存（${sizeLabel}） → ${shortPath(saved.path)}`, 'success'),
          onNothing: () => showActionStatus(`✓ 提取完成（${sizeLabel}，未保存）`, 'success'),
          label: 'Markdown',
        });
      } else {
        showActionStatus('✗ 导出失败：' + (result?.error || '未知错误'), 'error');
      }
    } catch (err) {
      showActionStatus('✗ 导出失败：' + err.message, 'error');
    } finally {
      setActionsDisabled(false);
    }
  });

  // ============ 快捷脚本 ============
  const quickScripts = document.getElementById('quickScripts');
  const scriptList = document.getElementById('scriptList');
  const noScripts = document.getElementById('noScripts');
  const goToScripts = document.getElementById('goToScripts');

  // 加载快捷脚本
  async function loadQuickScripts() {
    try {
      // 获取所有脚本，按脚本对象的 pinned 字段过滤（与设置页共用同一份真相）
      const scriptsResp = await chrome.runtime.sendMessage({ action: 'script.list' });
      if (!scriptsResp?.success) {
        console.error('Failed to load scripts:', scriptsResp?.error);
        quickScripts.style.display = 'none';
        return;
      }

      const allScripts = scriptsResp.data || [];
      const pinnedScripts = allScripts.filter(s => s.pinned === true);

      if (pinnedScripts.length === 0) {
        quickScripts.style.display = 'none';
        return;
      }

      // 渲染脚本列表
      renderScriptList(pinnedScripts);
      quickScripts.style.display = 'block';
    } catch (err) {
      console.error('Failed to load quick scripts:', err);
      quickScripts.style.display = 'none';
    }
  }

  // 渲染脚本列表
  function renderScriptList(scripts) {
    if (scripts.length === 0) {
      scriptList.innerHTML = '';
      noScripts.style.display = 'block';
      return;
    }

    noScripts.style.display = 'none';
    scriptList.innerHTML = scripts.map(script => {
      const lastExec = script.lastExecutedAt ? formatTimeAgo(script.lastExecutedAt) : '未执行';
      const statusClass = script.lastStatus === 'success' ? 'success' : 
                         script.lastStatus === 'failed' ? 'error' : '';
      
      return `
        <div class="script-item" data-id="${script.id}">
          <div class="script-icon">📜</div>
          <div class="script-info">
            <div class="script-name">${escapeHtml(script.name)}</div>
            <div class="script-status ${statusClass}">${lastExec}</div>
          </div>
          <button class="script-run-btn" data-id="${script.id}" data-tip="立即执行此脚本">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M8 5v14l11-7z"/>
            </svg>
          </button>
        </div>
      `;
    }).join('');

    // 绑定运行按钮事件
    scriptList.querySelectorAll('.script-run-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const scriptId = btn.dataset.id;
        await runScript(scriptId, btn);
      });
    });
  }

  // 运行脚本
  // 结果统一展示在页面悬浮面板里（popup 只有 320px，展不开日志和返回值）。
  // 只有面板不可用（chrome:// 等受限页面）时才退回 popup 内展示。
  async function runScript(scriptId, btn) {
    let overlayReady = false;
    try {
      btn.disabled = true;
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" class="spin"><path d="M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z"/></svg>';

      // 先把面板开出来，用户才能实时看到日志
      const opened = await chrome.runtime.sendMessage({ action: 'overlay.open' });
      overlayReady = !!(opened && opened.success);

      // 页面目标由 UI 显式给出：面板所在页就是脚本要操作的页。
      // 引擎不再隐式回落到活动标签页，所以这里必须传。
      const result = await chrome.runtime.sendMessage({
        action: 'script.execute',
        scriptId,
        tabId: opened && opened.tabId
      });

      if (result?.success) {
        const exec = result.data;
        if (overlayReady) {
          // 面板里已有完整信息，popup 只给一句状态
          if (exec.status === 'success') {
            showActionStatus(`✓ 已执行 (${exec.duration}ms)，结果见页面面板`, 'success');
          } else {
            showActionStatus(`✗ 执行失败：${exec.error || '未知错误'}`, 'error');
          }
        } else if (exec.status === 'success') {
          // 受限页面兜底：popup 里展示摘要
          let statusMsg = `✓ 脚本执行成功 (${exec.duration}ms)`;
          if (exec.result !== undefined && exec.result !== null) {
            const resultStr = typeof exec.result === 'object'
              ? JSON.stringify(exec.result)
              : String(exec.result);
            statusMsg += ` | 结果: ${truncate(resultStr, 100)}`;
          }
          showActionStatus(statusMsg + '（当前页面不支持悬浮面板）', 'success');
        } else {
          showActionStatus(`✗ 脚本执行失败：${exec.error || '未知错误'}`, 'error');
        }
        // 重新加载脚本列表以更新状态
        await loadQuickScripts();
      } else {
        showActionStatus(`✗ 脚本执行失败：${result?.error || '未知错误'}`, 'error');
      }
    } catch (err) {
      showActionStatus(`✗ 脚本执行失败：${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
    }
  }

  // 手动在当前页面打开悬浮面板
  async function openOverlayPanel() {
    try {
      const opened = await chrome.runtime.sendMessage({ action: 'overlay.open' });
      if (opened && opened.success) {
        showActionStatus('✓ 已在页面中打开面板', 'success');
      } else {
        showActionStatus(
          `✗ ${(opened && opened.error) || '当前页面不支持悬浮面板'}`,
          'error'
        );
      }
    } catch (err) {
      showActionStatus(`✗ ${err.message}`, 'error');
    }
  }

  // 按字符数截断，避免超长返回值撑爆状态栏
  function truncate(text, max) {
    if (!text) return '';
    return text.length > max ? text.substring(0, max) + '...' : text;
  }

  // 时间格式化
  function formatTimeAgo(dateStr) {
    if (!dateStr) return '未执行';
    const date = new Date(dateStr);
    const now = new Date();
    const diff = now - date;
    
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    if (diff < 604800000) return Math.floor(diff / 86400000) + ' 天前';
    
    return date.toLocaleDateString('zh-CN');
  }

  // HTML 转义
  function escapeHtml(text) {
    if (!text) return '';
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  // 跳转到设置页
  goToScripts.addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({
      url: chrome.runtime.getURL('src/options/options.html#scripts')
    });
  });

  // 手动在当前页面打开悬浮面板
  const openOverlayLink = document.getElementById('openOverlay');
  if (openOverlayLink) {
    openOverlayLink.addEventListener('click', (e) => {
      e.preventDefault();
      openOverlayPanel();
    });
  }

  // ============ 启动 ============

  startRefreshLoop();
  loadQuickScripts();
  // 网络监听可能在上一次打开 popup 时就已启动，这里对齐真实状态
  syncNetworkState();

  window.addEventListener('unload', () => {
    if (refreshTimer) clearInterval(refreshTimer);
  });
});
