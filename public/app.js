(() => {
const STATUSES = ['待確認', '已下單', '已確認', '已發貨', '已收貨', '已取消'];
const WISH_STATUSES = ['想買', '搶唔到', '已放棄'];
const INACTIVE = ['已取消', '已放棄', '搶唔到']; // hidden from the main list unless asked for
const statusesFor = (kind) => (kind === 'wish' ? WISH_STATUSES : STATUSES);
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SYMBOLS = { JPY: '¥', HKD: 'HK$', CNY: 'CN¥', TWD: 'NT$', USD: 'US$' };
const fmt = (cur, n) => (SYMBOLS[cur] || cur + ' ') + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const kindOf = (it) => it.kind || 'order';
const hkToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const total = (it) => it.price * it.qty + it.shipping;

// ---------- storage (server API, shared by every device) ----------
// AI reads, cart and shop lookups change no data, so a dropped connection (common on LTE) is retried twice.
const RETRY_SAFE = /^\/api\/(ai|cart|shop)\b/;
async function api(method, url, body) {
  const opts = { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined };
  let r;
  for (let n = 0; ; n++) {
    try { r = await fetch(url, opts); break; } catch (e) {
      if (n >= 2 || !RETRY_SAFE.test(url)) throw e;
      await new Promise((ok) => setTimeout(ok, 2000 * (n + 1)));
    }
  }
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}
const showError = (e) => alert('儲存失敗，請檢查網絡後再試。\n' + (e.message || e));

let items = [];
let editing = null; // item being edited (draft copy)
let view = 'grid';
let tab = 'order'; // 'order' = my orders, 'wish' = thinking of pre-ordering
try { if (localStorage.getItem('tab') === 'wish') tab = 'wish'; } catch { /* storage unavailable */ }
let busy = false;
async function refresh() {
  if (busy || $('#dlg').open) return;
  try { items = (await api('GET', '/api/items')).items; render(); } catch { /* offline: keep what we have */ }
}

// ---------- helpers ----------
function shipKey(s) {
  const m = String(s || '').match(/(\d{4})\D+(\d{1,2})(?:\D+(\d{1,2}))?/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${(m[3] || '99').padStart(2, '0')}` : '9999';
}
function resizeImage(file, max = 900) {
  return new Promise((res, rej) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = rej;
    img.src = url;
  });
}

// PDF receipts: draw each page as a JPEG in the browser (pdf.js), so everything downstream still sees images.
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/';
let pdfjsLib = null;
async function pdfToImages(file, max, limit) {
  if (!pdfjsLib) {
    pdfjsLib = await import(PDFJS + 'pdf.min.mjs');
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs';
  }
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const out = [];
  for (let n = 1; n <= Math.min(pdf.numPages, limit); n++) {
    const page = await pdf.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(3, max / Math.max(v1.width, v1.height)) });
    const c = document.createElement('canvas');
    c.width = Math.round(viewport.width); c.height = Math.round(viewport.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    out.push(c.toDataURL('image/jpeg', 0.85));
  }
  return out;
}
const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
// Images and PDFs (one image per page), at most `limit` pictures in all.
async function filesToImages(files, max, limit = 6) {
  const out = [];
  for (const f of files) {
    if (out.length >= limit) break;
    try {
      if (isPdf(f)) out.push(...await pdfToImages(f, max, limit - out.length));
      else out.push(await resizeImage(f, max));
    } catch { alert('無法讀取檔案：' + f.name); }
  }
  return out;
}

// Group pickup / delivery text by its main part, e.g. "日本國內配送 (Amazon Pay)" -> "日本國內配送".
const pickupKey = (d) => String(d || '').split(/\s*[（(]/)[0].trim() || '未填寫';

// ---------- rendering ----------
// the green "✓ 已收貨" button already says it, so skip the duplicate badge
const badge = (it) => (it.status === '已收貨' ? '<span></span>' : `<span class="badge s-${esc(it.status)}">${esc(it.status)}</span>`);
const shortDate = (d) => (d ? d.slice(5).replace('-', '/') : '');
const recvBtn = (it) => (it.status === '已取消' ? '' : it.status === '已收貨'
  ? `<button type="button" class="recv on" data-recv="${esc(it.id)}" title="撳一下改返未收貨">✓ 已收貨 ${shortDate(it.receivedAt)}</button>`
  : `<button type="button" class="recv" data-recv="${esc(it.id)}" title="撳一下標記已收貨">☐ 收貨</button>`);
// Wishlist helpers
// deadline is "YYYY-MM-DD" (ends 23:59) or "YYYY-MM-DDTHH:MM", both Hong Kong time
const deadlineMs = (d) => (/^\d{4}-\d{2}-\d{2}/.test(d || '') ? Date.parse(`${d.slice(0, 10)}T${d.slice(11, 16) || '23:59'}:00+08:00`) : null);
function daysLeft(deadline) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(deadline || '')) return null;
  return Math.round((Date.parse(deadline.slice(0, 10)) - Date.parse(hkToday())) / 86400e3);
}
function deadlineText(it) {
  if (!it.deadline) return '預訂截止：—';
  const left = deadlineMs(it.deadline) - Date.now();
  const d = daysLeft(it.deadline);
  const h = Math.floor(left / 3600e3), m = Math.max(1, Math.round((left % 3600e3) / 60e3));
  const when = left < 0 ? '（已截止）' : left < 3600e3 ? `（剩 ${m} 分鐘！）` : d === 0 || left < 24 * 3600e3 ? `（剩 ${h} 個鐘！）` : `（剩 ${d} 日）`;
  const cls = left < 0 ? 'over' : d <= 7 ? 'soon' : '';
  const label = it.deadline.slice(0, 10) + (it.deadline.length > 10 ? ' ' + it.deadline.slice(11, 16) : '');
  return `<span class="deadline ${cls}">預訂截止：${esc(label)}${when}</span>`;
}
const remindText = (it) => (it.remindAt ? `<div class="meta remind">⏰ 提醒：${esc(it.remindAt.slice(5, 10).replace('-', '/'))} ${esc(it.remindAt.slice(11))}（香港時間）</div>` : '');
const postLink = (it) => (it.link ? `<a class="postlink" href="${esc(it.link)}" target="_blank" rel="noopener">🔗 原帖</a>` : '');
const shopLink = (it) => (it.orderUrl ? `<a class="postlink shop" href="${esc(it.orderUrl)}" target="_blank" rel="noopener">🛒 預訂頁</a>` : '');
const orderedBtn = (it) => (it.status === '已放棄' ? ''
  : it.status === '搶唔到' ? `<span class="wishBtns"><button type="button" class="ordered" data-failed="${esc(it.id)}" title="改返做想買">↺ 改返想買</button></span>`
  : `<span class="wishBtns"><button type="button" class="ordered" data-ordered="${esc(it.id)}" title="已經落咗單，轉去我的訂單">✓ 已落單</button><button type="button" class="ordered failBtn" data-failed="${esc(it.id)}" title="預訂失敗，搶唔到">✗ 搶唔到</button></span>`);
async function toggleFailed(id) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  const name = it.name.length > 40 ? it.name.slice(0, 40) + '…' : it.name;
  const failed = it.status === '搶唔到';
  if (!confirm(failed ? `將「${name}」改返做想買？` : `「${name}」搶唔到？\n會收埋喺「搶唔到」，之後可以撳「搶唔到」統計睇返。`)) return;
  const draft = failed ? { ...it, status: '想買', failedAt: '' } : { ...it, status: '搶唔到', failedAt: hkToday() };
  Object.assign(it, draft); render();
  busy = true;
  try {
    const { item } = await api('PUT', '/api/items/' + encodeURIComponent(id), draft);
    Object.assign(it, item); render();
  } catch (e) { showError(e); refresh(); } finally { busy = false; }
}
function convertToOrder(id) {
  const it = items.find((x) => x.id === id);
  if (!it || !confirm(`已經落咗「${it.name.slice(0, 40)}」嘅單？\n會轉去「我的訂單」，請補返訂單編號等資料。`)) return;
  openEditor({ ...it, kind: 'order', status: '已下單', orderDate: it.orderDate || hkToday() }, { isNew: true, title: '轉做訂單：補返訂單資料後按儲存' });
}

async function toggleReceived(id) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  const name = it.name.length > 40 ? it.name.slice(0, 40) + '…' : it.name;
  const ask = it.status === '已收貨' ? `將「${name}」改返做未收貨？` : `確認已經收到「${name}」？`;
  if (!confirm(ask)) return;
  const draft = it.status === '已收貨'
    ? { ...it, status: it.prevStatus || '已下單', receivedAt: '', prevStatus: '' }
    : { ...it, prevStatus: it.status, status: '已收貨', receivedAt: '' };
  Object.assign(it, draft); render(); // instant feedback
  busy = true;
  try {
    const { item } = await api('PUT', '/api/items/' + encodeURIComponent(id), draft);
    Object.assign(it, item); render();
  } catch (e) { busy = false; showError(e); refresh(); } finally { busy = false; }
}

function filtered() {
  const q = $('#q').value.trim().toLowerCase();
  const p = $('#fPlatform').value, s = $('#fStatus').value, c = $('#fCur').value, pk = $('#fPickup').value;
  const showC = $('#showCancelled').checked;
  const pending = (it) => it.status !== '已收貨' && it.status !== '已取消';
  let list = items.filter((it) => kindOf(it) === tab &&
    (showC || s === it.status || !INACTIVE.includes(it.status)) &&
    (!p || it.platform === p) && (!pk || pickupKey(it.delivery) === pk) && (!s || (s === '__pending' ? pending(it) : it.status === s)) && (!c || it.currency === c) &&
    (!q || [it.name, it.orderNo, it.notes, it.platform, it.delivery, it.link, it.orderUrl].join(' ').toLowerCase().includes(q)));
  const dl = (it) => (it.deadline ? it.deadline.slice(0, 10) + 'T' + (it.deadline.slice(11, 16) || '23:59') : '9999');
  const sort = $('#sort').value;
  list.sort((a, b) =>
    sort === 'total' ? total(b) - total(a) :
    sort === 'order' ? String(b.orderDate).localeCompare(String(a.orderDate)) :
    tab === 'wish' ? dl(a).localeCompare(dl(b)) || shipKey(a.shipDate).localeCompare(shipKey(b.shipDate)) :
    shipKey(a.shipDate).localeCompare(shipKey(b.shipDate)));
  return list;
}

function renderSummary() {
  const wishes = items.filter((i) => kindOf(i) === 'wish' && i.status === '想買');
  $('#wishCount').textContent = wishes.length || '';
  if (tab === 'wish') {
    const sums = {};
    for (const i of wishes) sums[i.currency] = (sums[i.currency] || 0) + i.price * i.qty;
    const soon = wishes.filter((i) => { const d = daysLeft(i.deadline); return d !== null && d <= 7 && deadlineMs(i.deadline) > Date.now(); }).length;
    $('#summary').innerHTML = `
      <div class="stat"><small>想預訂款數</small><b>${wishes.length}</b></div>
      <div class="stat"><small>7 日內截止</small><b>${soon}</b></div>
      <div class="stat"><small>預算（官方價）</small><b>${Object.entries(sums).map(([c, n]) => fmt(c, n)).join('<br>') || '—'}</b></div>
      <button type="button" class="stat statBtn ${$('#fStatus').value === '搶唔到' ? 'on' : ''}" data-showstatus="搶唔到"><small>😢 搶唔到（撳嚟睇）</small><b>${items.filter((i) => kindOf(i) === 'wish' && i.status === '搶唔到').length}</b></button>
      <button type="button" class="stat statBtn ${$('#fStatus').value === '已放棄' ? 'on' : ''}" data-showstatus="已放棄"><small>已放棄（撳嚟睇）</small><b>${items.filter((i) => kindOf(i) === 'wish' && i.status === '已放棄').length}</b></button>`;
    return;
  }
  const live = items.filter((i) => kindOf(i) === 'order' && i.status !== '已取消');
  const by = (cur) => {
    const l = live.filter((i) => i.currency === cur);
    return { n: l.reduce((a, i) => a + i.qty, 0), sum: l.reduce((a, i) => a + total(i), 0), orders: new Set(l.map((i) => i.platform + i.orderNo)).size };
  };
  const h = by('HKD'), j = by('JPY');
  const cancelled = items.filter((i) => kindOf(i) === 'order' && i.status === '已取消').length;
  const got = live.filter((i) => i.status === '已收貨').length;
  $('#summary').innerHTML = `
    <div class="stat"><small>港幣訂單（${h.orders} 張・${h.n} 件）</small><b>${fmt('HKD', h.sum)}</b></div>
    <div class="stat"><small>日圓訂單（${j.orders} 張・${j.n} 件）</small><b>${fmt('JPY', j.sum)}</b></div>
    <div class="stat"><small>已收貨 / 有效商品款數</small><b>${got} / ${live.length}</b></div>
    <div class="stat"><small>已取消款數</small><b>${cancelled}</b></div>`;
}

function render() {
  renderSummary();
  const list = filtered();
  $('#empty').hidden = list.length > 0;
  $('#empty').textContent = tab === 'wish' ? '未有想預訂嘅商品，撳上面「🔗 貼連結新增」加第一件。' : '沒有符合條件的商品';
  const el = $('#list');
  el.className = view === 'grid' ? 'grid' : '';
  if (view === 'grid') {
    el.innerHTML = list.map((it) => `
      <article class="card ${it.status === '已取消' ? 'cancelled' : ''} ${it.status === '已收貨' ? 'received' : ''} ${it.status === '已放棄' ? 'dropped' : ''} ${it.status === '搶唔到' ? 'failed' : ''}" data-id="${esc(it.id)}">
        <div class="pic">${it.photos.length ? `<div class="slides">${it.photos.map((src) => `<img src="${esc(src)}" alt="">`).join('')}</div>` : '尚無照片'}
          ${it.photos.length > 1 ? `<button type="button" class="nav prev" data-slide="-1" aria-label="上一張">‹</button><button type="button" class="nav next" data-slide="1" aria-label="下一張">›</button><span class="cnt">1 / ${it.photos.length}</span>` : ''}</div>
        <div class="body">
          ${kindOf(it) === 'wish' ? `
          <div class="tags">${badge(it)}${orderedBtn(it)}</div>
          <h3>${esc(it.name)}</h3>
          <div class="meta">${esc(it.platform)}</div>
          <div class="meta">${deadlineText(it)}</div>
          ${it.status === '搶唔到' ? `<div class="meta failNote">😢 ${it.failedAt ? esc(shortDate(it.failedAt)) + ' ' : ''}搶唔到</div>` : remindText(it)}
          <div class="meta">預計發售：${esc(it.shipDate || '—')}</div>
          <div class="price">${it.price ? fmt(it.currency, it.price) : '價錢未知'}</div>
          <div class="links">${shopLink(it)}${postLink(it)}</div>` : `
          <div class="tags">${badge(it)}${recvBtn(it)}</div>
          <h3>${esc(it.name)}</h3>
          <div class="meta">${esc(it.platform)}${it.orderNo ? ' ・ ' + esc(it.orderNo) : ''}</div>
          <div class="meta">預計發貨：${esc(it.shipDate || '—')}</div>
          <div class="price">${fmt(it.currency, total(it))}
            <span class="meta">（${fmt(it.currency, it.price)} × ${it.qty}${it.shipping ? ' + 運費 ' + fmt(it.currency, it.shipping) : ''}）</span></div>
          ${it.orderUrl || it.link ? `<div class="links">${shopLink(it)}${postLink(it)}</div>` : ''}`}
        </div>
      </article>`).join('');
  } else {
    el.innerHTML = `<div class="tableWrap"><table><thead><tr><th></th><th>商品</th><th>店舖 / 訂單</th><th>數量</th><th>總額</th><th>預計發貨</th><th>狀態</th></tr></thead><tbody>
      ${list.map((it) => `<tr class="row" data-id="${esc(it.id)}">
        <td>${it.photos[0] ? `<img loading="lazy" src="${esc(it.photos[0])}" alt="">` : ''}</td>
        <td>${esc(it.name)}</td><td>${esc(it.platform)}<br><span class="meta">${kindOf(it) === 'wish' ? deadlineText(it) : esc(it.orderNo)}</span></td>
        <td>${it.qty}</td><td>${kindOf(it) === 'wish' && !it.price ? '—' : fmt(it.currency, total(it))}</td><td>${esc(it.shipDate || '—')}</td>
        <td>${badge(it)} ${kindOf(it) === 'wish' ? orderedBtn(it) : recvBtn(it)}</td></tr>`).join('')}
      </tbody></table></div>`;
  }
  // filter option lists (for the current tab)
  const mine = items.filter((i) => kindOf(i) === tab);
  const plats = [...new Set(mine.map((i) => i.platform).filter(Boolean))].sort();
  const cur = $('#fPlatform').value;
  $('#fPlatform').innerHTML = '<option value="">全部店舖</option>' + plats.map((p) => `<option ${p === cur ? 'selected' : ''}>${esc(p)}</option>`).join('');
  const pickups = [...new Set(mine.map((i) => pickupKey(i.delivery)))].sort();
  const curPk = $('#fPickup').value;
  $('#fPickup').innerHTML = '<option value="">全部取貨地點</option>' + pickups.map((k) => `<option ${k === curPk ? 'selected' : ''}>${esc(k)}</option>`).join('');
  $('#platforms').innerHTML = plats.map((p) => `<option value="${esc(p)}">`).join('');
}

// ---------- editor ----------
function renderThumbs() {
  editing.photos = editing.photos || [];
  editing.orderShots = editing.orderShots || [];
  const thumbs = (list, kind) => list.map((src, i) =>
    `<div class="thumb"><img src="${esc(src)}" alt=""><button type="button" data-rm="${i}" data-kind="${kind}" title="移除">×</button></div>`).join('');
  $('#photoPreview').innerHTML = thumbs(editing.photos, 'photo');
  const shots = $('#shotPreview');
  if (shots) shots.innerHTML = thumbs(editing.orderShots, 'shot');
  $('#shotRead').hidden = !editing.orderShots.length;
}
const blankItem = (kind = tab) => ({ id: 'i' + Date.now() + Math.random().toString(36).slice(2, 6), kind, link: '', orderUrl: '', deadline: '', platform: '', orderNo: '', orderDate: '', name: '', qty: 1, currency: 'JPY', price: 0, shipping: 0, shipDate: '', delivery: '', status: kind === 'wish' ? '想買' : '已下單', notes: '', photos: [], orderShots: [] });
function openEditor(it, { isNew = !it, title } = {}) {
  editing = it ? JSON.parse(JSON.stringify(it)) : blankItem();
  $('#dlgTitle').textContent = title || (isNew ? '新增商品' : '商品詳情 / 編輯');
  $('#btnDelete').hidden = isNew;
  const f = $('#form');
  f.dataset.kind = kindOf(editing);
  f.status.innerHTML = statusesFor(kindOf(editing)).map((s) => `<option>${s}</option>`).join('');
  // date picker; an old free-text date (e.g. 「10月尾」) stays editable as text so it isn't wiped
  f.orderDate.type = !editing.orderDate || /^\d{4}-\d{2}-\d{2}$/.test(editing.orderDate) ? 'date' : 'text';
  for (const k of ['name', 'platform', 'orderNo', 'orderDate', 'shipDate', 'qty', 'currency', 'price', 'shipping', 'status', 'delivery', 'notes', 'link', 'orderUrl', 'deadline', 'remindAt']) f[k].value = editing[k] ?? '';
  f.deadline.value = (editing.deadline || '').slice(0, 10);
  f.deadlineTime.value = (editing.deadline || '').slice(11, 16);
  $('#shotStatus').hidden = true;
  renderThumbs();
  $('#dlg').showModal();
}

$('#form').addEventListener('submit', (e) => {
  if (e.submitter?.value !== 'ok') return;
  const f = $('#form');
  if (f.status.value === '已收貨' && editing.status !== '已收貨') editing.prevStatus = editing.status;
  Object.assign(editing, {
    name: f.name.value.trim(), platform: f.platform.value.trim(), orderNo: f.orderNo.value.trim(), orderDate: f.orderDate.value.trim(),
    shipDate: f.shipDate.value.trim(), qty: Math.max(1, +f.qty.value || 1), currency: f.currency.value, price: +f.price.value || 0,
    shipping: +f.shipping.value || 0, status: f.status.value, delivery: f.delivery.value.trim(), notes: f.notes.value,
    link: f.link.value.trim(), orderUrl: f.orderUrl.value.trim(), deadline: f.deadline.value ? f.deadline.value + (f.deadlineTime.value ? 'T' + f.deadlineTime.value.slice(0, 5) : '') : '', remindAt: f.remindAt.value.slice(0, 16),
  });
  queueSave(editing);
});
// Saves run one after another, so a batch of AI drafts uploads the shared order screenshots only once,
// and a slow phone connection never has several big uploads racing each other.
let saveChain = Promise.resolve(), saving = 0;
const shotMap = new Map(); // screenshot data: URL -> stored /photos/ path
function savingUi() {
  busy = saving > 0;
  const el = $('#saving');
  el.hidden = !saving;
  el.textContent = saving > 1 ? `儲存緊 ${saving} 件…請唔好離開或者重新整理` : '儲存緊…請唔好離開或者重新整理';
}
window.addEventListener('beforeunload', (e) => { if (saving) { e.preventDefault(); e.returnValue = ''; } });
function queueSave(draft) {
  saving++; savingUi();
  saveChain = saveChain.then(async () => {
    const sent = (draft.orderShots || []).map((x) => shotMap.get(x) || x);
    const body = { ...draft, orderShots: sent };
    for (let attempt = 0; ; attempt++) {
      try {
        const { item } = await api('PUT', '/api/items/' + encodeURIComponent(draft.id), body);
        sent.forEach((x, i) => { if (String(x).startsWith('data:') && item.orderShots?.[i]) shotMap.set(x, item.orderShots[i]); });
        const i = items.findIndex((x) => x.id === item.id);
        const moved = i >= 0 && kindOf(items[i]) === 'wish' && kindOf(item) === 'order';
        if (i >= 0) items[i] = item; else items.unshift(item);
        render();
        if (moved) alert('已經轉去「📦 我的訂單」。');
        return;
      } catch (err) {
        if (attempt < 2) { await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); continue; }
        showError(err);
        return;
      }
    }
  }).finally(() => { saving--; savingUi(); });
}
$('#btnCancel').onclick = () => $('#dlg').close();
$('#dlgX').onclick = () => $('#dlg').close();
$('#btnDelete').onclick = () => {
  if (!confirm('確定刪除這個商品記錄？')) return;
  const id = editing.id;
  $('#dlg').close();
  api('DELETE', '/api/items/' + encodeURIComponent(id)).then(() => {
    items = items.filter((x) => x.id !== id); render();
  }).catch(showError);
};
$('#photoFile').onchange = async (e) => {
  for (const file of e.target.files) {
    try { editing.photos.push(await resizeImage(file)); } catch { alert('無法讀取圖片：' + file.name); }
  }
  e.target.value = ''; renderThumbs();
};
$('#shotFile').onchange = async (e) => {
  editing.orderShots = editing.orderShots || [];
  const added = [];
  const files = [...e.target.files]; e.target.value = '';
  for (const img of await filesToImages(files, 1800, 12)) { editing.orderShots.push(img); added.push(img); }
  renderThumbs();
  if (added.length) readShots();
};
$('#shotRead').onclick = () => readShots();

// Read the order screenshots and fill in this item's order number, date and price.
async function readShots() {
  const target = editing;
  const f = $('#form');
  const st = $('#shotStatus'), btn = $('#shotRead');
  const shots = (target.orderShots || []).slice(-6);
  if (!shots.length) return;
  st.hidden = false; st.className = 'shotStatus busy'; st.textContent = '🔍 讀緊截圖，大約 10–30 秒…';
  btn.disabled = true;
  try {
    const images = await Promise.all(shots.map((p) => (String(p).startsWith('data:') ? p : toDataUrl(p))));
    const r = await api('POST', '/api/ai/receipt', { images, name: f.name.value.trim() });
    if (editing !== target || !$('#dlg').open) return; // editor moved on
    const line = r.lines?.find((l) => l.matchId === 'edit');
    const filled = [];
    const set = (k, v, label) => { if (v === '' || v == null) return; if (String(f[k].value) !== String(v)) { f[k].value = v; filled.push(label); } };
    set('orderNo', r.orderNo, '訂單編號');
    set('orderDate', /^\d{4}-\d{2}-\d{2}$/.test(r.orderDate) ? r.orderDate : '', '下單日期');
    if (!f.platform.value.trim() || /等$|\//.test(f.platform.value)) set('platform', r.platform, '店舖');
    if (line) {
      set('currency', r.currency, '幣別');
      set('price', line.price, '單價');
      set('qty', line.qty || 1, '數量');
    }
    const n = r.lines?.length || 0;
    if (r.shipping) {
      if (n <= 1) set('shipping', r.shipping, '運費');
      else if (!f.notes.value.includes('全單運費')) {
        f.notes.value = (f.notes.value ? f.notes.value.trim() + '\n' : '') + `全單運費 ${fmt(r.currency, r.shipping)}（${n} 件一齊寄）`;
        filled.push('備註（全單運費）');
      }
    }
    st.className = 'shotStatus ' + (line ? 'ok' : 'warn');
    st.textContent = (line ? `✅ 對到「${line.name}」` : '⚠️ 截圖入面搵唔到同名商品，只填咗訂單資料') +
      (filled.length ? `，已填：${filled.join('、')}。請檢查後按儲存。` : '，資料同而家一樣。') + (r.summary ? `\n${r.summary}` : '');
  } catch (err) {
    let msg = err.message || String(err);
    try { msg = JSON.parse(msg.replace(/^\d+ /, '')).error || msg; } catch { /* plain */ }
    st.className = 'shotStatus warn'; st.textContent = '讀唔到截圖：' + msg;
  } finally { btn.disabled = false; }
}
$('#photoFind').onclick = async () => {
  const f = $('#form');
  if (!f.name.value.trim()) { alert('請先填商品名稱'); return; }
  const btn = $('#photoFind');
  btn.disabled = true; btn.textContent = '搵緊…';
  try {
    const { photos } = await api('POST', '/api/ai/photos', { name: f.name.value.trim(), platform: f.platform.value.trim(), orderUrl: f.orderUrl.value.trim() });
    if (photos?.length) { editing.photos = photos; renderThumbs(); }
    else alert('搵唔到官方圖。');
  } catch (err) {
    let msg = err.message || String(err);
    try { msg = JSON.parse(msg.replace(/^\d+ /, '')).error || msg; } catch { /* plain */ }
    alert(msg);
  } finally { btn.disabled = false; btn.textContent = '搵官方圖'; }
};
$('#photoUrl').onclick = () => {
  const u = prompt('貼上圖片網址（https://…）');
  if (u && /^https?:\/\//.test(u.trim())) { editing.photos.push(u.trim()); renderThumbs(); }
};
$('#photoPreview').onclick = $('#shotPreview').onclick = (e) => {
  const rm = e.target.dataset.rm;
  if (rm !== undefined) {
    const list = e.target.dataset.kind === 'shot' ? editing.orderShots : editing.photos;
    list.splice(+rm, 1); renderThumbs(); return;
  }
  if (e.target.tagName === 'IMG') { $('#lbImg').src = e.target.src; $('#lightbox').showModal(); }
};
$('#lbClose').onclick = () => $('#lightbox').close();
$('#lightbox').onclick = (e) => { if (e.target.id !== 'lbImg') $('#lightbox').close(); };

// ---------- list interactions ----------
$('#list').addEventListener('error', (e) => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG') return;
  const slides = img.closest('.slides');
  img.remove();
  if (!slides) return;
  const left = slides.querySelectorAll('img').length;
  const cnt = slides.parentElement.querySelector('.cnt');
  if (!left) {
    slides.insertAdjacentHTML('afterend', '<span class="nophoto">圖片載入唔到</span>');
    slides.remove();
    if (cnt) cnt.remove();
    return;
  }
  if (cnt) cnt.textContent = `1 / ${left}`;
  else if (left > 1) slides.insertAdjacentHTML('afterend', `<span class="cnt">1 / ${left}</span>`);
}, true);
$('#list').onclick = (e) => {
  const nav = e.target.closest('[data-slide]');
  if (nav) {
    e.stopPropagation();
    const box = nav.parentElement.querySelector('.slides');
    box.scrollBy({ left: Number(nav.dataset.slide) * box.clientWidth, behavior: 'smooth' });
    return;
  }
  if (e.target.closest('a')) return; // links open in a new tab, not the editor
  const fb = e.target.closest('[data-failed]');
  if (fb) { e.stopPropagation(); toggleFailed(fb.dataset.failed); return; }
  const ob = e.target.closest('[data-ordered]');
  if (ob) { e.stopPropagation(); convertToOrder(ob.dataset.ordered); return; }
  const rb = e.target.closest('[data-recv]');
  if (rb) { e.stopPropagation(); toggleReceived(rb.dataset.recv); return; }
  const row = e.target.closest('[data-id]');
  if (row) openEditor(items.find((x) => x.id === row.dataset.id));
};
$('#btnAdd').onclick = () => openEditor();
$('#btnTg').onclick = async () => {
  try {
    const st = await api('GET', '/api/telegram');
    if (!st.configured) {
      alert('Telegram 通知未設定。\n\n1. 喺 Telegram 搵 @BotFather，傳 /newbot，跟指示改名，會收到一串 bot token。\n2. 喺 Railway 嘅 web 服務加變數 TELEGRAM_BOT_TOKEN = 嗰串 token。\n3. 部署好之後，喺 Telegram 打開你個 bot 撳「開始」，再返嚟撳呢個 🔔 測試。');
      return;
    }
    await api('POST', '/api/telegram/test');
    alert('已經傳咗一條測試訊息去你嘅 Telegram 🎉');
  } catch (err) {
    let msg = err.message || String(err);
    try { msg = JSON.parse(msg.replace(/^\d+ /, '')).error || msg; } catch { /* plain text */ }
    alert('Telegram：' + msg);
  }
};

// ---------- tabs ----------
function setTab(t) {
  tab = t;
  try { localStorage.setItem('tab', t); } catch { /* ignore */ }
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
  $('#aiFileBtn').hidden = t === 'wish';
  $('#btnLink').hidden = t !== 'wish';
  $('#btnCart').hidden = t !== 'wish';
  $('#receiptBtn').hidden = t !== 'wish';
  $('#fPickup').hidden = t === 'wish';
  $('#fStatus').innerHTML = '<option value="">全部狀態</option>' +
    (t === 'order' ? '<option value="__pending">未收貨（全部）</option>' : '') + statusesFor(t).map((s) => `<option>${s}</option>`).join('');
  $('#showCancelled').parentElement.lastChild.textContent = t === 'wish' ? ' 顯示搶唔到／已放棄' : ' 顯示已取消';
  $('#fStatus').value = t === 'order' ? '__pending' : ''; // orders open on 未收貨 by default
  $('#fPlatform').value = ''; $('#fPickup').value = '';
  render();
}
document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => setTab(b.dataset.tab));
// photo carousel: keep the "n / total" counter in step with swiping (scroll events don't bubble, so capture)
$('#summary').addEventListener('click', (e) => {
  const b = e.target.closest('[data-showstatus]');
  if (!b) return;
  const st = b.dataset.showstatus;
  $('#fStatus').value = $('#fStatus').value === st ? '' : st;
  render();
  $('#list').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('#list').addEventListener('scroll', (e) => {
  const box = e.target;
  if (!box.classList?.contains('slides')) return;
  const cnt = box.parentElement.querySelector('.cnt');
  if (cnt) cnt.textContent = `${Math.round(box.scrollLeft / box.clientWidth) + 1} / ${box.children.length}`;
}, true);

// ---------- AI: screenshot -> draft items ----------
let aiQueue = [];
function aiError(err) {
  $('#aiBusy').close();
  let msg = err.message || String(err);
  try { msg = JSON.parse(msg.replace(/^\d+ /, '')).error || msg; } catch { /* plain text */ }
  if (err instanceof TypeError) msg = '網絡斷咗（試咗 3 次都連唔到）。請轉用 Wi-Fi 或者訊號好啲嘅地方再試。';
  alert('AI 分析失敗：' + msg);
}
function startDrafts(result, extraPhotos, { asOrder = false } = {}) {
  if (!result.items?.length) { alert('AI 搵唔到商品資料。' + (result.summary || '')); return; }
  const total = result.items.length;
  aiQueue = result.items.map((d, i) => ({
    n: i + 1, total,
    item: {
      ...blankItem(d.kind), ...d, notes: d.notes || '',
      photos: d.photos || [],
      orderShots: asOrder ? extraPhotos : [],
    },
  }));
  alert(`AI 搵到 ${total} 件商品。\n${result.summary || ''}\n\n會逐件打開，請檢查資料，啱就按「儲存」，唔要就按「取消」。`);
  openNextDraft();
}
function openNextDraft() {
  const next = aiQueue.shift();
  if (!next) return;
  openEditor(next.item, { isNew: true, title: `AI 草稿 ${next.n}/${next.total}：檢查後按儲存` });
}
$('#dlg').addEventListener('close', () => { if (aiQueue.length) setTimeout(openNextDraft, 200); });
$('#aiFile').onchange = async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  $('#aiBusy').showModal();
  try {
    const images = await filesToImages(files, 1800);
    if (!images.length) { $('#aiBusy').close(); return; }
    const result = await api('POST', '/api/ai/parse', { images });
    $('#aiBusy').close();
    startDrafts(result, images, { asOrder: true });
  } catch (err) { aiError(err); }
};

// ---------- AI: link -> wishlist drafts ----------
$('#btnLink').onclick = () => { $('#linkForm').reset(); $('#linkDlg').showModal(); };
$('#linkCancel').onclick = () => $('#linkDlg').close();
$('#linkForm').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  const f = $('#linkForm');
  const link = f.link.value.trim(), hint = f.hint.value.trim(), files = [...f.shots.files].slice(0, 4);
  const sib = await pickSiblings(link); // other characters of the same series, if the user wants them
  $('#aiBusy').showModal();
  try {
    const images = await Promise.all(files.map((x) => resizeImage(x, 1600)));
    const result = await api('POST', '/api/ai/link', { link, images, hint });
    $('#aiBusy').close();
    if (sib.picked.length) addSiblingDrafts(result, link, sib);
    startDrafts(result, images);
  } catch (err) { aiError(err); }
});

// ---------- same series, other characters (each is its own product page) ----------
const lastBracket = (t) => (String(t || '').match(/[（(]([^（）()]*)[）)]\s*$/) || [])[1] || '';
async function pickSiblings(link) {
  const none = { picked: [], self: null };
  if (!/^https:\/\/[^/]+\/.*products\/[^/?#]+/.test(link)) return none;
  const busyTxt = $('#aiBusy').querySelector('b'); const old = busyTxt.textContent;
  busyTxt.textContent = '睇緊同系列仲有冇其他款…';
  $('#aiBusy').showModal();
  let r;
  try { r = await api('POST', '/api/shop/siblings', { url: link }); } catch { r = { items: [] }; }
  $('#aiBusy').close(); busyTxt.textContent = old;
  if (!r.items?.length) return none;
  const self = r.items.find((x) => x.self);
  const firstRel = r.items.findIndex((x) => x.related);
  $('#sibList').innerHTML = r.items.map((x, i) => `${i === firstRel ? '<p class="sibHead">同一批新品入面名好似嘅（可能同系列，想要先剔）</p>' : ''}
    <div class="cartRow"><label class="cartTap"><input type="checkbox" data-sib="${i}" ${x.related ? '' : 'checked'} ${x.self ? 'disabled' : ''}>
      ${x.image ? `<img src="${esc(x.image)}" alt="" loading="lazy">` : '<span class="noimg">🐰</span>'}
      <span class="cartName">${esc(x.title)}<small>${x.price ? fmt('JPY', x.price) : ''}${x.self ? ' ・ 你貼嘅連結' : ''}${x.available ? '' : ' ・ 而家未有貨'}</small></span>
    </label></div>`).join('');
  const count = () => { $('#sibGo').textContent = `加入 ${document.querySelectorAll('#sibList [data-sib]:checked').length} 款`; };
  count();
  $('#sibList').onchange = count;
  $('#sibDlg').showModal();
  return new Promise((resolve) => {
    const done = (all) => {
      $('#sibDlg').close();
      const picked = all ? [...document.querySelectorAll('#sibList [data-sib]:checked')].map((c) => r.items[+c.dataset.sib]).filter((x) => !x.self) : [];
      resolve({ picked, self });
    };
    $('#sibGo').onclick = (ev) => { ev.preventDefault(); done(true); };
    $('#sibOnly').onclick = $('#sibX').onclick = () => done(false);
    $('#sibDlg').oncancel = () => done(false);
  });
}
function addSiblingDrafts(result, link, { picked, self }) {
  const tpl = result.items[0] || { ...blankItem('wish'), name: self.title, platform: 'ちいかわマーケット' };
  if (!result.items.length) result.items.push(tpl);
  if (!tpl.orderUrl) tpl.orderUrl = link;
  const jp = /\.jp$/i.test(new URL(link).hostname);
  const selfChar = lastBracket(self.title);
  for (const s of picked) {
    const sChar = lastBracket(s.title);
    let name = s.title;
    if (tpl.name.includes(self.title)) name = tpl.name.replace(self.title, s.title);
    else if (selfChar && sChar && /[（(]/.test(tpl.name) && tpl.name.includes(selfChar)) name = tpl.name.replace(selfChar, sChar);
    result.items.push({
      ...tpl, name, orderUrl: s.url, photos: s.image ? [s.image] : [],
      price: s.price ?? tpl.price, currency: jp && s.price ? 'JPY' : tpl.currency,
      notes: [tpl.notes, `同系列另一款（由「${self.title}」嗰條連結搵到）`].filter(Boolean).join('\n'),
    });
  }
  result.summary = `${result.summary || ''}\n另外加咗同系列 ${picked.length} 款，會逐件打開俾你檢查。`.trim();
}
// ---------- buy all at once (Shopify cart link) ----------
// ちいかわぽけっと has no cart links, so its wishes stay out of the one-click list.
const isProductUrl = (u) => /^https:\/\/[^/]+\/.*products\/[^/?#]+/.test(u || '') && !/chiikawa-pocket-goods-store\.com/.test(u);
const cartChecked = () => [...document.querySelectorAll('#cartPick [data-cart]:checked, #latestPick [data-url]:checked')];
function cartCount() {
  const n = cartChecked().reduce((a, c) => a + (parseInt(c.closest('.cartRow').querySelector('.qty b').textContent, 10) || 1), 0);
  $('#cartGo').textContent = n ? `砌連結（${n} 件）` : '砌購物車連結';
  const boxes = document.querySelectorAll('#cartPick [data-cart]');
  $('#cartAll').textContent = boxes.length && cartChecked().length === boxes.length ? '全部唔揀' : '全選';
}
$('#btnCart').onclick = () => {
  const wishes = items.filter((i) => kindOf(i) === 'wish' && i.status === '想買' && isProductUrl(i.orderUrl));
  $('#cartPickHead').hidden = !wishes.length;
  $('#cartPick').innerHTML = wishes.length ? wishes.map((i) => cartRowHtml(i)).join('')
    : '<p class="meta" id="cartNone">想預訂入面未有 ちいかわマーケット 呢類商品連結。喺下面貼連結撳「＋ 加入」就得。</p>';
  $('#cartUrl').value = '';
  $('#latestBox').hidden = true; $('#latestPick').innerHTML = '';
  $('#cartResult').hidden = true; $('#cartResult').innerHTML = '';
  cartCount();
  $('#cartDlg').showModal();
  $('#cartForm').scrollTop = 0;
};
const cartRowHtml = (i, checked = false) => `
    <div class="cartRow">
      <label class="cartTap"><input type="checkbox" data-cart="${esc(i.id)}"${checked ? ' checked' : ''}>
        ${i.photos[0] ? `<img src="${esc(i.photos[0])}" alt="" loading="lazy">` : '<span class="noimg">🐰</span>'}
        <span class="cartName">${esc(i.name)}${i.deadline ? `<small>${esc(i.deadline.replace('T', ' '))} 截止</small>` : ''}</span>
      </label>
      <span class="qty"><button type="button" data-step="-1" aria-label="減少">−</button><b>${i.qty || 1}</b><button type="button" data-step="1" aria-label="增加">＋</button></span>
      <button type="button" class="cartDrop" data-drop="${esc(i.id)}" aria-label="冇興趣，移除：${esc(i.name)}" title="冇興趣，移除">✕</button>
    </div>`;
// 「✕」 on a row: not interested any more. The wish is marked 已放棄 (kept, and shown again with 「顯示搶唔到／已放棄」).
async function cartDrop(id, row) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  const name = it.name.length > 40 ? it.name.slice(0, 40) + '…' : it.name;
  if (!confirm(`對「${name}」冇興趣？\n會改做「已放棄」收埋，唔會再出現喺呢度；之後想買返，可以喺想預訂剔「顯示搶唔到／已放棄」搵返。`)) return;
  const before = it.status;
  it.status = '已放棄'; row.remove(); cartCount(); render();
  if (!document.querySelector('#cartPick .cartRow')) $('#cartPickHead').hidden = true;
  busy = true;
  try {
    const { item } = await api('PUT', '/api/items/' + encodeURIComponent(id), { ...it });
    Object.assign(it, item); render();
  } catch (e) { it.status = before; showError(e); refresh(); } finally { busy = false; }
}
async function cartAdd() {
  const url = $('#cartUrl').value.trim();
  if (!url) { $('#cartUrl').focus(); return; }
  if (/chiikawa-pocket-goods-store\.com/.test(url)) {
    alert('ちいかわぽけっと 用唔到「一次過買」：佢冇得一條連結放入購物車。\n請直接開商品頁，揀款式再撳「カートに入れる」。');
    window.open(url, '_blank', 'noopener');
    return;
  }
  const dup = items.find((x) => kindOf(x) === 'wish' && x.status !== '已放棄' && x.orderUrl === url);
  const btn = $('#cartAddBtn');
  btn.disabled = true; btn.textContent = '搵緊…';
  try {
    let it = dup;
    if (!it) {
      const r = await api('POST', '/api/cart', { lines: [{ url, qty: 1 }] });
      const f = r.items[0];
      if (!f?.ok) throw new Error(f?.error || '搵唔到商品');
      const host = new URL(url).hostname;
      const draft = { ...blankItem('wish'), name: f.title + (f.variantTitle ? `（${f.variantTitle}）` : ''),
        platform: host.endsWith('chiikawamarket.jp') ? 'ちいかわマーケット' : host, orderUrl: url,
        price: f.price || 0, photos: f.image ? [f.image] : [] };
      it = (await api('PUT', '/api/items/' + encodeURIComponent(draft.id), draft)).item;
      items.push(it);
      render();
    }
    const box = document.querySelector(`#cartPick [data-cart="${CSS.escape(it.id)}"]`);
    if (box) box.checked = true;
    else {
      $('#cartNone')?.remove();
      $('#cartPickHead').hidden = false;
      $('#cartPick').insertAdjacentHTML('beforeend', cartRowHtml(it, true));
    }
    $('#cartUrl').value = '';
    cartCount();
    const row = (box || $('#cartPick').lastElementChild).closest('.cartRow');
    row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1200);
  } catch (err) {
    let msg = err.message || String(err);
    try { msg = JSON.parse(msg.replace(/^\d+ /, '')).error || msg; } catch { /* plain */ }
    alert('加唔到：' + msg);
  } finally { btn.disabled = false; btn.textContent = '＋ 加入'; }
}
$('#cartAddBtn').onclick = cartAdd;
$('#cartUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); cartAdd(); } });
$('#cartClose').onclick = $('#cartX').onclick = () => $('#cartDlg').close();
$('#cartAll').onclick = () => {
  const boxes = [...document.querySelectorAll('#cartPick [data-cart]')];
  const on = cartChecked().length !== boxes.length;
  boxes.forEach((b) => { b.checked = on; });
  cartCount();
};
// 「📡 睇店舖最新上架」: today's new / restock collections and the newest products, to tick at a launch.
const yen = (n) => (n ? ` ¥${Number(n).toLocaleString('en-US')}` : '');
$('#latestBtn').onclick = async (ev) => {
  const typed = $('#cartUrl').value.trim();
  const shop = /^https?:\/\//.test(typed) ? typed : $('#latestShop').value;
  const btn = $('#latestBtn');
  btn.disabled = true; btn.textContent = '睇緊…';
  try {
    const r = await api('POST', '/api/shop/latest', { shop });
    if (!r.ok) throw new Error(r.error);
    const kept = new Set([...document.querySelectorAll('#latestPick [data-url]:checked')].map((c) => c.dataset.url));
    $('#latestHead').textContent = `最新上架（${r.shop}，${r.products.length} 件）`;
    $('#latestOnly').hidden = !!r.noCart;
    $('#latestPick').innerHTML = r.noCart ? r.products.map((p) => `
    <div class="cartRow linkRow">
      <a class="cartTap" href="${esc(p.url)}" target="_blank" rel="noopener">${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : '<span class="noimg">🐰</span>'}
        <span class="cartName">${esc(p.title)}<small>${p.price ? `¥${Number(p.price).toLocaleString('en-US')} ` : ''}開 ↗</small></span></a>
      ${wishByUrl(p.url) ? '<span class="wishAdded">★ 已加</span>'
        : `<button type="button" class="small wishAdd" data-wish="${esc(JSON.stringify({ url: p.url, title: p.title, image: p.image, price: p.price }))}">☆ 想預訂</button>`}
    </div>`).join('') || '<p class="meta">搵唔到商品。</p>' : r.products.map((p) => `
    <div class="cartRow${p.available ? '' : ' soldout'}">
      <label class="cartTap"><input type="checkbox" data-url="${esc(p.url)}"${kept.has(p.url) ? ' checked' : ''}>
        ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : '<span class="noimg">🐰</span>'}
        <span class="cartName"><em class="stock" title="${p.available ? '有貨' : '未開賣／冇貨'}">${p.available ? '✅' : '⏳'}</em>${p.tag ? `<span class="tag">${esc(p.tag)}</span>` : ''}${esc(p.title)}</span>
      </label>
      <span class="qty"><button type="button" data-step="-1" aria-label="減少">−</button><b>1</b><button type="button" data-step="1" aria-label="增加">＋</button></span>
      <a class="small" href="${esc(p.url)}" target="_blank" rel="noopener" aria-label="打開商品頁">↗</a>
    </div>`).join('') || '<p class="meta">搵唔到商品。</p>';
    $('#latestBox').hidden = false;
    if (!ev?.quiet) $('#latestBox').scrollIntoView({ block: 'start', behavior: 'smooth' });
    cartCount();
  } catch (err) {
    let msg = err.message || String(err);
    try { msg = JSON.parse(msg.replace(/^\d+ /, '')).error || msg; } catch { /* plain */ }
    alert('睇唔到：' + msg);
  } finally { btn.disabled = false; btn.textContent = '📡 再睇一次最新上架'; }
};
// 「🔄 重新整理」: launches often show the product page as not-for-sale first, then open it a moment later.
// Ask the shop again for every wish row (and the newest listings, if open) and show 有貨 / 未開賣 on each.
$('#cartRefresh').onclick = async () => {
  const btn = $('#cartRefresh');
  const rows = [...document.querySelectorAll('#cartPick [data-cart]')].map((c) => ({ c, url: items.find((x) => x.id === c.dataset.cart)?.orderUrl })).filter((r) => r.url);
  btn.disabled = true; btn.textContent = '睇緊…';
  try {
    const jobs = [];
    if (!$('#latestBox').hidden) jobs.push($('#latestBtn').onclick({ quiet: true }));
    if (rows.length) {
      jobs.push(api('POST', '/api/cart', { lines: rows.map((r) => ({ url: r.url, qty: 1 })) }).then((r) => {
        r.items.forEach((it, k) => {
          const name = rows[k].c.closest('.cartRow').querySelector('.cartName');
          let tag = name.querySelector('.stock');
          if (!tag) { tag = document.createElement('em'); name.prepend(tag); }
          const ok = it.ok && it.available !== false;
          tag.className = 'stock ' + (ok ? 'ok' : 'no');
          name.closest('.cartRow').classList.toggle('soldout', !ok);
          tag.textContent = !it.ok ? '❌' : it.available === false ? '⏳' : '✅';
          tag.title = !it.ok ? '搵唔到' : it.available === false ? '未開賣／冇貨' : '有貨';
        });
      }));
    }
    await Promise.all(jobs);
    const t = new Date().toTimeString().slice(0, 8);
    btn.textContent = `🔄 ${t}`;
  } catch (err) { alert('重新整理唔到：' + (err.message || err)); btn.textContent = '🔄 重新整理'; } finally { btn.disabled = false; }
};
$('#latestOnly').onclick = () => {
  const on = $('#latestBox').classList.toggle('onlyStock');
  $('#latestOnly').textContent = on ? '顯示全部' : '只睇有貨';
};
const wishByUrl = (url) => items.find((x) => kindOf(x) === 'wish' && x.status !== '已放棄' && (x.orderUrl || '').replace(/\/$/, '') === url.replace(/\/$/, ''));
// 「☆ 加入想預訂」 on a ちいかわぽけっと row: save it as a wish so reminders and launch links cover it.
async function addWishFromLatest(btn) {
  const p = JSON.parse(btn.dataset.wish);
  if (wishByUrl(p.url)) { btn.outerHTML = '<span class="wishAdded">★ 已加</span>'; return; }
  btn.disabled = true; btn.textContent = '加緊…';
  const draft = { ...blankItem('wish'), name: p.title, platform: 'ちいかわぽけっとグッズストア', orderUrl: p.url,
    price: p.price || 0, photos: p.image ? [p.image] : [] };
  try {
    const { item } = await api('PUT', '/api/items/' + encodeURIComponent(draft.id), draft);
    items.push(item); render();
    btn.outerHTML = '<span class="wishAdded">★ 已加</span>';
  } catch (err) { btn.disabled = false; btn.textContent = '☆ 想預訂'; showError(err); }
}
$('#latestPick').addEventListener('click', (e) => {
  const w = e.target.closest('[data-wish]');
  if (w) { addWishFromLatest(w); return; }
  const b = e.target.closest('[data-step]');
  if (!b) return;
  const n = b.parentElement.querySelector('b');
  n.textContent = Math.max(1, Math.min(99, (parseInt(n.textContent, 10) || 1) + Number(b.dataset.step)));
  b.closest('.cartRow').querySelector('[data-url]').checked = true;
  cartCount();
});
$('#latestPick').addEventListener('change', cartCount);
$('#cartPick').addEventListener('click', (e) => {
  const drop = e.target.closest('[data-drop]');
  if (drop) { cartDrop(drop.dataset.drop, drop.closest('.cartRow')); return; }
  const b = e.target.closest('[data-step]');
  if (!b) return;
  const n = b.parentElement.querySelector('b');
  n.textContent = Math.max(1, Math.min(99, (parseInt(n.textContent, 10) || 1) + Number(b.dataset.step)));
  b.closest('.cartRow').querySelector('[data-cart]').checked = true;
  cartCount();
});
$('#cartPick').addEventListener('change', cartCount);
$('#cartForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const lines = cartChecked().map((c) => ({
    url: c.dataset.url || items.find((x) => x.id === c.dataset.cart)?.orderUrl,
    qty: c.closest('.cartRow').querySelector('.qty b').textContent,
  })).filter((l) => l.url);
  if (!lines.length) { alert('請剔選最少一件商品'); return; }
  const out = $('#cartResult');
  out.hidden = false;
  out.innerHTML = '<p class="cartWait"><span class="spinner small"></span>搵緊商品資料…</p>';
  $('#cartForm').scrollTop = 0;
  $('#cartGo').disabled = true;
  try {
    const r = await api('POST', '/api/cart', { lines });
    const notYet = r.items.some((it) => it.ok && it.available === false);
    out.innerHTML =
      r.carts.map((c) => `<a class="cartOpen" href="${esc(c.url)}" target="_blank" rel="noopener">🛒 打開付款頁（${c.count} 件）<small>${esc(c.shop)}</small></a>
        <button type="button" class="small cartCopy" data-copy="${esc(c.url)}">複製連結</button>`).join('') +
      (notYet ? '<p class="cartNote">⏳ 有啲商品顯示「未開賣」——開賣前係正常嘅，到鐘再撳上面個掣就得。</p>' : '') +
      '<ul class="cartList">' + r.items.map((it) => it.ok
        ? `<li>${it.image ? `<img src="${esc(it.image)}" alt="" loading="lazy">` : '<span class="noimg">🐰</span>'}
            <span class="cartName">${esc(it.title)}${it.variantTitle ? `<small>款式：${esc(it.variantTitle)}${it.manyVariants ? '（有幾款，請喺付款頁核對）' : ''}</small>` : ''}</span>
            <span class="cartMeta">× ${it.qty}${it.available === false ? '<em>未開賣</em>' : ''}</span></li>`
        : `<li class="bad"><span class="noimg">❌</span><span class="cartName">${esc(it.error)}<small>${esc(it.url || '')}</small></span></li>`).join('') + '</ul>';
  } catch (err) { out.innerHTML = `<p class="cartNote bad">❌ ${esc(err.message || err)}</p>`; }
  $('#cartGo').disabled = false;
  $('#cartForm').scrollTop = 0;
});
$('#cartResult').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = '已複製 ✓'; } catch { prompt('複製呢條連結：', b.dataset.copy); }
});

