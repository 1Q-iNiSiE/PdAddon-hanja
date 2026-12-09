/*!
 * 簡易字典 (hanja v0.1.6) - MIT License, Copyright (c) 2026 Hakata
 * Dictionary data derived from:
 * - libhangul (data/hanja/hanja.txt): Copyright (c) 2005, 2006 Choe Hwanjin (3-Clause BSD License)
 * - Unicode Unihan Database 18.0.0: Copyright (c) 1991-2026 Unicode, Inc. (Unicode License v3)
 */
/**
 * Paperdana 簡易字典 (hanja) - 프론트엔드 모듈 (API v1)
 *
 * 아키텍처:
 * 1. 우측 사이드바(right_rail) 진입점 하나로 서가와 PDF 리더 모두에서 통합 인스펙터 패널을 엽니다.
 * 2. PDF 리더 내부 드래그는 코어 공식 API(api.reader.onTextSelect)로 수신하고,
 *    형광펜 등 주석 도구 활성 시(api.reader.onToolChange) 드래그 팝업을 자동 억제합니다.
 * 3. PDF 바깥(서지 상세·초록·메모 등)의 한자 드래그는 최상위 document 감지로 유지합니다.
 * 4. 풀이 팝업은 코어 공용 팝오버(api.popover.open)를 사용해 한지 텍스처·경계 보정·닫기 동작을 통일합니다.
 * 5. 사전 원본은 data/hanja_db.json 하나이며, 시작 시 /dict에서 압축본을 받아 메모리에 두고
 *    연속 2자 이상 한자어는 /lookup(확장 사전)으로 조회합니다.
 */
'use strict';

let __hanjaApi = null;
const __HANJA_ADDON_ID = 'hanja';
const __HANJA_VERSION = '0.1.6'; // tools/bump_version.py가 addon.json과 동기화
const __HANJA_NAVER_URL = 'https://hanja.dict.naver.com/#/search?query=';
const __HANJA_CJK_RE = new RegExp('[\\u2E80-\\u2FD5\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF]');

// 사전 데이터: __hanjaLoadDict()가 백엔드 /dict에서 받아 채웁니다 (원본: data/hanja_db.json)
let __HANJA_CHARS = null;
let __HANJA_COMPOUNDS = null;
let __HANJA_VARIANTS = {}; // {한자: [trad, jold, simp, jnew, other]} - router._resolve_chars와 같은 규칙
let __hanjaDictPromise = null;

let __hanjaLookupSeq = 0; // 드래그 조회 순번: 늦게 온 응답이 새 팝업을 덮지 않게 함
let __hanjaPopoverHandle = null;
let __hanjaAnnotationToolActive = false;

let __hanjaSettings = {
  auto_selection_tooltip: 'true',
  record_history: 'true'
};

let __hanjaLastSig = '';
let __hanjaLastAt = 0;
let __hanjaPointerX = 320;
let __hanjaPointerY = 180;
let __hanjaDocDragArmed = false;
let __hanjaDocCleanup = null;

function __hanjaEsc(str) {
  const s = String(str == null ? '' : str);
  if (__hanjaApi && typeof __hanjaApi.esc === 'function') {
    return __hanjaApi.esc(s);
  }
  return s
    .split('&').join('&amp;')
    .split('<').join('&lt;')
    .split('>').join('&gt;')
    .split('"').join('&quot;')
    .split("'").join('&#39;');
}

function __hanjaNorm(text) {
  try {
    return String(text || '').normalize('NFKC');
  } catch (_e) {
    return String(text || '');
  }
}

function __hanjaCanWrite() {
  if (!__hanjaApi || typeof __hanjaApi.canWrite !== 'function') return true;
  return !!__hanjaApi.canWrite();
}

function __hanjaIsActive() {
  if (typeof window !== 'undefined' && window.Addons && typeof window.Addons.isActive === 'function') {
    return !!window.Addons.isActive(__HANJA_ADDON_ID);
  }
  return !!__hanjaApi;
}

function __hanjaIcon(name, size) {
  if (__hanjaApi && typeof __hanjaApi.icon === 'function') {
    return __hanjaApi.icon(name, size || 14);
  }
  return '';
}

function __hanjaSelfIcon(size) {
  if (__hanjaApi && typeof __hanjaApi.selfIcon === 'function') {
    return __hanjaApi.selfIcon(size || 14);
  }
  return '';
}

function __hanjaSelectionView() {
  try {
    const sel = __hanjaApi && __hanjaApi.selection;
    return sel && typeof sel.view === 'function' ? String(sel.view() || '') : '';
  } catch (_err) {
    return '';
  }
}

function __hanjaMaxCjkRun(text) {
  const norm = __hanjaNorm(text);
  let best = 0;
  let cur = 0;
  for (let i = 0; i < norm.length; i++) {
    cur = __HANJA_CJK_RE.test(norm[i]) ? cur + 1 : 0;
    if (cur > best) best = cur;
  }
  return best;
}

async function __hanjaFetchJson(path) {
  if (!__hanjaApi || typeof __hanjaApi.fetch !== 'function') return null;
  try {
    const res = await __hanjaApi.fetch(path);
    return res && res.ok ? await res.json() : null;
  } catch (_err) {
    return null;
  }
}

function __hanjaDictReady() {
  return __HANJA_CHARS !== null && __HANJA_COMPOUNDS !== null;
}

function __hanjaLoadDict() {
  if (__hanjaDictReady()) return Promise.resolve(true);
  if (__hanjaDictPromise) return __hanjaDictPromise;
  if (!__hanjaApi || typeof __hanjaApi.fetch !== 'function') return Promise.resolve(false);
  __hanjaDictPromise = (async () => {
    try {
      const res = await __hanjaApi.fetch('/dict');
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
      const data = await res.json();
      if (!data || typeof data.chars !== 'object' || typeof data.compounds !== 'object') {
        throw new Error('invalid /dict payload');
      }
      __HANJA_CHARS = data.chars;
      __HANJA_COMPOUNDS = data.compounds;
      __HANJA_VARIANTS = data.variants && typeof data.variants === 'object' ? data.variants : {};
      return true;
    } catch (_err) {
      __hanjaDictPromise = null; // 다음 조회 때 다시 시도
      return false;
    }
  })();
  return __hanjaDictPromise;
}

function __hanjaCharFromTuple(ch, entry) {
  const isShortTuple = entry.length <= 3;
  return {
    hanja: ch,
    hun: entry[0] || '',
    eum: entry[1] || '',
    radical: isShortTuple ? '' : (entry[2] || ''),
    strokes: isShortTuple ? 0 : (entry[3] || 0),
    meaning: isShortTuple ? (entry[2] || '') : (entry[4] || '')
  };
}

// 이체자 목록: [{char, kind}] - 같은 글자는 종류를 합침 (router._variant_list와 같음)
function __hanjaVariantList(ch) {
  const row = __HANJA_VARIANTS[ch];
  if (!row) return [];
  const labels = ['정자', '정자', '간체', '신자체', '이체'];
  const kinds = {};
  const order = [];
  row.forEach((chars, i) => {
    for (const c of String(chars || '')) {
      if (!kinds[c]) { kinds[c] = []; order.push(c); }
      if (kinds[c].indexOf(labels[i]) === -1) kinds[c].push(labels[i]);
    }
  });
  return order.map((c) => ({ char: c, kind: kinds[c].join('·') }));
}

