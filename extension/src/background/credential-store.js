/**
 * 智能表单凭证 —— 本地存储
 *
 * 设计原则：网站账号密码只保存在本机 chrome.storage.local，
 * 服务器不接收、不存储、也无法解密。
 *
 * 与旧版服务器接口保持同样的数据结构，便于自动填充逻辑无需改动：
 *   { id, name, url_pattern, match_type, username, password,
 *     selectors, fill_mode, auto_submit, enabled, steps, extra_fields, iframe,
 *     created_at, updated_at }
 */

const STORAGE_KEY = 'bp_credentials_v1';
const SETTINGS_KEY = 'bp_credentials_settings_v1';

const DEFAULT_SETTINGS = {
  fill_mode: 'prompt',
  auto_submit: false,
  match_mode: 'hostname'
};

function newId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `cred_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** URL 匹配：hostname | prefix | exact | glob | regex */
export function matchUrl(pattern, url, matchType = 'hostname') {
  try {
    const pageUrl = new URL(url);

    switch (matchType) {
      case 'hostname': {
        const patternUrl = new URL(pattern.startsWith('http') ? pattern : `https://${pattern}`);
        return patternUrl.hostname === pageUrl.hostname;
      }
      case 'prefix':
        return url.startsWith(pattern);
      case 'exact':
        return url === pattern;
      case 'glob': {
        const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
        return new RegExp(`^${escaped}$`).test(url);
      }
      case 'regex':
        return new RegExp(pattern).test(url);
      default: {
        const patternUrl = new URL(pattern.startsWith('http') ? pattern : `https://${pattern}`);
        return patternUrl.hostname === pageUrl.hostname;
      }
    }
  } catch {
    return false;
  }
}

async function readAll() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const sites = data[STORAGE_KEY];
  return Array.isArray(sites) ? sites : [];
}

async function writeAll(sites) {
  await chrome.storage.local.set({ [STORAGE_KEY]: sites });
}

/** 输出到调用方的形状：默认隐藏密码，除非显式要求 */
function present(site, showPassword) {
  const { password, ...rest } = site;
  return showPassword ? { ...rest, password } : { ...rest, has_password: !!password };
}

export const CredentialStore = {
  /** 列出全部凭证 */
  async list(showPassword = false) {
    const sites = await readAll();
    return {
      success: true,
      sites: sites.map((s) => present(s, showPassword)),
      count: sites.length
    };
  },

  /** 按 URL 匹配（只返回启用的） */
  async matchByUrl(pageUrl) {
    const sites = await readAll();
    const matches = sites
      .filter((s) => s.enabled !== false && matchUrl(s.url_pattern, pageUrl, s.match_type))
      .map((s) => present(s, true));
    return { success: true, matches, count: matches.length };
  },

  /** 新增凭证 */
  async add(payload) {
    const {
      name,
      url_pattern,
      match_type = 'hostname',
      username,
      password,
      selectors,
      fill_mode = 'prompt',
      auto_submit = false,
      enabled = true,
      steps,
      extra_fields,
      iframe
    } = payload || {};

    if (!name || !url_pattern || !username) {
      throw new Error('name, url_pattern, username are required');
    }

    const sites = await readAll();
    const now = new Date().toISOString();
    const site = {
      id: newId(),
      name,
      url_pattern,
      match_type,
      username,
      password: password || '',
      selectors: selectors || null,
      fill_mode,
      auto_submit,
      enabled,
      steps: steps || null,
      extra_fields: extra_fields || null,
      iframe: iframe || null,
      created_at: now,
      updated_at: now
    };
    sites.push(site);
    await writeAll(sites);
    return { success: true, site: present(site, false) };
  },

  /** 删除（按 id 或名称） */
  async remove({ id, name } = {}) {
    if (!id && !name) throw new Error('id or name is required');
    const sites = await readAll();
    const before = sites.length;
    const kept = sites.filter((s) => (id ? s.id !== id : s.name !== name));
    if (kept.length === before) return { success: false, error: '凭证不存在' };
    await writeAll(kept);
    return { success: true, deleted: before - kept.length };
  },

  /** 更新 */
  async update(id, patch = {}) {
    const sites = await readAll();
    const idx = sites.findIndex((s) => s.id === id);
    if (idx === -1) return { success: false, error: '凭证不存在' };
    sites[idx] = { ...sites[idx], ...patch, id, updated_at: new Date().toISOString() };
    await writeAll(sites);
    return { success: true, site: present(sites[idx], false) };
  },

  /** 设置 */
  async getSettings() {
    const data = await chrome.storage.local.get(SETTINGS_KEY);
    return { success: true, settings: { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) } };
  },

  async saveSettings(patch = {}) {
    const current = (await this.getSettings()).settings;
    const next = { ...current, ...patch };
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    return { success: true, settings: next };
  },

  /** 导出（含明文密码，用于用户自行备份） */
  async exportAll() {
    const sites = await readAll();
    const settings = (await this.getSettings()).settings;
    return { success: true, version: 1, exportedAt: new Date().toISOString(), settings, sites };
  },

  /** 导入（合并，id 冲突时生成新 id） */
  async importAll(payload = {}) {
    const incoming = Array.isArray(payload.sites) ? payload.sites : Array.isArray(payload) ? payload : [];
    if (!incoming.length) return { success: false, error: '没有可导入的凭证' };
    const sites = await readAll();
    const ids = new Set(sites.map((s) => s.id));
    let added = 0;
    for (const item of incoming) {
      if (!item || !item.name || !item.url_pattern || !item.username) continue;
      sites.push({
        ...item,
        id: item.id && !ids.has(item.id) ? item.id : newId(),
        match_type: item.match_type || 'hostname',
        fill_mode: item.fill_mode || 'prompt',
        enabled: item.enabled !== false,
        created_at: item.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
      added += 1;
    }
    await writeAll(sites);
    return { success: true, imported: added, total: sites.length };
  }
};

export default CredentialStore;
