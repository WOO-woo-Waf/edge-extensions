/**
 * 移动端扫描重构版
 * 功能：模拟手机环境、提取链接、分类过滤、自动/手动执行
 */

// --- 常量配置 ---
const SCAN_CONFIG = {
  DEFAULT_UA: 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.0 Mobile/15E148 Safari/604.1',
  TIMEOUT: 20000,
  URL_KEYWORD: 'remote',
  // 等页面 complete/remote_ready 后，再额外等一会儿再扫（缓解动态加载导致的 0 条）
  SCAN_INITIAL_WAIT_MS: 2000,
  // 多次扫描：每次间隔 1s / 2s / 3s，再扫一轮并合并结果
  SCAN_RETRY_DELAYS_MS: [1000, 2000, 3000],
  BLACKLIST: [/\/static\//i, /\/(images|img|uploads)\//i, /\.(css|js)(\?|#|$)/i, /^mailto:/i, /^javascript:/i, /^data:/i],
  CATEGORIES: {
    novel: new Set(['txt', 'epub', 'mobi', 'azw3', 'pdf', 'doc', 'docx']),
    archive: new Set(['zip', 'rar', '7z', 'tar', 'gz']),
    image: new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'])
  }
};

// 临时状态（仅限当前会话）
let mobileScanPending = null;

// Network 响应捕获（用于模拟 DevTools 全局搜索：抓 XHR/Fetch/Document 等响应体里的 keyword）
const networkCaptures = new Map(); // tabId -> captureState

chrome.debugger.onEvent.addListener((source, method, params) => {
  try {
    const tabId = source && source.tabId;
    if (!tabId) return;
    const cap = networkCaptures.get(tabId);
    if (!cap) return;
    cap.onEvent(method, params);
  } catch (e) {
    // ignore
  }
});

// --- 核心消息监听 ---
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'download') {
    handleDownload(msg, sendResponse);
    return true; 
  }

  if (msg.action === 'openMobileScan') {
    handleOpenMobileScan(msg, sender, sendResponse);
    return true;
  }

  if (msg.action === 'runMobileScan') {
    handleManualScan(sendResponse);
    return true;
  }
});

