/**
 * 页面内容 → Markdown 转换器
 *
 * 该函数会被序列化后注入页面上下文执行（chrome.scripting.executeScript 的 func 参数），
 * 因此必须是**自包含**的：不能引用模块作用域的任何变量。
 *
 * @param {Object} options
 * @param {string} [options.selector] - 指定内容根选择器；不传则自动挑选主体内容
 * @param {boolean} [options.includeImages=true] - 是否输出图片
 * @param {boolean} [options.clean=true] - 是否剔除导航/页脚/侧栏等噪音区块
 * @param {boolean} [options.includeLinks=true] - 是否保留链接（false 则只留文字）
 * @param {number} [options.maxChars=2000000] - 输出字符上限
 * @returns {{title:string,url:string,description:string,markdown:string,rootTag:string,roots:number,truncated:boolean}}
 */
export function pageToMarkdown(options) {
  options = options || {};
  var includeImages = options.includeImages !== false;
  var includeLinks = options.includeLinks !== false;
  var clean = options.clean !== false;
  var maxChars = options.maxChars || 2000000;

  var SKIP_TAGS = {
    script: 1, style: 1, noscript: 1, template: 1, svg: 1, canvas: 1, iframe: 1,
    video: 1, audio: 1, object: 1, embed: 1, head: 1, meta: 1, link: 1,
    input: 1, select: 1, textarea: 1, button: 1, label: 1, form: 1
  };

  // clean 模式下额外剔除的“页面框架”区块
  var NOISE_TAGS = { nav: 1, footer: 1, aside: 1 };

  var BLOCK_TAGS = {
    address: 1, article: 1, aside: 1, blockquote: 1, details: 1, dialog: 1, dd: 1,
    div: 1, dl: 1, dt: 1, fieldset: 1, figcaption: 1, figure: 1, footer: 1, form: 1,
    h1: 1, h2: 1, h3: 1, h4: 1, h5: 1, h6: 1, header: 1, hgroup: 1, hr: 1, li: 1,
    main: 1, nav: 1, ol: 1, p: 1, pre: 1, section: 1, table: 1, ul: 1
  };

  // ---------- Shadow DOM 支持 ----------
  // 现代站点（如 MDN）把代码示例渲染在自定义元素的 shadow root 里，
  // 普通 querySelector / childNodes 都看不到，必须显式穿透。
  function childNodesOf(el) {
    if (!el) return [];
    if (el.shadowRoot) return el.shadowRoot.childNodes;
    return el.childNodes;
  }

  function elementChildrenOf(el) {
    if (!el) return [];
    if (el.shadowRoot) return el.shadowRoot.children;
    return el.children;
  }

  function deepQuery(root, sel) {
    if (!root || !root.querySelector) return null;
    var hit = root.querySelector(sel);
    if (hit) return hit;
    var all = root.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) {
        var inner = deepQuery(all[i].shadowRoot, sel);
        if (inner) return inner;
      }
    }
    return null;
  }

  function deepQueryAll(root, sel) {
    var out = [];
    if (!root || !root.querySelectorAll) return out;
    var direct = root.querySelectorAll(sel);
    for (var i = 0; i < direct.length; i++) out.push(direct[i]);
    var all = root.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      if (all[j].shadowRoot) {
        var inner = deepQueryAll(all[j].shadowRoot, sel);
        for (var k = 0; k < inner.length; k++) out.push(inner[k]);
      }
    }
    return out;
  }

  function absUrl(raw) {
    if (!raw) return '';
    try {
      return new URL(raw, location.href).href;
    } catch (e) {
      return raw;
    }
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return true;
    var tag = el.tagName.toLowerCase();
    if (SKIP_TAGS[tag]) return false;
    if (clean && NOISE_TAGS[tag]) return false;
    // 显式隐藏
    var inlineStyle = el.getAttribute && el.getAttribute('style');
    if (inlineStyle && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(inlineStyle)) return false;
    if (el.hasAttribute && (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true')) return false;
    try {
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    } catch (e) {}
    return true;
  }

  function cleanText(s) {
    return (s || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[\t\r\n]+/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  function escapeMd(s) {
    // 只转义会破坏结构的字符，保留中文等正常内容
    return s.replace(/([\\`*_{}[\]()#+\-.!|>])/g, '\\$1');
  }

  function absImage(el) {
    var src = el.getAttribute('src') || el.getAttribute('data-src') || el.getAttribute('data-original') || '';
    if (!src) {
      var srcset = el.getAttribute('srcset') || '';
      if (srcset) src = srcset.split(',')[0].trim().split(' ')[0];
    }
    return absUrl(src);
  }

  // ---------- 代码块识别 ----------
  // 有些站点（MDN 等）不用 <pre>，而是用设置 white-space:pre 的容器 +
  // Shadow DOM 里的 <code> 来展示代码，需要按计算样式识别。
  var KNOWN_LANGS = {
    js: 'javascript', javascript: 'javascript', ts: 'typescript', typescript: 'typescript',
    jsx: 'jsx', tsx: 'tsx', html: 'html', xml: 'xml', css: 'css', scss: 'scss',
    json: 'json', bash: 'bash', sh: 'bash', shell: 'bash', zsh: 'bash',
    py: 'python', python: 'python', java: 'java', go: 'go', rust: 'rust', rs: 'rust',
    sql: 'sql', yaml: 'yaml', yml: 'yaml', md: 'markdown', markdown: 'markdown',
    php: 'php', ruby: 'ruby', c: 'c', cpp: 'cpp', 'c++': 'cpp', cs: 'csharp'
  };

  function detectLang(el) {
    var own = ((el.className || '') + ' ' + (el.getAttribute && el.getAttribute('data-lang') || '')).toString();
    var m = own.match(/(?:language|lang)-([\w+#-]+)/i);
    if (m) return m[1].toLowerCase();
    // 向上查找 brush: js / data-lang 等标记（需穿透 Shadow DOM 边界）
    var node = el;
    for (var depth = 0; depth < 24 && node; depth++) {
      var cls = ((node.className || '') + ' ' +
        (node.getAttribute && (node.getAttribute('data-lang') || node.getAttribute('data-language') || '') || '')).toString();
      var b = cls.match(/brush:\s*([\w+#-]+)/i);
      if (b) return b[1].toLowerCase();
      var l = cls.match(/(?:language|lang)-([\w+#-]+)/i);
      if (l) return l[1].toLowerCase();

      var parent = node.parentElement;
      if (!parent && node.getRootNode) {
        var shadowRoot = node.getRootNode();
        parent = (shadowRoot && shadowRoot.host) ? shadowRoot.host : null;
      }
      node = parent;
    }
    return '';
  }

  // 判断容器内是否含有代码块，用于决定「整体压平为一段」还是「按块遍历」
  function containsCodeBlock(el) {
    if (!el || el.nodeType !== 1) return false;
    var codes = deepQueryAll(el, 'code');
    for (var i = 0; i < codes.length; i++) {
      var t = codes[i].textContent || '';
      if (t.indexOf('\n') >= 0 || t.trim().length > 120 || (isPreformatted(codes[i]) && t.trim().length > 40)) return true;
    }
    var pres = deepQueryAll(el, 'pre');
    if (pres.length) return true;
    return false;
  }

  function isPreformatted(el) {
    try {
      var cs = getComputedStyle(el);
      return /^pre/.test(cs.whiteSpace || '');
    } catch (e) {
      return false;
    }
  }

  // 从元素中提取代码文本，并还原 <br> / 块级行容器造成的换行。
  // 很多高亮实现把每行放在 span.line 里，textContent 会把这些行粘成一行。
  function extractCodeText(el) {
    var lines = [];
    var cur = '';

    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        cur += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== 1) return;
      var tag = node.tagName.toLowerCase();
      if (tag === 'br') {
        lines.push(cur);
        cur = '';
        return;
      }
      var cs = null;
      try { cs = getComputedStyle(node); } catch (e) { cs = null; }
      var display = cs ? cs.display : '';
      var isLineLike = display === 'block' || display === 'flex' || display === 'table-row' ||
        display === 'list-item' || display === 'grid';
      if (isLineLike && cur.trim()) {
        lines.push(cur);
        cur = '';
      }
      var kids = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
      for (var i = 0; i < kids.length; i++) walk(kids[i]);
      if (isLineLike && cur.trim()) {
        lines.push(cur);
        cur = '';
      }
    }

    var kids = el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
    for (var i = 0; i < kids.length; i++) walk(kids[i]);
    if (cur.trim()) lines.push(cur);

    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();

    var joined = lines.join('\n');
    // 没有任何结构性换行时，退回原始 textContent（可能本身含换行）
    if (joined.indexOf('\n') < 0 && lines.length <= 1) {
      return (el.textContent || '');
    }
    return joined;
  }

  function buildFence(text, lang) {
    var l = KNOWN_LANGS[(lang || '').toLowerCase()] || (lang || '').toLowerCase();
    var body = String(text).replace(/\r\n/g, '\n').replace(/\n+$/, '');
    if (!body.trim()) return '';
    // 围栏长度要超过内容里最长的反引号序列
    var longest = 2;
    var runs = body.match(/`+/g) || [];
    for (var i = 0; i < runs.length; i++) {
      if (runs[i].length + 1 > longest) longest = runs[i].length + 1;
    }
    var fence = new Array(longest + 1).join('`');
    return fence + l + '\n' + body + '\n' + fence;
  }

  // ---------- 行内序列化 ----------
  function inlineChildren(el) {
    var out = '';
    var kids = childNodesOf(el);
    for (var i = 0; i < kids.length; i++) {
      out += inlineNode(kids[i]);
    }
    // 折叠连续空格，但保留显式换行（br 产生的 "  \n"）
    return out.replace(/[ \t]{2,}/g, ' ');
  }

  // 判断元素是否含块级子元素
  function hasBlockChild(el) {
    if (!el || el.nodeType !== 1) return false;
    var kids = elementChildrenOf(el);
    for (var i = 0; i < kids.length; i++) {
      var t = kids[i].tagName ? kids[i].tagName.toLowerCase() : '';
      if (!t) continue;
      if (BLOCK_TAGS[t] || t === 'table' || t === 'pre' || t === 'ul' || t === 'ol') return true;
    }
    return false;
  }

  function inlineNode(node) {
    if (!node) return '';
    if (node.nodeType === 3) {
      // 保留首尾空格：相邻行内元素之间靠它分隔，全 trim 会导致单词粘连
      var rawText = (node.nodeValue || '').replace(/\u00a0/g, ' ');
      var hasLeading = /^\s/.test(rawText);
      var hasTrailing = /\s$/.test(rawText);
      var core = rawText.replace(/\s+/g, ' ').trim();
      if (!core) return (hasLeading || hasTrailing) ? ' ' : '';
      return (hasLeading ? ' ' : '') + core + (hasTrailing ? ' ' : '');
    }
    if (node.nodeType !== 1) return '';
    var el = node;
    var tag = el.tagName.toLowerCase();
    if (SKIP_TAGS[tag]) return '';
    if (!isVisible(el)) return '';
    if (clean && NOISE_TAGS[tag]) return '';

    if (tag === 'br') return '  \n';

    if (tag === 'slot') {
      var assigned = el.assignedNodes ? el.assignedNodes({ flatten: true }) : [];
      var slotOut = '';
      if (assigned && assigned.length) {
        for (var si = 0; si < assigned.length; si++) slotOut += inlineNode(assigned[si]);
        return slotOut;
      }
      return inlineChildren(el);
    }

    if (tag === 'code') {
      var codeText = (el.textContent || '').replace(/\n/g, ' ');
      if (!codeText) return '';
      var fence = codeText.indexOf('`') >= 0 ? '``' : '`';
      return fence + codeText + fence;
    }

    if (tag === 'img') {
      if (!includeImages) return '';
      var url = absImage(el);
      if (!url) return '';
      var alt = cleanText(el.getAttribute('alt') || '');
      return '![' + alt.replace(/[[\]]/g, ' ') + '](' + url + ')';
    }

    if (tag === 'a') {
      var inner = inlineChildren(el);
      if (!includeLinks) return inner;
      var rawHref = el.getAttribute('href') || '';
      var href = absUrl(rawHref);
      if (!href || /^javascript:/i.test(href) || href === location.href + '#') return inner;
      var label = inner.trim();
      if (!label) return '';
      // 跳过「编辑/编辑源代码」这类纯操作链接（MediaWiki 等站点常见）
      if (/action=edit|action=history|veaction=edit/i.test(rawHref) && /^(edit|编辑|編輯|edit source|编辑源代码)$/i.test(label)) {
        return '';
      }
      return '[' + label + '](' + href + ')';
    }

    var children = inlineChildren(el);

    if (tag === 'strong' || tag === 'b') return children.trim() ? '**' + children.trim() + '**' : '';
    if (tag === 'em' || tag === 'i') return children.trim() ? '*' + children.trim() + '*' : '';
    if (tag === 'del' || tag === 's' || tag === 'strike') return children.trim() ? '~~' + children.trim() + '~~' : '';
    if (tag === 'sup') return children.trim() ? '^' + children.trim() : '';
    if (tag === 'mark') return children.trim() ? '==' + children.trim() + '==' : '';

    return children;
  }

  function plainText(el) {
    var t = inlineChildren(el);
    return t.replace(/[ \t]{2,}/g, ' ').trim();
  }

  // ---------- 块级序列化 ----------
  function blocksFrom(el, indent) {
    indent = indent || '';
    var out = [];
    var kids = childNodesOf(el);
    for (var i = 0; i < kids.length; i++) {
      var s = blockNode(kids[i], indent);
      if (!s) continue;
      // 代码块前常有一个孤立语言角标（如 "js"）：
      // 把它丢掉，同时用来补全代码块的语言标识
      if (/^```\n?/.test(s) && out.length) {
        var prev = out[out.length - 1].trim();
        if (prev && prev.length <= 12 && /^[A-Za-z0-9+#]{1,12}$/.test(prev)) {
          out.pop();
          // 仅当代码块自身没有语言标识时，用角标补上
          if (/^```\n/.test(s)) {
            var langToken = KNOWN_LANGS[prev.toLowerCase()] || prev.toLowerCase();
            s = s.replace(/^```/, '```' + langToken);
          }
        }
      }
      out.push(s);
    }
    return out.join('\n\n');
  }

  function listToMd(el, indent) {
    var ordered = el.tagName.toLowerCase() === 'ol';
    var lines = [];
    var items = elementChildrenOf(el);
    var idx = 1;

    for (var i = 0; i < items.length; i++) {
      var li = items[i];
      if (!li.tagName || li.tagName.toLowerCase() !== 'li') continue;
      if (!isVisible(li)) continue;

      var marker = ordered ? (idx + '. ') : '- ';

      // 情况一：li 内没有块级子元素（常见于纯文本条目）
      // 整体作为一行，不能把行内元素拆成多段，否则会出现
      // "- 文本A\n\n  [链接](...)\n\n 文本B" 这种破碎结构
      if (!hasBlockChild(li)) {
        var flat = inlineChildren(li).replace(/[ \t]{2,}/g, ' ').trim();
        lines.push(indent + marker + flat);
        idx++;
        continue;
      }

      // 情况二：li 内含块级元素（段落、嵌套列表等）
      var leadingInline = '';
      var parts = [];
      var nested = [];

      var liKids = childNodesOf(li);
      for (var j = 0; j < liKids.length; j++) {
        var child = liKids[j];
        if (child.nodeType === 1) {
          var t = child.tagName.toLowerCase();
          if (t === 'ul' || t === 'ol') {
            nested.push(listToMd(child, indent + '  '));
            continue;
          }
          if (BLOCK_TAGS[t]) {
            var blockStr = blockNode(child, indent + '  ');
            if (blockStr) parts.push(blockStr);
            continue;
          }
          leadingInline += inlineNode(child);
        } else if (child.nodeType === 3) {
          leadingInline += inlineNode(child);
        }
      }

      var lead = leadingInline.replace(/[ \t]{2,}/g, ' ').trim();
      if (lead) parts.unshift(lead);

      var body = parts.join('\n\n').trim();
      body = body.replace(/\n/g, '\n' + indent + '  ');
      if (body) lines.push(indent + marker + body);
      if (nested.length) lines.push(nested.join('\n'));
      idx++;
    }

    return lines.join('\n');
  }

  function tableToMd(el) {
    var rows = [];
    var trs = deepQueryAll(el, 'tr');
    for (var i = 0; i < trs.length; i++) {
      var tr = trs[i];
      if (!isVisible(tr)) continue;
      var cells = [];
      var tds = elementChildrenOf(tr);
      for (var j = 0; j < tds.length; j++) {
        var td = tds[j];
        var t = td.tagName ? td.tagName.toLowerCase() : '';
        if (t !== 'td' && t !== 'th') continue;
        var text = plainText(td).replace(/\|/g, '\\|').replace(/\n/g, ' ');
        cells.push(text);
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    var colCount = rows[0].length;
    var lines = [];
    lines.push('| ' + rows[0].join(' | ') + ' |');
    var sep = [];
    for (var c = 0; c < colCount; c++) sep.push('---');
    lines.push('| ' + sep.join(' | ') + ' |');
    for (var r = 1; r < rows.length; r++) {
      var row = rows[r];
      while (row.length < colCount) row.push('');
      lines.push('| ' + row.slice(0, colCount).join(' | ') + ' |');
    }
    return lines.join('\n');
  }

  function blockNode(node, indent) {
    indent = indent || '';
    if (!node) return '';
    if (node.nodeType === 3) {
      var t = cleanText(node.nodeValue);
      return t ? t : '';
    }
    if (node.nodeType !== 1) return '';
    var el = node;
    var tag = el.tagName.toLowerCase();
    if (SKIP_TAGS[tag]) return '';
    if (!isVisible(el)) return '';

    // 标题
    if (/^h[1-6]$/.test(tag)) {
      var level = parseInt(tag.charAt(1), 10);
      var text = plainText(el);
      // 标题里常见整段被 <a> 包裹（如 MDN 的锚点），标题中只保留文字
      text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
      if (!text) return '';
      return '#'.repeat(level) + ' ' + text;
    }

    if (tag === 'p') {
      var p = inlineChildren(el).replace(/[ \t]{2,}/g, ' ').trim();
      return p;
    }

    if (tag === 'hr') return '---';

    if (tag === 'pre') {
      var codeEl = deepQuery(el, 'code') || el;
      var lang = '';
      var cls = (codeEl.className || '') + ' ' + (el.className || '');
      var m = cls.match(/(?:language|lang)-([\w+#-]+)/);
      if (m) lang = m[1];
      var body = extractCodeText(codeEl).replace(/\n+$/, '');
      if (!body.trim()) return '';
      return '```' + lang + '\n' + body + '\n```';
    }

    if (tag === 'blockquote') {
      var inner = blocksFrom(el, '');
      if (!inner.trim()) return '';
      return inner.split('\n').map(function (line) {
        return line ? '> ' + line : '>';
      }).join('\n');
    }

    if (tag === 'ul' || tag === 'ol') {
      return listToMd(el, indent);
    }

    if (tag === 'table') {
      return tableToMd(el);
    }

    if (tag === 'figure') {
      var parts = [];
      var img = deepQuery(el, 'img');
      if (img && includeImages) {
        var iu = absImage(img);
        var ia = cleanText(img.getAttribute('alt') || '');
        if (iu) parts.push('![' + ia + '](' + iu + ')');
      }
      var cap = deepQuery(el, 'figcaption');
      if (cap) {
        var ct = plainText(cap);
        if (ct) parts.push('*' + ct + '*');
      }
      if (!parts.length) return blocksFrom(el, indent);
      return parts.join('\n\n');
    }

    if (tag === 'dl') {
      var dlLines = [];
      var dls = elementChildrenOf(el);
      for (var d = 0; d < dls.length; d++) {
        var dt = dls[d];
        var dtTag = dt.tagName ? dt.tagName.toLowerCase() : '';
        if (dtTag === 'dt') dlLines.push('**' + plainText(dt) + '**');
        else if (dtTag === 'dd') dlLines.push('  ' + plainText(dt));
      }
      return dlLines.join('\n\n');
    }

    if (tag === 'details') {
      var sum = deepQuery(el, 'summary');
      var st = sum ? plainText(sum) : '';
      var rest = '';
      var copy = el.cloneNode(true);
      var cs = copy.querySelector('summary');
      if (cs) cs.remove();
      rest = blocksFrom(copy, indent);
      return (st ? '**' + st + '**\n\n' : '') + rest;
    }

    // 表格单元格等不应在此出现，兜底
    if (tag === 'td' || tag === 'th' || tag === 'tr') {
      return plainText(el);
    }

    // 代码块：<code> 且内容含换行，或容器本身是 pre 排版
    if (tag === 'code') {
      var rawCode = extractCodeText(el);
      var codeLen = rawCode.trim().length;
      // 行内代码通常很短；超过 120 字符或多行的，基本可以判定为代码块
      if (rawCode.indexOf('\n') >= 0 || codeLen > 120 || (isPreformatted(el) && codeLen > 40)) {
        return buildFence(rawCode, detectLang(el));
      }
      return inlineNode(el).replace(/[ \t]{2,}/g, ' ').trim();
    }

    if (!BLOCK_TAGS[tag] && isPreformatted(el)) {
      var preText = el.textContent || '';
      if (preText.indexOf('\n') >= 0 && preText.trim().length > 20) {
        return buildFence(preText, detectLang(el));
      }
    }

    // 未知标签（含自定义元素如 <mdn-code-example>）：
    // 若内部含块级结构或代码块，必须按块递归，否则会把代码压平成一整行
    if (!BLOCK_TAGS[tag]) {
      if (hasBlockChild(el) || containsCodeBlock(el)) {
        var innerBlocks = blocksFrom(el, indent);
        if (innerBlocks.trim()) return innerBlocks;
      }
      return inlineNode(el).replace(/[ \t]{2,}/g, ' ').trim();
    }

    // 其它块级容器：若子节点全是行内元素且不含代码块，整体作为一段，
    // 避免把句子拆碎；含代码块的必须按块遍历，否则代码会被压平
    if (!hasBlockChild(el) && !containsCodeBlock(el)) {
      var inlineAll = inlineChildren(el).replace(/[ \t]{2,}/g, ' ').trim();
      return inlineAll;
    }

    var children = blocksFrom(el, indent);
    if (children.trim()) return children;

    // 没有块级子节点时，用行内文本兜底
    var fallback = inlineChildren(el).replace(/[ \t]{2,}/g, ' ').trim();
    return fallback;
  }

  // ---------- 选择内容根 ----------
  function pickRoot() {
    if (options.selector) {
      var manual = document.querySelector(options.selector);
      if (manual) return { el: manual, reason: 'selector' };
    }

    function linkTextLen(el) {
      var total = 0;
      var as = el.querySelectorAll('a');
      for (var i = 0; i < as.length; i++) {
        total += (as[i].innerText || '').length;
      }
      return total;
    }

    function depthOf(el) {
      var d = 0, n = el;
      while ((n = n.parentElement)) d++;
      return d;
    }

    // 打分：正文文字越多越好，链接文字越多越差，层级越深越可能是正文
    function scoreOf(el, bonus) {
      if (!el || el.nodeType !== 1) return -1;
      if (!isVisible(el)) return -1;
      var text = (el.innerText || '').trim();
      if (text.length < 200) return -1;
      var linkLen = linkTextLen(el);
      var ratio = linkLen / Math.max(1, text.length);
      // 链接文字占比过高的基本是导航/目录，直接排除
      if (ratio > 0.5) return -1;
      return text.length - linkLen * 2 + depthOf(el) * 10 + (bonus || 0);
    }

    var best = null;
    var bestScore = -1;
    var bestSel = '';

    // 候选池：用于「保留足够正文的前提下取最深层容器」
    var candidates = [];

    function consider(el, sel, bonus) {
      var s = scoreOf(el, bonus);
      if (s < 0) return;
      var textLen = (el.innerText || '').trim().length;
      candidates.push({ el: el, sel: sel, score: s, textLen: textLen, depth: depthOf(el) });
      if (s > bestScore) {
        bestScore = s;
        best = el;
        bestSel = sel;
      }
    }

    // 1) 语义明确的正文容器
    var semantic = [
      'article', 'main', '[role="main"]', '#mw-content-text',
      '.markdown-body', '.post-content', '.article-content', '.entry-content',
      '.content', '#content', '.main', '#main'
    ];
    for (var s1 = 0; s1 < semantic.length; s1++) {
      var els;
      try { els = document.querySelectorAll(semantic[s1]); } catch (e) { continue; }
      for (var k1 = 0; k1 < els.length; k1++) consider(els[k1], semantic[s1], 60);
    }

    // 2) 通用：类名/ID 里带正文关键词的容器
    if (!best) {
      var hint = /(markdown|article|articlebody|content|doc|post|entry|detail|rich-?text|prose|readme|wiki)/i;
      var pool = document.querySelectorAll('div,section,article,main,td');
      for (var p = 0; p < pool.length; p++) {
        var el2 = pool[p];
        var mark = ((el2.id || '') + ' ' + ((el2.className || '').toString())).trim();
        if (!mark || !hint.test(mark)) continue;
        consider(el2, 'hint:' + mark.slice(0, 40), 30);
      }
    }

    // 3) 兜底：全量扫描块级容器
    if (!best) {
      var all = document.querySelectorAll('div,section,article,main');
      for (var a = 0; a < all.length; a++) {
        consider(all[a], 'scan', 0);
      }
    }

    if (best) {
      // 二次筛选：正文范围不要被更大的外层容器稀释。
      // 在所有「保留了至少 85% 正文文字」的候选里，取层级最深的一个，
      // 这样能自动剥掉面包屑、页脚、教程入口等外围内容。
      var maxText = 0;
      for (var ci = 0; ci < candidates.length; ci++) {
        if (candidates[ci].textLen > maxText) maxText = candidates[ci].textLen;
      }
      if (maxText > 0) {
        var threshold = maxText * 0.85;
        var pick = null;
        for (var cj = 0; cj < candidates.length; cj++) {
          var c = candidates[cj];
          if (c.textLen < threshold) continue;
          if (!pick || c.depth > pick.depth || (c.depth === pick.depth && c.textLen > pick.textLen)) {
            pick = c;
          }
        }
        if (pick) return { el: pick.el, reason: 'auto:' + pick.sel };
      }
      return { el: best, reason: 'auto:' + bestSel };
    }

    return { el: document.body, reason: 'body-fallback' };
  }

  var picked = pickRoot();
  var root = picked.el;

  var markdown = blocksFrom(root, '');

  // 归一化：压缩多余空行、去除行尾空白
  markdown = markdown
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  var truncated = false;
  if (markdown.length > maxChars) {
    markdown = markdown.slice(0, maxChars);
    truncated = true;
  }

  var descEl = document.querySelector('meta[name="description"], meta[property="og:description"]');
  var descText = descEl ? (descEl.getAttribute('content') || '').trim() : '';
  var titleEl = document.querySelector('meta[property="og:title"]');

  return {
    title: (titleEl && titleEl.getAttribute('content')) || document.title || '',
    url: location.href,
    description: descText,
    markdown: markdown,
    rootTag: root.tagName ? root.tagName.toLowerCase() : '',
    rootReason: picked.reason,
    truncated: truncated,
    charCount: markdown.length
  };
}
