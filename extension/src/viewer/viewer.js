/**
 * Viewer - 截图 / PDF / 文本文件预览页
 *
 * 为什么需要单独一个页面：
 * - data: URL 被 Chrome 禁止做顶层导航，chrome.tabs.create 打不开
 * - file:// 需要用户手动开启「允许访问文件网址」，不可靠
 * - 几 MB 的 base64 直接塞进 runtime 消息也不合适
 * 所以页面端到端只需要一个 token，内容从 chrome.storage.session 里取。
 *
 * 安全约定：文件名、路径一律用 textContent 写入，绝不拼 innerHTML。
 */

const PARAM_TOKEN = new URLSearchParams(location.search).get('token');

const els = {
  fileName: document.getElementById('fileName'),
  fileMeta: document.getElementById('fileMeta'),
  content: document.getElementById('content'),
  openBtn: document.getElementById('openBtn'),
  revealBtn: document.getElementById('revealBtn'),
  closeBtn: document.getElementById('closeBtn'),
};

let objectUrl = null;

/** 人类可读的文件大小 */
function formatSize(chars) {
  // dataUrl 长度约等于 base64 长度，换算回字节再减掉协议头
  const base64Len = String(chars).length;
  const commaIdx = String(chars).indexOf(',');
  const payloadLen = commaIdx >= 0 ? base64Len - commaIdx - 1 : base64Len;
  const bytes = Math.floor((payloadLen * 3) / 4);

  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(2) + ' MB';
}

/** 构建居中的说明块（不用 innerHTML） */
function makePlaceholder({ icon, title, hint, path }) {
  const wrap = document.createElement('div');
  wrap.className = 'placeholder';

  const iconEl = document.createElement('span');
  iconEl.className = 'icon';
  iconEl.textContent = icon;
  wrap.appendChild(iconEl);

  const titleEl = document.createElement('div');
  titleEl.className = 'title';
  titleEl.textContent = title;
  wrap.appendChild(titleEl);

  if (hint) {
    const hintEl = document.createElement('div');
    hintEl.className = 'hint';
    hintEl.textContent = hint;
    wrap.appendChild(hintEl);
  }

  if (path) {
    const pathEl = document.createElement('div');
    pathEl.className = 'path';
    pathEl.textContent = path;
    wrap.appendChild(pathEl);
  }

  return wrap;
}

/** 空态：token 缺失、内容过期或已被清理 */
function renderEmptyState(reason) {
  els.fileName.textContent = '预览不可用';
  els.fileMeta.textContent = '';
  document.title = '预览不可用';

  els.content.replaceChildren(
    makePlaceholder({
      icon: '🗂️',
      title: '预览已失效',
      hint: reason || '内容可能已过期，或已被清理。重新执行一次操作即可生成新的预览。',
    })
  );
}

/** 渲染图片预览 */
function renderImage(item) {
  const size = formatSize(item.dataUrl);
  els.fileName.textContent = item.filename || '截图';
  els.fileMeta.textContent = `图片 · ${size}`;

  const img = document.createElement('img');
  img.className = 'preview-image';
  img.alt = item.filename || '截图预览';

  // 用 Blob URL 而不是直接把 dataUrl 塞给 img，避免超长 data URL 的解析开销
  try {
    const [meta, base64] = item.dataUrl.split(',');
    const mime = (meta.match(/data:([^;]+)/) || [, 'image/png'])[1];
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    img.src = objectUrl;
  } catch (err) {
    // 兜底：直接给 dataUrl
    img.src = item.dataUrl;
  }

  els.content.replaceChildren(img);

  // 标题里带上尺寸：既方便多标签区分，也让自动化测试能以「渲染已完成」
  // 作为断言点（扩展页面无法注入脚本，tabs.list 的 title 是唯一抓手）
  img.addEventListener('load', () => {
    document.title = `预览 · ${item.filename || '截图'} · ${size}`;
  });
  img.addEventListener('error', () => {
    document.title = `预览失败 · ${item.filename || '截图'}`;
    els.content.replaceChildren(
      makePlaceholder({
        icon: '⚠️',
        title: '图片渲染失败',
        hint: '内容可能已损坏。文件本身已保存，可以到下载目录查看。',
      })
    );
  });

  // 图片可能已经命中缓存，load 事件不会再触发
  if (img.complete && img.naturalWidth > 0) {
    document.title = `预览 · ${item.filename || '截图'} · ${size}`;
  }
}