function safeRuntimeSendMessage(message) {
  try {
    const maybePromise = chrome.runtime.sendMessage(message, () => {
      // ignore lastError
    });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch (e) {
    // ignore
  }
}

function safeTabSendMessage(tabId, message) {
  if (!tabId) return;
  try {
    const maybePromise = chrome.tabs.sendMessage(tabId, message, () => {
      // ignore lastError
    });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch (e) {
    // ignore
  }
}

function debugToOriginTab(originTabId, payload) {
  safeTabSendMessage(originTabId, {
    action: 'sfsDebugLog',
    payload: payload || {}
  });
}

function getPageKeyForUrl(url) {
  return 'sfs_saved_items_' + encodeURIComponent(url);
}

/**
 * 1. 下载处理
 */
function handleDownload(msg, sendResponse) {
  const opts = { url: msg.url };
  if (msg.filename) opts.filename = msg.filename.replace(/[\\/:*?"<>|]/g, '_'); // 简单脱敏

  chrome.downloads.download(opts, (id) => {
    if (chrome.runtime.lastError) {
      sendResponse({ started: false, error: chrome.runtime.lastError.message });
    } else {
      sendResponse({ started: !!id });
    }
  });
}

/**
 * 2. 开启移动端模拟并准备扫描
 */
async function handleOpenMobileScan(msg, sender, sendResponse) {
  let tabId = null;
  try {
    const originUrl = msg.url;
    const originTabId = sender?.tab?.id;
    const keyword = (typeof msg.keyword === 'string' && msg.keyword.trim()) ? msg.keyword.trim() : SCAN_CONFIG.URL_KEYWORD;

    debugToOriginTab(originTabId, { stage: 'start', originUrl });

    // A. 创建标签页
    const tab = await chrome.tabs.create({ url: msg.url, active: false });
    tabId = tab.id;
    debugToOriginTab(originTabId, { stage: 'tab_created', tabId });

    // B. 挂载调试器并设置模拟参数
    await setupMobileEmulation(tabId, msg);
    debugToOriginTab(originTabId, { stage: 'emulation_set', tabId });

    // B.1 开启 Network 捕获（在 reload 之前，尽可能覆盖整个加载过程）
    const netCap = startNetworkCapture(tabId, keyword, originTabId);

    // C. 刷新页面以应用 UA 和渲染模式
    await chrome.tabs.reload(tabId);
    notifyStatus(tabId, 'tab_reloaded');
    debugToOriginTab(originTabId, { stage: 'tab_reloaded', tabId });

    // 自动模式（默认）：等待加载完成 -> 额外等待页面稳定 -> 扫描 -> 返回结果 -> 关闭
    await waitForTabComplete(tabId);
    debugToOriginTab(originTabId, { stage: 'tab_complete', tabId });
    await wait(800);
    await waitForRemoteReady(tabId, keyword, 20000, originTabId);
    debugToOriginTab(originTabId, { stage: 'remote_ready', tabId });
    debugToOriginTab(originTabId, { stage: 'scan_start', tabId });
    let urls = await executeScanWithRetries(tabId, msg.exts || [], keyword, originTabId);

    // 合并 Network 捕获结果（响应体 / 资源 URL），让结果更接近 DevTools 搜索
    try {
      const netItemsRaw = netCap ? netCap.getResults() : [];
      const netItems = filterItemsByAllowedExtsAndBlacklist(netItemsRaw, msg.exts || [], keyword);
      if (Array.isArray(netItems) && netItems.length) {
        const merged = new Map();
        for (const it of (Array.isArray(urls) ? urls : [])) {
          if (!it) continue;
          const u = typeof it === 'string' ? it : it.url;
          if (u) merged.set(u, it);
        }
        for (const it of netItems) {
          if (!it) continue;
          const u = typeof it === 'string' ? it : it.url;
          if (!u) continue;
          if (!merged.has(u)) merged.set(u, it);
        }
        urls = Array.from(merged.values());
        debugToOriginTab(originTabId, { stage: 'network_merge', added: netItems.length, merged: urls.length, sample: urls.slice(0, 3) });
      } else {
        debugToOriginTab(originTabId, { stage: 'network_merge', added: 0, merged: Array.isArray(urls) ? urls.length : 0 });
      }
    } catch (e) {
      debugToOriginTab(originTabId, { stage: 'network_merge_error', error: String(e && e.message ? e.message : e) });
    }

    // 结束 Network 捕获
    try { if (netCap) netCap.stop(); } catch (e) {}

    // 扫描完成后再 detach（避免影响 Network.getResponseBody）
    try { await safeDebuggerDetach(tabId); } catch (e) {}
    debugToOriginTab(originTabId, { stage: 'scan_end', tabId, count: Array.isArray(urls) ? urls.length : 0, sample: Array.isArray(urls) ? urls.slice(0, 3) : [] });

    // 按 URL 存储（每个页面独立）
    try {
      const key = getPageKeyForUrl(originUrl);
      const obj = {};
      obj[key] = urls;
      chrome.storage.local.set(obj, () => {
        // 在页面(F12)可见的日志：写入完成
        debugToOriginTab(originTabId, {
          stage: 'storage_set',
          originUrl,
          key,
          count: Array.isArray(urls) ? urls.length : 0,
          lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : ''
        });

        // 自检读取一次，确认写入确实发生
        try {
          chrome.storage.local.get([key], (res) => {
            const got = (res && res[key]) ? res[key] : [];
            debugToOriginTab(originTabId, {
              stage: 'storage_get_verify',
              originUrl,
              key,
              count: Array.isArray(got) ? got.length : 0,
              lastError: chrome.runtime.lastError ? chrome.runtime.lastError.message : ''
            });
          });
        } catch (e) {
          debugToOriginTab(originTabId, {
            stage: 'storage_get_verify_exception',
            originUrl,
            key,
            error: String(e && e.message ? e.message : e)
          });
        }
      });
    } catch (e) {
      // ignore
    }

    // 如果为 0，额外把移动页的 scan_zero_diag 状态也同步到 origin 页面的 F12
    if (!urls || urls.length === 0) {
      try {
        // 等一拍让 notifyStatus 写入完成
        await wait(300);
        debugToOriginTab(originTabId, { stage: 'scan_zero_hint', hint: 'count=0，通常是 remote 在外部脚本/转义字符串里或出现太晚；已启用 fetch+script 抓取增强，请重试一次' });
      } catch(e) {}
    }

    try {
      notifyStatus(tabId, 'scan_done', String(Array.isArray(urls) ? urls.length : 0));
    } catch (e) {}

    // 返回结果给发起者（并广播给 panel/popup）
    await distributeResults(urls, originUrl, originTabId);

    debugToOriginTab(originTabId, {
      stage: 'distribute_done',
      originUrl,
      count: Array.isArray(urls) ? urls.length : 0
    });

    // 完成后关闭
    await chrome.tabs.remove(tabId);
    debugToOriginTab(originTabId, {
      stage: 'mobile_tab_closed',
      originUrl
    });
    sendResponse({ started: true, urls });
  } catch (err) {
    console.error('MobileScan Error:', err);
    notifyStatus(tabId, 'error', err.message);
    debugToOriginTab(sender?.tab?.id, {
      stage: 'error',
      originUrl: msg && msg.url,
      error: String(err && err.message ? err.message : err)
    });
    sendResponse({ error: err.message });
  }
}

/**
 * 3. 手动触发扫描逻辑
 */
async function handleManualScan(sendResponse) {
  try {
    // 如果内存中没有，尝试从存储恢复
    if (!mobileScanPending) {
      const storage = await chrome.storage.local.get('sfs_mobile_pending');
      mobileScanPending = storage.sfs_mobile_pending;
    }

    if (!mobileScanPending) throw new Error('no_pending_scan');

    const urls = await executeScanWithRetries(
      mobileScanPending.tabId,
      mobileScanPending.exts,
      SCAN_CONFIG.URL_KEYWORD,
      mobileScanPending.originTabId
    );

    // 将结果分发回原始发起页（如果有），并同时响应移动页的调用方
    try {
      await distributeResults(urls, mobileScanPending.originUrl || '', mobileScanPending.originTabId);
    } catch (e) {
      // 忽略分发错误
    }

    // 清理状态
    mobileScanPending = null;
    await chrome.storage.local.remove('sfs_mobile_pending');

    sendResponse({ urls });
  } catch (err) {
    sendResponse({ error: err.message });
  }
}

async function safeDebuggerDetach(tabId) {
  try {
    await new Promise((res) => {
      try {
        chrome.debugger.detach({ tabId }, () => res());
      } catch (e) {
        res();
      }
    });
  } catch (e) {
    // ignore
  }
}

// --- 工具函数 ---

async function setupMobileEmulation(tabId, params) {
  const dbg = { tabId };
  
  // 1. Attach 调试器 (带重试)
  await retryAction(() => new Promise((resolve, reject) => {
    chrome.debugger.attach(dbg, '1.3', () => {
      chrome.runtime.lastError ? reject(chrome.runtime.lastError) : resolve();
    });
  }), 3, 500);

  // 2. 发送模拟指令
  const send = (method, p) => new Promise((res, rej) => {
    chrome.debugger.sendCommand(dbg, method, p, () => {
      chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res();
    });
  });

  await send('Network.enable');
  await send('Network.setUserAgentOverride', { userAgent: params.userAgent || SCAN_CONFIG.DEFAULT_UA });
  await send('Emulation.setDeviceMetricsOverride', {
    width: params.width || 375,
    height: params.height || 812,
    deviceScaleFactor: params.deviceScaleFactor || 3,
    mobile: true
  });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
}

async function executeScan(tabId, allowedExts, keyword) {
  // 确保标签还存在
  try {
    await chrome.tabs.get(tabId);
  } catch (e) {
    throw new Error('tab_not_found');
  }

  const result = await chrome.scripting.executeScript({
    target: { tabId },
    func: scannerInPage,
    args: [allowedExts, SCAN_CONFIG, keyword || '']
  });

  const urls = result?.[0]?.result || [];

  // 若为 0，做一次轻量诊断并回传到 origin 页面的 F12
  if (!urls || urls.length === 0) {
    try {
      const diagRes = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          try {
            const html = document.documentElement ? document.documentElement.innerHTML : '';
            const scripts = Array.from(document.scripts || []);
            const inlineLen = scripts.reduce((sum, s) => sum + ((s.textContent || '').length), 0);
            const srcList = scripts.map(s => s.src).filter(Boolean);
            const hasRemoteInHtml = html.includes('/remote') || html.includes('//remote') || html.includes('\\/remote') || html.includes('\\/\\/remote');
            return {
              url: location.href,
              htmlLen: html.length,
              hasRemoteInHtml,
              scriptCount: scripts.length,
              inlineTotalLen: inlineLen,
              scriptSrcCount: srcList.length,
              scriptSrcSample: srcList.slice(0, 5)
            };
          } catch (e) {
            return { error: String(e && e.message ? e.message : e) };
          }
        }
      });
      const diag = (diagRes && diagRes[0] && diagRes[0].result) ? diagRes[0].result : null;
      // originTabId 不在这里可用，由 handleOpenMobileScan 负责进一步日志；这里只返回给调用方
      // 通过 notifyStatus 给 background 自己留痕（页面端也能看到）
      try { notifyStatus(tabId, 'scan_zero_diag', JSON.stringify(diag || {})); } catch(e) {}
    } catch (e) {
      // ignore
    }
  }

  // 尝试在页面显示 UI 反馈（可选）
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: renderResultOverlay,
      args: [urls]
    });
  } catch (e) {
    // 注入失败则忽略
  }

  return urls;
}

