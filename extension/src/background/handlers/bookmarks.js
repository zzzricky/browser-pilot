/**
 * Bookmarks Handler - 书签管理指令
 * 支持获取、搜索、添加、删除书签
 */

export class BookmarksHandler {
  /**
   * 获取书签树
   * @param {Object} payload
   * @param {string|string[]} payload.ids - 书签 ID（可选，不传则返回整棵树）
   */
  async get(payload = {}) {
    const { ids } = payload;

    let bookmarks;
    if (ids) {
      const idList = Array.isArray(ids) ? ids : [ids];
      bookmarks = await chrome.bookmarks.get(idList);
    } else {
      bookmarks = await chrome.bookmarks.getTree();
    }

    return {
      count: bookmarks.length,
      bookmarks: bookmarks.map(b => this.formatBookmark(b))
    };
  }

  /**
   * 搜索书签
   * @param {Object} payload
   * @param {string} payload.query - 搜索关键词（必填）
   */
  async search(payload) {
    const { query } = payload;

    if (!query) {
      throw new Error('query is required');
    }

    const results = await chrome.bookmarks.search(query);

    return {
      count: results.length,
      bookmarks: results.map(b => this.formatBookmark(b))
    };
  }

  /**
   * 添加书签
   * @param {Object} payload
   * @param {string} payload.title - 书签标题（可选）
   * @param {string} payload.url - 书签 URL（可选，不传则创建文件夹）
   * @param {string} payload.parentId - 父文件夹 ID（可选，默认根目录）
   */
  async create(payload) {
    const { title, url, parentId } = payload;

    const createInfo = {};
    if (title) createInfo.title = title;
    if (url) createInfo.url = url;
    if (parentId) createInfo.parentId = parentId;

    const bookmark = await chrome.bookmarks.create(createInfo);

    return {
      success: true,
      bookmark: this.formatBookmark(bookmark)
    };
  }

  /**
   * 删除书签
   * @param {Object} payload
   * @param {string} payload.id - 书签 ID（必填）
   */
  async remove(payload) {
    const { id } = payload;

    if (!id) {
      throw new Error('id is required');
    }

    await chrome.bookmarks.remove(id);

    return {
      success: true,
      removed: { id }
    };
  }

  /**
   * 递归格式化书签节点
   */
  formatBookmark(bookmark) {
    const result = {
      id: bookmark.id,
      parentId: bookmark.parentId,
      title: bookmark.title,
      url: bookmark.url || null,
      index: bookmark.index,
      dateAdded: new Date(bookmark.dateAdded).toISOString(),
      dateModified: bookmark.dateModified ? new Date(bookmark.dateModified).toISOString() : null,
      type: bookmark.url ? 'bookmark' : 'folder'
    };

    if (bookmark.children) {
      result.children = bookmark.children.map(c => this.formatBookmark(c));
      result.childCount = bookmark.children.length;
    }

    return result;
  }
}