// 훈이 없는 글자(간체·신자체 등)는 훈이 있는 정자 항목으로 대신 보여 줌 (router._resolve_chars와 같음)
function __hanjaResolveChar(ch) {
  const own = __HANJA_CHARS[ch];
  let result = own ? __hanjaCharFromTuple(ch, own) : null;
  if (!result || !result.hun) {
    const row = __HANJA_VARIANTS[ch];
    const orth = [];
    if (row) {
      for (const c of String(row[0] || '')) orth.push([c, '간체']);
      for (const c of String(row[1] || '')) {
        const hit = orth.find((o) => o[0] === c);
        if (hit) hit[1] = '간체·신자체'; else orth.push([c, '신자체']);
      }
    }
    for (const [o, kind] of orth) {
      const t = __HANJA_CHARS[o];
      if (t && t[0]) {
        const prev = result;
        result = Object.assign(__hanjaCharFromTuple(ch, t), { via: { char: o, kind } });
        // 풀이는 정자에서 빌리되 부수·획수는 그 글자 자신의 값 (实: 宀 8획, 實: 宀 14획)
        if (prev && (prev.radical || prev.strokes)) {
          result.radical = prev.radical;
          result.strokes = prev.strokes;
        }
        break;
      }
    }
  }
  if (result) result.variants = __hanjaVariantList(ch);
  return result;
}

function __hanjaLocalLookup(rawText) {
  if (!__hanjaDictReady()) return null;
  const clean = __hanjaNorm(rawText).trim();
  const cjkChars = [];
  for (let i = 0; i < clean.length; i++) {
    const ch = __hanjaNorm(clean[i]);
    if (__HANJA_CJK_RE.test(ch) && cjkChars.indexOf(ch) === -1) {
      cjkChars.push(ch);
    }
  }

  const cjkJoined = cjkChars.join('');
  const compounds = [];
  if (__HANJA_COMPOUNDS[clean]) {
    compounds.push({
      word: clean,
      reading: __HANJA_COMPOUNDS[clean][0],
      meaning: __HANJA_COMPOUNDS[clean][1]
    });
  } else if (cjkJoined && __HANJA_COMPOUNDS[cjkJoined]) {
    compounds.push({
      word: cjkJoined,
      reading: __HANJA_COMPOUNDS[cjkJoined][0],
      meaning: __HANJA_COMPOUNDS[cjkJoined][1]
    });
  }

  const compKeys = Object.keys(__HANJA_COMPOUNDS);
  for (let i = 0; i < compKeys.length; i++) {
    const k = compKeys[i];
    if (k !== clean && k !== cjkJoined && (clean.indexOf(k) !== -1 || (cjkJoined && cjkJoined.indexOf(k) !== -1))) {
      compounds.push({
        word: k,
        reading: __HANJA_COMPOUNDS[k][0],
        meaning: __HANJA_COMPOUNDS[k][1]
      });
    }
  }

  const characters = cjkChars.map((ch) => {
    const resolved = __hanjaResolveChar(ch);
    if (resolved) return resolved;
    return {
      hanja: ch,
      hun: '사전 확장 조회',
      eum: '-',
      radical: '-',
      strokes: 0,
      meaning: '아래 네이버 한자사전 링크에서 상세 고전 자전 풀이를 확인할 수 있습니다.'
    };
  });

  return {
    query: rawText,
    compounds: compounds,
    characters: characters
  };
}

function __hanjaLocalSearch(keyword) {
  if (!__hanjaDictReady()) return null;
  const q = __hanjaNorm(keyword).trim();
  if (!q) {
    return { compounds: [], characters: [] };
  }
  const compounds = [];
  const compKeys = Object.keys(__HANJA_COMPOUNDS);
  for (let i = 0; i < compKeys.length; i++) {
    const k = compKeys[i];
    const val = __HANJA_COMPOUNDS[k];
    if (k.indexOf(q) !== -1 || val[0].indexOf(q) !== -1 || val[1].indexOf(q) !== -1) {
      compounds.push({ word: k, reading: val[0], meaning: val[1] });
      if (compounds.length >= 6) break;
    }
  }

  const characters = [];
  const charKeys = Object.keys(__HANJA_CHARS);
  for (let i = 0; i < charKeys.length; i++) {
    const k = charKeys[i];
    const val = __HANJA_CHARS[k];
    const isShortTuple = val.length <= 3;
    const meaningStr = isShortTuple ? (val[2] || '') : (val[4] || '');
    const eumClean = (val[1] || '').split('(').join(' ').split(')').join(' ').split(',').join(' ');
    const eumTokens = eumClean.split(' ');
    if (
      k === q ||
      q.indexOf(k) !== -1 ||
      val[1] === q ||
      eumTokens.indexOf(q) !== -1 ||
      (val[0] || '').indexOf(q) !== -1 ||
      meaningStr.indexOf(q) !== -1
    ) {
      characters.push({
        hanja: k,
        hun: val[0] || '',
        eum: val[1] || '',
        radical: isShortTuple ? '' : (val[2] || ''),
        strokes: isShortTuple ? 0 : (val[3] || 0),
        meaning: meaningStr
      });
      if (characters.length >= 16) break;
    }
  }

  return { compounds: compounds, characters: characters };
}

async function __hanjaSyncSettings() {
  if (!__hanjaApi || !__hanjaApi.settings || typeof __hanjaApi.settings.get !== 'function') return;
  try {
    const s = await __hanjaApi.settings.get();
    if (s && typeof s === 'object') {
      __hanjaSettings = {
        auto_selection_tooltip: s.auto_selection_tooltip !== 'false' ? 'true' : 'false',
        record_history: s.record_history !== 'false' ? 'true' : 'false'
      };
      __hanjaSyncDragSwitches();
    }
  } catch (_err) {
    // 기본값 유지
  }
}

function __hanjaSyncDragSwitches() {
  const on = __hanjaSettings.auto_selection_tooltip !== 'false';
  document.querySelectorAll('.pd-switch[data-key="auto_selection_tooltip"], .pd-switch[data-role="hanja-drag-switch"]').forEach((sw) => {
    sw.classList.toggle('is-on', on);
    sw.setAttribute('aria-checked', String(on));
  });
}

function __hanjaOpenNaver(query) {
  const cleanChars = [];
  const norm = __hanjaNorm(query);
  for (let i = 0; i < norm.length; i++) {
    if (__HANJA_CJK_RE.test(norm[i])) cleanChars.push(norm[i]);
  }
  const finalQuery = cleanChars.length > 0 ? cleanChars.join('') : String(query || '').trim();
  const url = __HANJA_NAVER_URL + encodeURIComponent(finalQuery);
  window.open(url, '_blank', 'noopener,noreferrer');
}

function __hanjaClosePopover() {
  __hanjaLookupSeq++;
  if (__hanjaPopoverHandle && typeof __hanjaPopoverHandle.close === 'function') {
    __hanjaPopoverHandle.close();
  } else if (__hanjaApi && __hanjaApi.popover && typeof __hanjaApi.popover.close === 'function') {
    __hanjaApi.popover.close();
  }
  __hanjaPopoverHandle = null;
}

// ── 漢字 수첩 (내부 이름: vocab) ────────────────────────────────────────────────────────────────
// 저장 위치: 백엔드 /vocab (서재 데이터 폴더의 vocab.json). term + paper_id가 같으면 같은 항목.
let __hanjaVocab = [];
let __hanjaVocabKeys = new Set();
let __hanjaVocabPainters = new Set(); // 열려 있는 인스펙터 뷰 갱신 함수들

function __hanjaNotifyVocabPainters() {
  __hanjaVocabPainters.forEach((fn) => {
    try { fn(); } catch (_err) { /* 무시 */ }
  });
}

function __hanjaVocabKey(term, paperId) {
  return `${paperId || ''}\u0001${term}`;
}

function __hanjaSetVocab(items) {
  __hanjaVocab = Array.isArray(items) ? items : [];
  __hanjaVocabKeys = new Set(__hanjaVocab.map((it) => __hanjaVocabKey(it.term, it.paper_id)));
  __hanjaNotifyVocabPainters();
}

async function __hanjaLoadVocab() {
  const data = await __hanjaFetchJson('/vocab');
  if (data && Array.isArray(data.items)) __hanjaSetVocab(data.items);
}

