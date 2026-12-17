// Vercel Serverless Function — 紀錄讀取入口（給地端主機同步用）
// 規格見 docs/RECORDS-SYNC.md B 節。驗證：Authorization: Bearer <RECORDS_TOKEN>。
// 刻意不設 Access-Control-Allow-Origin：只給主機伺服器呼叫，瀏覽器跨域一律擋。
import { list } from '@vercel/blob';
import { timingSafeEqual } from 'node:crypto';

const FETCH_CONCURRENCY = 8;
const FETCH_TIMEOUT     = 10000;
const MAX_CARD_RANGE_MS = 31 * 24 * 3600 * 1000;

function tokenOk(header, expected) {
  const m = /^Bearer (.+)$/.exec(header || '');
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;   // timingSafeEqual 長度不同會丟錯
  return timingSafeEqual(a, b);
}

/** 列出某前綴下所有 blob（處理 cursor 分頁） */
async function listAll(prefix) {
  const all = [];
  let cursor;
  do {
    const r = await list({ prefix, cursor, limit: 1000 });
    all.push(...(r.blobs || []));
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  return all;
}

const ts = d => new Date(d).getTime();

/** 並行上限的 map */
async function mapLimit(arr, n, fn) {
  const out = new Array(arr.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, arr.length) }, async () => {
    while (i < arr.length) {
      const idx = i++;
      out[idx] = await fn(arr[idx]);
    }
  }));
  return out;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const expected = process.env.RECORDS_TOKEN;
  if (!expected) return res.status(503).json({ error: 'RECORDS_TOKEN not configured' });
  if (!tokenOk(req.headers.authorization, expected)) return res.status(401).json({ error: 'unauthorized' });

  const q    = req.query || {};
  const kind = q.kind;

  try {
    if (kind === 'records') {
      const since = q.since ? ts(q.since) : 0;
      if (Number.isNaN(since)) return res.status(400).json({ error: 'since 格式錯誤' });
      const limit = q.limit === undefined ? 50 : Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return res.status(400).json({ error: 'limit 需為 1..200' });

      const blobs = (await listAll('records/'))
        .filter(b => ts(b.uploadedAt) > since)
        .sort((a, b) => ts(a.uploadedAt) - ts(b.uploadedAt));
      // 截在 limit 時，若下一筆與最後一筆同一毫秒，一起回（可略超過 limit），避免游標漏掉
      let end = Math.min(limit, blobs.length);
      while (end > 0 && end < blobs.length && ts(blobs[end].uploadedAt) === ts(blobs[end - 1].uploadedAt)) end++;
      const page = blobs.slice(0, end);

      // 永久性錯誤（404、JSON 壞掉）：跳過並回報；暫時性錯誤（網路、5xx、逾時）：截斷並回 blocked
      const fetched = await mapLimit(page, FETCH_CONCURRENCY, async b => {
        const uploadedAt = new Date(b.uploadedAt).toISOString();
        let r;
        try {
          r = await fetch(b.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
        } catch (e) {
          return { b, transient: true, reason: e?.name === 'TimeoutError' ? 'timeout' : `network: ${e?.message || e}` };
        }
        if (!r.ok) {
          const permanent = r.status === 404 || r.status === 410;
          return { b, [permanent ? 'permanent' : 'transient']: true, reason: `HTTP ${r.status}` };
        }
        try {
          return { item: { pathname: b.pathname, uploadedAt, record: await r.json() } };
        } catch (e) {
          return { b, permanent: true, reason: 'invalid JSON' };
        }
      });

      const items = [], skipped = [];
      let blocked = null, blockedReason = null, consumed = 0;
      for (const f of fetched) {
        if (f.transient) { blocked = f.b.pathname; blockedReason = f.reason; break; }
        consumed++;
        if (f.permanent) { skipped.push({ pathname: f.b.pathname, reason: f.reason }); console.error('[records] 跳過', f.b.pathname, f.reason); }
        else items.push(f.item);
      }
      const lastUp = consumed ? new Date(page[consumed - 1].uploadedAt).toISOString() : null;

      return res.status(200).json({
        items,
        next_since: lastUp || (q.since || null),
        has_more: consumed < blobs.length,
        ...(skipped.length ? { skipped } : {}),
        ...(blocked ? { blocked, blocked_reason: blockedReason } : {}),
      });
    }

    if (kind === 'cards') {
      const from = ts(q.from), to = ts(q.to);
      if (!q.from || !q.to || Number.isNaN(from) || Number.isNaN(to) || to < from) {
        return res.status(400).json({ error: 'from / to 需為有效 ISO 時間且 to >= from' });
      }
      if (to - from > MAX_CARD_RANGE_MS) return res.status(400).json({ error: '範圍上限 31 天' });

      const items = (await listAll('cards/'))
        .filter(b => ts(b.uploadedAt) >= from && ts(b.uploadedAt) <= to)
        .sort((a, b) => ts(a.uploadedAt) - ts(b.uploadedAt))
        .map(b => {
          const m = /^cards\/[^/]+\/(summary|full|card)-/.exec(b.pathname);
          return { url: b.url, pathname: b.pathname, uploadedAt: new Date(b.uploadedAt).toISOString(), kind: m ? m[1] : 'card' };
        });
      return res.status(200).json({ items });
    }

    return res.status(400).json({ error: 'kind 需為 records 或 cards' });
  } catch (e) {
    console.error('[records]', e);
    return res.status(500).json({ error: e.message });
  }
}
