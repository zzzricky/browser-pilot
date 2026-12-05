/**
 * Tab Handler - 标签页管理指令
 * 支持标签页分组隔离，Agent 操作的标签页独立分组，不抢占用户焦点
 *
 * 受管标签页台账（managedTabs）持久化在 chrome.storage.session：
 * MV3 Service Worker 空闲会被杀，内存台账随之丢失；session 存储随浏览器
 * 关闭销毁，与标签页生命周期天然一致，SW 重启后 init() 恢复并对账。
 *
 * 自动回收策略（三层）：
 * 1. 脚本执行结束由 ScriptEngine 关闭本次 tabOpen 新开的页面（keepOpen/keepTabs 豁免）
 * 2. 本台账持久化，保证 1 和 3 跨 SW 重启有效
 * 3. bp-tab-reaper alarm 定期 sweep：受管页闲置 30 分钟 discard（释放内存、
 *    点开重载）、闲置 24 小时关闭；keep 页、运行中执行的页、活动页跳过
 */

/** 受管标签页台账在 chrome.storage.session 中的键 */
const LEDGER_KEY = 'bp_managed_tabs';
/** BrowserPilot 分组 ID 的持久化键 */
const GROUP_ID_KEY = 'bp_group_id';
/** 闲置回收 alarm 名称 */
const REAPER_ALARM = 'bp-tab-reaper';
/** 闲置多久后 discard：释放内存但保留标签页 */
const DISCARD_AFTER_MS = 30 * 60 * 1000;
/** 闲置多久后彻底关闭 */
const CLOSE_AFTER_MS = 24 * 60 * 60 * 1000;

export class TabHandler {
  constructor() {
    // tabId -> { url, createdAt, lastUsedAt, groupId, keep, discardedAt }
    this.managedTabs = new Map();
    this.groupId = null; // BrowserPilot 分组 ID
    // 注入函数：返回正在运行执行打开的标签页 id 数组，sweep 时跳过
    this.activeTabsProvider = null;
  }

