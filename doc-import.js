/* 拖入 PDF／文字檔 → 在瀏覽器內抽出文字填進 #rawText，並預覽原檔。
   原檔不會上傳；只有文字框的內容會隨「AI 自動解析」送出。
   依賴 index.html 的 updateAnalyzeBtn / showStatus；pdf.js 只在第一次拖入 PDF 時載入。 */
(function (root) {
  'use strict';

  const PDFJS_DIR = new URL('vendor/pdfjs/', document.baseURI).href;
  // /api/claude 整包上限 1,000,000 字元，圖片預算 850,000；文字留 100,000，其餘給 prompt 與核對用的 JSON
  const MAX_CHARS = 100000;
  const MAX_FILE  = 60 * 1024 * 1024;
  const MIN_PAGE_CHARS = 40;            // 一頁少於這個字數視為沒有文字層（掃描頁或整頁圖）

  const $ = id => document.getElementById(id);
  let seq = 0;                          // 每次匯入／清除遞增，讓較舊的非同步結果作廢
  let busy = false;
  let doc = null;                       // { name, url, doi, filled, refs }
  let docText = '';                     // 文字框裡由檔案填入的內容；不同就代表使用者改過或自己打的
  let pdfjsPromise = null;

  const extOf = f => (/\.([a-z0-9]+)$/i.exec(f.name || '') || [])[1]?.toLowerCase() || '';
  const isPdf = f => f.type === 'application/pdf' || extOf(f) === 'pdf';
  const isTxt = f => ['txt', 'text', 'md'].includes(extOf(f)) || f.type === 'text/plain';
  const isImg = f => (f.type || '').startsWith('image/');

  /* ── 純文字處理（不碰 DOM） ── */
  function decodeText(buf) {
    const b = new Uint8Array(buf);
    const dec = (enc, fatal) => new TextDecoder(enc, { fatal }).decode(b);
    if (b[0] === 0xFF && b[1] === 0xFE) return { text: dec('utf-16le'), enc: 'UTF-16' };
    if (b[0] === 0xFE && b[1] === 0xFF) return { text: dec('utf-16be'), enc: 'UTF-16' };
    try { return { text: dec('utf-8', true), enc: 'UTF-8' }; } catch { /* 不是 UTF-8 */ }
    // 同一串位元組常常 Big5 和 GBK 都解得開，用常見字出現次數判斷哪個才是對的
    const common = /[，。、的是在不了有和人中大上我以要他用這為個國時來們與这为个国时来们与]/g;
    const best = [['big5', 'Big5'], ['gb18030', 'GB18030']].map(([enc, label]) => {
      try { const text = dec(enc, true); return { text, enc: label, score: (text.match(common) || []).length }; }
      catch { return null; }
    }).filter(Boolean).sort((x, y) => y.score - x.score)[0];
    if (!best) throw new Error('無法判斷文字編碼，請另存成 UTF-8 再試');
    return best;
  }

  const cleanText = s => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  // 去掉每頁重複出現的頁首頁尾（只看每頁最前、最後 3 行；數字視為相同，頁碼才比得到）
  function stripRunningLines(pages) {
    const lines = pages.map(p => p.split('\n').map(l => l.trim()).filter(Boolean));
    if (lines.length < 3) return lines.map(l => l.join('\n'));
    const key  = l => l.replace(/\d+/g, '#').replace(/\s+/g, ' ');
    const edge = (i, n) => i < 3 || i >= n - 3;
    const count = new Map();
    for (const ls of lines) {
      const seen = new Set(ls.filter((_, i) => edge(i, ls.length)).map(key));
      seen.forEach(k => count.set(k, (count.get(k) || 0) + 1));
    }
    const need = Math.max(3, Math.ceil(lines.length * 0.4));
    return lines.map(ls => ls.filter((l, i) => !(edge(i, ls.length) && count.get(key(l)) >= need)).join('\n'));
  }

  // 拿掉參考文獻。Nature 系列的 Methods 排在參考文獻後面，所以遇到下一個章節標題就停，不直接砍到底。
  function splitReferences(text) {
    const lines = text.split('\n');
    const NO = '(?:\\d+\\.?\\s*)?';
    const head = new RegExp(`^${NO}(references(?: and notes)?|bibliography|literature cited|參考文獻|參考資料|参考文献)\\s*[:：]?$`, 'i');
    const next = new RegExp(`^${NO}(online methods|methods|materials and methods|star\\s*★?\\s*methods|extended data.*|supplementary (?:materials?|information)|supporting information|acknowledge?ments?|author contributions|appendix.*|results|discussion|conclusions?|(?:figure|table) legends?|figures?|tables?|data availability.*|code availability.*|funding.*|competing interests?|conflicts? of interest|about the authors?|附錄.*|致謝|作者簡介|討論|結論|圖說|[一二三四五六七八九十]+、.{1,30})\\s*[:：]?$`, 'i');
    const lettered = /^[A-C]\.\s+[A-Z][A-Za-z-]+(?: [A-Za-z-]+)+$/;      // 附錄標題，如「A. Object Detection Baselines」
    let start = -1;
    lines.forEach((l, i) => { if (i > lines.length * 0.3 && head.test(l.trim())) start = i; });
    if (start < 0) return { body: text, refs: '' };
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) if (next.test(lines[i].trim()) || lettered.test(lines[i].trim())) { end = i; break; }
    // 切掉的比例太大多半是判斷錯了，寧可全部保留
    if (lines.slice(start, end).join('').length > text.length * 0.5) return { body: text, refs: '' };
    return {
      body: lines.slice(0, start).concat(lines.slice(end)).join('\n').trim(),
      refs: lines.slice(start, end).join('\n').trim(),
    };
  }

  // 只在「剛好一個」時採用；第一頁有多個 DOI 時分不出哪個是本文，寧可留給 AI 或人填
  function findDoi(text) {
    let unsure = false;
    const hits = [...text.matchAll(/\b10\.\d{4,9}\/[-._;()\/:A-Z0-9]+/gi)].map(m => {
      let d = m[0];
      const rest = text.slice(m.index + d.length);
      // 被換行截斷，或後面黏到別的字（2649-2Received）：不完整的 DOI 會連到別處，不採用
      if ((/[-._\/]$/.test(d) && /^\s*\n/.test(rest)) || /^\n\d/.test(rest) || /\d[A-Za-z]{3,}[^A-Za-z0-9]*$/.test(d)) unsure = true;
      d = d.replace(/[.,;:]+$/, '');
      while (d.endsWith(')') && d.split(')').length > d.split('(').length) d = d.slice(0, -1).replace(/[.,;:]+$/, '');
      return d;
    });
    const uniq = [...new Map(hits.map(d => [d.toLowerCase(), d])).values()];
    return !unsure && uniq.length === 1 ? uniq[0] : '';
  }

  const badRatio = s => s ? (s.match(/[\uE000-\uF8FF\uFFFD\u0000-\u0008]/g) || []).length / s.length : 0;

  /* ── PDF ── */
  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(PDFJS_DIR + 'pdf.min.mjs').then(m => {
        m.GlobalWorkerOptions.workerSrc = PDFJS_DIR + 'pdf.worker.min.mjs';
        return m;
      }).catch(e => { pdfjsPromise = null; console.error(e); throw new Error('PDF 讀取元件載入失敗，請重新整理網頁再試'); });
    }
    return pdfjsPromise;
  }

  async function readPdf(buf, onPage, alive) {
    const pdfjs = await loadPdfjs();
    const task = pdfjs.getDocument({ data: new Uint8Array(buf), cMapUrl: PDFJS_DIR + 'cmaps/', cMapPacked: true });
    try {
      let pdf;
      try { pdf = await task.promise; }
      catch (e) {
        if (e?.name === 'PasswordException') throw new Error('這份 PDF 有密碼保護，請先解除密碼再拖入');
        throw new Error('這份 PDF 打不開，檔案可能損壞');
      }
      const pages = [];
      for (let i = 1; i <= pdf.numPages && alive(); i++) {
        const page = await pdf.getPage(i);
        const tc = await page.getTextContent();
        pages.push(tc.items.map(x => (x.str || '') + (x.hasEOL ? '\n' : '')).join(''));
        page.cleanup();
        onPage(i, pdf.numPages);
      }
      return pages;
    } finally { task.destroy(); }
  }

  /* ── 畫面 ── */
  function note(msg, kind) {
    const el = $('docNote');
    el.textContent = msg;
    el.className = 'doc-note' + (kind ? ' ' + kind : '');
    el.style.display = msg ? 'block' : 'none';
  }

  function setBusy(on) { busy = on; $('rawText').readOnly = on; updateAnalyzeBtn(); }

  function dropDoc() {
    if (doc?.url) URL.revokeObjectURL(doc.url);
    doc = null;
    $('docFrame').removeAttribute('src');
    $('docFrame').style.display = 'none';
    $('docBox').style.display = 'none';
    $('docRefsBtn').style.display = 'none';
  }

  function showPreview(name, blob, inline) {
    doc.url = URL.createObjectURL(blob);
    $('docName').textContent = name;
    $('docOpen').href = doc.url;
    $('docBox').style.display = 'block';
    // 手機瀏覽器多半不能在頁面裡嵌 PDF，只留「新分頁開啟」
    if (inline) { $('docFrame').src = doc.url; $('docFrame').style.display = 'block'; }
  }

  function setText(text) {
    $('rawText').value = text;
    doc.filled = docText = text;
    updateAnalyzeBtn();
  }

  async function importFile(file) {
    if (file.size > MAX_FILE) return note('檔案超過 60 MB，請先壓縮或只留需要的頁數。', 'warn');
    const cur = $('rawText').value;
    // 文字框是空的、或還是上一份檔案原封不動的內容才直接換掉；使用者自己打的字要先問
    // 匯入途中再拖一份時，前一次已經問過，不重複問
    const own = !!cur.trim() && cur !== docText;
    if (own && !busy && !confirm('文字框已有內容，要換成這份檔案的文字嗎？')) return;

    const my = ++seq;
    const alive = () => my === seq;
    // 讀取失敗：使用者自己的文字留著，上一份檔案的文字清掉，免得誤以為是這份的
    const keepOwn = () => { if (!own) $('rawText').value = docText = ''; };
    dropDoc();
    setBusy(true);
    note(`讀取「${file.name}」…`);
    try {
      const buf = await file.arrayBuffer();
      let body, refs = '', doi = '', info, blob, warn = '', failed = '';
      if (isPdf(file)) {
        blob = new Blob([buf], { type: 'application/pdf' });   // 先複製，pdf.js 會把 buf 轉移給 worker
        const raw = await readPdf(buf, (i, n) => { if (alive()) note(`讀取「${file.name}」第 ${i}／${n} 頁…`); }, alive);
        if (!alive()) return;
        const empty = raw.map((t, i) => t.replace(/\s/g, '').length < MIN_PAGE_CHARS ? i + 1 : 0).filter(Boolean);
        if (empty.length === raw.length) failed = '這份 PDF 是掃描檔（整份都是圖片），抽不出文字。請把需要的頁面截圖，拖到上方讓 AI 讀圖。';
        else if (badRatio(raw.join('')) > 0.05) failed = '這份 PDF 的字型抽出來是亂碼。請把需要的頁面截圖，拖到上方讓 AI 讀圖。';
        else {
          if (empty.length) warn = `第 ${empty.join('、')} 頁幾乎沒有文字（可能是圖片），內容沒有讀到。`;
          doi = findDoi(raw[0]);
          ({ body, refs } = splitReferences(cleanText(stripRunningLines(raw).join('\n'))));
          info = `${raw.length} 頁`;
        }
      } else {
        const t = decodeText(buf);
        body = cleanText(t.text);
        blob = new Blob([t.text], { type: 'text/plain;charset=utf-8' });
        doi = findDoi(body.slice(0, 1500));               // 只看開頭，內文引用的 DOI 不算
        info = t.enc;
        if (!body) failed = '這個文字檔是空的。';
      }
      if (!alive()) return;

      doc = { name: file.name, doi, refs, filled: '' };
      showPreview(file.name, blob, !isPdf(file) || navigator.pdfViewerEnabled === true);
      if (failed) { keepOwn(); return note(failed, 'warn'); }

      // DOI 常印在頁尾，會跟著頁尾被拿掉；補回開頭讓 AI 讀得到，也讓 fillUrl 能確認還是同一篇
      if (doi && !body.includes(doi)) body = `DOI: ${doi}\n${body}`;
      const total = body.length;
      if (total > MAX_CHARS) {
        body = body.slice(0, MAX_CHARS);
        warn += `全文 ${total.toLocaleString()} 字太長，只取前 ${MAX_CHARS.toLocaleString()} 字。`;
      }
      setText(body);
      if (refs && body.length + refs.length + 2 <= MAX_CHARS) $('docRefsBtn').style.display = '';
      note(`已填入 ${body.length.toLocaleString()} 字（${info}）` + (refs ? `，已略過參考文獻（${refs.length.toLocaleString()} 字）` : '') +
           (doi ? `，DOI：${doi}` : '') + '。可先刪改再按「AI 自動解析」。' + (warn ? '\n⚠️ ' + warn : ''), warn ? 'warn' : 'ok');
    } catch (e) {
      if (!alive()) return;
      console.error(e);
      keepOwn();
      note(e.message || '讀取失敗', 'warn');
    } finally {
      if (alive()) setBusy(false);
    }
  }

  // 加在文末，保留使用者已經做的刪改
  function restoreRefs() {
    if (!doc?.refs) return;
    const untouched = $('rawText').value === docText;
    $('rawText').value = $('rawText').value.trimEnd() + '\n\n' + doc.refs;
    if (untouched) docText = $('rawText').value;
    doc.refs = '';
    $('docRefsBtn').style.display = 'none';
    updateAnalyzeBtn();
    note('已把參考文獻加回文末。', 'ok');
  }

  /* 拖放與選檔的共同入口：圖片走原本流程，PDF／文字檔走這裡 */
  function handle(files, addImage, locked) {
    const all = Array.from(files || []);
    if (locked && all.length) return showStatus('正在解析這一篇，完成後再放入檔案', 'info');
    all.filter(isImg).forEach(addImage);
    const docs = all.filter(f => !isImg(f) && (isPdf(f) || isTxt(f)));
    const bad  = all.filter(f => !isImg(f) && !docs.includes(f));
    if (bad.length) showStatus(`不支援「${bad[0].name}」，請改用 PDF、txt 或圖片（Word 可另存成 PDF）`, 'err');
    else if (docs.length > 1) showStatus(`一次處理一份檔案，這次只讀「${docs[0].name}」`, 'info');
    if (docs.length) importFile(docs[0]);
  }

  function clear() { seq++; busy = false; docText = ''; $('rawText').readOnly = false; dropDoc(); note(''); }

  // AI 沒找到連結時，補上從檔案第一頁抓到的 DOI
  function fillUrl(source) {
    const el = $('f_url');
    if (!doc?.doi || el.value.trim()) return;
    // 送去解析的文字要真的來自這份檔案（抽三段比對），改貼別篇時不補
    const t = doc.filled, n = t.length;
    if ([0, 0.3, 0.6].some(r => { const s = t.slice(n * r, n * r + 80).trim(); return s.length > 20 && source.includes(s); })) el.value = doc.doi;
  }

  // 沒對準虛線框也收，否則瀏覽器會直接跳去開那個檔案、畫面上的內容全部消失
  const hasFiles = e => Array.from(e.dataTransfer?.types || []).includes('Files');
  const dragging = on => document.body.classList.toggle('dragging-file', on);
  document.addEventListener('dragenter', e => { if (hasFiles(e)) dragging(true); });
  document.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); dragging(true); } });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) dragging(false); });
  document.addEventListener('drop', () => dragging(false), true);
  document.addEventListener('drop', e => {
    if (!hasFiles(e) || e.defaultPrevented) return;    // 虛線框自己處理過的不重複收
    e.preventDefault();
    if ($('rawText').offsetParent) root.handleFiles(e.dataTransfer.files);   // 只在「分享」頁籤顯示時收
  });

  root.DocImport = { handle, clear, fillUrl, restoreRefs, isBusy: () => busy,
    _test: { decodeText, stripRunningLines, splitReferences, findDoi } };
})(window);