/**
 * 현재 화면의 활성 논문을 정확히 판별합니다.
 * - PDF 리더 탭(view === 'reader'): 현재 리더에 열린 논문 + 페이지
 * - 상세/서가/컬렉션 화면: 실제로 단일 논문 1편이 열려 있거나 선택된 경우(paperIds.length === 1)에만 해당 논문
 * - 선택이 없거나 복수 선택·설정/애드온 화면이면 현재 논문 없음({ id: '', title: '', page: 0 })
 */
function __hanjaCurrentPaper(paperOverride, pageOverride) {
  if (paperOverride && (paperOverride.id != null || paperOverride.paperId != null)) {
    const id = paperOverride.id != null ? paperOverride.id : paperOverride.paperId;
    const page = Number(pageOverride) || 0;
    return {
      id: id != null ? String(id) : '',
      title: String(paperOverride.title || paperOverride.filename || ''),
      page: page >= 1 ? Math.floor(page) : 0
    };
  }

  const view = __hanjaSelectionView();

  if (view === 'reader') {
    try {
      const r = __hanjaApi && __hanjaApi.reader;
      const paper = r && typeof r.getCurrentPaper === 'function' ? r.getCurrentPaper() : null;
      if (paper && (paper.id != null || paper.paperId != null)) {
        const id = paper.id != null ? paper.id : paper.paperId;
        const curPage = Number(pageOverride) || (typeof r.getCurrentPage === 'function' ? Number(r.getCurrentPage()) : 0) || 0;
        return {
          id: String(id),
          title: String(paper.title || paper.filename || ''),
          page: curPage >= 1 ? Math.floor(curPage) : 0
        };
      }
    } catch (_err) {
      // 리더 정보 없음
    }
    return { id: '', title: '', page: 0 };
  }

  if (view === 'detail' || view === 'library' || view === 'collection') {
    try {
      const sel = __hanjaApi && __hanjaApi.selection;
      const ids = sel && typeof sel.paperIds === 'function' ? sel.paperIds() : null;
      if (Array.isArray(ids) && ids.length === 1 && ids[0] != null) {
        const pid = ids[0];
        const pApi = __hanjaApi && __hanjaApi.paper;
        const p = pApi && typeof pApi.get === 'function' ? pApi.get(pid) : null;
        return {
          id: String(pid),
          title: String((p && (p.title || p.filename)) || ''),
          page: 0
        };
      }
    } catch (_err) {
      // 선택 정보 없음
    }
  }

  return { id: '', title: '', page: 0 };
}

function __hanjaIsSaved(term, paperIdOverride) {
  const pid = paperIdOverride !== undefined ? paperIdOverride : __hanjaCurrentPaper().id;
  return __hanjaVocabKeys.has(__hanjaVocabKey(term, pid));
}

async function __hanjaOpenPaperPage(paperId, page) {
  const numId = Number(paperId);
  if (!Number.isFinite(numId) || numId <= 0 || !__hanjaApi) return;
  const targetPage = Math.max(1, Number(page) || 1);
  const view = __hanjaSelectionView();
  const cur = __hanjaCurrentPaper();
  const sameReaderPaper = view === 'reader' && Number(cur.id) === numId;

  if (__hanjaApi.reader && typeof __hanjaApi.reader.open === 'function') {
    // 다른 논문은 바로 옆 새 탭으로 열어 탭 히스토리가 꼬이지 않게 하고,
    // 이미 보고 있는 같은 논문이면 현재 탭에서 해당 페이지로 바로 이동
    const opened = await __hanjaApi.reader.open(numId, {
      page: targetPage,
      newTab: !sameReaderPaper,
      preserveInspector: true
    });
    if (opened) return;
  }
  if (__hanjaApi.paper && typeof __hanjaApi.paper.openDetail === 'function') {
    await __hanjaApi.paper.openDetail(numId, { newTab: true });
  }
}

// 저장되어 있으면 지우고, 없으면 저장. 화면은 서버 응답을 기다리지 않고 즉시 바꾸고(낙관적 갱신),
// 요청은 순서대로 뒤에서 보낸다. 실패하면 원래대로 되돌리고 onRevert(원래 상태)를 부른다.
let __hanjaVocabQueue = Promise.resolve();

async function __hanjaToggleVocab(entry, paperOverride, onRevert) {
  if (!__hanjaApi || typeof __hanjaApi.fetch !== 'function' || !__hanjaCanWrite()) return null;
  const paper = paperOverride || __hanjaCurrentPaper();
  const key = __hanjaVocabKey(entry.term, paper.id);
  const saved = __hanjaVocabKeys.has(key);
  if (saved) __hanjaVocabKeys.delete(key); else __hanjaVocabKeys.add(key);

  __hanjaVocabQueue = __hanjaVocabQueue.then(async () => {
    try {
      const res = saved
        ? await __hanjaApi.fetch(`/vocab?term=${encodeURIComponent(entry.term)}&paper_id=${encodeURIComponent(paper.id)}`, { method: 'DELETE' })
        : await __hanjaApi.fetch('/vocab', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...entry,
            paper_id: paper.id,
            paper_title: paper.title,
            page: Number(paper.page) || 0
          }),
        });
      if (!res || !res.ok) throw new Error(await __hanjaErrorText(res));
      const data = await res.json();
      if (__hanjaVocabQueue === pending) __hanjaSetVocab(data.items); // 마지막 요청의 결과만 반영
    } catch (err) {
      if (saved) __hanjaVocabKeys.add(key); else __hanjaVocabKeys.delete(key);
      if (typeof onRevert === 'function') onRevert(saved);
      __hanjaNotifyVocabPainters();
      if (__hanjaApi && typeof __hanjaApi.toast === 'function') {
        __hanjaApi.toast(`漢字 수첩 ${saved ? '삭제' : '저장'} 실패: ${err.message}`, 'error');
      }
    }
  });
  const pending = __hanjaVocabQueue;
  return !saved;
}

// 실패 응답의 원인 (FastAPI HTTPException의 detail) - 없으면 'HTTP 500'
async function __hanjaErrorText(res) {
  if (!res) return '응답 없음';
  try {
    const body = await res.json();
    if (body && body.detail) return `HTTP ${res.status} - ${typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)}`;
  } catch (_err) {
    // JSON이 아님
  }
  return `HTTP ${res.status}`;
}

function __hanjaStarHtml(key, term, paperId) {
  const saved = __hanjaIsSaved(term, paperId);
  return `<button type="button" class="addon-hanja-star${saved ? ' is-saved' : ''}" data-vocab="${key}"
    aria-label="${saved ? '수첩에서 빼기' : '수첩에 저장'}" aria-pressed="${saved}">${saved ? '★' : '☆'}</button>`;
}

function __hanjaCsvCell(v) {
  const str = String(v == null ? '' : v);
  // package.py의 간이 괄호 검사기가 정규식 리터럴 속 따옴표를 문자열로 오인하므로 정규식 대신 문자열 연산 사용
  const needsQuote = ['"', ',', '\n', '\r'].some((c) => str.indexOf(c) !== -1);
  return needsQuote ? '"' + str.split('"').join('""') + '"' : str;
}

// 엑셀에서 한글이 깨지지 않도록 BOM을 붙인 UTF-8 CSV. 앞 두 열(한자, 독음)은 Anki 앞/뒷면으로 바로 쓸 수 있음
function __hanjaVocabCsv(items) {
  const rows = [['한자', '독음·훈음', '뜻', '논문', '페이지', '저장일']].concat(items.map((it) => [
    it.term,
    it.reading,
    it.meaning,
    it.paper_title || (it.paper_id ? `#${it.paper_id}` : ''),
    Number(it.page) > 0 ? String(it.page) : '',
    String(it.added_at || '').slice(0, 10),
  ]));
  return '\uFEFF' + rows.map((r) => r.map(__hanjaCsvCell).join(',')).join('\r\n') + '\r\n';
}

function __hanjaDownloadCsv(filename, text) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── 최근 조회 기록 ──────────────────────────────────────────────────────
// 드래그해 찾은 것만 백엔드 /history에 기록 (설정 '조회 기록'으로 끌 수 있음)
let __hanjaLastHistory = { key: '', at: 0 };