function startNetworkCapture(tabId, keyword, originTabId) {
  const kw = String(keyword || '').trim().toLowerCase() || 'remote';
  const urls = new Set();
  const requestMeta = new Map(); // requestId -> {url,type,mimeType}
  const seenBodies = new Set();
  const MAX_BODY_CHARS = 2_000_000;
  const MAX_BODIES = 120;
  const ALLOW_TYPES = new Set(['XHR', 'Fetch', 'Document', 'Script']);

  const dbgSend = (method, params) => new Promise((resolve, reject) => {
    try {
      chrome.debugger.sendCommand({ tabId }, method, params, (res) => {
        if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
        resolve(res);
      });
    } catch (e) {
      reject(e);
    }
  });

  const normalizeAndAdd = (raw, baseUrl) => {
    try {
      if (!raw) return;
      let s = String(raw).trim();
      if (!s) return;
      s = s.replace(/\u002f/ig, '/');
      s = s.replace(/\\\//g, '/');
      s = s.replace(/\ /g, '');
      if (s.startsWith('\\/')) s = s.replace(/^\\\//, '/');
      if (s.startsWith('\\\\/')) s = s.replace(/^\\\\\//, '//');
      if (s.startsWith('//remote/')) s = '/' + s.slice(2);
      const abs = new URL(s, baseUrl || 'https://laowang.vip/').href;
      if (kw && !abs.toLowerCase().includes(kw)) return;
      urls.add(abs);
    } catch (e) {
      // ignore
    }
  };

  const extractFromText = (text, baseUrl) => {
    try {
      if (!text) return;
      let t = String(text);
      if (!t) return;
      // 快速跳过
      if (kw && !t.toLowerCase().includes(kw)) return;

      let m;
      const absKw = /https?:\/\/[^"'\s<>]*remote[^"'\s<>]*/ig;
      absKw.lastIndex = 0;
      while ((m = absKw.exec(t))) normalizeAndAdd(m[0], baseUrl);

      const escAbsKw = /https?:\\\/\\\/[^"'\s<>]*remote[^"'\s<>]*/ig;
      escAbsKw.lastIndex = 0;
      while ((m = escAbsKw.exec(t))) normalizeAndAdd(m[0], baseUrl);

      const relKw = /\/(?:\/)?[^"'\s<>]*remote[^"'\s<>]*/ig;
      relKw.lastIndex = 0;
      while ((m = relKw.exec(t))) normalizeAndAdd(m[0], baseUrl);

      const escRelKw = /\\\/(?:\\\/)?[^"'\s<>]*remote[^"'\s<>]*/ig;
      escRelKw.lastIndex = 0;
      while ((m = escRelKw.exec(t))) normalizeAndAdd(m[0], baseUrl);
    } catch (e) {
      // ignore
    }
  };

  const onEvent = (method, params) => {
    try {
      if (method === 'Network.requestWillBeSent') {
        const requestId = params && params.requestId;
        const url = params && params.request && params.request.url;
        const type = params && params.type;
        if (requestId) requestMeta.set(requestId, { url, type });
        if (url && String(url).toLowerCase().includes(kw)) normalizeAndAdd(url, url);
      }
      if (method === 'Network.responseReceived') {
        const requestId = params && params.requestId;
        const response = params && params.response;
        const url = response && response.url;
        const mimeType = response && response.mimeType;
        const type = params && params.type;
        if (requestId) {
          const prev = requestMeta.get(requestId) || {};
          requestMeta.set(requestId, { ...prev, url: url || prev.url, type: type || prev.type, mimeType });
        }
        if (url && String(url).toLowerCase().includes(kw)) normalizeAndAdd(url, url);
      }
      if (method === 'Network.loadingFinished') {
        const requestId = params && params.requestId;
        if (!requestId) return;
        if (seenBodies.size >= MAX_BODIES) return;
        if (seenBodies.has(requestId)) return;
        const meta = requestMeta.get(requestId);
        if (!meta) return;

        const type = meta.type;
        if (type && !ALLOW_TYPES.has(type)) return;
        const baseUrl = meta.url || 'https://laowang.vip/';

        // 异步抓 body
        seenBodies.add(requestId);
        (async () => {
          try {
            const bodyRes = await dbgSend('Network.getResponseBody', { requestId });
            if (!bodyRes || typeof bodyRes.body !== 'string') return;
            let bodyText = bodyRes.body;
            if (bodyRes.base64Encoded) {
              try { bodyText = atob(bodyText); } catch (e) { return; }
            }
            if (!bodyText) return;
            if (bodyText.length > MAX_BODY_CHARS) return;
            extractFromText(bodyText, baseUrl);
          } catch (e) {
            // ignore
          }
        })();
      }
    } catch (e) {
      // ignore
    }
  };

  const state = {
    tabId,
    keyword: kw,
    onEvent,
    getResults: () => {
      // 这里返回简单对象数组，兼容现有 UI
      return Array.from(urls).map(u => ({ url: u, name: safeNameFromUrl(u), ext: safeExtFromUrl(u), category: categorizeExt(safeExtFromUrl(u)) }));
    },
    stop: () => {
      networkCaptures.delete(tabId);
      debugToOriginTab(originTabId, { stage: 'network_capture_stop', count: urls.size });
    }
  };

  networkCaptures.set(tabId, state);
  debugToOriginTab(originTabId, { stage: 'network_capture_start', keyword: kw });
  return state;
}

function safeExtFromUrl(u) {
  try {
    const p = new URL(u).pathname.split('/').pop() || '';
    if (!p || p.indexOf('.') === -1) return '';
    return p.split('.').pop().toLowerCase();
  } catch (e) {
    return '';
  }
}

function safeNameFromUrl(u) {
  try {
    return decodeURIComponent(new URL(u).pathname.split('/').pop() || u);
  } catch (e) {
    return u;
  }
}

function categorizeExt(ext) {
  try {
    const e = String(ext || '').toLowerCase();
    if (SCAN_CONFIG.CATEGORIES.novel.has(e)) return 'novel';
    if (SCAN_CONFIG.CATEGORIES.archive.has(e)) return 'archive';
    if (SCAN_CONFIG.CATEGORIES.image.has(e)) return 'image';
    return 'other';
  } catch (e) {
    return 'other';
  }
}

/**
 * 注入页面的扫描算法
 */
async function scannerInPage(allowedExts, config, keyword) {
  const extsSet = new Set((allowedExts || []).map(e => e.toLowerCase()));
  const kw = String(keyword || '').trim().toLowerCase();
  const collected = new Set();
  
  const addUrl = (u) => {
    try {
      if (!u) return;
      let s = String(u).trim();
      if (!s) return;
      // decode common escaped forms from inline scripts / JSON
      s = s.replace(/\\u002f/ig, '/');
      s = s.replace(/\\\//g, '/');
      // treat //remote/... as path, not protocol-relative host
      if (s.startsWith('//remote/')) s = '/' + s.slice(2);
      const absolute = new URL(s, location.href).href;
      collected.add(absolute);
    } catch (e) {}
  };

  const scanTextForKeyword = (text) => {
    try {
      if (!text) return;
      const t = String(text);
      let mm;
      // absolute urls containing keyword (no need for file extension)
      const absKw = /https?:\/\/[^"'\s<>]*remote[^"'\s<>]*/ig;
      absKw.lastIndex = 0;
      while ((mm = absKw.exec(t))) addUrl(mm[0]);

      // escaped absolute urls containing keyword
      const escAbsKw = /https?:\\\/\\\/[^"'\s<>]*remote[^"'\s<>]*/ig;
      escAbsKw.lastIndex = 0;
      while ((mm = escAbsKw.exec(t))) addUrl(mm[0]);

      // relative paths containing keyword
      const relKw = /\/(?:\/)?[^"'\s<>]*remote[^"'\s<>]*/ig;
      relKw.lastIndex = 0;
      while ((mm = relKw.exec(t))) addUrl(mm[0]);

      // escaped relative paths containing keyword
      const escRelKw = /\\\/(?:\\\/)?[^"'\s<>]*remote[^"'\s<>]*/ig;
      escRelKw.lastIndex = 0;
      while ((mm = escRelKw.exec(t))) addUrl(mm[0]);
    } catch (e) {}
  };

  // 1. DOM 属性采集
  const selectors = 'a[href], area[href], img[src], source[src], iframe[src], link[href], script[src], [data-href], [data-src]';
  document.querySelectorAll(selectors).forEach(el => {
    addUrl(el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data-href') || el.getAttribute('data-src'));
    const srcset = el.getAttribute('srcset');
    if (srcset) srcset.split(',').forEach(s => addUrl(s.trim().split(/\s+/)[0]));
  });

  // 1.5 扫描所有元素的所有属性值（模拟 DevTools 全文搜的效果）
  try {
    const els = document.getElementsByTagName('*');
    let attrCount = 0;
    const attrLimit = 60000;
    for (let i = 0; i < els.length; i++) {
      const attrs = els[i].attributes;
      if (!attrs) continue;
      for (let j = 0; j < attrs.length; j++) {
        attrCount++;
        const v = attrs[j] && attrs[j].value ? attrs[j].value : '';
        if (v && (v.toLowerCase().includes('remote') || v.includes('\\/remote') || v.includes('//remote'))) {
          scanTextForKeyword(v);
        }
        if (attrCount >= attrLimit) break;
      }
      if (attrCount >= attrLimit) break;
    }
  } catch (e) {}

  // 2. 正则解析 HTML
  const html = document.documentElement ? document.documentElement.innerHTML : '';
  const urlRE = /https?:\/\/[^"'\s<>]+\.[a-zA-Z0-9]{1,5}(?:[?#][^"'<>\s]*)?/g;
  let m;
  while ((m = urlRE.exec(html))) addUrl(m[0]);

  // remote 专用：兼容双斜杠路径和转义形式
  scanTextForKeyword(html);

  // 2.5 扫描 inline script 文本（很多 remote 链接藏在 JS 字符串里）
  try {
    const inlineText = Array.from(document.scripts || []).map(s => s.textContent || '').join('\n');
    if (inlineText) scanTextForKeyword(inlineText);
  } catch(e) {}

  // 2.6 额外抓取：页面源 + 同源 script(src)（DevTools 搜得到但 DOM 看不到的情况）
  try {
    const scanText = (text) => scanTextForKeyword(text);

    // page source
    try {
      const res = await fetch(location.href, { credentials: 'include' });
      const text = await res.text();
      scanText(text);
    } catch(e) {}

    // same-origin scripts
    const scriptSrcs = Array.from(document.scripts || []).map(s => s.src).filter(Boolean);
    const uniq = Array.from(new Set(scriptSrcs));
    const limit = 12;
    for (const src of uniq.slice(0, limit)) {
      try {
        const u = new URL(src, location.href);
        if (u.origin !== location.origin) continue;
        const res = await fetch(u.href, { credentials: 'include' });
        const text = await res.text();
        scanText(text);
      } catch(e) {}
    }
  } catch(e) {}

  // 3. 过滤与分类
  const results = Array.from(collected).map(u => {
    const name = u.split('/').pop() || u;
    const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
    return { url: u, name, ext };
  });

  const novelSet = new Set(['txt', 'epub', 'mobi', 'azw3', 'pdf', 'doc', 'docx']);
  const archiveSet = new Set(['zip', 'rar', '7z', 'tar', 'gz']);
  const imageSet = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp']);

  return results.filter(it => {
    // 关键词过滤：只要 URL 包含 keyword（默认 remote）
    if (kw) {
      try {
        if (!String(it.url || '').toLowerCase().includes(kw)) return false;
      } catch(e) {}
    }
    // 黑名单过滤：兼容传入的 RegExp/字符串/序列化对象
    try {
      const blacklist = (config && config.BLACKLIST) || [];
      const isBlack = blacklist.some(b => {
        if (!b) return false;
        try {
          if (typeof b === 'string') return new RegExp(b).test(it.url);
          if (b && b.source) return new RegExp(b.source, b.flags || '').test(it.url);
          return new RegExp(String(b)).test(it.url);
        } catch (e) {
          return false;
        }
      });
      if (isBlack) return false;
    } catch (e) {
      // 忽略黑名单解析错误
    }
    // 扩展名过滤
    if (extsSet.size > 0 && !extsSet.has(it.ext)) return false;
    return true;
  }).map(it => {
    let category = 'other';
    if (novelSet.has(it.ext)) category = 'novel';
    else if (archiveSet.has(it.ext)) category = 'archive';
    else if (imageSet.has(it.ext)) category = 'image';
    return { ...it, category };
  });
}

/**
 * 在页面内生成结果展示层
 */
function renderResultOverlay(urls) {
  const ID = 'sfs-remote-overlay';
  let el = document.getElementById(ID);
  if (!el) {
    el = document.createElement('div');
    el.id = ID;
    Object.assign(el.style, {
      position: 'fixed', right: '10px', top: '10px', zIndex: 2147483647,
      maxHeight: '70vh', width: '300px', overflowY: 'auto',
      background: '#fff', border: '1px solid #ddd', borderRadius: '8px',
      padding: '12px', boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
      fontFamily: 'sans-serif', fontSize: '13px'
    });
    document.body.appendChild(el);
  }

  const listHtml = urls.length 
    ? urls.map(u => `
      <div style="margin-bottom:8px; border-bottom:1px solid #eee; padding-bottom:4px; display:flex; justify-content:space-between; align-items:center;">
        <a href="${u.url}" target="_blank" style="color:#0066cc; text-decoration:none; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-right:5px;">${u.name}</a>
        <button class="sfs-dl-btn" data-url="${u.url}" style="cursor:pointer; padding:2px 6px; flex-shrink:0;">下载</button>
      </div>`).join('')
    : '<p>未找到匹配链接</p>';

  el.innerHTML = `<h3 style="margin:0 0 10px 0; font-size:15px; border-bottom:2px solid #333;">扫描结果 (${urls.length})</h3>${listHtml}`;

  el.addEventListener('click', (e) => {
    if (e.target.classList.contains('sfs-dl-btn')) {
      const url = e.target.getAttribute('data-url');
      try {
        const maybePromise = chrome.runtime.sendMessage({ action: 'download', url }, () => {
          // ignore lastError
        });
        if (maybePromise && typeof maybePromise.catch === 'function') {
          maybePromise.catch(() => {});
        }
      } catch (e) {
        // ignore
      }
    }
  });
}

// --- 通用辅助 ---

async function distributeResults(urls, originUrl, originTabId) {
  // 发送给原始发起 Tab（如果存在）
  safeTabSendMessage(originTabId, { action: 'mobileScanResult', urls, originUrl });

  // 全局广播（供 panel 或 popup 监听）
  safeRuntimeSendMessage({ action: 'mobileScanResult', urls, originUrl });
}

function notifyStatus(tabId, status, detail = '') {
  safeRuntimeSendMessage({ action: 'mobileScanStatus', status, tabId, detail });
}

function waitForTabComplete(tabId) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { chrome.tabs.onUpdated.removeListener(check); } catch(e) {}
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(finish, SCAN_CONFIG.TIMEOUT);

    const check = (tId, changeInfo) => {
      try {
        if (tId === tabId && changeInfo && changeInfo.status === 'complete') finish();
      } catch(e) {}
    };

    // 先检查当前状态，避免错过 complete 事件导致“立刻关闭/不等待”
    try {
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError) return;
        if (tab && tab.status === 'complete') return finish();
        try { chrome.tabs.onUpdated.addListener(check); } catch(e) {}
      });
    } catch(e) {
      try { chrome.tabs.onUpdated.addListener(check); } catch(e2) {}
    }
  });
}

function wait(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function retryAction(fn, attempts, delay) {
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (e) {
      if (i === attempts - 1) throw e;
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

async function waitForRemoteReady(tabId, keyword, timeoutMs, originTabId) {
  const start = Date.now();
  const kw = String(keyword || '').trim().toLowerCase() || 'remote';
  const timeout = Math.max(1000, Number(timeoutMs) || 10000);

  while (Date.now() - start < timeout) {
    try {
      const res = await chrome.scripting.executeScript({
        target: { tabId },
        func: (kwIn) => {
          try {
            const kw = String(kwIn || '').trim().toLowerCase() || 'remote';
            const hasAnchor = !!document.querySelector('a[href*="/remote"], a[href*="//remote"], a[href*="remote/data"], area[href*="/remote"], area[href*="//remote"], area[href*="remote/data"]');
            const html = document.documentElement ? document.documentElement.innerHTML : '';
            const scripts = Array.from(document.scripts || []).map(s => s.textContent || '').join('\n');
            const corpus = html + '\n' + scripts;

            // 尽量判定“确实能提取到 remote 候选”，而不是仅仅 contains
            const remoteAbs = /https?:\/\/laowang\.vip\/+remote\/[\w\-\.\/%]+/i;
            const remoteEscAbs = /https?:\\\/\\\/laowang\.vip(?:\\\/)+remote(?:\\\/)[\w\-\.\/%]+/i;
            const remoteEscRel = /\\\/(?:\\\/)?remote(?:\\\/)[\w\-\.\/%]+/i;
            const remoteRel = /\/(?:\/)?remote\/[\w\-\.\/%]+/i;

            if (hasAnchor) return true;
            if (corpus && (remoteAbs.test(corpus) || remoteEscAbs.test(corpus) || remoteEscRel.test(corpus) || remoteRel.test(corpus))) return true;

            if (corpus && corpus.toLowerCase().includes(kw)) return true;
            return false;
          } catch (e) {
            return false;
          }
        },
        args: [kw]
      });
      const ok = !!(res && res[0] && res[0].result);
      if (ok) return;
    } catch (e) {
      // ignore
    }
    try {
      debugToOriginTab(originTabId, { stage: 'remote_wait', elapsedMs: Date.now() - start });
    } catch(e) {}
    await wait(700);
  }
}

async function executeScanWithRetries(tabId, allowedExts, keyword, originTabId) {
  const initialWaitMs = Math.max(0, Number(SCAN_CONFIG.SCAN_INITIAL_WAIT_MS) || 0);
  const retryDelays = Array.isArray(SCAN_CONFIG.SCAN_RETRY_DELAYS_MS)
    ? SCAN_CONFIG.SCAN_RETRY_DELAYS_MS.map(n => Math.max(0, Number(n) || 0))
    : [];

  const attempts = 1 + retryDelays.length;
  const merged = new Map();
  let lastMerged = 0;

  if (initialWaitMs) {
    debugToOriginTab(originTabId, { stage: 'scan_wait', ms: initialWaitMs });
    await wait(initialWaitMs);
  }

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) {
      const delay = retryDelays[attempt - 2] || 0;
      if (delay) {
        debugToOriginTab(originTabId, { stage: 'scan_retry_wait', attempt, ms: delay });
        await wait(delay);
      }
    }

    debugToOriginTab(originTabId, { stage: 'scan_attempt', attempt });
    let urls = [];
    try {
      urls = await executeScan(tabId, allowedExts, keyword);
    } catch (e) {
      debugToOriginTab(originTabId, { stage: 'scan_attempt_error', attempt, error: String(e && e.message ? e.message : e) });
      urls = [];
    }

    const list = Array.isArray(urls) ? urls : [];
    for (const item of list) {
      if (!item) continue;
      const u = (typeof item === 'string') ? item : item.url;
      if (!u) continue;
      if (!merged.has(u) || (typeof item === 'object' && item.url)) merged.set(u, item);
    }

    const mergedCount = merged.size;
    debugToOriginTab(originTabId, {
      stage: 'scan_attempt_result',
      attempt,
      got: list.length,
      merged: mergedCount,
      delta: mergedCount - lastMerged,
      sample: Array.from(merged.values()).slice(0, 3)
    });
    lastMerged = mergedCount;
  }

  return Array.from(merged.values());
}

function filterItemsByAllowedExtsAndBlacklist(items, allowedExts, keyword) {
  try {
    const extsSet = new Set((Array.isArray(allowedExts) ? allowedExts : []).map(e => String(e || '').toLowerCase()).filter(Boolean));
    const kw = String(keyword || '').trim().toLowerCase();
    const out = [];
    const list = Array.isArray(items) ? items : [];

    for (const it of list) {
      if (!it) continue;
      const url = typeof it === 'string' ? it : it.url;
      if (!url) continue;

      // keyword 过滤
      if (kw) {
        try {
          if (!String(url).toLowerCase().includes(kw)) continue;
        } catch (e) {}
      }

      // 黑名单过滤
      let blocked = false;
      for (const re of (SCAN_CONFIG.BLACKLIST || [])) {
        try {
          if (re && re.test && re.test(url)) { blocked = true; break; }
        } catch (e) {}
      }
      if (blocked) continue;

      // 后缀过滤：只要小说/压缩包（默认 UI 会传这些后缀），图片等会被排除
      if (extsSet.size) {
        const ext = (typeof it === 'object' && it.ext) ? String(it.ext).toLowerCase() : safeExtFromUrl(url);
        if (!ext || !extsSet.has(ext)) continue;
      }

      // 标准化对象结构（UI 依赖 name/category）
      if (typeof it === 'string') {
        const ext = safeExtFromUrl(url);
        out.push({ url, name: safeNameFromUrl(url), ext, category: categorizeExt(ext) });
      } else {
        out.push(it);
      }
    }

    return out;
  } catch (e) {
    return Array.isArray(items) ? items : [];
  }
}