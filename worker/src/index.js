// 論文検索アプリ Worker
// ページ（GitHub Pages）からの依頼を受け、APIキーを付けて
// OpenAlex・Semantic Scholar・Gemini を呼び出す中継役。
// APIキーと合言葉は Cloudflare の秘密の設定値（Secrets）に置き、コードには書かない。
//
// 必要な設定値
//   Secrets : OPENALEX_KEY, S2_KEY, GEMINI_KEY, PASSPHRASE
//   Vars    : ALLOWED_ORIGINS（カンマ区切り）, GEMINI_MODEL

const PER_SOURCE = 12;        // 1ページあたり各データベースから取る件数（合計で約20件）
const MAX_REVIEWS = 3;        // 1ページで展開するレビューの数
const REFS_PER_REVIEW = 100;  // レビュー1件あたり調べる引用文献の数
const VIA_REVIEW_TOP = 5;     // レビュー1件あたり一覧に加える件数（F-10）
const MAX_EVAL = 10;          // Gemini に1回で頼む件数

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    }
    if (!cors) return json({ error: 'このページからの利用は許可されていません。' }, 403, {});

    const pass = request.headers.get('X-Passphrase') || '';
    if (!env.PASSPHRASE || !safeEqual(pass, env.PASSPHRASE)) {
      return json({ error: '合言葉が違います。設定画面で確認してください。' }, 401, cors);
    }
    if (request.method !== 'POST') return json({ error: 'POST で呼び出してください。' }, 405, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: '依頼の形式が正しくありません。' }, 400, cors); }

    const path = new URL(request.url).pathname;
    try {
      if (path === '/api/search') return json(await search(body, env), 200, cors);
      if (path === '/api/evaluate') return json(await evaluate(body, env), 200, cors);
      if (path === '/api/translate-query') return json(await translateQuery(body, env), 200, cors);
      return json({ error: '存在しない窓口です。' }, 404, cors);
    } catch (e) {
      const status = e.status || 500;
      return json({ error: e.userMessage || '処理中にエラーが起きました。', detail: String(e.message || e) }, status, cors);
    }
  },
};

// ---------- 共通 ----------