/** 渲染 PDF：不在扩展页内联渲染，交给系统默认程序 */
function renderPdf(item) {
  const size = formatSize(item.dataUrl);
  els.fileName.textContent = item.filename || 'PDF';
  els.fileMeta.textContent = `PDF 文档 · ${size}`;
  document.title = `预览 · ${item.filename || 'PDF'} · ${size}`;

  const card = document.createElement('div');
  card.className = 'pdf-card';

  const icon = document.createElement('span');
  icon.className = 'icon';
  icon.textContent = '📄';
  card.appendChild(icon);

  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = 'PDF 已生成';
  card.appendChild(title);

  const hint = document.createElement('div');
  hint.className = 'hint';
  hint.textContent = '受浏览器扩展页面限制，PDF 不在扩展内直接渲染。可以用系统默认程序打开，或到文件夹里查看。';
  card.appendChild(hint);

  const row = document.createElement('div');
  row.className = 'btn-row';

  if (item.downloadId) {
    const openBtn = document.createElement('button');
    openBtn.className = 'primary';
    openBtn.textContent = '用默认程序打开';
    openBtn.addEventListener('click', () => openWithSystem(item.downloadId));
    row.appendChild(openBtn);
  }

  if (item.downloadPath) {
    const revealBtn = document.createElement('button');
    revealBtn.textContent = '在文件夹中显示';
    revealBtn.addEventListener('click', () => revealInFolder(item.downloadId, item.downloadPath));
    row.appendChild(revealBtn);
  }

  if (row.children.length > 0) card.appendChild(row);

  if (item.downloadPath) {
    const pathEl = document.createElement('div');
    pathEl.className = 'path';
    pathEl.textContent = item.downloadPath;
    card.appendChild(pathEl);
  }

  els.content.replaceChildren(card);
}

/** 渲染文本文件（JSON / HAR / Markdown / 纯文本） */
function renderText(item) {
  const size = formatSize(item.dataUrl);
  const fname = item.filename || '文件';
  els.fileName.textContent = fname;

  // 从 data URL 解码出文本
  let text = '';
  try {
    const commaIdx = item.dataUrl.indexOf(',');
    const base64 = commaIdx >= 0 ? item.dataUrl.substring(commaIdx + 1) : item.dataUrl;
    text = decodeURIComponent(escape(atob(base64)));
  } catch (err) {
    text = '（解码失败）';
  }

  // 根据扩展名判断语言标签
  const ext = (fname.split('.').pop() || '').toLowerCase();
  const langLabel = { json: 'JSON', har: 'HAR', md: 'Markdown', txt: '文本', log: '日志' }[ext] || '文本';
  const icon = { json: '📋', har: '📡', md: '📝', txt: '📄', log: '📄' }[ext] || '📄';

  els.fileMeta.textContent = `${langLabel} · ${size}`;
  document.title = `预览 · ${fname} · ${size}`;

  // 构建预览容器
  const card = document.createElement('div');
  card.className = 'text-card';

  // 头部：图标 + 文件名 + 操作按钮
  const header = document.createElement('div');
  header.className = 'text-header';

  const titleRow = document.createElement('div');
  titleRow.className = 'text-title';
  const iconEl = document.createElement('span');
  iconEl.className = 'icon';
  iconEl.textContent = icon;
  titleRow.appendChild(iconEl);
  const nameEl = document.createElement('span');
  nameEl.textContent = fname;
  titleRow.appendChild(nameEl);
  header.appendChild(titleRow);

  const btnRow = document.createElement('div');
  btnRow.className = 'btn-row';

  // 复制按钮
  const copyBtn = document.createElement('button');
  copyBtn.textContent = '复制内容';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      copyBtn.textContent = '✓ 已复制';
      setTimeout(() => { copyBtn.textContent = '复制内容'; }, 2000);
    } catch (err) {
      copyBtn.textContent = '复制失败';
    }
  });
  btnRow.appendChild(copyBtn);

  // 用默认程序打开
  if (item.downloadId) {
    const openBtn = document.createElement('button');
    openBtn.textContent = '用默认程序打开';
    openBtn.addEventListener('click', () => openWithSystem(item.downloadId));
    btnRow.appendChild(openBtn);
  }

  // 在文件夹中显示
  if (item.downloadPath) {
    const revealBtn = document.createElement('button');
    revealBtn.textContent = '在文件夹中显示';
    revealBtn.addEventListener('click', () => revealInFolder(item.downloadId, item.downloadPath));
    btnRow.appendChild(revealBtn);
  }

  header.appendChild(btnRow);
  card.appendChild(header);

  // 内容区：用 <pre> 展示，JSON 做简单格式化高亮
  const pre = document.createElement('pre');
  pre.className = 'text-content';

  if ((ext === 'json' || ext === 'har') && text.length < 500000) {
    // 对 JSON 做语法高亮（纯 DOM 操作，不用 innerHTML）
    try {
      const parsed = JSON.parse(text);
      const pretty = JSON.stringify(parsed, null, 2);
      pre.textContent = pretty;
    } catch {
      pre.textContent = text;
    }
  } else {
    pre.textContent = text;
  }

  card.appendChild(pre);

  // 底部路径
  if (item.downloadPath) {
    const pathEl = document.createElement('div');
    pathEl.className = 'path';
    pathEl.textContent = item.downloadPath;
    card.appendChild(pathEl);
  }

  els.content.replaceChildren(card);
}

