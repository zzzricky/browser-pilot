/**
 * Command Engine - 指令分发与执行
 */

import { TabHandler } from './handlers/tabs.js';
import { PageHandler } from './handlers/page.js';
import { CookieHandler } from './handlers/cookies.js';
import { StorageHandler } from './handlers/storage.js';
import { HistoryHandler } from './handlers/history.js';
import { BookmarksHandler } from './handlers/bookmarks.js';
import { DownloadsHandler } from './handlers/downloads.js';
import { ExtensionsHandler } from './handlers/extensions.js';
import { SystemHandler } from './handlers/system.js';
import { CredentialsHandler } from './handlers/credentials.js';
import { NetworkHandler } from './handlers/network.js';
import { WindowHandler } from './handlers/window.js';
import { ElementHandler } from './handlers/element.js';
import { InputHandler } from './handlers/input.js';
import { FormHandler } from './handlers/form.js';
import { BrowserInfoHandler } from './handlers/browser-info.js';

export class CommandEngine {
  constructor(wsClient, deps = {}) {
    this.wsClient = wsClient;
    this.connection = deps.connection || null;
    this.auth = deps.auth || null;
    this.handlers = new Map();
    this.tabHandler = null; // registerHandlers 中赋值；供引擎外（index.js）接线台账
    this.systemHandler = null; // 同上；供 index.js 接线重载保护与启动确认
    this.registerHandlers();
  }