function __hanjaHistoryEntry(rawText, data) {
  const comps = (data && data.compounds) || [];
  const chars = ((data && data.characters) || []).filter((c) => c.eum && c.eum !== '-');
  if (data && data.loading) return null;
  if (comps.length) {
    const c = comps[0];
    return { term: c.word, reading: String(c.reading || '').split('/').join(' · '), meaning: String(c.meaning || '').trim() };
  }
  if (chars.length === 1) {
    const c = chars[0];
    return { term: c.hanja, reading: `${c.hun || ''} ${c.eum || ''}`.trim(), meaning: String(c.meaning || '').trim() };
  }
  if (chars.length > 1) {
    return { term: chars.map((c) => c.hanja).join(''), reading: chars.map((c) => c.eum).join(' '), meaning: '' };
  }
  return null;
}

function __hanjaRecordHistory(rawText, data, paperCtx) {
  if (__hanjaSettings.record_history === 'false') return;
  if (!__hanjaApi || typeof __hanjaApi.fetch !== 'function' || !__hanjaCanWrite()) return;
  const entry = __hanjaHistoryEntry(rawText, data);
  if (!entry) return;
  const paper = paperCtx || __hanjaCurrentPaper();
  const key = __hanjaVocabKey(entry.term, paper.id);
  const now = Date.now();
  if (key === __hanjaLastHistory.key && now - __hanjaLastHistory.at < 10000) return; // 같은 것을 연달아 드래그
  __hanjaLastHistory = { key, at: now };
  __hanjaApi.fetch('/history', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...entry,
      paper_id: paper.id,
      paper_title: paper.title,
      page: Number(paper.page) || 0
    }),
  }).catch(() => {});
}