// ---------- one receipt -> several wishlist items become orders ----------
let rcpt = null; // { r, images }
const liveWishes = () => items.filter((i) => kindOf(i) === 'wish' && i.status !== '已放棄');  // 搶唔到 included: a receipt may prove it was bought after all
$('#receiptFile').onchange = async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length) return;
  const busyTxt = $('#aiBusy').querySelector('b'); const old = busyTxt.textContent;
  busyTxt.textContent = 'AI 讀緊收據，對返你嘅想預訂商品…';
  $('#aiBusy').showModal();
  try {
    const images = await filesToImages(files, 1800);
    if (!images.length) { $('#aiBusy').close(); return; }
    const r = await api('POST', '/api/ai/receipt', { images, candidates: liveWishes().map((i) => ({ id: i.id, name: i.name, platform: i.platform })) });
    $('#aiBusy').close();
    if (!r.lines?.length) { alert('收據入面搵唔到商品。' + (r.summary || '')); return; }
    autoMatch(r.lines);
    rcpt = { r, images };
    openReceipt();
  } catch (err) { aiError(err); } finally { busyTxt.textContent = old; }
};
// backup for lines the AI left unmatched: same name once shop prefixes / brackets / spaces are dropped
const normName = (s) => String(s || '').normalize('NFKC').replace(/[<＜][^>＞]*[>＞]/g, '').replace(/\d{4}年\d{1,2}月(発売|発送)?予定/g, '')
  .replace(/[【】\[\]「」『』()（）\s・･]/g, '').toLowerCase();