  /**
   * 注册所有指令处理器
   */
  registerHandlers() {
    const tabHandler = new TabHandler();
    this.tabHandler = tabHandler;
    const pageHandler = new PageHandler(this.wsClient);
    const cookieHandler = new CookieHandler();
    const storageHandler = new StorageHandler();
    const historyHandler = new HistoryHandler();
    const bookmarksHandler = new BookmarksHandler();
    const downloadsHandler = new DownloadsHandler();
    const extensionsHandler = new ExtensionsHandler();
    const systemHandler = new SystemHandler(this.wsClient);
    this.systemHandler = systemHandler;
    const credentialsHandler = new CredentialsHandler(this.wsClient, this.auth);
    const networkHandler = new NetworkHandler();
    const windowHandler = new WindowHandler();
    const elementHandler = new ElementHandler();
    const inputHandler = new InputHandler();
    const formHandler = new FormHandler();
    const browserInfoHandler = new BrowserInfoHandler();

    // 标签页指令
    this.handlers.set('tab.open', (payload) => tabHandler.open(payload));
    this.handlers.set('tab.close', (payload) => tabHandler.close(payload));
    this.handlers.set('tabs.list', (payload) => tabHandler.list(payload));
    this.handlers.set('tabs.listManaged', () => tabHandler.listManaged());
    this.handlers.set('tabs.activate', (payload) => tabHandler.activate(payload));
    this.handlers.set('tabs.getGroupInfo', () => tabHandler.getGroupInfo());
    this.handlers.set('tabs.closeAllManaged', () => tabHandler.closeAllManaged());
    this.handlers.set('tabs.closeAll', (payload) => tabHandler.closeAll(payload));
    this.handlers.set('tabs.closeByPattern', (payload) => tabHandler.closeByPattern(payload));

    // 窗口管理指令
    this.handlers.set('window.create', (payload) => windowHandler.create(payload));
    this.handlers.set('window.getInfo', (payload) => windowHandler.getInfo(payload));
    this.handlers.set('window.list', () => windowHandler.list());
    this.handlers.set('window.resize', (payload) => windowHandler.resize(payload));
    this.handlers.set('window.move', (payload) => windowHandler.move(payload));
    this.handlers.set('window.focus', (payload) => windowHandler.focus(payload));
    this.handlers.set('window.minimize', (payload) => windowHandler.minimize(payload));
    this.handlers.set('window.maximize', (payload) => windowHandler.maximize(payload));
    this.handlers.set('window.restore', (payload) => windowHandler.restore(payload));
    this.handlers.set('window.close', (payload) => windowHandler.close(payload));
    this.handlers.set('window.listManaged', () => windowHandler.listManaged());
    this.handlers.set('window.closeAllManaged', () => windowHandler.closeAllManaged());

    // 元素交互指令
    this.handlers.set('element.click', (payload) => elementHandler.click(payload));
    this.handlers.set('element.input', (payload) => elementHandler.input(payload));
    this.handlers.set('element.select', (payload) => elementHandler.select(payload));
    this.handlers.set('element.hover', (payload) => elementHandler.hover(payload));
    this.handlers.set('element.drag', (payload) => elementHandler.drag(payload));
    this.handlers.set('element.getAttribute', (payload) => elementHandler.getAttribute(payload));
    this.handlers.set('element.setAttribute', (payload) => elementHandler.setAttribute(payload));
    this.handlers.set('element.getValue', (payload) => elementHandler.getValue(payload));
    this.handlers.set('element.setValue', (payload) => elementHandler.setValue(payload));
    this.handlers.set('element.focus', (payload) => elementHandler.focus(payload));
    this.handlers.set('element.blur', (payload) => elementHandler.blur(payload));

    // 键盘/鼠标输入指令
    this.handlers.set('input.press', (payload) => inputHandler.press(payload));
    this.handlers.set('input.type', (payload) => inputHandler.type(payload));
    this.handlers.set('input.hotkey', (payload) => inputHandler.hotkey(payload));
    this.handlers.set('input.mouseClick', (payload) => inputHandler.mouseClick(payload));
    this.handlers.set('input.mouseDoubleClick', (payload) => inputHandler.mouseDoubleClick(payload));
    this.handlers.set('input.mouseRightClick', (payload) => inputHandler.mouseRightClick(payload));
    this.handlers.set('input.mouseMove', (payload) => inputHandler.mouseMove(payload));
    this.handlers.set('input.mouseDrag', (payload) => inputHandler.mouseDrag(payload));

    // 表单操作指令
    this.handlers.set('form.submit', (payload) => formHandler.submit(payload));
    this.handlers.set('form.reset', (payload) => formHandler.reset(payload));
    this.handlers.set('form.fill', (payload) => formHandler.fill(payload));
    this.handlers.set('form.getValues', (payload) => formHandler.getValues(payload));

    // 浏览器信息指令
    this.handlers.set('browser.getInfo', () => browserInfoHandler.getInfo());
    this.handlers.set('browser.getVersion', () => browserInfoHandler.getVersion());
    this.handlers.set('browser.getCapabilities', () => browserInfoHandler.getCapabilities());

    // 页面操作指令
    this.handlers.set('page.injectJS', (payload) => pageHandler.injectJS(payload));
    this.handlers.set('page.getDOM', (payload) => pageHandler.getDOM(payload));
    this.handlers.set('page.screenshot', (payload) => pageHandler.screenshot(payload));
    this.handlers.set('page.pdf', (payload) => pageHandler.pdf(payload));
    this.handlers.set('page.exportMarkdown', (payload) => pageHandler.exportMarkdown(payload));
    this.handlers.set('page.getConsole', (payload) => pageHandler.getConsole(payload));
    this.handlers.set('page.getNetwork', (payload) => pageHandler.getNetwork(payload));
    this.handlers.set('page.startNetworkMonitor', (payload) => pageHandler.startNetworkMonitor(payload));
    this.handlers.set('page.getNetworkStatus', (payload) => pageHandler.getNetworkStatus(payload));
    this.handlers.set('page.stopNetworkMonitor', (payload) => pageHandler.stopNetworkMonitor(payload));
    this.handlers.set('page.uploadFile', (payload) => pageHandler.uploadFile(payload));
    this.handlers.set('page.uploadFileFromUrl', (payload) => pageHandler.uploadFileFromUrl(payload));
    this.handlers.set('page.scroll', (payload) => pageHandler.scroll(payload));
    this.handlers.set('page.zoom', (payload) => pageHandler.zoom(payload));
    this.handlers.set('page.print', (payload) => pageHandler.print(payload));
    this.handlers.set('page.find', (payload) => pageHandler.find(payload));
    this.handlers.set('page.getText', (payload) => pageHandler.getText(payload));
    this.handlers.set('page.reload', (payload) => pageHandler.reload(payload));
    this.handlers.set('page.navigateBack', (payload) => pageHandler.navigateBack(payload));
    this.handlers.set('page.navigateForward', (payload) => pageHandler.navigateForward(payload));

    // Cookie 管理指令
    this.handlers.set('cookies.get', (payload) => cookieHandler.get(payload));
    this.handlers.set('cookies.set', (payload) => cookieHandler.set(payload));
    this.handlers.set('cookies.remove', (payload) => cookieHandler.remove(payload));

    // LocalStorage / SessionStorage 管理指令
    this.handlers.set('storage.get', (payload) => storageHandler.get(payload));
    this.handlers.set('storage.set', (payload) => storageHandler.set(payload));
    this.handlers.set('storage.remove', (payload) => storageHandler.remove(payload));

    // 浏览器历史指令
    this.handlers.set('history.search', (payload) => historyHandler.search(payload));
    this.handlers.set('history.getVisits', (payload) => historyHandler.getVisits(payload));
    this.handlers.set('history.delete', (payload) => historyHandler.delete(payload));

    // 书签管理指令
    this.handlers.set('bookmarks.get', (payload) => bookmarksHandler.get(payload));
    this.handlers.set('bookmarks.search', (payload) => bookmarksHandler.search(payload));
    this.handlers.set('bookmarks.create', (payload) => bookmarksHandler.create(payload));
    this.handlers.set('bookmarks.remove', (payload) => bookmarksHandler.remove(payload));

    // 下载管理指令
    this.handlers.set('downloads.search', (payload) => downloadsHandler.search(payload));
    this.handlers.set('downloads.pause', (payload) => downloadsHandler.pause(payload));
    this.handlers.set('downloads.resume', (payload) => downloadsHandler.resume(payload));
    this.handlers.set('downloads.cancel', (payload) => downloadsHandler.cancel(payload));
    this.handlers.set('downloads.showInFolder', (payload) => downloadsHandler.showInFolder(payload));
    this.handlers.set('downloads.openDirectory', (payload) => downloadsHandler.openDirectory(payload));
    this.handlers.set('downloads.erase', (payload) => downloadsHandler.erase(payload));

    // 扩展管理指令
    this.handlers.set('extensions.list', (payload) => extensionsHandler.list(payload));
    this.handlers.set('extensions.enable', (payload) => extensionsHandler.enable(payload));
    this.handlers.set('extensions.disable', (payload) => extensionsHandler.disable(payload));
    this.handlers.set('extensions.uninstall', (payload) => extensionsHandler.uninstall(payload));

    // 系统管理指令
    this.handlers.set('system.reload', (payload) => systemHandler.reload(payload));
    this.handlers.set('system.getInfo', () => systemHandler.getInfo());
    this.handlers.set('system.getBrowserInfo', () => systemHandler.getBrowserInfo());
    this.handlers.set('system.getStatus', async () => {
      if (!this.connection) {
        throw new Error('Connection manager not available');
      }
      return this.connection.getDiagnostics();
    });
    this.handlers.set('system.reconnect', async () => {
      if (!this.connection) {
        throw new Error('Connection manager not available');
      }
      await this.connection.reconnect();
      return this.connection.getDiagnostics();
    });
    this.handlers.set('system.disconnect', async () => {
      if (!this.connection) {
        throw new Error('Connection manager not available');
      }
      await this.connection.disconnect();
      return { message: 'Disconnected. Auto-reconnect disabled until manual reconnect.' };
    });
    this.handlers.set('system.regenerateCredentials', async () => {
      if (!this.connection) {
        throw new Error('Connection manager not available');
      }
      const result = await this.connection.regenerate();
      return { regenerate: result, diagnostics: await this.connection.getDiagnostics() };
    });

    // 凭证管理指令
    this.handlers.set('credentials.add', (payload) => credentialsHandler.add(payload));
    this.handlers.set('credentials.list', (payload) => credentialsHandler.list(payload));
    this.handlers.set('credentials.remove', (payload) => credentialsHandler.remove(payload));
    this.handlers.set('credentials.fill', (payload) => credentialsHandler.fill(payload));
    this.handlers.set('credentials.export', (payload) => credentialsHandler.export(payload));
    this.handlers.set('credentials.import', (payload) => credentialsHandler.import(payload));

    // 网络管理指令
    this.handlers.set('network.getLog', (payload) => networkHandler.getNetworkLog(payload));
    this.handlers.set('network.getStats', () => networkHandler.getNetworkStats());
    this.handlers.set('network.clearLog', () => networkHandler.clearNetworkLog());
    this.handlers.set('network.addMock', (payload) => networkHandler.addMockRule(payload));
    this.handlers.set('network.removeMock', (payload) => networkHandler.removeMockRule(payload.id));
    this.handlers.set('network.updateMock', (payload) => networkHandler.updateMockRule(payload.id, payload));
    this.handlers.set('network.getMocks', () => networkHandler.getMockRules());
    this.handlers.set('network.clearMocks', () => networkHandler.clearMockRules());
    this.handlers.set('network.setConditions', (payload) => networkHandler.setNetworkConditions(payload));
    this.handlers.set('network.clearConditions', () => networkHandler.clearNetworkConditions());
    this.handlers.set('network.getConditions', () => networkHandler.getNetworkConditions());
    this.handlers.set('network.getStatus', () => networkHandler.getInterceptionStatus());
    this.handlers.set('network.exportHAR', () => networkHandler.exportAsHAR());

    console.log('[CommandEngine] Registered commands:', Array.from(this.handlers.keys()).join(', '));
  }

