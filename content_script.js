(() => {
  // Avoid multiple injections
  if (window.__site_file_scanner_injected) return;
  window.__site_file_scanner_injected = true;

  const styles = `
  #sfs-float-btn{position:fixed;right:16px;bottom:16px;z-index:2147483647;width:48px;height:48px;border-radius:24px;background:#0078D7;color:#fff;display:flex;align-items:center;justify-content:center;box-shadow:0 6px 18px rgba(0,0,0,.2);cursor:pointer}
  #sfs-panel{position:fixed;right:16px;bottom:80px;z-index:2147483647;width:420px;max-height:70vh;background:#fff;color:#222;border:1px solid #ddd;border-radius:8px;box-shadow:0 8px 30px rgba(0,0,0,.2);overflow:auto;padding:12px;font-family:Arial;font-size:13px}
  #sfs-panel h4{margin:0 0 8px 0;font-size:14px}
  #sfs-panel .row{display:flex;gap:8px;margin-bottom:8px}
  #sfs-list{max-height:48vh;overflow:auto;border-top:1px solid #eee;padding-top:8px}
  #sfs-list .item{display:flex;align-items:center;gap:8px;padding:6px 4px;border-bottom:1px dashed #f0f0f0}
  #sfs-list .item a{color:#0066cc;word-break:break-all}
  `;

  const styleEl = document.createElement('style');
  styleEl.textContent = styles;
  document.head.appendChild(styleEl);

  const btn = document.createElement('div');
  btn.id = 'sfs-float-btn';
  btn.title = 'Site File Scanner';
  btn.innerText = 'S';
  document.body.appendChild(btn);

  const panel = document.createElement('div');
  panel.id = 'sfs-panel';
  panel.style.display = 'none';
  panel.innerHTML = `
    <h4>文件扫描器</h4>
    <div class="row">
      <input id="sfs-keyword" value="remote" placeholder="关键词过滤（默认 remote）" style="flex:1;padding:6px;border:1px solid #ccc;border-radius:4px" />
    </div>
    <div class="row">
      <label><input type="checkbox" id="sfs-cat-novel" checked /> 小说(txt,epub,mobi,azw3,pdf)</label>
      <label><input type="checkbox" id="sfs-cat-archive" checked /> 压缩包(zip,rar,7z,tar,gz)</label>
      <label><input type="checkbox" id="sfs-cat-image" /> 图片(jpg,png,gif,webp)</label>
    </div>
    <div class="row">
      <input id="sfs-ext" placeholder="额外后缀，逗号分隔，如: txt,epub" style="flex:1;padding:6px;border:1px solid #ccc;border-radius:4px" />
      <button id="sfs-scan">扫描</button>
    </div>
    <div class="row">
      <button id="sfs-open-mobile">移动端模拟扫描（自动：回传并关闭）</button>
      <button id="sfs-open-panel">在独立窗口打开面板（保持常显）</button>
      <button id="sfs-download-selected">下载选中</button>
      <button id="sfs-clear">清空</button>
    </div>
    <div class="row">
      <input id="sfs-rename" placeholder="统一重命名为（为空则使用页面名）" style="flex:1;padding:6px;border:1px solid #ccc;border-radius:4px" />
    </div>
    <div id="sfs-list"></div>
  `;
  document.body.appendChild(panel);
  document.getElementById('sfs-open-panel').style.display = 'none';

  document.getElementById('sfs-clear').addEventListener('click', () => {
    document.getElementById('sfs-list').innerHTML = '';
    try { chrome.storage.local.remove(getPageKey()); } catch(e){}
  });

  function getPageKey(){ return 'sfs_saved_items_' + encodeURIComponent(location.href); }

  function normalizeUrl(href) {
    try { return new URL(href, location.href).href; } catch (e) { return null; }
  }

  function basenameFromUrl(u){ try { return decodeURIComponent(new URL(u).pathname.split('/').pop()||u); } catch(e){ return u } }

  function scanPage(exts, keyword) {
    // collect URLs from elements and from raw HTML (to emulate DevTools search)
    const extsSet = new Set((exts||[]).map(e=>e.toLowerCase()));
    const kw = String(keyword || '').trim().toLowerCase() || 'remote';
    const collected = new Set();

    const normalizeCandidate = (raw)=>{
      try {
        if (!raw) return null;
        let s = String(raw).trim();
        if (!s) return null;
        // decode common escaped forms from inline scripts / JSON
        s = s.replace(/\\u002f/ig, '/');
        s = s.replace(/\\\//g, '/');
        // treat //remote/... as path, not protocol-relative host
        if (s.startsWith('//remote/')) s = '/' + s.slice(2);
        return s;
      } catch(e) { return null; }
    };

    const addUrl = (u)=>{
      try {
        const cand = normalizeCandidate(u);
        if (!cand) return;
        const n = new URL(cand, location.href).href;
        collected.add(n);
      } catch(e){}
    };

    // from common attributes
    const nodes = Array.from(document.querySelectorAll('a[href], area[href], img[src], source[src], iframe[src], link[href], script[src], [data-href], [data-src]'));
    nodes.forEach(el=>{
      const attr = el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data-href') || el.getAttribute('data-src');
      if (attr) addUrl(attr);
      const srcset = el.getAttribute('srcset'); if (srcset) srcset.split(',').map(s=>s.trim().split(/\s+/)[0]).forEach(addUrl);
      // inline style background-image
      try { const bg = el.style && el.style.backgroundImage; if (bg && bg.includes('url(')) { const m = bg.match(/url\(([^)]+)\)/); if(m) addUrl(m[1].replace(/['\"]/g,'')); } } catch(e){}
    });

    // regex search in HTML for absolute URLs
    try {
      const html = (document.documentElement ? document.documentElement.innerHTML : '')
        + '\n' + Array.from(document.scripts || []).map(s => s.textContent || '').join('\n');
      const urlRE = /https?:\/\/[^"'\s<>]+\.[a-zA-Z0-9]{1,5}(?:[?#][^"'<>\s]*)?/g;
      let m;
      while((m = urlRE.exec(html))) addUrl(m[0]);
      // relative paths like /remote/.../file.ext
      const relRE = /\/[\w\-\.\/%]+\.[a-zA-Z0-9]{1,5}(?:[?#][^"'<>\s]*)?/g;
      while((m = relRE.exec(html))) addUrl(m[0]);

      // remote 专用：兼容双斜杠路径和转义形式
      const remoteAbs = /https?:\/\/laowang\.vip\/+remote\/[\w\-\.\/%]+(?:[?#][^"'<>\s]*)?/ig;
      while((m = remoteAbs.exec(html))) addUrl(m[0]);

      // e.g. https:\/\/laowang.vip\/\/remote\/data\/attachment\/....txt
      const remoteEscAbs = /https?:\\\/\\\/laowang\.vip(?:\\\/)+remote(?:\\\/)[\w\-\.\/%]+(?:[?#][^"'<>\s]*)?/ig;
      while((m = remoteEscAbs.exec(html))) addUrl(m[0]);

      // e.g. \/\/remote\/data\/attachment\/....txt  or \/remote\/data\/...
      const remoteEscRel = /\\\/(?:\\\/)?remote(?:\\\/)[\w\-\.\/%]+(?:[?#][^"'<>\s]*)?/ig;
      while((m = remoteEscRel.exec(html))) addUrl(m[0]);
    } catch(e){}

    const items = Array.from(collected).map(u=>{
      const name = u.split('/').pop() || u;
      const ext = (name && name.indexOf('.')!==-1) ? name.split('.').pop().toLowerCase() : '';
      return {url:u, name, ext};
    });

    // blacklist patterns
    const blacklist = [/\/static\//i, /\/(images|img|uploads)\//i, /\.(css|js)(\?|#|$)/i, /^mailto:/i, /^javascript:/i, /^data:/i];

    const filtered = items.filter(it=>{
      // 关键词过滤：只要包含 keyword（默认 remote）
      try {
        if (kw && !String(it.url || '').toLowerCase().includes(kw)) return false;
      } catch(e) {}
      for (const re of blacklist) if (re.test(it.url)) return false;
      if (extsSet.size===0) return true;
      return extsSet.has(it.ext);
    });

    // categorize
    const novelSet = new Set(['txt','epub','mobi','azw3','pdf','doc','docx']);
    const archiveSet = new Set(['zip','rar','7z','tar','gz']);
    const imageSet = new Set(['jpg','jpeg','png','gif','webp','bmp']);

    const map = new Map();
    for (const it of filtered) {
      let category = 'other';
      if (novelSet.has(it.ext)) category = 'novel';
      else if (archiveSet.has(it.ext)) category = 'archive';
      else if (imageSet.has(it.ext)) category = 'image';
      map.set(it.url, {url: it.url, name: it.name, ext: it.ext, category});
    }
    return Array.from(map.values());
  }

  function renderList(urls) {
    const container = document.getElementById('sfs-list');
    container.innerHTML = '';
    if (!urls.length) { container.innerHTML = '<div>未找到匹配链接</div>'; return; }
    urls.forEach(item => {
      const u = item.url;
      const name = item.name || u;
      const row = document.createElement('div');
      row.className = 'item';
      row.innerHTML = `<input type="checkbox" class="sfs-chk" data-url="${u}" data-name="${name}" /> <a href="${u}" target="_blank">${name}</a> <button class="sfs-dl" data-url="${u}" data-name="${name}">下载</button>`;
      container.appendChild(row);
    });

    container.querySelectorAll('.sfs-dl').forEach(b => {
      b.addEventListener('click', e => {
        const url = e.target.getAttribute('data-url');
        const filename = e.target.getAttribute('data-name');
        const override = document.getElementById('sfs-rename').value.trim();
        const finalName = makeFinalName(filename, url, override);
        try {
          chrome.runtime.sendMessage({action:'download',url,filename:finalName}, () => {});
        } catch(e) {}
      });
    });
  }

  document.getElementById('sfs-scan').addEventListener('click', () => {
    const exts = buildExtsFromUI();
    const keyword = getKeywordFromUI();
    const results = scanPage(exts, keyword);
    saveAndRender(results);
  });

  document.getElementById('sfs-download-selected').addEventListener('click', () => {
    const checks = Array.from(document.querySelectorAll('.sfs-chk:checked')).map(c=>({url:c.getAttribute('data-url'), name:c.getAttribute('data-name')}));
    if (!checks.length) return alert('未选中任何文件');
    const override = document.getElementById('sfs-rename').value.trim();
    for (const it of checks) {
      const finalName = makeFinalName(it.name, it.url, override);
      try {
        chrome.runtime.sendMessage({action:'download',url:it.url, filename: finalName}, () => {});
      } catch(e) {}
    }
  });

  function makeFinalName(pageName, url, override){
    if (!override) return pageName;
    // if override contains a dot assume user provided extension
    if (override.indexOf('.') !== -1) return override;
    // else try to get extension from url and append
    try {
      const p = new URL(url).pathname.split('/').pop() || '';
      const ext = (p && p.indexOf('.')!==-1) ? p.split('.').pop() : '';
      return ext ? `${override}.${ext}` : override;
    } catch(e){ return override }
  }

  // 在后台的新标签中使用调试接口模拟手机并扫描（自动：扫描完成后回传并关闭标签）
  document.getElementById('sfs-open-mobile').addEventListener('click', async () => {
    const exts = buildExtsFromUI();
    const keyword = getKeywordFromUI();
    const url = location.href;
    btn.innerText = '...';
    alert('已开始移动端模拟扫描：即将打开新标签，扫描后回传并自动关闭。');
    try {
      chrome.runtime.sendMessage({action:'openMobileScan', url, exts, keyword}, (resp) => {
        try {
          btn.innerText = 'S';
          if (chrome.runtime.lastError) return;
          // 不在这里弹窗（避免等到扫描结束才弹）
        } catch(e) {}
      });
    } catch(e) {
      btn.innerText = 'S';
      alert('无法打开移动模拟页');
    }
  });

  // 移除“在移动模拟页开始扫描”按钮逻辑（使用 openMobileScan 即触发当前页扫描）

  document.getElementById('sfs-open-panel').addEventListener('click', ()=>{
    try {
      chrome.runtime.sendMessage({action:'openPanelWindow'}, (resp)=>{
        if (chrome.runtime.lastError) return;
        if (resp && resp.error) alert('无法打开独立面板: ' + resp.error);
      });
    } catch(e) {}
  });

  // Listen for messages (e.g., results from background)
  chrome.runtime.onMessage.addListener((msg,sender,sendResp)=>{
    if (msg && msg.action === 'sfsDebugLog') {
      try {
        console.log('[SFS]', msg.payload || msg);
      } catch(e) {}
    }
    if (msg.action === 'mobileScanResult' && msg.urls) {
      try {
        const originUrl = msg.originUrl || location.href;
        try { console.log('[SFS] mobileScanResult', { originUrl, count: Array.isArray(msg.urls) ? msg.urls.length : 0 }); } catch(e) {}
        saveAndRenderWithUrl(msg.urls, originUrl);
      } catch(e) {
        saveAndRender(msg.urls);
      }
    }
    if (msg.action === 'scan') {
      const exts = msg.exts || [];
      const keyword = (typeof msg.keyword === 'string' && msg.keyword.trim()) ? msg.keyword.trim() : getKeywordFromUI();
      const results = scanPage(exts, keyword);
      // also render/save in-page so panel updates when scan is triggered from popup
      try { saveAndRender(results); } catch(e){}
      sendResp({urls: results});
      return true;
    }
    if (msg.action === 'getRename') {
      try {
        const input = document.getElementById('sfs-rename');
        const val = input ? input.value.trim() : '';
        sendResp({rename: val});
      } catch(e){ sendResp({rename: ''}); }
      return true;
    }
  });

  // persistence: save results and restore on load
  function saveAndRender(items){
    try { const key = getPageKey(); const obj = {}; obj[key] = items; chrome.storage.local.set(obj, ()=>{}); } catch(e){}
    renderList(items);
    // 重命名默认值：优先从“attachpay 附件链接文字”提取书名，其次 .attach_tit .f_ok/.f_ok，最后才回退到第一条结果
    try {
      const input = document.getElementById('sfs-rename');
      if (input && (!input.value || input.value.trim()==='')){
        let nameFromDom = null;
        try { nameFromDom = extractDefaultRenameFromPage(); } catch(e) { nameFromDom = null; }

        if (!nameFromDom) {
          try {
            const el = document.querySelector('.attach_tit .f_ok') || document.querySelector('.f_ok');
            if (el && el.textContent) nameFromDom = el.textContent.trim();
          } catch(e){}
        }

        if (nameFromDom) {
          input.value = nameFromDom;
        } else {
          const first = items && items[0] ? items[0].name : '';
          if (first) input.value = first;
        }
      }
    } catch(e){}
  }

  function extractDefaultRenameFromPage(){
    // 例：<a href="...action=attachpay...">【极品家丁仙奴殇】 1-4章.txt</a>
    try {
      const a = document.querySelector('a[href*="action=attachpay"], a[onclick*="attachpay"], a[href*="mod=misc"][href*="attachpay"]');
      const raw = a && a.textContent ? a.textContent.trim() : '';
      if (raw) {
        // 优先提取第一个【...】作为书名
        const m = raw.match(/【[^】]{1,60}】/);
        if (m && m[0]) return m[0].trim();

        // 其次：去掉扩展名与章节后缀
        let s = raw;
        s = s.replace(/\s*\d+\s*[-~—–]\s*\d+\s*章\s*/g, ' ');
        s = s.replace(/\s*\d+\s*章\s*/g, ' ');
        s = s.replace(/\.[a-z0-9]{1,8}\s*$/i, '');
        s = s.trim();
        if (s) return s;
      }
    } catch(e) {}
    return null;
  }

  function saveAndRenderWithUrl(items, originUrl){
    try {
      const key = 'sfs_saved_items_' + encodeURIComponent(originUrl);
      const obj = {};
      obj[key] = items;
      chrome.storage.local.set(obj, ()=>{});
    } catch(e){}
    // 只有当当前页就是 originUrl 时，才更新本页 UI
    try {
      if (originUrl === location.href) {
        saveAndRender(items);
      }
    } catch(e) {
      saveAndRender(items);
    }
  }

  function buildExtsFromUI(){
    const extra = document.getElementById('sfs-ext').value.trim();
    const exts = [];
    const novel = ['txt','epub','mobi','azw3','pdf','doc','docx'];
    const archive = ['zip','rar','7z','tar','gz','7zip'];
    const images = ['jpg','jpeg','png','gif','webp','bmp'];
    if (document.getElementById('sfs-cat-novel').checked) exts.push(...novel);
    if (document.getElementById('sfs-cat-archive').checked) exts.push(...archive);
    if (document.getElementById('sfs-cat-image').checked) exts.push(...images);
    if (extra) exts.push(...extra.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
    // dedupe
    return Array.from(new Set(exts));
  }

  function getKeywordFromUI(){
    try {
      const input = document.getElementById('sfs-keyword');
      const raw = input ? String(input.value || '').trim() : '';
      return raw || 'remote';
    } catch(e) { return 'remote'; }
  }

  // on load restore saved items; do NOT auto-open the panel — keep it closed by default
  try {
    const key = getPageKey();
    chrome.storage.local.get([key], (res)=>{
      if (res && res[key]) renderList(res[key]);
      panel.style.display = 'none';
    });
  } catch(e){ panel.style.display = 'none'; }

  // fallback: 即使 runtime 消息回传失败，也能通过 storage 变更更新本页 UI（并在 F12 可见）
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      try {
        if (area !== 'local') return;
        const key = getPageKey();
        if (!changes || !changes[key]) return;
        const items = changes[key].newValue || [];
        try { console.log('[SFS] storage.onChanged', { key, count: Array.isArray(items) ? items.length : 0 }); } catch(e) {}
        renderList(items);
      } catch(e) {}
    });
  } catch(e) {}

  // keep panel open state persistent
  btn.addEventListener('click', () => {
    const willOpen = panel.style.display === 'none';
    const open = willOpen ? 'block' : 'none';
    panel.style.display = open;
    try { chrome.storage.local.set({sfs_panel_open: open === 'block'}, ()=>{}); } catch(e) {}
    if (willOpen) {
      // 自动在当前页面扫描并填充结果（打开面板时立即触发）
      try {
        const exts = buildExtsFromUI();
        const keyword = getKeywordFromUI();
        const results = scanPage(exts, keyword);
        saveAndRender(results);
      } catch(e){}
    }
  });

})();
