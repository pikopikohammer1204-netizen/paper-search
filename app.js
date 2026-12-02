// 論文さがし：画面の動き、Worker とのやり取り、ブラウザへの保存
{
  const DEFAULT_GROUPS = [
    { name: '材料', words: ['epoxy', 'amine', 'CFRP'] },
    { name: '対象・現象', words: ['curing', 'adhesive joint', 'adhesive bonding', 'weak bond', 'kissing bond', 'surface contamination', 'release agent', 'NaCl'] },
    { name: '手法', words: ['electrochemical', 'voltage', 'cure monitoring', 'dielectric', 'impedance', 'molecular orbital', 'DFT'] },
  ];
  const EVAL_BATCH = 10;
  const CACHE_MAX = 600;

  // ---------- 保存（ブラウザ） ----------
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem('ps.' + key); return v == null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('ps.' + key, JSON.stringify(value)); return true; }
      catch { return false; }
    },
  };

  let groups = store.get('groups', null) || structuredClone(DEFAULT_GROUPS);
  let selected = new Set(store.get('selected', []));   // "グループ番号|語"
  let papers = [];
  let page = 1;
  let lastQuery = null;
  let searchToken = 0;
  const openIds = new Set();
  const showOriginal = new Set();

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const hasJapanese = s => /[぀-ヿ㐀-鿿]/.test(s);

  // ---------- タブ ----------
  for (const btn of document.querySelectorAll('.tabs button')) {
    btn.addEventListener('click', () => showView(btn.dataset.view));
  }
  function showView(name) {
    for (const btn of document.querySelectorAll('.tabs button')) btn.setAttribute('aria-selected', String(btn.dataset.view === name));
    for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== 'view-' + name;
    if (name === 'mypage') renderGroupEditor();
    if (name === 'search') renderGroups();
    window.scrollTo(0, 0);
  }

  // ---------- Worker 呼び出し ----------
  async function callWorker(path, body) {
    const url = (store.get('workerUrl', '') || '').replace(/\/+$/, '');
    const pass = store.get('passphrase', '');
    if (!url || !pass) throw new Error('設定画面で Worker の URL と合言葉を入力してください。');
    let res;
    try {
      res = await fetch(url + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Passphrase': pass },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error('Worker に接続できませんでした。URL と通信状態を確認してください。');
    }
    let data = {};
    try { data = await res.json(); } catch { /* 空 */ }
    if (!res.ok) {
      const err = new Error(data.error || `エラーが起きました（${res.status}）。`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- 検索画面：登録語チップ ----------
  function renderGroups() {
    $('groups').innerHTML = groups.map((g, gi) => `
      <fieldset class="group">
        <legend>${esc(g.name)}</legend>
        <div class="chips">
          ${g.words.map(w => {
            const key = gi + '|' + w;
            return `<button type="button" class="chip" aria-pressed="${selected.has(key)}" data-key="${esc(key)}">${esc(w)}</button>`;
          }).join('')}
        </div>
      </fieldset>`).join('');
  }
  $('groups').addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const key = chip.dataset.key;
    if (selected.has(key)) selected.delete(key); else selected.add(key);
    chip.setAttribute('aria-pressed', String(selected.has(key)));
    store.set('selected', [...selected]);
  });

  function selectedGroups() {
    return groups.map((g, gi) => g.words.filter(w => selected.has(gi + '|' + w))).filter(ws => ws.length);
  }

  // ---------- 検索 ----------
  $('search-form').addEventListener('submit', async e => {
    e.preventDefault();
    const free = $('free').value.trim();
    $('free-note').hidden = true;

    // 日本語の自由入力は英訳候補を出し、確認してから検索する（設計書 6.1）
    if (free && hasJapanese(free)) {
      setStatus('日本語を英訳しています…');
      try {
        const { english } = await callWorker('/api/translate-query', { text: free });
        if (english) {
          $('free').value = english;
          $('free-note').textContent = `「${free}」を英訳しました。内容を確認し、必要なら直してからもう一度「検索」を押してください。`;
          $('free-note').hidden = false;
          $('free').focus();
        }
        setStatus('');
      } catch (err) {
        setStatus(err.message, true);
      }
      return;
    }

    const query = {
      groups: selectedGroups(),
      free,
      yearFrom: $('year-from').value || null,
      yearTo: $('year-to').value || null,
    };
    if (!query.groups.length && !query.free) { setStatus('登録語を選ぶか、自由入力に語を入れてください。', true); return; }
    lastQuery = query;
    page = 1;
    papers = [];
    openIds.clear();
    $('results').innerHTML = '';
    await loadPage();
  });

  $('more-btn').addEventListener('click', async () => {
    if (!lastQuery) return;
    page += 1;
    await loadPage();
  });

  $('sort').addEventListener('change', () => { store.set('sort', $('sort').value); renderResults(); });

  async function loadPage() {
    const token = ++searchToken;
    $('search-btn').disabled = true;
    $('more-btn').hidden = true;
    setStatus('検索しています…');
    try {
      const data = await callWorker('/api/search', { ...lastQuery, page });
      if (token !== searchToken) return;
      const known = new Set(papers.map(p => p.id));
      const fresh = (data.papers || []).filter(p => !known.has(p.id));
      const cache = store.get('evalCache', {});
      const pkey = profileKey();
      for (const p of fresh) Object.assign(p, cache[p.id + '|' + pkey] || {});
      papers.push(...fresh);
      let msg = `約${(data.total || 0).toLocaleString()}件中 ${papers.length}件を表示`;
      if (data.failed?.length) msg += `（${data.failed.join('・')}に接続できなかったため、取れた結果だけを表示）`;
      setStatus(msg, !!data.failed?.length);
      $('more-btn').hidden = !data.hasMore;
      renderResults();
      await evaluatePending(token, fresh);
    } catch (err) {
      if (token === searchToken) setStatus(err.message, true);
    } finally {
      if (token === searchToken) $('search-btn').disabled = false;
    }
  }

  // ---------- 和訳と AI 評価（10件ずつ、終わったものから差し替え） ----------
  async function evaluatePending(token, list) {
    const profile = store.get('profile', '');
    const pkey = profileKey();
    const todo = list.filter(p => p.score == null);
    for (let i = 0; i < todo.length; i += EVAL_BATCH) {
      if (token !== searchToken) return;
      const batch = todo.slice(i, i + EVAL_BATCH);
      batch.forEach(p => { p.evaluating = true; });
      renderResults();
      try {
        const { results } = await callWorker('/api/evaluate', {
          profile,
          papers: batch.map(p => ({ id: p.id, title: p.title, abstract: p.abstract })),
        });
        const cache = store.get('evalCache', {});
        for (const r of results || []) {
          const p = batch.find(x => x.id === r.id);
          if (!p) continue;
          Object.assign(p, { titleJa: r.titleJa, abstractJa: r.abstractJa, score: r.score, reason: r.reason });
          cache[p.id + '|' + pkey] = { titleJa: r.titleJa, abstractJa: r.abstractJa, score: r.score, reason: r.reason };
        }
        trimCache(cache);
        store.set('evalCache', cache);
      } catch (err) {
        batch.forEach(p => { p.evalError = true; });
        setStatus(err.message + '（未評価の論文は原題・原文のまま表示しています）', true);
        if (err.status === 429) { batch.forEach(p => { p.evaluating = false; }); renderResults(); return; }
      }
      batch.forEach(p => { p.evaluating = false; });
      if (token === searchToken) renderResults();
    }
  }

  function trimCache(cache) {
    const keys = Object.keys(cache);
    for (let i = 0; i < keys.length - CACHE_MAX; i++) delete cache[keys[i]];
  }

  function profileKey() {
    const s = store.get('profile', '');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  // ---------- 一覧と詳細 ----------
  function sorted() {
    const mode = $('sort').value;
    const list = [...papers];
    if (mode === 'new') list.sort((a, b) => (b.year || 0) - (a.year || 0));
    else if (mode === 'cited') list.sort((a, b) => (b.citedBy || 0) - (a.citedBy || 0));
    else list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    return list;
  }

  function renderResults() {
    $('results').innerHTML = sorted().map(p => {
      const open = openIds.has(p.id);
      const title = p.titleJa || p.title;
      const pending = p.evaluating ? '<span class="tag wait">翻訳中</span>' : '';
      const score = p.score != null ? `<span class="tag score s${Math.min(4, Math.floor(p.score / 20.0001))}">AI ${p.score}</span>` : '';
      const warn = p.thesisWarning ? '<span class="tag warn" title="学位論文の可能性あり">⚠️ 学位論文?</span>' : '';
      const via = p.viaReview ? `<span class="tag via" title="${esc(p.viaReview.title)}">🛜 レビュー経由</span>` : '';
      return `
      <li class="paper${open ? ' open' : ''}">
        <button class="paper-head" type="button" data-id="${esc(p.id)}" aria-expanded="${open}">
          <span class="paper-title">${esc(title)}</span>
          <span class="meta">${p.year ? `<span>${p.year}</span>` : ''}${score}${pending}${warn}${via}</span>
        </button>
        ${open ? detail(p) : ''}
      </li>`;
    }).join('');
  }

  function detail(p) {
    const orig = showOriginal.has(p.id) || !p.abstractJa;
    const abstract = orig ? p.abstract : p.abstractJa;
    const ids = [p.doi && `DOI: ${esc(p.doi)}`, p.openalexId && `OpenAlex: ${esc(p.openalexId)}`, p.s2Id && `S2: ${esc(p.s2Id)}`].filter(Boolean).join('<br>');
    return `
      <div class="detail">
        ${p.titleJa ? `<p class="orig-title">${esc(p.title)}</p>` : ''}
        <dl>
          <dt>著者</dt><dd>${esc(p.authors.slice(0, 8).join(', '))}${p.authors.length > 8 ? ' ほか' : ''}</dd>
          <dt>発行年</dt><dd>${esc(p.year || '不明')}</dd>
          <dt>掲載誌</dt><dd>${esc(p.venue || '不明')}</dd>
          <dt>種別</dt><dd>${esc(p.type)}${p.thesisWarning ? '（学位論文の可能性あり）' : ''}</dd>
          <dt>被引用数</dt><dd>${esc(p.citedBy)}</dd>
          ${p.viaReview ? `<dt>経由したレビュー</dt><dd>${esc(p.viaReview.title)}</dd>` : ''}
          <dt>論文ID</dt><dd class="ids">${ids || '—'}</dd>
          <dt>データ源</dt><dd>${esc(p.sources.join('・'))}</dd>
        </dl>
        <div class="links">
          ${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">論文のページ</a>` : ''}
          ${p.oaPdfUrl ? `<a href="${esc(p.oaPdfUrl)}" target="_blank" rel="noopener">無料のPDF</a>` : ''}
        </div>
        ${p.score != null ? `<p class="reason"><strong>AI関連度 ${p.score}</strong>：${esc(p.reason)}</p>` : ''}
        <h3>アブストラクト${orig ? '（原文）' : '（和訳）'}</h3>
        <p class="abstract">${esc(abstract || '要旨を取得できませんでした。')}</p>
        ${p.abstractJa && p.abstract ? `<button class="link toggle" type="button" data-toggle="${esc(p.id)}">${orig ? '和訳を表示' : '原文を表示'}</button>` : ''}
      </div>`;
  }

  $('results').addEventListener('click', e => {
    const head = e.target.closest('.paper-head');
    if (head) {
      const id = head.dataset.id;
      if (openIds.has(id)) openIds.delete(id); else openIds.add(id);
      renderResults();
      return;
    }
    const t = e.target.closest('[data-toggle]');
    if (t) {
      const id = t.dataset.toggle;
      if (showOriginal.has(id)) showOriginal.delete(id); else showOriginal.add(id);
      renderResults();
    }
  });

  function setStatus(msg, isError = false) {
    $('status').textContent = msg;
    $('status').classList.toggle('error', isError);
  }

  // ---------- マイページ ----------
  $('profile').value = store.get('profile', '');
  $('profile-save').addEventListener('click', () => {
    const ok = store.set('profile', $('profile').value.trim());
    $('profile-note').textContent = ok ? '保存しました。研究概要を変えると、AIの評価は次の検索からやり直されます。' : '保存できませんでした（ブラウザの設定を確認してください）。';
  });

  function renderGroupEditor() {
    $('group-editor').innerHTML = groups.map((g, gi) => `
      <div class="edit-group" data-gi="${gi}">
        <div class="edit-head">
          <input class="group-name" value="${esc(g.name)}" aria-label="グループ名">
          <button class="link danger" type="button" data-del-group="${gi}">グループを削除</button>
        </div>
        <div class="chips">
          ${g.words.map((w, wi) => `<span class="chip static">${esc(w)}<button type="button" aria-label="${esc(w)}を削除" data-del-word="${gi}|${wi}">×</button></span>`).join('')}
        </div>
        <div class="add-word">
          <input class="new-word" placeholder="語を追加（英語）" aria-label="追加する語">
          <button class="secondary" type="button" data-add-word="${gi}">追加</button>
        </div>
      </div>`).join('');
  }

  function saveGroups() {
    store.set('groups', groups);
    // 存在しなくなった語の選択を外す
    const valid = new Set(groups.flatMap((g, gi) => g.words.map(w => gi + '|' + w)));
    selected = new Set([...selected].filter(k => valid.has(k)));
    store.set('selected', [...selected]);
  }

  $('group-editor').addEventListener('click', e => {
    const delWord = e.target.closest('[data-del-word]');
    const addWord = e.target.closest('[data-add-word]');
    const delGroup = e.target.closest('[data-del-group]');
    if (delWord) {
      const [gi, wi] = delWord.dataset.delWord.split('|').map(Number);
      groups[gi].words.splice(wi, 1);
    } else if (addWord) {
      const gi = Number(addWord.dataset.addWord);
      const input = addWord.parentElement.querySelector('.new-word');
      const w = input.value.trim();
      if (!w || groups[gi].words.includes(w)) return;
      groups[gi].words.push(w);
    } else if (delGroup) {
      groups.splice(Number(delGroup.dataset.delGroup), 1);
      selected.clear();
    } else return;
    saveGroups();
    renderGroupEditor();
  });

  $('group-editor').addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.classList.contains('new-word')) {
      e.preventDefault();
      e.target.parentElement.querySelector('[data-add-word]').click();
    }
  });

  $('group-editor').addEventListener('change', e => {
    if (!e.target.classList.contains('group-name')) return;
    const gi = Number(e.target.closest('.edit-group').dataset.gi);
    groups[gi].name = e.target.value.trim() || 'グループ';
    saveGroups();
  });

  $('group-add').addEventListener('click', () => {
    groups.push({ name: '新しいグループ', words: [] });
    saveGroups();
    renderGroupEditor();
  });

  $('group-reset').addEventListener('click', () => {
    groups = structuredClone(DEFAULT_GROUPS);
    selected.clear();
    saveGroups();
    renderGroupEditor();
  });

  // ---------- 設定 ----------
  $('worker-url').value = store.get('workerUrl', '');
  $('passphrase').value = store.get('passphrase', '');
  $('settings-save').addEventListener('click', () => {
    const ok = store.set('workerUrl', $('worker-url').value.trim()) && store.set('passphrase', $('passphrase').value);
    $('settings-note').textContent = ok ? '保存しました。' : '保存できませんでした（ブラウザの設定を確認してください）。';
  });

  // ---------- 起動 ----------
  $('sort').value = store.get('sort', 'ai');
  renderGroups();
  if (!store.get('workerUrl', '') || !store.get('passphrase', '')) {
    setStatus('はじめに「設定」で Worker の URL と合言葉を、「マイページ」で研究概要を入力してください。');
  }
}