function __hanjaAgo(iso) {
  const t = Date.parse(iso || '');
  if (!t) return '';
  const min = Math.floor((Date.now() - t) / 60000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  if (min < 60 * 24) return `${Math.floor(min / 60)}시간 전`;
  if (min < 60 * 24 * 30) return `${Math.floor(min / 1440)}일 전`;
  return String(iso).slice(0, 10);
}

// ── 통합 사전 검색 + 漢字 수첩/최근 기록 인스펙터 뷰 ──────────────────────
function __hanjaMountWorkspace(container, opts) {
  const options = opts || {};
  let wrap = container.querySelector('.addon-hanja-workspace');

  if (!wrap) {
    let view = options.initialView === 'history' ? 'history' : 'vocab';
    let paper = __hanjaCurrentPaper();
    let lastPaperId = paper.id;
    let scope = paper.id ? 'paper' : 'all';
    let history = [];
    let searchSeq = 0;
    const isDragOn = __hanjaSettings.auto_selection_tooltip !== 'false';

    container.innerHTML = `
      <div class="settings-side-panel ssp-detail addon-panel addon-hanja addon-hanja-workspace">
        <div class="addon-hanja-toggle-row">
          <span class="addon-hanja-toggle-label">드래그 팝업</span>
          <button type="button"
                  class="pd-switch ${isDragOn ? 'is-on' : ''}"
                  data-role="hanja-drag-switch"
                  role="switch"
                  aria-checked="${isDragOn}"
                  aria-label="드래그 팝업">
            <span class="pd-switch-knob"></span>
          </button>
        </div>

        <div class="addon-hanja-search">
          <span class="addon-hanja-search-ico" aria-hidden="true">${__hanjaIcon('search', 14)}</span>
          <input type="text" class="form-input addon-hanja-search-input" data-role="search-input"
                 placeholder="한자 · 음 · 훈 검색" aria-label="한자 또는 독음 검색" autocomplete="off" />
          <button type="button" class="addon-hanja-search-clear" data-role="search-clear"
                  aria-label="검색어 지우기" hidden>${__hanjaIcon('x', 13)}</button>
        </div>

        <div class="addon-hanja-search-stage" data-role="search-stage" hidden>
          <div class="addon-hanja-quick-res" data-role="search-res"></div>
        </div>

        <div class="addon-hanja-vocab" data-role="vocab-stage">
          <div class="settings-segment-group addon-hanja-tabs" role="tablist" aria-label="보기 전환">
            <button type="button" class="btn-segment" data-view="vocab" role="tab">漢字 수첩</button>
            <button type="button" class="btn-segment" data-view="history" role="tab">최근 기록</button>
          </div>

          <div class="addon-hanja-subbar">
            <div class="addon-hanja-scope-inline" role="tablist" aria-label="범위 선택">
              <button type="button" class="addon-hanja-scope-btn" data-scope="paper" role="tab">이 논문</button>
              <span class="addon-hanja-scope-sep" data-role="scope-sep" aria-hidden="true">·</span>
              <button type="button" class="addon-hanja-scope-btn" data-scope="all" role="tab">전체</button>
              <span class="addon-hanja-count" data-role="count"></span>
            </div>
            <div class="addon-hanja-subbar-actions">
              <button type="button" class="addon-hanja-ghost-btn addon-hanja-vocab-export" title="CSV로 내보내기">
                ${__hanjaIcon('download', 12)}<span>CSV</span>
              </button>
              <button type="button" class="addon-hanja-ghost-btn addon-hanja-vocab-clear" title="조회 기록 비우기">
                ${__hanjaIcon('trash-2', 12)}<span>비우기</span>
              </button>
            </div>
          </div>

          <div class="addon-hanja-context-line" data-role="context-line" hidden></div>
          <div class="addon-hanja-list" data-role="list"></div>
        </div>
      </div>
    `;
    wrap = container.querySelector('.addon-hanja-workspace');

    const dragSwitch = wrap.querySelector('[data-role="hanja-drag-switch"]');
    const inputEl = wrap.querySelector('[data-role="search-input"]');
    const clearSearchBtn = wrap.querySelector('[data-role="search-clear"]');
    const searchStage = wrap.querySelector('[data-role="search-stage"]');
    const searchRes = wrap.querySelector('[data-role="search-res"]');
    const vocabStage = wrap.querySelector('[data-role="vocab-stage"]');
    const contextLine = wrap.querySelector('[data-role="context-line"]');
    const countEl = wrap.querySelector('[data-role="count"]');
    const listEl = wrap.querySelector('[data-role="list"]');
    const paperScopeBtn = wrap.querySelector('[data-scope="paper"]');
    const scopeSep = wrap.querySelector('[data-role="scope-sep"]');

    if (dragSwitch) {
      dragSwitch.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        if (dragSwitch.classList.contains('is-pending')) return;
        dragSwitch.classList.add('is-pending');
        const nextVal = !dragSwitch.classList.contains('is-on');
        __hanjaSettings.auto_selection_tooltip = String(nextVal);
        __hanjaSyncDragSwitches();
        if (!nextVal) __hanjaClosePopover();
        try {
          if (__hanjaApi && __hanjaApi.settings && typeof __hanjaApi.settings.set === 'function') {
            await __hanjaApi.settings.set({ auto_selection_tooltip: String(nextVal) });
          }
        } catch (err) {
          __hanjaSettings.auto_selection_tooltip = String(!nextVal);
          __hanjaSyncDragSwitches();
          if (__hanjaApi && typeof __hanjaApi.toast === 'function') {
            __hanjaApi.toast(`저장 실패: ${err.message}`, 'error');
          }
        } finally {
          dragSwitch.classList.remove('is-pending');
        }
      });
    }

    const inScope = (items) => (scope === 'paper' && paper.id
      ? items.filter((it) => String(it.paper_id || '') === paper.id)
      : items);
    const visible = () => inScope(view === 'vocab' ? __hanjaVocab : history);

    const loadHistory = async () => {
      const data = await __hanjaFetchJson('/history');
      history = data && Array.isArray(data.items) ? data.items : [];
      paint();
    };

    const runSearch = async () => {
      const q = inputEl.value.trim();
      clearSearchBtn.hidden = !q;
      if (!q) {
        searchStage.hidden = true;
        searchRes.innerHTML = '';
        vocabStage.hidden = false;
        paint();
        return;
      }

      vocabStage.hidden = true;
      searchStage.hidden = false;
      const mySeq = ++searchSeq;

      const isCjk = __HANJA_CJK_RE.test(__hanjaNorm(q));
      let data = await __hanjaFetchJson(`${isCjk ? '/lookup' : '/search'}?q=${encodeURIComponent(q)}`);
      if (mySeq !== searchSeq || inputEl.value.trim() !== q) return;
      if (!data) data = isCjk ? __hanjaLocalLookup(q) : __hanjaLocalSearch(q);
      if (!data) {
        __hanjaLoadDict();
        data = { compounds: [], characters: [] };
      }

      const chars = (data && data.characters) || [];
      const comps = (data && data.compounds) || [];
      if (chars.length === 0 && comps.length === 0) {
        searchRes.innerHTML = `
          <div class="addon-hanja-empty">
            내장 결과가 없습니다.
            <button type="button" class="addon-hanja-naver-link" data-role="naver-fallback">네이버 사전 열기</button>
          </div>
        `;
        const fb = searchRes.querySelector('[data-role="naver-fallback"]');
        if (fb) fb.addEventListener('click', () => __hanjaOpenNaver(q));
        return;
      }
      __hanjaRenderLookupContent(searchRes, q, data, { hideBrand: true });
    };

    inputEl.addEventListener('input', () => {
      runSearch();
    });

    inputEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        runSearch();
      } else if (ev.key === 'Escape' && inputEl.value) {
        ev.stopPropagation();
        inputEl.value = '';
        runSearch();
      }
    });

    clearSearchBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      inputEl.value = '';
      runSearch();
      inputEl.focus();
    });

    wrap.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
      view = b.dataset.view;
      paint();
      if (view === 'history') loadHistory();
    }));

    wrap.querySelectorAll('[data-scope]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.scope === 'paper' && !paper.id) return;
      scope = b.dataset.scope;
      paint();
    }));

    wrap.querySelector('.addon-hanja-vocab-export').addEventListener('click', () => {
      const items = visible();
      if (!items.length) return;
      const date = new Date().toISOString().slice(0, 10);
      __hanjaDownloadCsv(`hanja_sucheop_${scope === 'paper' && paper.id ? `paper${paper.id}` : 'all'}_${date}.csv`, __hanjaVocabCsv(items));
    });

    wrap.querySelector('.addon-hanja-vocab-clear').addEventListener('click', async () => {
      if (!__hanjaCanWrite()) return;
      const onlyPaper = scope === 'paper' && paper.id;
      const ok = typeof __hanjaApi.confirm === 'function'
        ? await __hanjaApi.confirm({
          title: '조회 기록 비우기',
          body: onlyPaper ? `'${paper.title || `논문 #${paper.id}`}'에서 찾은 기록을 지웁니다.` : '모든 논문의 조회 기록을 지웁니다.',
          confirmText: '지우기',
          danger: true,
        })
        : true;
      if (!ok) return;
      const res = await __hanjaApi.fetch(`/history${onlyPaper ? `?paper_id=${encodeURIComponent(paper.id)}` : ''}`, { method: 'DELETE' })
        .catch(() => null);
      if (res && res.ok) {
        history = (await res.json()).items || [];
        paint();
      }
    });

    listEl.addEventListener('click', async (ev) => {
      const jump = ev.target.closest && ev.target.closest('[data-open-paper]');
      if (jump) {
        ev.stopPropagation();
        await __hanjaOpenPaperPage(jump.dataset.openPaper, jump.dataset.openPage);
        return;
      }
      const del = ev.target.closest && ev.target.closest('[data-del]');
      const star = ev.target.closest && ev.target.closest('[data-hstar]');
      if (del && view === 'vocab') {
        ev.stopPropagation();
        if (!__hanjaCanWrite()) return;
        const it = visible()[Number(del.dataset.del)];
        if (!it) return;
        const before = __hanjaVocab;
        __hanjaSetVocab(before.filter((x) => !(x.term === it.term && String(x.paper_id || '') === String(it.paper_id || ''))));
        __hanjaVocabQueue = __hanjaVocabQueue.then(async () => {
          const res = await __hanjaApi.fetch(`/vocab?term=${encodeURIComponent(it.term)}&paper_id=${encodeURIComponent(it.paper_id || '')}`, { method: 'DELETE' })
            .catch(() => null);
          if (res && res.ok) {
            __hanjaSetVocab((await res.json()).items);
          } else {
            __hanjaSetVocab(before);
            if (typeof __hanjaApi.toast === 'function') __hanjaApi.toast(`漢字 수첩 삭제 실패: ${await __hanjaErrorText(res)}`, 'error');
          }
        });
        return;
      }
      if (star && view === 'history') {
        ev.stopPropagation();
        if (!__hanjaCanWrite()) return;
        const it = visible()[Number(star.dataset.hstar)];
        if (!it) return;
        await __hanjaToggleVocab(
          { term: it.term, reading: it.reading || '', meaning: it.meaning || '' },
          { id: String(it.paper_id || ''), title: it.paper_title || '', page: Number(it.page) || 0 },
        );
        paint();
        return;
      }
      const row = ev.target.closest && ev.target.closest('[data-lookup-term]');
      if (row && row.dataset.lookupTerm) {
        inputEl.value = row.dataset.lookupTerm;
        runSearch();
      }
    });

    const paint = () => {
      if (!wrap.isConnected) return;
      const curPaper = __hanjaCurrentPaper();
      if (curPaper.id !== lastPaperId) {
        lastPaperId = curPaper.id;
        paper = curPaper;
        scope = paper.id ? 'paper' : 'all';
      } else {
        paper = curPaper;
        if (!paper.id && scope === 'paper') scope = 'all';
      }

      const writable = __hanjaCanWrite();
      const hasPaper = !!paper.id;
      const curView = __hanjaSelectionView();

      wrap.querySelectorAll('[data-view]').forEach((b) => {
        const on = b.dataset.view === view;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });

      paperScopeBtn.hidden = !hasPaper;
      scopeSep.hidden = !hasPaper;
      wrap.querySelectorAll('[data-scope]').forEach((b) => {
        const on = b.dataset.scope === scope;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-selected', String(on));
      });

      const items = visible();
      const exportBtn = wrap.querySelector('.addon-hanja-vocab-export');
      const clearBtn = wrap.querySelector('.addon-hanja-vocab-clear');
      exportBtn.hidden = view !== 'vocab' || items.length === 0;
      clearBtn.hidden = view !== 'history' || items.length === 0 || !writable;

      countEl.textContent = String(items.length);

      const notes = [];
      if (scope === 'paper' && hasPaper) {
        notes.push(paper.title || `논문 #${paper.id}`);
      }
      if (view === 'history' && __hanjaSettings.record_history === 'false') {
        notes.push('조회 기록 꺼짐');
      }
      if (notes.length) {
        contextLine.textContent = notes.join(' · ');
        contextLine.title = notes.join(' · ');
        contextLine.hidden = false;
      } else {
        contextLine.hidden = true;
      }

      const linkIcon = __hanjaIcon('external-link', 11);
      const delIcon = __hanjaIcon('x', 13);

      const metaLine = (it) => {
        const parts = [];
        const pid = String(it.paper_id || '');
        const page = Number(it.page) || 0;
        const isSameReader = curView === 'reader' && pid && pid === paper.id;

        if (scope === 'all' && (it.paper_title || pid)) {
          const title = it.paper_title || `논문 #${pid}`;
          const label = page > 0 ? `${title} · p.${page}` : title;
          if (pid) {
            parts.push(
              `<button type="button" class="addon-hanja-jump" data-open-paper="${__hanjaEsc(pid)}" data-open-page="${page}" title="${isSameReader ? '해당 페이지로 이동' : '새 탭에서 열기'}">` +
                `<span class="addon-hanja-jump-text">${__hanjaEsc(label)}</span>${linkIcon}` +
              `</button>`
            );
          } else {
            parts.push(`<span>${__hanjaEsc(label)}</span>`);
          }
        } else if (scope === 'paper' && pid && page > 0) {
          parts.push(
            `<button type="button" class="addon-hanja-jump" data-open-paper="${__hanjaEsc(pid)}" data-open-page="${page}" title="${isSameReader ? '해당 페이지로 이동' : '새 탭에서 열기'}">` +
              `<span class="addon-hanja-jump-text">p.${page}</span>${linkIcon}` +
            `</button>`
          );
        }

        if (view === 'history') {
          const ago = __hanjaAgo(it.last_at);
          const cnt = it.count > 1 ? ` · ${it.count}회` : '';
          if (ago) parts.push(`<span class="addon-hanja-stat">${__hanjaEsc(ago + cnt)}</span>`);
        }

        return parts.length ? `<div class="addon-hanja-item-meta">${parts.join('')}</div>` : '';
      };

      const empty = view === 'vocab'
        ? (scope === 'paper' ? '이 논문에 저장한 한자가 없습니다.' : '저장한 한자가 없습니다.') + ' 풀이 팝업의 ☆로 모을 수 있습니다.'
        : (scope === 'paper' ? '이 논문에서 찾은 기록이 없습니다.' : '찾은 기록이 없습니다.') + ' 한자를 드래그하면 여기에 남습니다.';

      listEl.innerHTML = !items.length
        ? `<div class="addon-hanja-empty">${empty}</div>`
        : items.map((it, i) => {
          const saved = __hanjaVocabKeys.has(__hanjaVocabKey(it.term, it.paper_id));
          const isChar = [...String(it.term || '')].length === 1;
          let action = '';
          if (writable) {
            action = view === 'vocab'
              ? `<button type="button" class="addon-hanja-row-act" data-del="${i}" aria-label="수첩에서 지우기">${delIcon || '×'}</button>`
              : !isChar ? '' : `<button type="button" class="addon-hanja-star addon-hanja-row-act${saved ? ' is-saved' : ''}" data-hstar="${i}"
                  aria-label="${saved ? '수첩에서 빼기' : '수첩에 저장'}" aria-pressed="${saved}">${saved ? '★' : '☆'}</button>`;
          }
          return `
          <div class="addon-hanja-item" data-lookup-term="${__hanjaEsc(it.term)}">
            <div class="addon-hanja-item-head">
              <span class="addon-hanja-word">${__hanjaEsc(it.term)}</span>
              <span class="addon-hanja-reading">${__hanjaEsc(it.reading)}</span>
              ${action}
            </div>
            ${it.meaning ? `<div class="addon-hanja-meaning">${__hanjaEsc(it.meaning)}</div>` : ''}
            ${metaLine(it)}
          </div>`;
        }).join('');
    };

    wrap.__hanjaPaint = paint;
    wrap.__hanjaCleanup = () => {
      __hanjaVocabPainters.delete(paint);
    };
    __hanjaVocabPainters.add(paint);
    paint();
    __hanjaLoadVocab();
    if (view === 'history') loadHistory();
  } else if (typeof wrap.__hanjaPaint === 'function') {
    wrap.__hanjaPaint();
  }

  return wrap;
}

