/**
 * 脚本库页面逻辑
 */

// 状态
let currentTab = 'marketplace';
let currentPage = 1;
let currentSearch = '';
let selectedScript = null;

// DOM 元素
const content = document.getElementById('content');
const pagination = document.getElementById('pagination');
const searchInput = document.getElementById('searchInput');
const prevBtn = document.getElementById('prevBtn');
const nextBtn = document.getElementById('nextBtn');
const pageInfo = document.getElementById('pageInfo');
const detailModal = document.getElementById('detailModal');
const modalBody = document.getElementById('modalBody');
const modalFooter = document.getElementById('modalFooter');
const toast = document.getElementById('toast');

// 初始化
document.addEventListener('DOMContentLoaded', () => {
  // 标签页切换
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentTab = tab.dataset.tab;
      currentPage = 1;
      loadScripts();
    });
  });

  // 搜索
  let searchTimer;
  searchInput.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      currentSearch = e.target.value.trim();
      currentPage = 1;
      loadScripts();
    }, 300);
  });

  // 分页
  prevBtn.addEventListener('click', () => {
    if (currentPage > 1) {
      currentPage--;
      loadScripts();
    }
  });

  nextBtn.addEventListener('click', () => {
    currentPage++;
    loadScripts();
  });

  // 模态框
  document.getElementById('closeModal').addEventListener('click', closeModal);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  detailModal.addEventListener('click', (e) => {
    if (e.target === detailModal) closeModal();
  });

  // 返回按钮
  document.getElementById('backBtn').addEventListener('click', () => {
    window.close();
  });

  // 我的脚本按钮
  document.getElementById('myScriptsBtn').addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelector('[data-tab="my"]').classList.add('active');
    currentTab = 'my';
    currentPage = 1;
    loadScripts();
  });

  // 初始加载
  loadScripts();
});

// 加载脚本列表
async function loadScripts() {
  content.innerHTML = '<div class="loading">加载中...</div>';
  pagination.style.display = 'none';

  try {
    console.log('[Marketplace] Loading scripts, tab:', currentTab);
    let response;

    if (currentTab === 'marketplace') {
      response = await chrome.runtime.sendMessage({
        action: 'script.getMarketplaceScripts',
        options: {
          page: currentPage,
          pageSize: 12,
          search: currentSearch || undefined
        }
      });
    } else {
      response = await chrome.runtime.sendMessage({
        action: 'script.getMyPublishedScripts'
      });
    }

    console.log('[Marketplace] Response:', response);

    if (!response || !response.success) {
      throw new Error(response?.error || '加载失败：未收到响应');
    }

    if (currentTab === 'marketplace') {
      renderMarketplace(response.data);
      if (response.pagination) {
        updatePagination(response.pagination);
      }
    } else {
      renderMyScripts(response.data);
    }
  } catch (err) {
    console.error('[Marketplace] Load failed:', err);
    content.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">❌</div>
        <div class="empty-state-title">加载失败</div>
        <p>${err.message}</p>
        <p style="font-size: 12px; color: #999; margin-top: 10px;">请打开浏览器控制台查看详细错误信息</p>
      </div>
    `;
  }
}

// 渲染脚本库列表
function renderMarketplace(scripts) {
  if (!scripts || scripts.length === 0) {
    content.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">📭</div>
        <div class="empty-state-title">暂无脚本</div>
        <p>成为第一个分享脚本的人吧！</p>
      </div>
    `;
    return;
  }

  content.innerHTML = `
    <div class="scripts-grid">
      ${scripts.map(script => renderScriptCard(script)).join('')}
    </div>
  `;

  // 绑定点击事件
  content.querySelectorAll('.script-card').forEach(card => {
    card.addEventListener('click', () => {
      const scriptId = card.dataset.id;
      const script = scripts.find(s => s.id === scriptId);
      if (script) showScriptDetail(script);
    });
  });
}