function corsHeaders(origin, env) {
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Passphrase',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function userError(message, status = 502) {
  const e = new Error(message);
  e.userMessage = message;
  e.status = status;
  return e;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- 検索（/api/search） ----------
// body: { groups: [[語,...],...], free: "語", yearFrom, yearTo, page }

async function search(body, env) {
  const groups = (Array.isArray(body.groups) ? body.groups : [])
    .map(g => (Array.isArray(g) ? g : []).map(w => String(w).trim()).filter(Boolean))
    .filter(g => g.length);
  const free = String(body.free || '').trim();
  if (!groups.length && !free) throw userError('検索語を1つ以上選ぶか入力してください。', 400);

  const page = Math.max(1, parseInt(body.page, 10) || 1);
  const yearFrom = parseInt(body.yearFrom, 10) || null;
  const yearTo = parseInt(body.yearTo, 10) || null;
  const words = [...groups.flat(), ...free.split(/\s+/)].map(w => w.toLowerCase()).filter(Boolean);

  const failed = [];
  const [oa, s2] = await Promise.all([
    searchOpenAlex(groups, free, yearFrom, yearTo, page, env).catch(e => { failed.push({ source: 'OpenAlex', detail: String(e.message || e) }); return { items: [], total: 0 }; }),
    searchS2(groups, free, yearFrom, yearTo, page, env).catch(e => { failed.push({ source: 'Semantic Scholar', detail: String(e.message || e) }); return { items: [], total: 0 }; }),
  ]);
  if (failed.length === 2) throw userError('2つのデータベースのどちらにも接続できませんでした。時間をおいて試してください。');

  const all = [...oa.items, ...s2.items];
  const reviews = dedupe(all.filter(p => p.kind === 'review')).slice(0, MAX_REVIEWS);
  const keep = all.filter(p => p.kind === 'article' || p.kind === 'thesis');

  // レビューの展開（F-09, F-10）
  const viaReview = [];
  for (const rv of reviews) {
    try {
      viaReview.push(...await expandReview(rv, words, env));
    } catch (e) {
      failed.push({ source: 'レビューの展開', detail: String(e.message || e) });
    }
  }

  const papers = dedupe([...keep, ...viaReview]).map(finalize);
  return {
    papers,
    total: (oa.total || 0) + (s2.total || 0),
    page,
    hasMore: oa.items.length >= PER_SOURCE || s2.items.length >= PER_SOURCE,
    failed: failed.map(f => f.source),
    failedDetail: failed,
  };
}

// グループ内 OR、グループ間 AND（6.1）
function booleanQuery(groups, free) {
  const q = (w) => (/\s/.test(w) ? `"${w.replace(/"/g, '')}"` : w);
  const parts = groups.map(g => (g.length > 1 ? `(${g.map(q).join(' OR ')})` : q(g[0])));
  if (free) parts.push(...free.split(/\s+/).filter(Boolean).map(q));
  return parts.join(' AND ');
}

async function searchOpenAlex(groups, free, yearFrom, yearTo, page, env) {
  const filters = ['type:article|dissertation|review'];
  if (yearFrom) filters.push(`from_publication_date:${yearFrom}-01-01`);
  if (yearTo) filters.push(`to_publication_date:${yearTo}-12-31`);
  const params = new URLSearchParams({
    search: booleanQuery(groups, free),
    filter: filters.join(','),
    'per-page': String(PER_SOURCE),
    page: String(page),
    select: OA_SELECT,
  });
  if (env.OPENALEX_KEY) params.set('api_key', env.OPENALEX_KEY);
  const res = await fetch(`https://api.openalex.org/works?${params}`);
  if (!res.ok) throw new Error(`OpenAlex ${res.status}`);
  const data = await res.json();
  return { items: (data.results || []).map(fromOpenAlex).filter(Boolean), total: data.meta?.count || 0 };
}

const OA_SELECT = 'id,doi,display_name,publication_year,type,primary_location,authorships,abstract_inverted_index,cited_by_count,best_oa_location,referenced_works';

function fromOpenAlex(w) {
  const sourceType = w.primary_location?.source?.type || '';
  let kind = null;
  if (w.type === 'review') kind = 'review';
  else if (w.type === 'dissertation') kind = 'thesis';
  else if (w.type === 'article' && sourceType === 'journal') kind = 'article';
  else if (w.type === 'article' && sourceType === 'repository' && looksLikeThesis(w.display_name)) kind = 'thesis';
  if (!kind) return null; // 国際会議論文・プレプリントなどは対象外（F-07）
  const doi = normDoi(w.doi);
  return {
    kind,
    doi,
    openalexId: (w.id || '').replace('https://openalex.org/', ''),
    s2Id: '',
    title: w.display_name || '',
    authors: (w.authorships || []).map(a => a.author?.display_name).filter(Boolean),
    year: w.publication_year || null,
    venue: w.primary_location?.source?.display_name || '',
    sourceType,
    abstract: invertedToText(w.abstract_inverted_index),
    url: doi ? `https://doi.org/${doi}` : (w.primary_location?.landing_page_url || w.id || ''),
    oaPdfUrl: w.best_oa_location?.pdf_url || '',
    citedBy: w.cited_by_count || 0,
    referencedWorks: w.referenced_works || [],
    sources: ['OpenAlex'],
  };
}

async function searchS2(groups, free, yearFrom, yearTo, page, env) {
  // 関連度順の検索（/paper/search）は論理演算に対応しないため、語を並べて渡す
  const terms = [...groups.flat(), ...free.split(/\s+/)].filter(Boolean);
  const params = new URLSearchParams({
    query: terms.join(' '),
    limit: String(PER_SOURCE),
    offset: String((page - 1) * PER_SOURCE),
    fields: 'paperId,externalIds,title,abstract,year,venue,publicationVenue,publicationTypes,authors,citationCount,openAccessPdf,url',
    publicationTypes: 'JournalArticle,Review',
  });
  if (yearFrom || yearTo) params.set('year', `${yearFrom || ''}-${yearTo || ''}`);
  const res = await s2Fetch(`https://api.semanticscholar.org/graph/v1/paper/search?${params}`, env);
  if (!res.ok) throw new Error(`Semantic Scholar ${res.status}`);
  const data = await res.json();
  return { items: (data.data || []).map(fromS2).filter(Boolean), total: data.total || 0 };
}

// 1秒に1リクエストまで（専用キーの制限）。429 のときは1回だけ待って再試行する。
let lastS2 = 0;
async function s2Fetch(url, env) {
  const wait = lastS2 + 1100 - Date.now();
  if (wait > 0) await sleep(wait);
  lastS2 = Date.now();
  const headers = env.S2_KEY ? { 'x-api-key': env.S2_KEY } : {};
  let res = await fetch(url, { headers });
  if (res.status === 429) {
    await sleep(1500);
    lastS2 = Date.now();
    res = await fetch(url, { headers });
  }
  return res;
}

function fromS2(p) {
  const types = p.publicationTypes || [];
  let kind = null;
  if (types.includes('Review')) kind = 'review';
  else if (types.includes('JournalArticle') && !types.includes('Conference')) kind = 'article';
  if (!kind) return null;
  const doi = normDoi(p.externalIds?.DOI);
  return {
    kind,
    doi,
    openalexId: '',
    s2Id: p.paperId || '',
    title: p.title || '',
    authors: (p.authors || []).map(a => a.name).filter(Boolean),
    year: p.year || null,
    venue: p.publicationVenue?.name || p.venue || '',
    sourceType: '',
    abstract: p.abstract || '',
    url: doi ? `https://doi.org/${doi}` : (p.url || ''),
    oaPdfUrl: p.openAccessPdf?.url || '',
    citedBy: p.citationCount || 0,
    referencedWorks: [],
    sources: ['Semantic Scholar'],
  };
}

// レビューの引用文献から、登録語の一致数で上位5件を選ぶ（6.3）
async function expandReview(review, words, env) {
  let refs = review.referencedWorks || [];
  if (!refs.length && review.doi) {
    const params = new URLSearchParams({ select: 'id,referenced_works' });
    if (env.OPENALEX_KEY) params.set('api_key', env.OPENALEX_KEY);
    const res = await fetch(`https://api.openalex.org/works/doi:${encodeURIComponent(review.doi)}?${params}`);
    if (res.ok) refs = (await res.json()).referenced_works || [];
  }
  refs = refs.slice(0, REFS_PER_REVIEW).map(r => r.replace('https://openalex.org/', ''));
  if (!refs.length) return [];

  const params = new URLSearchParams({
    filter: `openalex_id:${refs.join('|')}`,
    'per-page': String(REFS_PER_REVIEW),
    select: OA_SELECT,
  });
  if (env.OPENALEX_KEY) params.set('api_key', env.OPENALEX_KEY);
  const res = await fetch(`https://api.openalex.org/works?${params}`);
  if (!res.ok) throw new Error(`OpenAlex ${res.status}`);
  const data = await res.json();

  return (data.results || [])
    .map(fromOpenAlex)
    .filter(p => p && (p.kind === 'article' || p.kind === 'thesis'))
    .map(p => ({ p, hits: countHits(`${p.title} ${p.abstract}`, words) }))
    .filter(x => x.hits > 0)
    .sort((a, b) => b.hits - a.hits || b.p.citedBy - a.p.citedBy)
    .slice(0, VIA_REVIEW_TOP)
    .map(x => ({ ...x.p, viaReview: { title: review.title, id: review.openalexId || review.doi || review.s2Id } }));
}

function countHits(text, words) {
  const t = text.toLowerCase();
  return words.reduce((n, w) => n + (t.includes(w) ? 1 : 0), 0);
}

// DOI（なければタイトル＋年）で重複を除き、項目を補い合う（F-06）
function dedupe(list) {
  const map = new Map();
  for (const p of list) {
    const key = p.doi || `${normTitle(p.title)}|${p.year || ''}`;
    const cur = map.get(key);
    if (!cur) { map.set(key, { ...p }); continue; }
    for (const k of ['doi', 'openalexId', 's2Id', 'abstract', 'venue', 'oaPdfUrl', 'url', 'sourceType']) {
      if (!cur[k] && p[k]) cur[k] = p[k];
    }
    if (!cur.authors.length) cur.authors = p.authors;
    if (!cur.year) cur.year = p.year;
    cur.citedBy = Math.max(cur.citedBy || 0, p.citedBy || 0);
    if (!cur.referencedWorks?.length) cur.referencedWorks = p.referencedWorks;
    if (!cur.viaReview && p.viaReview) cur.viaReview = p.viaReview;
    if (p.kind === 'thesis') cur.kind = 'thesis';
    cur.sources = [...new Set([...cur.sources, ...p.sources])];
  }
  return [...map.values()];
}

function finalize(p) {
  const { referencedWorks, sourceType, ...rest } = p;
  return {
    ...rest,
    id: p.doi || p.openalexId || p.s2Id,
    type: p.kind === 'thesis' ? '学位論文' : '原著論文',
    thesisWarning: p.kind === 'thesis' || sourceType === 'repository' || looksLikeThesis(p.title),
    viaReview: p.viaReview || null,
  };
}

function looksLikeThesis(title) {
  return /thesis|dissertation|学位論文|修士論文|博士論文/i.test(title || '');
}

function normDoi(doi) {
  return String(doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim().toLowerCase();
}

function normTitle(t) {
  return String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function invertedToText(inv) {
  if (!inv) return '';
  const words = [];
  for (const [w, positions] of Object.entries(inv)) for (const i of positions) words[i] = w;
  return words.filter(Boolean).join(' ');
}

// ---------- AI評価と和訳（/api/evaluate） ----------
// body: { profile: "研究概要", papers: [{ id, title, abstract }] }

async function evaluate(body, env) {
  const profile = String(body.profile || '').trim();
  const papers = (Array.isArray(body.papers) ? body.papers : []).slice(0, MAX_EVAL).map(p => ({
    id: String(p.id || ''),
    title: String(p.title || '').slice(0, 500),
    abstract: String(p.abstract || '').slice(0, 3000),
  }));
  if (!papers.length) return { results: [] };

  const prompt = [
    'あなたは材料工学の研究者の論文選びを手伝うアシスタントです。',
    '次の「研究概要」を持つ研究者にとって、各論文がどれだけ関連するかを評価し、タイトルと要旨を日本語に訳してください。',
    '',
    '## 研究概要',
    profile || '（未入力。一般的な材料工学の観点で評価してください）',
    '',
    '## 関連度の基準（score は 0〜100。下の5段階を 20 点刻みの目安にする）',
    '- 81〜100 直結：対象と手法の両方が研究と同じ',
    '- 61〜80 強い：対象か手法のどちらかが共通',
    '- 41〜60 あり：背景や考察に使える',
    '- 21〜40 やや：周辺分野で参考程度',
    '- 0〜20 ほぼなし：研究にはほぼ使えない',
    '',
    '## 出力',
    'JSON 配列のみを返す。各要素は {"id": 入力と同じ id, "titleJa": タイトルの和訳, "abstractJa": 要旨の和訳（要旨が空なら空文字）, "score": 整数, "reason": 評価の理由を日本語で1文}。',
    'タイトルや要旨がすでに日本語なら、そのまま入れる。専門用語は一般的な日本語の訳語を使う。',
    '',
    '## 論文',
    JSON.stringify(papers),
  ].join('\n');

  const text = await gemini(prompt, env);
  let results;
  try { results = JSON.parse(text); } catch { throw userError('AIの応答を読み取れませんでした。もう一度試してください。'); }
  if (!Array.isArray(results)) results = results.results || [];
  return {
    results: results.map(r => ({
      id: String(r.id || ''),
      titleJa: String(r.titleJa || ''),
      abstractJa: String(r.abstractJa || ''),
      score: Math.max(0, Math.min(100, Math.round(Number(r.score) || 0))),
      reason: String(r.reason || ''),
    })),
  };
}

// ---------- 日本語の検索語の英訳候補（/api/translate-query） ----------
// body: { text: "誘電 硬化" } → { english: "dielectric curing" }

async function translateQuery(body, env) {
  const text = String(body.text || '').trim().slice(0, 300);
  if (!text) return { english: '' };
  const prompt = [
    '次の検索語を、学術論文データベースで検索するための英語の検索語に直してください。',
    '材料工学（エポキシ樹脂、接着、CFRP、電気化学測定など）の専門用語として自然な英語にする。',
    '英語の部分はそのまま残す。説明は付けず、JSON {"english": "..."} だけを返す。',
    '',
    text,
  ].join('\n');
  const out = await gemini(prompt, env);
  try { return { english: String(JSON.parse(out).english || '') }; }
  catch { throw userError('英訳の結果を読み取れませんでした。'); }
}

async function gemini(prompt, env) {
  if (!env.GEMINI_KEY) throw userError('Gemini の APIキーが設定されていません。', 500);
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const req = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
    }),
  };
  let res = await fetch(url, req);
  if (res.status === 429 || res.status === 503) {
    await sleep(3000);
    res = await fetch(url, req);
  }
  if (res.status === 429) throw userError('Gemini の無料枠の回数制限に達しました。少し待ってから試してください。', 429);
  if (!res.ok) throw userError(`Gemini でエラーが起きました（${res.status}）。`);
  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
  if (!text) throw userError('AIから応答がありませんでした。');
  return text;
}