// Same product: equal once normalised, or one name is the other plus a translation tacked on the end.
function sameName(a, b) {
  a = normName(a); b = normName(b);
  return a.length >= 6 && b.length >= 6 && (a === b || a.startsWith(b) || b.startsWith(a));
}
// Orders already bought (not cancelled) with this name: buying the same item again on another receipt
// copies that order's name, photos and links into a new order ("copy:<id>").
const boughtLike = (name) => items.filter((x) => kindOf(x) === 'order' && x.status !== '已取消' && sameName(x.name, name));
function autoMatch(lines) {
  const used = new Set(lines.map((l) => l.matchId).filter(Boolean));
  for (const l of lines) {
    if (l.matchId) continue;
    const w = liveWishes().find((x) => !used.has(x.id) && sameName(x.name, l.name));
    if (w) { l.matchId = w.id; used.add(w.id); continue; }
    const o = boughtLike(l.name)[0];
    if (o) l.matchId = 'copy:' + o.id;
  }
}
function rcptRowHtml(line, i) {
  const w = items.find((x) => x.id === String(line.matchId || '').replace(/^copy:/, ''));
  const bought = boughtLike(line.name);
  const opts = '<option value="">➕ 想預訂冇呢件：新增做新訂單</option>' +
    liveWishes().map((x) => `<option value="${esc(x.id)}" ${x.id === line.matchId ? 'selected' : ''}>對返：${esc(x.name.slice(0, 60))}</option>`).join('') +
    (bought.length ? `<optgroup label="已經買過（照抄相同資料開新訂單）">${bought.map((x) => `<option value="copy:${esc(x.id)}" ${'copy:' + x.id === line.matchId ? 'selected' : ''}>🔁 再買：${esc(x.name.slice(0, 50))}${x.orderNo ? `（${esc(x.orderNo)}）` : ''}</option>`).join('')}</optgroup>` : '');
  return `<div class="cartRow rcptRow" data-i="${i}">
    <label class="cartTap"><input type="checkbox" data-rc="${i}" ${line.pick !== false ? 'checked' : ''}>
      ${w?.photos?.[0] ? `<img src="${esc(w.photos[0])}" alt="" loading="lazy">` : '<span class="noimg">🧾</span>'}
      <span class="cartName">${esc(line.name)}<small>${fmt(rcpt.r.currency, line.price)} × ${line.qty}</small></span>
    </label>
    <select data-rm="${i}" aria-label="對應嘅想預訂商品">${opts}</select>
  </div>`;
}
function rcptCount() {
  const n = document.querySelectorAll('#rcptList [data-rc]:checked').length;
  $('#rcptGo').textContent = n ? `確認落單（${n} 件）` : '確認落單';
}
function openReceipt() {
  const { r } = rcpt;
  $('#rcptInfo').innerHTML = `<div class="rcptInfo"><b>${esc(r.platform || '收據')}</b>${r.orderNo ? ` ・ 訂單 ${esc(r.orderNo)}` : ''}${r.orderDate ? ` ・ ${esc(r.orderDate)}` : ''}${r.shipping ? ` ・ 運費 ${fmt(r.currency, r.shipping)}（記喺第一件）` : ''}</div>` +
    (r.summary ? `<p class="cartNote">${esc(r.summary)}</p>` : '');
  $('#rcptList').innerHTML = r.lines.map(rcptRowHtml).join('');
  rcptCount();
  $('#rcptDlg').showModal();
  $('#rcptForm').scrollTop = 0;
}
$('#rcptList').addEventListener('change', (e) => {
  const sel = e.target.closest('[data-rm]');
  if (sel) {
    const i = +sel.dataset.rm;
    rcpt.r.lines[i].matchId = sel.value;
    // the same wish item can only be used once
    if (sel.value && !sel.value.startsWith('copy:')) rcpt.r.lines.forEach((l, j) => { if (j !== i && l.matchId === sel.value) l.matchId = ''; });
    document.querySelectorAll('#rcptList [data-rc]').forEach((c, j) => { rcpt.r.lines[j].pick = c.checked; });
    rcpt.r.lines[i].pick = true;
    $('#rcptList').innerHTML = rcpt.r.lines.map(rcptRowHtml).join('');
  }
  rcptCount();
});
$('#rcptCancel').onclick = $('#rcptX').onclick = () => $('#rcptDlg').close();
$('#rcptForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const { r, images } = rcpt;
  const picked = [...document.querySelectorAll('#rcptList [data-rc]:checked')].map((c) => r.lines[+c.dataset.rc]);
  if (!picked.length) { alert('請剔最少一件'); return; }
  const btn = $('#rcptGo'); btn.disabled = true;
  busy = true;
  let shots = null, done = 0;
  try {
    for (const [k, line] of picked.entries()) {
      btn.textContent = `儲存緊 ${k + 1}/${picked.length}…`;
      const src = String(line.matchId || '').startsWith('copy:') && items.find((x) => 'copy:' + x.id === line.matchId);
      const base = src
        ? { ...blankItem('order'), name: src.name, platform: src.platform, orderUrl: src.orderUrl || '', link: src.link || '', photos: [...(src.photos || [])],
            delivery: src.delivery || '', shipDate: src.shipDate || '', currency: src.currency }
        : items.find((x) => x.id === line.matchId) || { ...blankItem('order'), name: line.name };
      const draft = {
        ...base, kind: 'order', status: '已下單',
        orderNo: r.orderNo || base.orderNo || '', orderDate: /^\d{4}-\d{2}-\d{2}$/.test(r.orderDate) ? r.orderDate : hkToday(),
        platform: r.platform || base.platform || '', currency: r.currency || base.currency, price: line.price, qty: line.qty || 1,
        shipping: k === 0 ? (r.shipping || 0) : 0,
        orderShots: [...(base.orderShots || []), ...(shots || images)],
        notes: picked.length > 1 && r.orderNo ? [base.notes, `同一張單 ${r.orderNo} 共 ${picked.length} 件${r.shipping ? `，全單運費 ${fmt(r.currency, r.shipping)} 記喺第一件` : ''}`].filter(Boolean).join('\n') : base.notes || '',
      };
      const { item } = await api('PUT', '/api/items/' + encodeURIComponent(draft.id), draft);
      if (!shots) shots = (item.orderShots || []).slice(-images.length); // reuse the stored files for the other items
      const i = items.findIndex((x) => x.id === item.id);
      if (i >= 0) items[i] = item; else items.unshift(item);
      done++;
    }
    $('#rcptDlg').close();
    render();
    alert(`已經將 ${done} 件轉做訂單，喺「📦 我的訂單」度。`);
  } catch (err) {
    render();
    showError(err);
    alert(`做咗 ${done} 件，之後嗰件出錯。可以再試一次（已做嘅唔會重複，因為佢哋已經唔喺想預訂）。`);
    $('#rcptDlg').close();
  } finally { busy = false; btn.disabled = false; rcptCount(); }
});