// 우측 인스펙터 패널 열기 (서가 · PDF 리더 공통)
function __hanjaOpenInspectorPanel(initialView) {
  if (!__hanjaApi || !__hanjaApi.inspector || typeof __hanjaApi.inspector.open !== 'function') return;
  __hanjaClosePopover();
  let currentWrap = null;

  __hanjaApi.inspector.open({
    title: '簡易字典',
    onClose: () => {
      if (currentWrap && typeof currentWrap.__hanjaCleanup === 'function') {
        currentWrap.__hanjaCleanup();
      }
      currentWrap = null;
    },
    render: (container, handle) => {
      const isFirstMount = !container.querySelector('.addon-hanja-workspace');
      currentWrap = __hanjaMountWorkspace(container, { initialView });

      if (isFirstMount && handle && typeof handle.setFooter === 'function') {
        handle.setFooter([
          {
            label: '설정',
            icon: 'bolt',
            kind: 'primary',
            align: 'left',
            onClick: () => {
              if (__hanjaApi && typeof __hanjaApi.openSettings === 'function') {
                __hanjaApi.openSettings();
              }
            }
          },
          {
            label: '앱 정보',
            icon: 'info',
            kind: 'secondary',
            align: 'left',
            onClick: () => {
              if (__hanjaApi && typeof __hanjaApi.openInfo === 'function') {
                __hanjaApi.openInfo();
              }
            }
          },
          {
            label: '닫기',
            kind: 'secondary',
            align: 'right',
            onClick: () => {
              if (handle && typeof handle.close === 'function') {
                handle.close();
              } else if (__hanjaApi && __hanjaApi.inspector && typeof __hanjaApi.inspector.close === 'function') {
                __hanjaApi.inspector.close();
              }
            }
          }
        ]);
      }
    },
  });
}