  /**
   * 初始化：恢复持久化台账、对账、注册闲置回收 alarm
   * 由 background/index.js 在 SW 启动时调用
   */
  async init() {
    // 1. 恢复台账
    try {
      const data = await chrome.storage.session.get([LEDGER_KEY, GROUP_ID_KEY]);
      const entries = Array.isArray(data[LEDGER_KEY]) ? data[LEDGER_KEY] : [];
      this.managedTabs = new Map(entries.map((entry) => [entry.tabId, entry]));
      this.groupId = typeof data[GROUP_ID_KEY] === 'number' ? data[GROUP_ID_KEY] : null;
    } catch (err) {
      console.warn('[TabHandler] Failed to restore ledger:', err);
    }

    // 2. 对账：已不存在的标签页剔除
    for (const tabId of Array.from(this.managedTabs.keys())) {
      try {
        await chrome.tabs.get(tabId);
      } catch (err) {
        this.managedTabs.delete(tabId);
      }
    }
    await this.saveLedger();

    // 3. 注册闲置回收 alarm（幂等）
    try {
      const existing = await chrome.alarms.get(REAPER_ALARM);
      if (!existing) {
        await chrome.alarms.create(REAPER_ALARM, { periodInMinutes: 10 });
      }
      chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name !== REAPER_ALARM) return;
        this.sweep().catch((err) => console.error('[TabHandler] Sweep failed:', err));
      });
    } catch (err) {
      console.warn('[TabHandler] Reaper alarm setup failed:', err);
    }
  }

  /**
   * 把台账写回 chrome.storage.session（所有增删改后调用）
   */
  async saveLedger() {
    try {
      const entries = Array.from(this.managedTabs.entries()).map(([tabId, entry]) => ({
        tabId,
        ...entry
      }));
      await chrome.storage.session.set({ [LEDGER_KEY]: entries, [GROUP_ID_KEY]: this.groupId });
    } catch (err) {
      console.warn('[TabHandler] Failed to save ledger:', err);
    }
  }

  /**
   * 活跃度标记：任务对该标签页的任何一次调用都刷新 lastUsedAt，
   * 闲置回收器的空闲时钟从「最后使用」起算，等待阶段不会被误回收。
   * 由 CommandEngine.execute 统一触发（覆盖脚本/MCP/UI 全部调用方）。
   * @param {number} tabId
   * @returns {Promise<boolean>} 是否是受管标签页
   */
  async touchTab(tabId) {
    const entry = this.managedTabs.get(tabId);
    if (!entry) return false;
    entry.lastUsedAt = Date.now();
    entry.discardedAt = null; // 被再次使用即视为复活
    await this.saveLedger();
    return true;
  }

  /**
   * 注入「正在运行执行打开的标签页」查询（由 index.js 接 ScriptEngine）
   * @param {() => number[]} fn
   */
  setActiveTabsProvider(fn) {
    this.activeTabsProvider = fn;
  }

  /**
   * 当前正在运行执行打开的标签页集合
   * @returns {Set<number>}
   */
  getActiveOpenedTabIds() {
    try {
      const ids = this.activeTabsProvider ? this.activeTabsProvider() : [];
      return new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'number'));
    } catch (err) {
      return new Set();
    }
  }

  /**
   * 闲置回收：discard 释放内存（30 分钟）、close 释放一切（24 小时）。
   * 只处理受管台账；keep 页、运行中执行的页、窗口活动页、刚被 touch 过的页跳过。
   * @param {number} [now] 当前时间戳，可注入便于测试
   * @returns {Promise<{checked: number, discarded: number, closed: number}>}
   */
  async sweep(now = Date.now()) {
    const runningIds = this.getActiveOpenedTabIds();
    let activeInWindows = new Set();
    try {
      const actives = await chrome.tabs.query({ active: true });
      activeInWindows = new Set(actives.map((t) => t.id));
    } catch (err) {
      // 查不到活动页就都不 discard，宁可保守
      activeInWindows = null;
    }

    let discarded = 0;
    let closed = 0;

    for (const [tabId, entry] of Array.from(this.managedTabs.entries())) {
      if (entry.keep) continue;
      if (runningIds.has(tabId)) continue;

      const lastActive = Math.max(entry.createdAt || 0, entry.lastUsedAt || 0);
      if (now - lastActive < DISCARD_AFTER_MS) continue;

      // 闲置超过 24 小时：直接关闭
      if (now - lastActive >= CLOSE_AFTER_MS) {
        try {
          await chrome.tabs.remove(tabId);
          closed += 1;
        } catch (err) {
          // 已被关闭，顺手清理台账
        }
        this.managedTabs.delete(tabId);
        continue;
      }

      // 闲置 30 分钟～24 小时：discard（活动页不可 discard，跳过）
      if (activeInWindows && activeInWindows.has(tabId)) continue;
      if (entry.discardedAt) continue;
      try {
        await chrome.tabs.discard(tabId);
        entry.discardedAt = now;
        discarded += 1;
      } catch (err) {
        // 某些页（音频播放、崩溃恢复）不允许 discard，下轮再试
      }
    }

    await this.saveLedger();
    return { checked: this.managedTabs.size, discarded, closed };
  }

  /**
   * 选分组目标窗口
   *
   * 仅在已存在 BrowserPilot 分组时返回其所在窗口（让 Agent 页面保持集中）；
   * 没有现成分组时不干预，让 Chrome 使用自然窗口。
   *
   * 分组属尽力而为：popup/app 类型窗口确实不支持标签分组，
   * 个别环境也可能因策略拒绝；失败时标签页照常创建，原因通过 groupError 返回，
   * 台账、keep 标记与自动回收都不依赖分组。
   *
   * @returns {Promise<number|undefined>} 窗口 ID；无现成分组时返回 undefined
   */
  async resolveGroupableWindowId() {
    const GROUP_TITLE = 'BrowserPilot';
    const groups = await chrome.tabGroups.query({ title: GROUP_TITLE });
    if (groups.length > 0) {
      return groups[0].windowId;
    }
    return undefined;
  }

  /**
   * 等待标签页的导航提交完成
   *
   * 这是分组失败的真实根因：chrome.tabs.create 返回时导航往往还没提交
   * （tab.url 是空串），此时 chrome.tabs.group 会报
   * "Grouping is not supported by tabs in this window"。
   * 早期只靠 3 次 × 400ms 盲重试兜着，慢一点的页面就会漏掉，表现为「分组时灵时不灵」。
   *
   * @param {number} tabId
   * @param {number} [timeoutMs]
   * @returns {Promise<boolean>} 是否已提交（超时返回 false，调用方仍可尝试分组）
   */
  async waitForTabCommitted(tabId, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const tab = await chrome.tabs.get(tabId);
        // url 非空即认为导航已提交；about:blank 是未提交的初始态
        if (tab.url && tab.url !== 'about:blank') return true;
        if (tab.status === 'complete' && tab.url) return true;
      } catch (err) {
        // 标签页已被关闭
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return false;
  }

  /**
   * 把标签页纳入 BrowserPilot 分组
   *
   * 不再创建 about:blank 占位页：直接以目标标签页本身作为分组种子，
   * 避免分组里长期留一个无用的空页。
   *
   * 先等导航提交（见 waitForTabCommitted），再做少量重试兜底；
   * 若浏览器确实不支持分组（如 popup/app 窗口、企业策略禁组），
   * 抛错由调用方转成 groupError 返回，标签页本身照常可用。
   *
   * @param {chrome.tabs.Tab} tab 已经创建好的目标标签页
   * @param {{attempts?: number, commitTimeoutMs?: number}} [options]
   * @returns {Promise<number|null>} 分组 ID，失败返回 null（由调用方兜底）
   */
  async attachToGroup(tab, { attempts = 3, commitTimeoutMs = 4000 } = {}) {
    // 关键一步：等导航提交，而不是立刻盲试
    await this.waitForTabCommitted(tab.id, commitTimeoutMs);

    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.attachToGroupOnce(tab);
      } catch (err) {
        lastError = err;
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    }
    throw lastError;
  }

  /**
   * attachToGroup 的单次尝试
   * @param {chrome.tabs.Tab} tab
   * @returns {Promise<number>} 分组 ID
   */
  async attachToGroupOnce(tab) {
    const GROUP_TITLE = 'BrowserPilot';

    // 1. 复用缓存的分组（校验它还在，且与目标标签页同窗口）
    if (this.groupId !== null) {
      try {
        const group = await chrome.tabGroups.get(this.groupId);
        if (group.windowId === tab.windowId) {
          await chrome.tabs.group({ tabIds: [tab.id], groupId: this.groupId });
          return this.groupId;
        }
      } catch (err) {
        // 分组已被删除，落到后面重建
      }
      this.groupId = null;
    }

    // 2. 复用同窗口下已存在的 BrowserPilot 分组
    // 注意：不能只依赖 query 的 windowId 过滤——实测它可能返回别的窗口的同名分组，
    // 一旦拿跨窗口的 groupId 去分组，Chrome 会把标签页搬到那个窗口（真的发生过）。
    // 这里对结果再做一次同窗口校验。
    const existing = await chrome.tabGroups.query({
      title: GROUP_TITLE,
      windowId: tab.windowId
    });
    const sameWindowGroup = existing.find((g) => g.windowId === tab.windowId);
    if (sameWindowGroup) {
      this.groupId = sameWindowGroup.id;
      await chrome.tabs.group({ tabIds: [tab.id], groupId: this.groupId });
      return this.groupId;
    }

    // 3. 用当前标签页直接建组
    const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(groupId, {
      title: GROUP_TITLE,
      color: 'green',
      collapsed: false
    });
    this.groupId = groupId;
    return groupId;
  }

  /**
   * 打开标签页，或把已有标签页导航到新 URL
   *
   * - 不传 tabId：新建标签页，默认 active:false 不抢焦点
   * - 传 tabId：导航该标签页（复用），非 Agent 管理的页面需 force:true
   */
  async open(payload) {
    const {
      url,
      active = false,
      index,
      grouped = true,
      tabId = null,
      force = false,
      windowId = null,
      incognito = false,
    } = payload;

    if (!url) {
      throw new Error('URL is required');
    }

    // ---------- 复用已有标签页导航 ----------
    if (typeof tabId === 'number') {
      const isManaged = this.managedTabs.has(tabId);

      // 导航会替换用户当前页面，等同占用，因此非受管页面必须显式放行
      if (!isManaged && !force) {
        throw new Error(
          `Cannot navigate user tab ${tabId} - it is not managed by BrowserPilot. ` +
          'Set force:true to override, or omit tabId to open a new background tab.'
        );
      }

      const updated = await chrome.tabs.update(tabId, { url });

      // 受管标签页沿用原记录（含 keep）；被 force 接管的页面登记为受管。
      // 导航属于一次真实使用：刷新 lastUsedAt 并清除 discard 标记（页面已重载）。
      const prev = this.managedTabs.get(tabId);
      this.managedTabs.set(tabId, {
        url: updated.url || url,
        createdAt: prev?.createdAt || Date.now(),
        lastUsedAt: Date.now(),
        groupId: prev?.groupId ?? null,
        keep: prev?.keep === true,
        discardedAt: null
      });
      await this.saveLedger();

      return {
        tabId: updated.id,
        url: updated.url,
        title: updated.title,
        navigated: true,
        grouped: !!this.managedTabs.get(tabId)?.groupId,
        managed: true
      };
    }

    // ---------- 新建标签页 ----------
    const createProps = { url, active };
    if (typeof index === 'number') {
      createProps.index = index;
    }
    // 无痕模式支持
    if (incognito === true) {
      createProps.incognito = true;
    }

    // 显式指定窗口优先（调用方要求开在某个窗口里，比如配合 windowCreate）
    if (typeof windowId === 'number') {
      createProps.windowId = windowId;
    } else if (grouped && typeof index !== 'number' && !incognito) {
      // 无痕模式下不分组，否则需要分组时显式挑一个支持分组的普通窗口：
      // 不带 windowId 会落到「当前窗口」，而 app/popup 窗口不允许建标签组
      try {
        const resolved = await this.resolveGroupableWindowId();
        if (typeof resolved === 'number') {
          createProps.windowId = resolved;
        }
      } catch (err) {
        console.warn('[TabHandler] resolveGroupableWindowId failed:', err);
      }
    }

    const tab = await chrome.tabs.create(createProps);

    let groupId = null;
    let groupError = null;
    if (grouped) {
      try {
        groupId = await this.attachToGroup(tab);
      } catch (err) {
        // 分组失败不影响标签页创建，但要把原因带回去，否则只能靠翻 SW 日志
        groupError = err.message;
        console.warn('[TabHandler] Failed to group tab:', err);
      }
    }

    this.managedTabs.set(tab.id, {
      url: tab.url,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      groupId,
      keep: payload.keepOpen === true,
      discardedAt: null,
      incognito: incognito === true
    });
    await this.saveLedger();

    return {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      navigated: false,
      grouped: groupId !== null,
      groupId,
      groupError,
      keep: payload.keepOpen === true,
      managed: true,
      incognito: incognito === true,
      // 诊断用：请求的窗口 / Chrome 实际落位 / 分组所在窗口。
      // 分组跨窗口时 Chrome 会把标签页搬到分组所在窗口，这两个值能直接看出来。
      // 分组逻辑版本号：用于确认扩展是否真的加载了最新代码（重载排查用）
      groupingRev: 2,
      requestedWindowId: typeof windowId === 'number' ? windowId : null,
      tabWindowId: tab.windowId ?? null,
      groupWindowId: await this.resolveGroupWindowId(groupId)
    };
  }

  /**
   * 查询分组所在窗口（诊断用，失败返回 null）
   */
  async resolveGroupWindowId(groupId) {
    if (groupId === null || groupId === undefined) return null;
    try {
      const group = await chrome.tabGroups.get(groupId);
      return group.windowId;
    } catch {
      return null;
    }
  }

  /**
   * 关闭标签页（只允许关闭 Agent 管理的标签页）
   */
  async close(payload) {
    const { tabId, force = false } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    // 检查是否是 Agent 管理的标签页
    const isManaged = this.managedTabs.has(tabId);
    
    if (!isManaged && !force) {
      throw new Error('Cannot close user tabs - set force:true to override');
    }

    await chrome.tabs.remove(tabId);
    this.managedTabs.delete(tabId);
    await this.saveLedger();

    return { closed: true, tabId, wasManaged: isManaged };
  }

  /**
   * 获取标签页列表（标记 Agent 管理的标签页）
   *
   * 支持按条件过滤，语义对齐 chrome.tabs.query：
   * - active: true           只返回活动标签页
   * - currentWindow: true    只返回当前窗口的（常与 active 搭配拿「当前标签页」）
   * - lastFocusedWindow: true 只返回最近聚焦窗口的
   * - windowId               指定窗口
   * - status                 加载状态（loading / complete）
   * - url / title            子串匹配（Chrome 的 query 对 url 走匹配模式，这里
   *                          做成用户更直觉的子串包含）
   *
   * 不传任何参数时行为与之前完全一致：返回全部标签页。
   *
   * @param {Object} [payload]
   * @returns {Promise<Array>}
   */
  async list(payload = {}) {
    const {
      active,
      currentWindow,
      lastFocusedWindow,
      windowId,
      status,
      url,
      title,
    } = payload || {};

    const query = {};
    if (typeof active === 'boolean') query.active = active;
    if (typeof currentWindow === 'boolean') query.currentWindow = currentWindow;
    if (typeof lastFocusedWindow === 'boolean') query.lastFocusedWindow = lastFocusedWindow;
    if (typeof windowId === 'number') query.windowId = windowId;
    if (typeof status === 'string') query.status = status;

    let tabs = await chrome.tabs.query(query);

    // url / title 用子串包含，比 Chrome 的匹配模式更好理解
    if (typeof url === 'string' && url) {
      tabs = tabs.filter((tab) => (tab.url || '').includes(url));
    }
    if (typeof title === 'string' && title) {
      tabs = tabs.filter((tab) => (tab.title || '').includes(title));
    }

    return tabs.map(tab => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      active: tab.active,
      windowId: tab.windowId,
      index: tab.index,
      favIconUrl: tab.favIconUrl,
      status: tab.status,
      managed: this.managedTabs.has(tab.id),
      // groupId 用 Chrome 的真实值：台账记录可能已过期（SW 重启、页面被手动移出组），
      // 之前只报台账值，会出现「明明在组里却显示 null」，排查分组问题会被误导。
      groupId: typeof tab.groupId === 'number' && tab.groupId >= 0 ? tab.groupId : null,
      ledgerGroupId: this.managedTabs.get(tab.id)?.groupId ?? null,
      keep: this.managedTabs.get(tab.id)?.keep === true,
      discarded: !!this.managedTabs.get(tab.id)?.discardedAt
    }));
  }

  /**
   * 获取 Agent 管理的标签页列表
   */
  async listManaged() {
    const managedTabs = [];
    
    for (const [tabId, info] of this.managedTabs.entries()) {
      try {
        const tab = await chrome.tabs.get(tabId);
        managedTabs.push({
          id: tab.id,
          url: tab.url,
          title: tab.title,
          active: tab.active,
          windowId: tab.windowId,
          createdAt: info.createdAt,
          groupId: info.groupId
        });
      } catch (err) {
        // 标签页已关闭，清理记录
        this.managedTabs.delete(tabId);
      }
    }

    return managedTabs;
  }

  /**
   * 激活标签页（显式调用才激活，默认不抢占焦点）
   */
  async activate(payload) {
    const { tabId } = payload;

    if (!tabId) {
      throw new Error('tabId is required');
    }

    const tab = await chrome.tabs.update(tabId, { active: true });
    // 同时激活所在窗口
    await chrome.windows.update(tab.windowId, { focused: true });

    return { activated: true, tabId };
  }

  /**
   * 获取分组信息
   *
   * 除了缓存的那一个分组，还会列出所有名为 BrowserPilot 的分组。
   * 原因：分组是「每个窗口一个」，多窗口下会同时存在多个同名分组，
   * 只看缓存的 groupId 会让人误以为只有一个组、甚至误判成「没分组」。
   */
  async getGroupInfo() {
    const GROUP_TITLE = 'BrowserPilot';

    // 先收集所有同名分组，避免只报缓存那一个
    let allGroups = [];
    try {
      allGroups = await chrome.tabGroups.query({ title: GROUP_TITLE });
    } catch (err) {
      allGroups = [];
    }

    if (!this.groupId) {
      // 缓存为空时，用实际存在的分组兜底（例如 SW 重启后缓存丢失）
      if (allGroups.length === 0) {
        return { hasGroup: false, groupId: null, groups: [] };
      }
      this.groupId = allGroups[0].id;
    }

    try {
      const group = await chrome.tabGroups.get(this.groupId);
      const tabs = await chrome.tabs.query({ groupId: this.groupId });

      const groups = [];
      for (const g of allGroups) {
        let groupTabs = [];
        try {
          groupTabs = await chrome.tabs.query({ groupId: g.id });
        } catch {
          groupTabs = [];
        }
        groups.push({
          groupId: g.id,
          windowId: g.windowId,
          title: g.title,
          color: g.color,
          collapsed: g.collapsed,
          tabCount: groupTabs.length,
          isCurrent: g.id === this.groupId
        });
      }

      return {
        hasGroup: true,
        groupId: this.groupId,
        title: group.title,
        color: group.color,
        collapsed: group.collapsed,
        windowId: group.windowId,
        tabCount: tabs.length,
        tabs: tabs.map(t => ({ id: t.id, url: t.url, title: t.title })),
        // 多窗口下可能有多个同名分组，这里一次性列全
        groups
      };
    } catch (err) {
      this.groupId = null;
      return { hasGroup: false, groupId: null, groups: [] };
    }
  }

  /**
   * 关闭所有 Agent 管理的标签页
   */
  async closeAllManaged() {
    const tabIds = Array.from(this.managedTabs.keys());
    
    if (tabIds.length === 0) {
      return { closed: 0, message: 'No managed tabs to close' };
    }

    await chrome.tabs.remove(tabIds);
    this.managedTabs.clear();
    await this.saveLedger();

    return { closed: tabIds.length, tabIds };
  }

  /**
   * 关闭所有标签页（可选保留当前活动标签页）
   */
  async closeAll(payload = {}) {
    const { keepCurrent = true } = payload;
    
    // 获取当前活动标签页
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTabId = activeTab?.id;
    
    // 获取所有标签页
    const allTabs = await chrome.tabs.query({});
    
    // 过滤要关闭的标签页
    const tabsToClose = allTabs.filter(tab => {
      // 如果需要保留当前标签页，跳过它
      if (keepCurrent && tab.id === activeTabId) {
        return false;
      }
      return true;
    });
    
    if (tabsToClose.length === 0) {
      return { closed: 0, message: 'No tabs to close' };
    }
    
    const tabIds = tabsToClose.map(tab => tab.id);
    await chrome.tabs.remove(tabIds);
    
    // 清理 managedTabs 记录
    tabIds.forEach(id => this.managedTabs.delete(id));
    await this.saveLedger();

    return {
      closed: tabIds.length,
      tabIds,
      keptTabId: keepCurrent ? activeTabId : null
    };
  }

  /**
   * 按模式关闭标签页
   */
  async closeByPattern(payload) {
    const { pattern, matchType = 'url' } = payload;
    
    if (!pattern) {
      throw new Error('pattern is required');
    }
    
    // 获取所有标签页
    const allTabs = await chrome.tabs.query({});
    
    // 过滤匹配的标签页
    const matchedTabs = allTabs.filter(tab => {
      if (matchType === 'url') {
        return tab.url && tab.url.includes(pattern);
      } else if (matchType === 'title') {
        return tab.title && tab.title.includes(pattern);
      }
      return false;
    });
    
    if (matchedTabs.length === 0) {
      return { closed: 0, message: `No tabs matched pattern: ${pattern}` };
    }
    
    const tabIds = matchedTabs.map(tab => tab.id);
    await chrome.tabs.remove(tabIds);
    
    // 清理 managedTabs 记录
    tabIds.forEach(id => this.managedTabs.delete(id));
    await this.saveLedger();

    return {
      closed: tabIds.length,
      tabIds,
      pattern,
      matchType,
      matchedTabs: matchedTabs.map(t => ({ id: t.id, url: t.url, title: t.title }))
    };
  }
}
