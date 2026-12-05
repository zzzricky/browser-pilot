/**
 * Script Permissions - 脚本权限静态分析
 * 
 * 通过分析脚本代码中 ctx.tools.* 的调用，推断脚本需要的权限。
 * 权限分为三级：
 * - high: 敏感数据（cookies、credentials、storage）
 * - medium: 页面控制（导航、标签页、窗口）
 * - low: 只读操作（截图、信息获取）
 */

// 权限分类定义
const PERMISSION_CATEGORIES = {
  // 高敏感 - 涉及敏感数据
  high: {
    label: '🔐 敏感数据',
    icon: '🔐',
    color: '#dc2626',
    tools: [
      // Cookie 操作
      'cookiesGet', 'cookiesSet', 'cookiesRemove',
      // 凭证操作
      'credentialsList', 'credentialsFill', 'credentialsAdd', 'credentialsRemove',
      'credentialsExport', 'credentialsImport',
      // 存储操作
      'storageGet', 'storageSet', 'storageRemove',
    ]
  },
  
  // 中敏感 - 页面/标签页/窗口控制
  medium: {
    label: '🌐 页面控制',
    icon: '🌐',
    color: '#f59e0b',
    tools: [
      // 标签页
      'tabOpen', 'tabClose', 'tabsActivate', 'tabsCloseAll', 'tabsCloseByPattern',
      // 窗口
      'windowCreate', 'windowClose', 'windowResize', 'windowMove',
      'windowMinimize', 'windowMaximize', 'windowRestore',
      // 元素操作
      'elementClick', 'elementInput', 'elementSelect', 'elementHover',
      'elementDrag', 'elementSetAttribute', 'elementSetValue', 'elementFocus', 'elementBlur',
      // 输入操作
      'inputPress', 'inputType', 'inputHotkey',
      'inputMouseClick', 'inputMouseDoubleClick', 'inputMouseRightClick',
      'inputMouseMove', 'inputMouseDrag',
      // 表单操作
      'formSubmit', 'formReset', 'formFill',
      // 文件上传
      'pageUploadFile', 'pageUploadFileFromUrl',
      // 页面注入
      'pageInjectJS',
    ]
  },
  
  // 低敏感 - 只读操作
  low: {
    label: '📋 只读',
    icon: '📋',
    color: '#10b981',
    tools: [
      // 信息获取
      'browserGetInfo', 'browserGetVersion', 'browserGetCapabilities',
      'tabsList', 'tabsListManaged', 'tabsGetGroupInfo',
      'windowList', 'windowListManaged', 'windowGetInfo',
      // 页面只读
      'pageGetDOM', 'pageGetConsole', 'pageGetNetwork', 'pageGetText',
      'pageFind', 'pageScreenshot', 'pagePdf', 'pageExportMarkdown', 'pagePrint',
      'pageScroll', 'pageZoom', 'pageReload', 'pageNavigateBack', 'pageNavigateForward',
      // 元素只读
      'elementGetAttribute', 'elementGetValue',
      // 表单只读
      'formGetValues',
      // 历史/书签/下载
      'historySearch', 'historyGetVisits', 'historyDelete',
      'bookmarksGet', 'bookmarksSearch', 'bookmarksCreate', 'bookmarksRemove',
      'downloadsSearch', 'downloadsOpenDirectory', 'downloadsPause', 'downloadsResume',
      'downloadsCancel',
      // 网络监控只读
      'networkGetLog', 'networkGetStats', 'networkGetMocks', 'networkGetConditions',
      'networkGetStatus', 'networkExportHAR',
      // 网络控制（中敏感更合适，但为了简化放这里）
      'networkAddMock', 'networkRemoveMock', 'networkUpdateMock', 'networkClearMocks',
      'networkSetConditions', 'networkClearConditions', 'networkClearLog',
    ]
  }
};

// 工具名到权限级别的映射（快速查找）
const TOOL_TO_PERMISSION = new Map();
for (const [level, category] of Object.entries(PERMISSION_CATEGORIES)) {
  for (const tool of category.tools) {
    TOOL_TO_PERMISSION.set(tool.toLowerCase(), { level, ...category });
  }
}

/**
 * 分析脚本代码中使用的工具
 * @param {string} code - 脚本代码
 * @returns {Set<string>} 使用的工具名集合
 */
export function extractToolCalls(code) {
  const tools = new Set();
  
  // 匹配 ctx.tools.xxx 调用
  // 支持: ctx.tools.navigate(), ctx.tools['navigate'](), await ctx.tools.xxx()
  const patterns = [
    /ctx\.tools\.(\w+)\s*\(/g,           // ctx.tools.navigate(
    /ctx\.tools\[['"](\w+)['"]\]\s*\(/g,  // ctx.tools['navigate'](
  ];
  
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(code)) !== null) {
      tools.add(match[1]);
    }
  }
  
  return tools;
}

/**
 * 分析脚本需要的权限
 * @param {string} code - 脚本代码
 * @returns {Array<{level: string, label: string, icon: string, color: string, tools: string[]}>}
 */
export function analyzePermissions(code) {
  const toolCalls = extractToolCalls(code);
  const permissions = new Map(); // level -> { ...category, tools: [] }
  
  for (const tool of toolCalls) {
    const toolLower = tool.toLowerCase();
    const perm = TOOL_TO_PERMISSION.get(toolLower);
    
    if (perm) {
      if (!permissions.has(perm.level)) {
        permissions.set(perm.level, {
          level: perm.level,
          label: perm.label,
          icon: perm.icon,
          color: perm.color,
          tools: []
        });
      }
      permissions.get(perm.level).tools.push(tool);
    } else {
      // 未知工具，归为 medium（保守估计）
      if (!permissions.has('unknown')) {
        permissions.set('unknown', {
          level: 'unknown',
          label: '⚠️ 未知操作',
          icon: '⚠️',
          color: '#6b7280',
          tools: []
        });
      }
      permissions.get('unknown').tools.push(tool);
    }
  }
  
  // 按优先级排序：high > medium > low > unknown
  const order = { high: 0, medium: 1, low: 2, unknown: 3 };
  return Array.from(permissions.values())
    .sort((a, b) => order[a.level] - order[b.level]);
}

/**
 * 获取脚本的最高权限级别
 * @param {string} code - 脚本代码
 * @returns {'high'|'medium'|'low'|'none'}
 */
export function getMaxPermissionLevel(code) {
  const permissions = analyzePermissions(code);
  if (permissions.length === 0) return 'none';
  return permissions[0].level === 'unknown' ? 'medium' : permissions[0].level;
}

/**
 * 检查脚本是否需要特定权限
 * @param {string} code - 脚本代码
 * @param {string} level - 权限级别
 * @returns {boolean}
 */
export function hasPermission(code, level) {
  const permissions = analyzePermissions(code);
  return permissions.some(p => p.level === level);
}

/**
 * 获取所有已注册的工具列表（用于编辑器自动补全）
 * @returns {Array<{name: string, level: string, category: string}>}
 */
export function getAllTools() {
  const tools = [];
  for (const [level, category] of Object.entries(PERMISSION_CATEGORIES)) {
    for (const tool of category.tools) {
      tools.push({
        name: tool,
        level,
        label: category.label,
        icon: category.icon
      });
    }
  }
  return tools;
}