function __hanjaRenderLookupContent(targetContainer, rawText, data, opts) {
  const hideBrand = !!(opts && opts.hideBrand);
  const lookupCtx = (opts && opts.lookupCtx) || null;
  const compounds = (data && data.compounds) || [];
  const characters = (data && data.characters) || [];
  const paperId = lookupCtx ? lookupCtx.id : __hanjaCurrentPaper().id;

  const vocabEntries = {}; // data-vocab 키 → 저장할 항목
  const canSave = !!(__hanjaApi && typeof __hanjaApi.fetch === 'function') && __hanjaCanWrite();
  const compHtml = compounds.slice(0, 3).map((c) => {
    const reading = String(c.reading || '').split('/').join(' · ');
    const meaning = String(c.meaning || '').trim();
    const tag = String(c.category || '').trim();
    return `
    <div class="addon-hanja-comp">
      <div class="addon-hanja-comp-head">
        <span class="addon-hanja-word">${__hanjaEsc(c.word)}</span>
        <span class="addon-hanja-reading">${__hanjaEsc(reading)}</span>
        ${tag && !meaning ? `<span class="addon-hanja-comp-tag">${__hanjaEsc(tag)}</span>` : ''}
      </div>
      ${meaning ? `<div class="addon-hanja-meaning">${__hanjaEsc(meaning)}</div>` : ''}
    </div>
  `;
  }).join('');
  // 漢字 수첩에는 글자만 담음 (한자어 줄에는 ☆ 없음 - 한자어는 독음 참고용)

  const charHtml = characters.map((ch, hi) => {
    const rawRad = ch.radical && ch.radical !== '-' ? String(ch.radical) : '';
    const radText = ch.strokes && ch.strokes > 0
      ? `${__hanjaEsc(rawRad)} · ${__hanjaEsc(String(ch.strokes))}획`
      : __hanjaEsc(rawRad);
    const primaryHuneum = `${ch.hun || ''} ${ch.eum || ''}`.trim();
    const rawMeaning = String(ch.meaning || '').trim();
    const showDesc = rawMeaning && rawMeaning !== primaryHuneum;
    const known = ch.eum && ch.eum !== '-';
    const variants = (ch.variants || []).filter((v) => !(ch.via && v.char === ch.via.char && v.kind === '정자'));
    const variantsHtml = variants.length
      ? `<div class="addon-hanja-char-var">${variants.slice(0, 4).map((v) => `${__hanjaEsc(v.kind)} <span class="addon-hanja-var-glyph">${__hanjaEsc(v.char)}</span>`).join(' · ')}</div>`
      : '';
    if (known) vocabEntries[`h${hi}`] = { term: ch.hanja, reading: primaryHuneum, meaning: rawMeaning };
    return `
      <div class="addon-hanja-char-row">
        <span class="addon-hanja-char-glyph">${__hanjaEsc(ch.hanja)}</span>
        <div class="addon-hanja-char-body">
          <span class="addon-hanja-huneum">${__hanjaEsc(ch.hun)} <strong>${__hanjaEsc(ch.eum)}</strong></span>
          ${radText ? `<span class="addon-hanja-rad">${radText}</span>` : ''}
          ${ch.via ? `<div class="addon-hanja-char-via">${__hanjaEsc(ch.via.kind)} → 정자 <strong>${__hanjaEsc(ch.via.char)}</strong>의 풀이</div>` : ''}
          ${showDesc ? `<div class="addon-hanja-char-desc">${__hanjaEsc(rawMeaning)}</div>` : ''}
          ${variantsHtml}
        </div>
        ${canSave && known ? __hanjaStarHtml(`h${hi}`, ch.hanja, paperId) : ''}
      </div>
    `;
  }).join('');

  const emptyHtml = (compounds.length === 0 && characters.length === 0)
    ? (data && data.loading
      ? `<div class="addon-hanja-empty">사전을 불러오는 중입니다…</div>`
      : `<div class="addon-hanja-empty">내장 옥편에 없는 글자입니다.</div>`)
    : '';

  const extIcon = __hanjaIcon('external-link', 11);

  targetContainer.innerHTML = `
    <div class="addon-hanja-pop-body">
      ${compHtml}
      ${charHtml ? `<div class="addon-hanja-char-list">${charHtml}</div>` : ''}
      ${emptyHtml}
    </div>
    <div class="addon-hanja-pop-foot${hideBrand ? ' is-compact' : ''}">
      ${hideBrand ? '' : `<span class="addon-hanja-foot-brand">
        <span class="addon-hanja-foot-icon">${__hanjaSelfIcon(14)}</span>
        <span class="addon-hanja-foot-label">簡易字典</span>
      </span>`}
      <button type="button" class="addon-hanja-naver-link" data-naver-query="${__hanjaEsc(rawText)}">네이버 사전${extIcon}</button>
    </div>
  `;

  const bodyEl = targetContainer.querySelector('.addon-hanja-pop-body');
  if (bodyEl) {
    bodyEl.scrollTop = 0;
  }

  targetContainer.querySelectorAll('[data-vocab]').forEach((btn) => {
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const entry = vocabEntries[btn.dataset.vocab];
      if (!entry || btn.disabled) return;
      const setStar = (on) => {
        btn.classList.toggle('is-saved', on);
        btn.textContent = on ? '★' : '☆';
        btn.setAttribute('aria-label', on ? '수첩에서 빼기' : '수첩에 저장');
        btn.setAttribute('aria-pressed', String(on));
      };
      const nowSaved = await __hanjaToggleVocab(entry, lookupCtx, setStar);
      if (nowSaved === null) return;
      setStar(nowSaved);
    });
  });

  const naverBtn = targetContainer.querySelector('[data-naver-query]');
  if (naverBtn) {
    naverBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      __hanjaOpenNaver(rawText);
      if (!hideBrand) __hanjaClosePopover();
    });
  }
}

// ── 코어 공용 팝오버를 이용한 한자 드래그 풀이 ────────────────────────────
async function __hanjaShowLookupPopover(rawInput, rect, paperCtx) {
  if (!__hanjaIsActive()) return;
  if (!__hanjaApi || !__hanjaApi.popover || typeof __hanjaApi.popover.open !== 'function') return;
  if (__hanjaSettings.auto_selection_tooltip === 'false') return;

  const rawText = String(rawInput || '').trim();
  const normText = __hanjaNorm(rawText);
  if (!normText || normText.length > 24 || !__HANJA_CJK_RE.test(normText)) return;

  const now = Date.now();
  if (rawText === __hanjaLastSig && now - __hanjaLastAt < 350) return;
  __hanjaLastSig = rawText;
  __hanjaLastAt = now;

  const anchorRect = (rect && (rect.width > 0 || rect.height > 0))
    ? rect
    : {
      left: __hanjaPointerX,
      top: __hanjaPointerY - 14,
      right: __hanjaPointerX,
      bottom: __hanjaPointerY + 6,
      width: 0,
      height: 20
    };

  const seq = ++__hanjaLookupSeq;
  const ctx = paperCtx || __hanjaCurrentPaper();

  const openOrUpdate = (data) => {
    if (seq !== __hanjaLookupSeq) return false;
    const renderBody = (el) => {
      el.classList.add('addon-hanja-pop-host');
      __hanjaRenderLookupContent(el, rawText, data, { lookupCtx: ctx });
    };
    if (__hanjaPopoverHandle && typeof __hanjaPopoverHandle.isOpen === 'function' && __hanjaPopoverHandle.isOpen()) {
      __hanjaPopoverHandle.update({ anchorRect, render: renderBody });
      return true;
    }
    const handle = __hanjaApi.popover.open({
      anchorRect,
      maxWidth: 304,
      closeOnOutsideClick: true,
      closeOnEscape: true,
      render: renderBody,
      onClose: () => {
        if (__hanjaPopoverHandle === handle) __hanjaPopoverHandle = null;
      }
    });
    if (!handle) return false; // 애드온 비활성 상태
    __hanjaPopoverHandle = handle;
    return true;
  };

  const finish = (data) => {
    if (openOrUpdate(data)) {
      __hanjaRecordHistory(rawText, data, ctx);
    }
  };

  const localData = __hanjaLocalLookup(rawText);
  const hasBackend = !!(__hanjaApi && typeof __hanjaApi.fetch === 'function');
  if (localData && (__hanjaMaxCjkRun(rawText) < 2 || !hasBackend)) {
    finish(localData);
    return;
  }

  // 한자어(연속 두 글자 이상)는 백엔드 SQLite 확장 사전에서 최장 일치로 조회.
  // 로컬 백엔드는 보통 수 ms 내에 답하므로 220ms만 기다려 깜빡임 없이 한 번에 표시.
  if (!localData) __hanjaLoadDict();
  const remotePromise = __hanjaFetchJson(`/lookup?q=${encodeURIComponent(rawText)}`);
  const early = await Promise.race([remotePromise, new Promise((r) => setTimeout(() => r(undefined), 220))]);
  if (seq !== __hanjaLookupSeq) return;
  if (early !== undefined) {
    finish(early || localData || { compounds: [], characters: [] });
    return;
  }

  if (!openOrUpdate(localData || { loading: true })) return;
  const remote = await remotePromise;
  if (seq !== __hanjaLookupSeq) return;
  if (!__hanjaPopoverHandle || !__hanjaPopoverHandle.isOpen()) return;
  if (remote) finish(remote);
  else if (!localData) openOrUpdate({ compounds: [], characters: [] });
  else __hanjaRecordHistory(rawText, localData, ctx);
}

// ── PDF 바깥(서지 상세·초록·메모 등) 최상위 문서 드래그 감지 ─────────────
function __hanjaIsIgnoredTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return !!target.closest(
    '.addon-floating-popover, .addon-hanja-workspace, [data-addon-launch="hanja"], [data-addon-tile-id="hanja"]'
  );
}

function __hanjaExtractTopSelection() {
  try {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    const anchor = sel.anchorNode || sel.focusNode;
    const anchorEl = anchor ? (anchor.nodeType === 1 ? anchor : anchor.parentElement) : null;
    if (anchorEl && __hanjaIsIgnoredTarget(anchorEl)) return null;

    let rect = null;
    if (sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      const r = range.getBoundingClientRect();
      if (r && (r.width > 0 || r.height > 0)) {
        rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      } else {
        const rects = range.getClientRects();
        if (rects && rects.length > 0) {
          const r0 = rects[0];
          rect = { left: r0.left, top: r0.top, right: r0.right, bottom: r0.bottom, width: r0.width, height: r0.height };
        }
      }
    }
    return { text, rect };
  } catch (_err) {
    return null;
  }
}