/** 用系统默认程序打开已下载的文件 */
async function openWithSystem(downloadId) {
  try {
    await chrome.downloads.open(downloadId);
  } catch (err) {
    alert('打开失败：' + err.message + '\n请在下载文件夹中手动打开。');
  }
}

/** 在系统文件夹中定位文件 */
async function revealInFolder(downloadId, path) {
  try {
    if (!downloadId) throw new Error('缺少下载记录');
    await chrome.downloads.show(downloadId);
  } catch (err) {
    // show 失败就退化为把路径显示出来，让用户自己去复制
    alert('无法定位文件：' + err.message + '\n\n路径：\n' + (path || ''));
  }
}

/** 清理：删掉 session storage 里的内容 + 释放 objectURL */
async function cleanup() {
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  if (PARAM_TOKEN) {
    try {
      await chrome.storage.session.remove('preview:' + PARAM_TOKEN);
    } catch (err) {
      /* 内容过期了也无所谓 */
    }
  }
}

async function main() {
  if (!PARAM_TOKEN) {
    renderEmptyState('打开链接缺少 token，请重新执行保存操作。');
    return;
  }

  let item = null;
  try {
    const key = 'preview:' + PARAM_TOKEN;
    const data = await chrome.storage.session.get(key);
    item = data[key];
  } catch (err) {
    renderEmptyState('读取预览内容失败：' + err.message);
    return;
  }

  if (!item || !item.dataUrl) {
    renderEmptyState();
    return;
  }

  // 头部通用按钮
  if (item.downloadPath) {
    els.revealBtn.hidden = false;
    els.revealBtn.addEventListener('click', () => revealInFolder(item.downloadId, item.downloadPath));
  }
  if (item.downloadId && (item.kind === 'pdf' || item.kind === 'text')) {
    els.openBtn.hidden = false;
    els.openBtn.addEventListener('click', () => openWithSystem(item.downloadId));
  }
  if (item.sourceUrl) {
    els.fileMeta.title = item.sourceUrl;
  }

  if (item.kind === 'pdf') {
    renderPdf(item);
  } else if (item.kind === 'text') {
    renderText(item);
  } else {
    renderImage(item);
  }

  // 图片和文本已经拿到内容，可以从 storage 里清掉了
  if (item.kind === 'image' || item.kind === 'text') {
    try {
      await chrome.storage.session.remove('preview:' + PARAM_TOKEN);
    } catch (err) {
      /* 忽略 */
    }
  }
}

els.closeBtn.addEventListener('click', async () => {
  await cleanup();
  // 由扩展创建的标签页允许直接关闭
  window.close();
});

window.addEventListener('beforeunload', () => {
  if (objectUrl) URL.revokeObjectURL(objectUrl);
});

main().catch((err) => {
  console.error('[Viewer] init failed:', err);
  renderEmptyState('预览加载失败：' + err.message);
});