for (const id of ['#q', '#fPlatform', '#fPickup', '#fStatus', '#fCur', '#sort', '#showCancelled']) $(id).addEventListener('input', render);
document.querySelectorAll('.view button').forEach((b) => b.onclick = () => {
  view = b.dataset.view;
  document.querySelectorAll('.view button').forEach((x) => x.classList.toggle('on', x === b));
  render();
});

// ---------- backup ----------
const toDataUrl = async (src) => {
  const blob = await (await fetch(src)).blob();
  return new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
};
$('#btnExport').onclick = async () => {
  // embed uploaded photos so the backup file is self-contained
  const out = await Promise.all(items.map(async (it) => ({
    ...it,
    photos: await Promise.all((it.photos || []).map((p) => (p.startsWith('/photos/') ? toDataUrl(p).catch(() => p) : p))),
    orderShots: await Promise.all((it.orderShots || []).map((p) => (String(p).startsWith('/photos/') ? toDataUrl(p).catch(() => p) : p))),
  })));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
  a.download = `預訂商品備份-${new Date().toISOString().slice(0, 10)}.json`;
  a.click(); URL.revokeObjectURL(a.href);
};
$('#fileImport').onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data)) throw 0;
    if (!confirm(`匯入 ${data.length} 筆資料，會取代目前所有記錄，確定？`)) return;
    items = (await api('PUT', '/api/items', data.map((d) => ({ photos: [], orderShots: [], notes: '', ...d })))).items;
    render();
  } catch { alert('備份檔格式不正確'); }
};

// ---------- init ----------
(async () => {
  setTab(tab);
  await refresh();
  // keep every device in sync
  setInterval(refresh, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  $('#dlg').addEventListener('close', () => setTimeout(refresh, 500));
})();
})();
