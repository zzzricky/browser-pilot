# BrowserPilot

> 通过浏览器原生 API 实现远程控制，支持自动化脚本编写与定时触发。AI Agent 可通过 MCP 协议接管浏览器，完成页面导航、元素交互、数据提取、网络拦截等全场景操作。

BrowserPilot 是一个 Chrome 浏览器扩展，配合后端服务和 MCP Server，让 AI Agent 可以通过标准化协议控制真实浏览器。

## ✨ 核心特性

- 🌐 **Chrome MV3 扩展**：基于原生浏览器 API、CDP 与离屏沙箱执行自动化脚本
- 🎯 **智能选择器引擎**：CSS、XPath、文本、属性、智能选择器 5 种模式
- ⏳ **智能等待机制**：自动等待元素可见、可交互、网络空闲等 10+ 种策略
- 🌍 **网络请求控制**：拦截、监控、Mock 响应、条件模拟
- 🗂️ **标签页管理**：自动分组、批量释放、按模式清理
- 🕵️ **无痕模式支持**：支持创建无痕窗口，保护用户隐私
- 📋 **全链路日志**：所有操作实时记录，结构化日志格式，支持审计追踪
- 🤖 **AI Agent 友好**：105 个 MCP 工具，标准化协议，即插即用

## 📦 项目结构

```
browser-pilot/
└── extension/           # 浏览器扩展源码 (Chrome Manifest V3)
    ├── manifest.json    # 扩展配置
    ├── config.js        # 配置文件
    ├── icons/           # 图标资源
    └── src/             # 源代码
        ├── background/  # 后台脚本（核心逻辑）
        ├── content/     # 内容脚本
        ├── popup/       # 弹窗页面
        ├── options/     # 选项页面
        ├── marketplace/ # 脚本市场
        ├── offscreen/   # 离屏文档
        ├── sandbox/     # 沙箱环境
        ├── viewer/      # 查看器
        └── shared/      # 共享样式
```

## 🚀 快速开始

### 1. 加载扩展

1. 打开 Chrome 浏览器，访问 `chrome://extensions/`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择本仓库的 `extension/` 目录
5. 点击扩展图标，配置后端服务器地址

### 2. 配置后端

扩展需要配合 BrowserPilot 后端服务使用。后端服务提供：
- HTTP API 接收指令
- WebSocket 长连接与扩展通信
- MCP Server 供 AI Agent 调用

