// Popup script: request scan from active tab, render results, trigger downloads
document.getElementById('scan').addEventListener('click', async ()=>{
  const exts = parseExts();
  const tabs = await chrome.tabs.query({active:true,currentWindow:true});
  const tab = tabs && tabs[0];
  if (!tab || !tab.url || !tab.url.includes('laowang.vip')) {
    showMessage('请在目标站点页面（laowang.vip）打开本扩展再扫描');
    return;
  }
  chrome.tabs.sendMessage(tab.id, {action:'scan', exts}, (resp)=>{
    if (chrome.runtime.lastError) {
      // fallback: inject a scanning snippet into the page to run the same scan logic
      try {
        chrome.scripting.executeScript({
          target: {tabId: tab.id},
          func: (exts) => {
            const extsSet = new Set((exts||[]).map(e=>e.toLowerCase()));
            const collected = new Set();
            const addUrl = (u)=>{ try { const n = new URL(u, location.href).href; collected.add(n); } catch(e){} };
            const nodes = Array.from(document.querySelectorAll('a[href], area[href], img[src], source[src], iframe[src], link[href], script[src], [data-href], [data-src]'));
            nodes.forEach(el=>{
              const attr = el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data-href') || el.getAttribute('data-src');
              if (attr) addUrl(attr);
              const srcset = el.getAttribute('srcset'); if (srcset) srcset.split(',').map(s=>s.trim().split(/\s+/)[0]).forEach(addUrl);
              try { const bg = el.style && el.style.backgroundImage; if (bg && bg.includes('url(')) { const m = bg.match(/url\(([^)]+)\)/); if(m) addUrl(m[1].replace(/['\"]/g,'')); } } catch(e){}
            });
            try {
              const html = document.documentElement.innerHTML;
              const urlRE = /https?:\/\/[^"'\s<>]+\.[a-zA-Z0-9]{1,5}(?:[?#][^"'<>\s]*)?/g;
              let m;
              while((m = urlRE.exec(html))) addUrl(m[0]);
              const relRE = /\/[-\w\.\/%]+\.[a-zA-Z0-9]{1,5}(?:[?#][^"'<>\s]*)?/g;
              while((m = relRE.exec(html))) addUrl(m[0]);
            } catch(e){}
            const items = Array.from(collected).map(u=>{ const name = u.split('/').pop() || u; const ext = (name && name.indexOf('.')!==-1) ? name.split('.').pop().toLowerCase() : ''; return {url:u, name, ext}; });
            const blacklist = [/\/static\//i, /\/(images|img|uploads)\//i, /\.(css|js)(\?|#|$)/i, /^mailto:/i, /^javascript:/i, /^data:/i];
            const filtered = items.filter(it=>{ for (const re of blacklist) if (re.test(it.url)) return false; if (extsSet.size===0) return true; return extsSet.has(it.ext); });
            const novelSet = new Set(['txt','epub','mobi','azw3','pdf','doc','docx']);
            const archiveSet = new Set(['zip','rar','7z','tar','gz']);
            const imageSet = new Set(['jpg','jpeg','png','gif','webp','bmp']);
            const map = new Map();
            for (const it of filtered) {
              let category = 'other'; if (novelSet.has(it.ext)) category='novel'; else if (archiveSet.has(it.ext)) category='archive'; else if (imageSet.has(it.ext)) category='image';
              map.set(it.url, {url: it.url, name: it.name, ext: it.ext, category});
            }
            return Array.from(map.values());
          },
          args: [exts]
        }, (injectedRes)=>{
          try {
            const list = (injectedRes && injectedRes[0] && injectedRes[0].result) ? injectedRes[0].result : [];
            renderList(list);
            // also try to tell the page to saveAndRender (if it has the content script)
            try {
              chrome.tabs.sendMessage(tab.id, {action:'scan', exts}, ()=>{});
            } catch(e){}
            // attempt to write default rename into the page's panel input if present
            try {
              // first try to read .attach_tit .f_ok from page and set #sfs-rename accordingly
              chrome.scripting.executeScript({
                target: {tabId: tab.id},
                func: () => {
                  try {
                    const el = document.querySelector('.attach_tit .f_ok') || document.querySelector('.f_ok');
                    const val = el && el.textContent ? el.textContent.trim() : null;
                    const input = document.getElementById('sfs-rename');
                    if (input) {
                      if (val) input.value = val;
                      else {
                        // if no dom name, try to fallback to first scanned link name exposed on the page (if present)
                        try {
                          const firstAnchor = document.querySelector('a[href]');
                          if (firstAnchor && !input.value) {
                            const p = firstAnchor.href.split('/').pop() || '';
                            input.value = decodeURIComponent(p);
                          }
                        } catch(e){}
                      }
                    }
                    return val;
                  } catch(e){ return null; }
                }
              });
            } catch(e){}
          } catch(e){ showMessage('扫描失败'); }
        });
      } catch(e){ showMessage('无法与页面通信，且回退注入失败'); }
      return;
    }
    const list = resp && resp.urls ? resp.urls : (resp && resp.length ? resp : []);
    renderList(list);
  });
});

document.getElementById('open-panel').addEventListener('click', ()=>{
  chrome.runtime.sendMessage({action:'openPanelWindow'}, (resp)=>{
    if (resp && resp.error) showMessage('打开独立面板失败: ' + resp.error);
    else showMessage('已打开独立面板');
  });
});

document.getElementById('download-selected').addEventListener('click', async ()=>{
  const checks = Array.from(document.querySelectorAll('.chk:checked')).map(c=>({url:c.dataset.url, name:c.dataset.name}));
  if (!checks.length) return showMessage('未选中任何项');
  // ask active tab for current rename input (fallback to empty)
  const tabs = await chrome.tabs.query({active:true,currentWindow:true});
  const tab = tabs && tabs[0];
  let override = '';
  if (tab && tab.id) {
    try {
      override = await new Promise((resolve)=>{
        chrome.tabs.sendMessage(tab.id, {action:'getRename'}, (resp)=>{
          if (chrome.runtime.lastError) return resolve('');
          resolve((resp && resp.rename) ? String(resp.rename) : '');
        });
      });
    } catch(e){ override = ''; }
  }

  function getExtFromUrl(u){ try { const p = new URL(u).pathname.split('/').pop()||''; return (p && p.indexOf('.')!==-1) ? p.split('.').pop() : ''; } catch(e){ return '' } }

  const count = checks.length;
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
  showMessage('开始下载 ' + count + ' 个文件');
});

document.getElementById('scan-mobile').addEventListener('click', ()=>{
  (async ()=>{
    const exts = parseExts();
    const tabs = await chrome.tabs.query({active:true,currentWindow:true});
    const tab = tabs && tabs[0];
    const url = tab ? tab.url : location.href;
    const keyword = 'remote';
    // Ask background to open mobile-simulated tab and scan
    showMessage('已开始移动端模拟扫描：将打开新标签并自动关闭。');
    chrome.runtime.sendMessage({action:'openMobileScan', url, exts, keyword}, (resp)=>{
      if (chrome.runtime.lastError) return showMessage('移动端扫描失败: ' + chrome.runtime.lastError.message);
      const list = resp && resp.urls ? resp.urls : (resp && resp.length ? resp : []);
      if (list && list.length) renderList(list);
      else showMessage('移动端扫描已开始：完成后会回传结果并自动关闭模拟页。');
    });
  })();
});

function parseExts(){
  const extra = document.getElementById('exts').value.trim();
  const exts = [];
  const novel = ['txt','epub','mobi','azw3','pdf','doc','docx'];
  const archive = ['zip','rar','7z','tar','gz'];
  const images = ['jpg','jpeg','png','gif','webp','bmp'];
  if (document.getElementById('cat-novel-popup') && document.getElementById('cat-novel-popup').checked) exts.push(...novel);
  if (document.getElementById('cat-archive-popup') && document.getElementById('cat-archive-popup').checked) exts.push(...archive);
  if (document.getElementById('cat-image-popup') && document.getElementById('cat-image-popup').checked) exts.push(...images);
  if (extra) exts.push(...extra.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
  return Array.from(new Set(exts));
}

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
    const chk = e.target.parentElement.querySelector('.chk');
    const url = chk.dataset.url;
    const filename = chk.dataset.name;
    chrome.runtime.sendMessage({action:'download', url, filename});
  }));
}

function getFileName(u){ try { return decodeURIComponent(new URL(u).pathname.split('/').pop()||u); } catch(e){ return u } }

function showMessage(msg){
  // small ephemeral message
  console.log(msg);
}