  /**
   * 执行指令
   */
  async execute(cmd, payload) {
    const handler = this.handlers.get(cmd);
    if (!handler) {
      throw new Error(`Unknown command: ${cmd}`);
    }

    // 全链路活跃度标记：脚本本地路径、离屏沙箱、MCP/REST、popup/options
    // 全部经过这里。凡带 tabId 的调用都刷新该页 lastUsedAt，
    // 闲置回收器据此把空闲时钟从「最后使用」起算——
    // 任务在等待/思考阶段只要还持续交互，页面就不会被误回收。
    if (payload && typeof payload.tabId === 'number' && this.tabHandler) {
      try {
        this.tabHandler.touchTab(payload.tabId).catch(() => {});
      } catch (err) {
        // 回收辅助逻辑，任何失败不影响指令本身
      }
    }

    console.log(`[CommandEngine] Executing: ${cmd}`, payload);
    const result = await handler(payload);
    console.log(`[CommandEngine] Result for ${cmd}:`, result);
    return result;
  }

  /**
   * 注册单条指令处理器
   *
   * 供上层模块（如背景入口的脚本能力桥接）在运行时按需扩展指令集，
   * 避免 CommandEngine 反向依赖具体业务模块。
   *
   * @param {string} cmd 指令名
   * @param {(payload: any) => any} handler 处理器
   */
  register(cmd, handler) {
    if (typeof cmd !== 'string' || !cmd) {
      throw new Error('register: cmd is required');
    }
    if (typeof handler !== 'function') {
      throw new Error(`register: handler for ${cmd} must be a function`);
    }
    if (this.handlers.has(cmd)) {
      console.warn(`[CommandEngine] Overriding command: ${cmd}`);
    }
    this.handlers.set(cmd, handler);
    return this;
  }

  /**
   * 获取已注册的指令列表
   */
  listCommands() {
    return Array.from(this.handlers.keys());
  }
}