> 📌 后端服务代码托管在 [Gitee](https://gitee.com/my-claw/browser-pilot)，本仓库仅包含浏览器扩展源码。

### 3. 启用无痕模式（可选）

如需在无痕窗口中使用 BrowserPilot：

1. 在 `chrome://extensions/` 页面找到 BrowserPilot
2. 点击「详情」
3. 勾选「允许在无痕模式下使用」

然后通过 MCP 工具创建无痕窗口：

```json
{
  "name": "window_create",
  "arguments": {
    "url": "https://example.com",
    "incognito": true,
    "focused": true
  }
}
```

## 🤖 MCP 工具清单（105 个）

BrowserPilot 提供 105 个 MCP 工具，让 AI Agent 通过标准化协议控制浏览器。

| 分类 | 数量 | 代表工具 |
|------|------|---------|
| 🧠 智能工具 | 6 | `browser_navigate`, `browser_click`, `browser_fill`, `browser_extract`, `browser_wait`, `browser_context` |
| 🗂️ 标签页管理 | 9 | `tabs_list`, `tab_open`, `tab_close`, `tab_activate`, `tabs_close_all` |
| 🪟 窗口控制 | 12 | `window_create`, `window_list`, `window_resize`, `window_move`, `window_focus` |
| 📄 页面操作 | 15 | `page_screenshot`, `page_get_dom`, `page_inject_js`, `page_pdf`, `page_scroll` |
| 🖱️ 元素交互 | 11 | `element_click`, `element_input`, `element_select`, `element_hover`, `element_drag` |
| ⌨️ 键盘/鼠标 | 8 | `keyboard_press`, `keyboard_type`, `keyboard_hotkey`, `mouse_click`, `mouse_move` |
| 📝 表单操作 | 4 | `form_submit`, `form_reset`, `form_fill`, `form_get_values` |
| ℹ️ 浏览器信息 | 3 | `browser_info`, `browser_version`, `browser_capabilities` |
| 🍪 Cookie/存储 | 6 | `cookies_get`, `cookies_set`, `cookies_remove`, `storage_get`, `storage_set` |
| 📜 历史管理 | 3 | `history_search`, `history_get_visits`, `history_delete` |
| 📖 书签管理 | 4 | `bookmarks_search`, `bookmarks_get`, `bookmarks_create`, `bookmarks_remove` |
| 📥 下载管理 | 5 | `downloads_list`, `downloads_pause`, `downloads_resume`, `downloads_cancel` |
| 🔐 智能表单 | 6 | `credentials_list`, `credentials_add`, `credentials_fill` |
| 🌐 网络控制 | 13 | `network_get_log`, `network_add_mock`, `network_set_conditions`, `network_export_har` |

### 使用示例

```javascript
// 智能导航（自动等待页面加载）
await browser_navigate({ url: 'https://example.com', waitFor: 'networkidle' });

// 智能点击（自动等待元素可交互）
await browser_click({ selector: 'text=登录', timeout: 10000 });

// 智能填充（自动清空、输入、验证）
await browser_fill({ 
  selector: 'input[name="username"]', 
  value: 'admin', 
  clear: true 
});

// 基于 schema 提取结构化数据
await browser_extract({
  schema: {
    type: 'list',
    selector: '.product-item',
    fields: [
      { name: 'title', selector: 'h2', attribute: 'textContent' },
      { name: 'price', selector: '.price' }
    ]
  }
});
```

## 🛠 技术栈

- **Chrome 插件**: Manifest V3 + JavaScript
- **通信**: WebSocket 长连接 + REST API
- **AI 集成**: MCP (Model Context Protocol) + TypeScript
- **安全**: 速率限制 + 安全响应头 + JWT 认证

## 📚 完整文档

后端服务、部署指南、完整 API 文档请访问：

- 📦 **Gitee 仓库**: https://gitee.com/my-claw/browser-pilot
- 📖 **使用指南**: [docs/使用指南.md](https://gitee.com/my-claw/browser-pilot/blob/main/docs/使用指南.md)
- 🔧 **工具参考**: [docs/TOOL_REFERENCE.md](https://gitee.com/my-claw/browser-pilot/blob/main/docs/TOOL_REFERENCE.md)
- 🎯 **场景实战**: [docs/TOOL_SCENARIOS.md](https://gitee.com/my-claw/browser-pilot/blob/main/docs/TOOL_SCENARIOS.md)
- 📝 **脚本指南**: [docs/SCRIPT_GUIDE.md](https://gitee.com/my-claw/browser-pilot/blob/main/docs/SCRIPT_GUIDE.md)

## 🤖 AI Agent 提示词

### 让 AI 帮你操作浏览器

```text
你可以通过 BrowserPilot MCP 服务控制我本机的真实浏览器。

【连接信息】
- MCP 服务地址（HTTP/streamable-http）: http://localhost:3001/mcp
- BrowserPilot 后端: http://localhost:18080
- 健康检查: http://localhost:3001/health

【能力概览】共 105 个工具，主要分组：
- browser_navigate / browser_click / browser_fill / browser_extract / browser_wait / browser_context  智能操作（推荐优先使用，自带自动等待）
- tabs_list / tab_open / tab_close / tab_activate  标签页管理
- page_screenshot / page_get_dom / page_inject_js / page_get_text  页面读取
- element_click / element_input / element_select  元素级交互
- keyboard_* / mouse_*  键鼠模拟
- network_get_log / network_add_mock  网络监控与 Mock
- cookies_* / storage_*  会话与存储

【操作约定】
1. 先调用 browser_info 或 tabs_list 确认扩展在线，再开始操作。
2. 打开页面用 browser_navigate(url, waitFor)，等待策略可选 load | domcontentloaded | networkidle。
3. 定位元素优先用智能工具（支持 CSS / XPath / text=）；需要精确控制时再用 element_* 工具。
4. 每个工具都返回 JSON，成功字段为 success: true；失败时先打印错误信息再决定重试或换选择器。
5. 操作完成后如需清理，调用 tabs_close_all_managed 关闭你自己创建的所有标签页。

【注意事项】
- 只能操作我本机已安装扩展并已连接的 Chrome 浏览器。
- 如需截图或读取 DOM，先确认目标 tabId 存在于 tabs_list 结果中。
- 涉及登录、支付等敏感操作前，请先向我确认。

请先回复你已识别到 BrowserPilot，并列出你打算使用的第一批工具。
```

## 📄 License

MIT

---

<div align="center">

**如果这个项目对你有帮助，欢迎给个 Star ⭐**

[GitHub](https://github.com/zzzricky/browser-pilot) | [Gitee](https://gitee.com/my-claw/browser-pilot)

</div>
