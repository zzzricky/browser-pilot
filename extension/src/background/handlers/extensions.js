/**
 * Extensions Handler - 扩展管理指令
 * 支持获取已安装扩展列表、启用/禁用扩展
 */

export class ExtensionsHandler {
  /**
   * 获取已安装扩展列表
   * @param {Object} payload
   * @param {string} payload.id - 指定扩展 ID（可选，不传则返回所有）
   */
  async list(payload = {}) {
    const { id } = payload;

    let extensions;
    if (id) {
      const ext = await chrome.management.get(id);
      extensions = [ext];
    } else {
      extensions = await chrome.management.getAll();
    }

    return {
      count: extensions.length,
      extensions: extensions.map(ext => ({
        id: ext.id,
        name: ext.name,
        shortName: ext.shortName,
        description: ext.description,
        version: ext.version,
        type: ext.type,
        enabled: ext.enabled,
        mayDisable: ext.mayDisable,
        installType: ext.installType,
        homepageUrl: ext.homepageUrl || null,
        updateUrl: ext.updateUrl || null,
        offlineEnabled: ext.offlineEnabled,
        icons: ext.icons || [],
        permissions: ext.permissions || [],
        hostPermissions: ext.hostPermissions || []
      }))
    };
  }

  /**
   * 启用扩展
   * @param {Object} payload
   * @param {string} payload.id - 扩展 ID（必填）
   */
  async enable(payload) {
    const { id } = payload;

    if (!id) {
      throw new Error('id is required');
    }

    await chrome.management.setEnabled(id, true);
    return { success: true, id, action: 'enabled' };
  }

  /**
   * 禁用扩展
   * @param {Object} payload
   * @param {string} payload.id - 扩展 ID（必填）
   */
  async disable(payload) {
    const { id } = payload;

    if (!id) {
      throw new Error('id is required');
    }

    await chrome.management.setEnabled(id, false);
    return { success: true, id, action: 'disabled' };
  }

  /**
   * 卸载扩展
   * @param {Object} payload
   * @param {string} payload.id - 扩展 ID（必填）
   */
  async uninstall(payload) {
    const { id } = payload;

    if (!id) {
      throw new Error('id is required');
    }

    await chrome.management.uninstall(id);
    return { success: true, id, action: 'uninstalled' };
  }
}
