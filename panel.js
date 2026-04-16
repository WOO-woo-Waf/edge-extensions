// 独立面板脚本：在单独窗口中显示持久扫描结果并触发操作

async function queryActiveTab(){
  // Try to find a tab on the target host first, then fall back to any http(s) tab
  return new Promise((resolve)=>{
    chrome.tabs.query({url: '*://laowang.vip/*'}, (tabs)=>{
      if (tabs && tabs.length) return resolve(tabs[0]);
      // fallback: any non-extension http(s) tab
      chrome.tabs.query({url: ['http://*/*','https://*/*']}, (all)=>{
        if (all && all.length) return resolve(all[0]);
        resolve(null);
      });
    });
  });
}

function parseExts(){
  const extra = document.getElementById('exts').value.trim();
  const exts = [];
  const novel = ['txt','epub','mobi','azw3','pdf','doc','docx'];
  const archive = ['zip','rar','7z','tar','gz'];
  const images = ['jpg','jpeg','png','gif','webp','bmp'];
  if (document.getElementById('cat-novel') && document.getElementById('cat-novel').checked) exts.push(...novel);
  if (document.getElementById('cat-archive') && document.getElementById('cat-archive').checked) exts.push(...archive);
  if (document.getElementById('cat-image') && document.getElementById('cat-image').checked) exts.push(...images);
  if (extra) exts.push(...extra.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
  return Array.from(new Set(exts));
}

function getFileName(u){ try { return decodeURIComponent(new URL(u).pathname.split('/').pop()||u); } catch(e){ return u } }

function showMessage(msg){ console.log(msg); }

function renderList(urls){
  const box = document.getElementById('list');
  if (!urls || urls.length===0) { box.innerHTML = '<div class="empty">未找到匹配链接</div>'; return; }
  box.innerHTML = '';
  urls.forEach(item=>{
    const u = (typeof item === 'string') ? item : item.url;
    const name = (typeof item === 'string') ? getFileName(item) : (item.name || getFileName(u));
    const div = document.createElement('div'); div.className='item';
    div.innerHTML = `<input class="chk" type="checkbox" data-url="${u}" data-name="${name}"/> <div style="flex:1"><a href="${u}" target="_blank">${name}</a><div><small>${getFileName(u)}</small></div></div> <button class="dl">下载</button>`;
    box.appendChild(div);
  });
  box.querySelectorAll('.dl').forEach(b=>b.addEventListener('click', e=>{
    (async ()=>{
      const chk = e.target.parentElement.querySelector('.chk');
      const url = chk.dataset.url; const baseName = chk.dataset.name;
      let override = '';
      try {
        const tab = await queryActiveTab();
        if (tab && tab.id) {
          override = await new Promise((resolve)=>{
            chrome.tabs.sendMessage(tab.id, {action:'getRename'}, (resp)=>{
              if (chrome.runtime.lastError) return resolve('');
              resolve((resp && resp.rename) ? String(resp.rename) : '');
            });
          });
        }
      } catch(e) { override = ''; }

      function getExtFromUrl(u){ try { const p = new URL(u).pathname.split('/').pop()||''; return (p && p.indexOf('.')!==-1) ? p.split('.').pop() : ''; } catch(e){ return '' } }

      let filename = baseName;
      if (override && override.trim()!==''){
        const ov = override.trim();
        if (ov.indexOf('.') !== -1) filename = ov;
        else {
          const ext = getExtFromUrl(url) || (baseName && baseName.indexOf('.')!==-1 ? baseName.split('.').pop() : '');
          filename = ext ? `${ov}.${ext}` : ov;
        }
      }
      chrome.runtime.sendMessage({action:'download', url, filename});
    })();
  }));
}

function getPageKeyForTabUrl(url){ return 'sfs_saved_items_' + encodeURIComponent(url); }

// load saved items from storage for the active tab
(async ()=>{
  const tab = await queryActiveTab();
  if (!tab) return;
  const key = getPageKeyForTabUrl(tab.url);
  chrome.storage.local.get([key], (res)=>{
    if (res && res[key]) renderList(res[key]);
  });
})();

// listen for incoming mobile scan results
chrome.runtime.onMessage.addListener((msg,sender,resp)=>{
  if (msg.action === 'mobileScanResult' && msg.urls) {
    // 仅当结果属于当前活动 tab 时才直接渲染，避免多页面串数据
    (async ()=>{
      try {
        const tab = await queryActiveTab();
        if (msg.originUrl && tab && tab.url && msg.originUrl === tab.url) {
          renderList(msg.urls);
        }
      } catch(e) {}
    })();
  }
});

// persist results when receiving mobile scan (store under active tab key)
chrome.runtime.onMessage.addListener((msg)=>{
  if (msg.action === 'mobileScanResult' && msg.urls) {
    (async ()=>{
      const key = msg.originUrl ? getPageKeyForTabUrl(msg.originUrl) : (await (async ()=>{
        const tab = await queryActiveTab();
        return tab ? getPageKeyForTabUrl(tab.url) : ('sfs_saved_items_' + Date.now());
      })());
      const obj = {}; obj[key] = msg.urls;
      chrome.storage.local.set(obj);
    })();
  }
});

// scan current active tab
document.getElementById('scan').addEventListener('click', async ()=>{
  const exts = parseExts();
  const tab = await queryActiveTab();
  if (!tab) return showMessage('未找到活动标签页');
  chrome.tabs.sendMessage(tab.id, {action:'scan', exts}, (resp)=>{
    if (chrome.runtime.lastError) { showMessage('无法与页面通信，请先在目标站点打开页面并重试'); return; }
    const list = resp && resp.urls ? resp.urls : (resp && resp.length ? resp : []);
    renderList(list);
    (async ()=>{ const tab = await queryActiveTab(); const key = tab ? getPageKeyForTabUrl(tab.url) : ('sfs_saved_items_' + Date.now()); const obj = {}; obj[key] = list; chrome.storage.local.set(obj); })();
  });
});

// simulate mobile: open mobile simulated tab via background
document.getElementById('scan-mobile').addEventListener('click', async ()=>{
  const exts = parseExts();
  const tab = await queryActiveTab();
  const url = tab ? tab.url : location.href;
  const keyword = 'remote';
  showMessage('已开始移动端模拟扫描：将打开新标签并自动关闭。');
  chrome.runtime.sendMessage({action:'openMobileScan', url, exts, keyword}, (resp)=>{
    if (chrome.runtime.lastError) return showMessage('无法打开移动模拟页: ' + chrome.runtime.lastError.message);
    if (resp && resp.started) showMessage('移动端扫描已开始：完成后会回传结果并自动关闭模拟页。');
    else showMessage('无法打开移动模拟页');
  });
});

// download selected
document.getElementById('download-selected').addEventListener('click', ()=>{
  (async ()=>{
    const checks = Array.from(document.querySelectorAll('.chk:checked')).map(c=>({url:c.dataset.url, name:c.dataset.name}));
    if (!checks.length) return showMessage('未选中任何项');

    // 从当前页面读取重命名默认值（由 content_script 自动填充）
    let override = '';
    try {
      const tab = await queryActiveTab();
      if (tab && tab.id) {
        override = await new Promise((resolve)=>{
          chrome.tabs.sendMessage(tab.id, {action:'getRename'}, (resp)=>{
            if (chrome.runtime.lastError) return resolve('');
            resolve((resp && resp.rename) ? String(resp.rename) : '');
          });
        });
      }
    } catch(e) { override = ''; }

    function getExtFromUrl(u){ try { const p = new URL(u).pathname.split('/').pop()||''; return (p && p.indexOf('.')!==-1) ? p.split('.').pop() : ''; } catch(e){ return '' } }

    for (const it of checks) {
      let filename = it.name;
      if (override && override.trim()!==''){
        const ov = override.trim();
        if (ov.indexOf('.') !== -1) filename = ov;
        else {
          const ext = getExtFromUrl(it.url) || (it.name && it.name.indexOf('.')!==-1 ? it.name.split('.').pop() : '');
          filename = ext ? `${ov}.${ext}` : ov;
        }
      }
      chrome.runtime.sendMessage({action:'download', url:it.url, filename});
    }
    showMessage('开始下载 ' + checks.length + ' 个文件');
  })();
});

// respond to storage changes to keep UI in sync
chrome.storage.onChanged.addListener((changes, area)=>{
  if (area !== 'local') return;
  (async ()=>{
    const tab = await queryActiveTab(); if (!tab) return;
    const key = getPageKeyForTabUrl(tab.url);
    if (changes[key]) renderList(changes[key].newValue || []);
  })();
});