// 渲染我的脚本列表
function renderMyScripts(scripts) {
  if (!scripts || scripts.length === 0) {
    content.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">📝</div>
        <div class="empty-state-title">还没有发布脚本</div>
        <p>在脚本管理中分享你的脚本吧！</p>
      </div>
    `;
    return;
  }

  content.innerHTML = `
    <div class="scripts-grid">
      ${scripts.map(script => renderScriptCard(script, true)).join('')}
    </div>
  `;

  // 绑定点击事件
  content.querySelectorAll('.script-card').forEach(card => {
    card.addEventListener('click', () => {
      const scriptId = card.dataset.id;
      const script = scripts.find(s => s.id === scriptId);
      if (script) showMyScriptDetail(script);
    });
  });
}

// 渲染脚本卡片
function renderScriptCard(script, isOwner = false) {
  const permissionClass = getPermissionClass(script.maxPermissionLevel);
  const permissionText = getPermissionText(script.maxPermissionLevel);

  return `
    <div class="script-card" data-id="${script.id}">
      <div class="script-card-header">
        <div>
          <div class="script-name">${escapeHtml(script.name)}</div>
          <div class="script-author">by ${escapeHtml(script.authorName || '匿名')}</div>
        </div>
        <span class="permission-badge ${permissionClass}">${permissionText}</span>
      </div>
      <div class="script-description">${escapeHtml(script.description || '暂无描述')}</div>
      <div class="script-meta">
        <span class="script-meta-item">⬇️ ${script.downloads || 0} 次安装</span>
        <span class="script-meta-item">📅 ${formatDate(script.createdAt)}</span>
        ${isOwner ? `<span class="script-meta-item">${script.visibility === 'public' ? '🌐 公开' : '🔒 私有'}</span>` : ''}
      </div>
    </div>
  `;
}

// 显示脚本详情
async function showScriptDetail(script) {
  selectedScript = script;

  // 获取完整脚本（含代码）
  try {
    const creds = await getCredentials();
    const response = await fetch(`${creds.serverUrl}/api/scripts/marketplace/${script.id}`, {
      headers: {
        'X-Device-ID': creds.deviceId,
        'X-Device-Secret': creds.deviceSecret
      }
    });
    const result = await response.json();
    if (result.success) {
      selectedScript = result.data;
    }
  } catch (err) {
    console.error('Failed to get script detail:', err);
  }

  const permissionClass = getPermissionClass(selectedScript.maxPermissionLevel);
  const permissionText = getPermissionText(selectedScript.maxPermissionLevel);

  modalBody.innerHTML = `
    <div class="script-detail-name">${escapeHtml(selectedScript.name)}</div>
    <div class="script-detail-meta">
      <span>by ${escapeHtml(selectedScript.authorName || '匿名')}</span>
      <span>⬇️ ${selectedScript.downloads || 0} 次安装</span>
      <span>📅 ${formatDate(selectedScript.createdAt)}</span>
      <span class="permission-badge ${permissionClass}">${permissionText}</span>
    </div>
    <div class="script-detail-description">${escapeHtml(selectedScript.description || '暂无描述')}</div>
    <div class="script-code-preview">${escapeHtml(selectedScript.code || '// 无代码')}</div>
  `;

  // 显示安装按钮
  document.getElementById('installBtn').style.display = 'inline-flex';
  document.getElementById('installBtn').textContent = '安装';
  document.getElementById('installBtn').onclick = installScript;

  detailModal.classList.add('active');
}

// 显示我的脚本详情
function showMyScriptDetail(script) {
  selectedScript = script;

  const permissionClass = getPermissionClass(script.maxPermissionLevel);
  const permissionText = getPermissionText(script.maxPermissionLevel);

  modalBody.innerHTML = `
    <div class="script-detail-name">${escapeHtml(script.name)}</div>
    <div class="script-detail-meta">
      <span>⬇️ ${script.downloads || 0} 次安装</span>
      <span>📅 ${formatDate(script.createdAt)}</span>
      <span class="permission-badge ${permissionClass}">${permissionText}</span>
      <span>${script.visibility === 'public' ? '🌐 公开' : '🔒 私有'}</span>
    </div>
    <div class="script-detail-description">${escapeHtml(script.description || '暂无描述')}</div>
  `;

  // 显示下架按钮
  document.getElementById('installBtn').style.display = 'inline-flex';
  document.getElementById('installBtn').textContent = '下架';
  document.getElementById('installBtn').classList.remove('btn-primary');
  document.getElementById('installBtn').classList.add('btn-secondary');
  document.getElementById('installBtn').onclick = unpublishScript;

  detailModal.classList.add('active');
}

// 关闭模态框
function closeModal() {
  detailModal.classList.remove('active');
  selectedScript = null;
  // 恢复安装按钮样式
  const installBtn = document.getElementById('installBtn');
  installBtn.classList.remove('btn-secondary');
  installBtn.classList.add('btn-primary');
}

// 安装脚本
async function installScript() {
  if (!selectedScript) return;

  const installBtn = document.getElementById('installBtn');
  installBtn.disabled = true;
  installBtn.textContent = '安装中...';

  try {
    const response = await chrome.runtime.sendMessage({
      action: 'script.installFromLibrary',
      libraryScriptId: selectedScript.id
    });

    if (!response.success) {
      throw new Error(response.error || '安装失败');
    }

    showToast('✅ 脚本已安装到本地');
    closeModal();
  } catch (err) {
    showToast('❌ ' + err.message);
  } finally {
    installBtn.disabled = false;
    installBtn.textContent = '安装';
  }
}

// 下架脚本
async function unpublishScript() {
  if (!selectedScript) return;

  if (!confirm('确定要下架这个脚本吗？下架后其他用户将无法安装。')) {
    return;
  }

  const installBtn = document.getElementById('installBtn');
  installBtn.disabled = true;
  installBtn.textContent = '下架中...';

  try {
    const response = await chrome.runtime.sendMessage({
      action: 'script.unpublish',
      libraryScriptId: selectedScript.id
    });

    if (!response.success) {
      throw new Error(response.error || '下架失败');
    }

    showToast('✅ 脚本已下架');
    closeModal();
    loadScripts();
  } catch (err) {
    showToast('❌ ' + err.message);
  } finally {
    installBtn.disabled = false;
    installBtn.textContent = '下架';
  }
}

// 更新分页
function updatePagination(paginationData) {
  if (paginationData.totalPages <= 1) {
    pagination.style.display = 'none';
    return;
  }

  pagination.style.display = 'flex';
  prevBtn.disabled = paginationData.page <= 1;
  nextBtn.disabled = paginationData.page >= paginationData.totalPages;
  pageInfo.textContent = `第 ${paginationData.page} / ${paginationData.totalPages} 页`;
}

// 获取凭证
async function getCredentials() {
  const data = await chrome.storage.local.get('bp_credentials');
  return data.bp_credentials;
}

// 工具函数
function escapeHtml(text) {
  if (!text) return '';
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

function formatDate(dateStr) {
  if (!dateStr) return '';
  const date = new Date(dateStr);
  const now = new Date();
  const diff = now - date;

  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
  if (diff < 2592000000) return Math.floor(diff / 86400000) + ' 天前';

  return date.toLocaleDateString('zh-CN');
}

function getPermissionClass(level) {
  switch (level) {
    case 'safe': return 'permission-safe';
    case 'caution': return 'permission-caution';
    case 'dangerous': return 'permission-dangerous';
    default: return 'permission-safe';
  }
}

function getPermissionText(level) {
  switch (level) {
    case 'safe': return '安全';
    case 'caution': return '注意';
    case 'dangerous': return '危险';
    default: return '安全';
  }
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add('show');
  setTimeout(() => {
    toast.classList.remove('show');
  }, 3000);
}