function __hanjaBindTopDocEvents() {
  if (typeof __hanjaDocCleanup === 'function') {
    __hanjaDocCleanup();
    __hanjaDocCleanup = null;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const recordPointer = (ev) => {
    if (typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
      __hanjaPointerX = ev.clientX;
      __hanjaPointerY = ev.clientY;
    }
  };

  const checkSelection = () => {
    if (!__hanjaIsActive()) return;
    const info = __hanjaExtractTopSelection();
    if (!info || !info.text) return;
    if (!__HANJA_CJK_RE.test(__hanjaNorm(info.text))) return;
    __hanjaShowLookupPopover(info.text, info.rect, __hanjaCurrentPaper(null, 0));
  };

  const onDown = (ev) => {
    if (!__hanjaIsActive()) {
      __hanjaDocDragArmed = false;
      return;
    }
    recordPointer(ev);
    if (__hanjaIsIgnoredTarget(ev.target)) {
      __hanjaDocDragArmed = false;
      return;
    }
    __hanjaDocDragArmed = true;
  };

  const onUp = (ev) => {
    if (!__hanjaIsActive()) {
      __hanjaDocDragArmed = false;
      return;
    }
    recordPointer(ev);
    if (!__hanjaDocDragArmed) return;
    __hanjaDocDragArmed = false;
    if (__hanjaIsIgnoredTarget(ev.target)) return;
    setTimeout(checkSelection, 20);
  };

  const onKeyUp = (ev) => {
    if (!__hanjaIsActive()) return;
    if (!ev.shiftKey) return;
    if (__hanjaIsIgnoredTarget(ev.target)) return;
    setTimeout(checkSelection, 20);
  };

  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('pointerup', onUp, true);
  document.addEventListener('keyup', onKeyUp, true);

  __hanjaDocCleanup = () => {
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('keyup', onKeyUp, true);
  };
}

Paperdana.addons.define('hanja', (api) => {
  __hanjaApi = api;
  __hanjaAnnotationToolActive = false;
  __hanjaSyncSettings();
  __hanjaLoadDict();
  __hanjaLoadVocab();
  __hanjaBindTopDocEvents();

  if (api && api.selection && typeof api.selection.onChange === 'function') {
    api.selection.onChange(() => {
      __hanjaNotifyVocabPainters();
    });
  }

  if (api && api.reader) {
    if (typeof api.reader.onTextSelect === 'function') {
      api.reader.onTextSelect((payload) => {
        const text = payload && typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!text) {
          __hanjaClosePopover();
          return;
        }
        if (__hanjaAnnotationToolActive) return;
        const ctx = __hanjaCurrentPaper(payload.paper, payload.page);
        __hanjaShowLookupPopover(text, payload.rect, ctx);
      });
    }
    if (typeof api.reader.onToolChange === 'function') {
      api.reader.onToolChange((info) => {
        __hanjaAnnotationToolActive = !!(info && info.active);
        if (__hanjaAnnotationToolActive) __hanjaClosePopover();
      });
    }
    if (typeof api.reader.onOpen === 'function') {
      api.reader.onOpen(() => {
        __hanjaAnnotationToolActive = false;
        __hanjaLoadVocab();
        __hanjaNotifyVocabPainters();
      });
    }
    if (typeof api.reader.onClose === 'function') {
      api.reader.onClose(() => {
        __hanjaAnnotationToolActive = false;
        __hanjaClosePopover();
        __hanjaNotifyVocabPainters();
      });
    }
    if (typeof api.reader.onPageChange === 'function') {
      api.reader.onPageChange(() => {
        __hanjaClosePopover();
      });
    }
  }

  return {
    onLaunch: async () => {
      __hanjaOpenInspectorPanel();
    },

    settingsPanel: {
      // 코어 공식 애드온(ocr · crossread)과 동일한 .settings-side-panel.ssp-detail.addon-panel 구조
      render: async (container, handle) => {
        const settings = await api.settings.get();
        const DEFAULTS = {
          auto_selection_tooltip: 'true',
          record_history: 'true',
        };
        const cur = {
          auto_selection_tooltip: settings.auto_selection_tooltip !== 'false' ? 'true' : 'false',
          record_history: settings.record_history !== 'false' ? 'true' : 'false',
        };
        __hanjaSettings.auto_selection_tooltip = cur.auto_selection_tooltip;
        __hanjaSettings.record_history = cur.record_history;

        const info = (label, tip) => `<span class="settings-row-info" tabindex="0" role="img" aria-label="${label} 설명" data-tooltip="${tip}">${__hanjaIcon('info', 13)}</span>`;
        const switchRow = (key, title, tip, on) => `
          <div class="settings-row">
            <div class="settings-row-label">
              <span class="settings-row-title"><span>${title}</span>${info(title, tip)}</span>
            </div>
            <div class="settings-row-control">
              <button type="button" class="pd-switch ${on ? 'is-on' : ''}" role="switch"
                      aria-checked="${on}" aria-label="${title}" data-key="${key}">
                <span class="pd-switch-knob"></span>
              </button>
            </div>
          </div>`;

        container.innerHTML = `
          <div class="settings-side-panel ssp-detail addon-panel addon-hanja addon-hanja-settings">
            <div class="settings-rows-group">
              ${switchRow('auto_selection_tooltip', '드래그 팝업', 'PDF나 서지 화면에서 한자를 드래그하면 훈·음 팝업을 띄웁니다.', cur.auto_selection_tooltip === 'true')}
              ${switchRow('record_history', '조회 기록', '드래그해 찾은 한자를 최근 기록에 남깁니다.', cur.record_history === 'true')}
            </div>
            <div class="addon-hanja-set-reset">
              <button type="button" class="btn btn-secondary btn-sm" id="btnResetSettings">기본값 복원</button>
            </div>
          </div>
        `;

        if (handle && typeof handle.setFooter === 'function') {
          handle.setFooter([
            {
              label: '닫기',
              kind: 'secondary',
              align: 'right',
              onClick: () => {
                if (typeof handle.close === 'function') handle.close();
              }
            }
          ]);
        }

        let isResetting = false;
        const paintSwitch = (btn, on) => {
          btn.classList.toggle('is-on', on);
          btn.setAttribute('aria-checked', String(on));
        };

        container.querySelectorAll('.pd-switch[data-key]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            if (btn.classList.contains('is-pending') || isResetting) return;
            btn.classList.add('is-pending');
            const key = btn.dataset.key;
            const nextVal = !btn.classList.contains('is-on');
            paintSwitch(btn, nextVal);
            try {
              await api.settings.set({ [key]: String(nextVal) });
              __hanjaSettings[key] = String(nextVal);
              __hanjaSyncDragSwitches();
              __hanjaNotifyVocabPainters();
            } catch (err) {
              paintSwitch(btn, !nextVal);
              api.toast(`저장 실패: ${err.message}`, 'error');
            } finally {
              btn.classList.remove('is-pending');
            }
          });
        });

        const resetBtn = container.querySelector('#btnResetSettings');
        resetBtn.addEventListener('click', async () => {
          if (isResetting) return;
          isResetting = true;
          resetBtn.disabled = true;
          const before = { ...__hanjaSettings };
          container.querySelectorAll('.pd-switch[data-key]').forEach((sw) => paintSwitch(sw, DEFAULTS[sw.dataset.key] === 'true'));
          Object.assign(__hanjaSettings, DEFAULTS);
          __hanjaSyncDragSwitches();
          __hanjaNotifyVocabPainters();
          try {
            await api.settings.set(DEFAULTS);
          } catch (err) {
            Object.assign(__hanjaSettings, before);
            __hanjaSyncDragSwitches();
            __hanjaNotifyVocabPainters();
            api.toast(`저장 실패: ${err.message}`, 'error');
          } finally {
            isResetting = false;
            resetBtn.disabled = false;
          }
        });
      }
    }
  };
});
