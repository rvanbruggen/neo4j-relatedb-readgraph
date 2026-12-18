import ForceGraph from 'force-graph';
import { Q, SAMPLE_QUERIES, type Book, type Envelope } from './readgraph';
import { parseCsv, toBooks } from './goodreads.js';
import { MODELS, Librarian, type ToolEvent } from './librarian';
import { RELAY_URL } from './relay';
import type { InitInfo } from './worker';

// Installable app (PWA): register the service worker in production builds only,
// so the Vite dev server is never served from a stale cache.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch((err) => console.warn('service worker not registered', err));
  });
}

// ---------------------------------------------------------------------------
// Worker client: the relate database lives in a dedicated worker (OPFS).

type Env = Envelope & { wallMs: number };
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
let seq = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let onProgress: ((done: number, total: number) => void) | null = null;

worker.onmessage = (e) => {
  const d = e.data;
  if (d.progress != null) { onProgress?.(d.progress, d.total); return; }
  const p = pending.get(d.id);
  if (!p) return;
  pending.delete(d.id);
  if (d.error) {
    if (d.trap) pill('engine', 'engine crashed, reload the page', 'warn');
    p.reject(new Error(d.error));
  } else p.resolve(d.result);
};

function call<T = any>(op: string, extra: Record<string, unknown> = {}): Promise<T> {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, ...extra });
  });
}
const q = (cypher: string, params?: Record<string, unknown>) => call<Env>('exec', { cypher, params });

// ---------------------------------------------------------------------------
// Small DOM helpers

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const fmtMs = (ms?: number) => (ms == null ? '' : ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : ms.toFixed(0)) + ' ms';
const stars = (r: unknown) => (r == null ? '' : '★'.repeat(Math.floor(Number(r))) + (Number(r) % 1 ? '½' : ''));
const STATUS: Record<string, string> = { read: 'read', 'to-read': 'to read', 'currently-reading': 'reading now' };
const status = (s: unknown) => STATUS[String(s)] ?? String(s ?? '');
/** "James Baldwin · 1963 · ★★★★" for list rows. */
const bookMeta = (r: any) => [r.author, r.year, r.status === 'read' ? stars(r.rating) || 'read' : status(r.status)].filter(Boolean).join(' · ');
const debounce = <A extends unknown[]>(fn: (...a: A) => void, ms: number) => {
  let t: number | undefined;
  return (...a: A) => { clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); };
};
const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function pill(key: string, html: string, kind: 'ok' | 'warn' | 'busy' | '' = '') {
  let el = document.getElementById(`pill-${key}`);
  if (!el) {
    el = document.createElement('span');
    el.id = `pill-${key}`;
    $('#status').appendChild(el);
  }
  el.className = `pill ${kind}`;
  el.innerHTML = html;
}

/** "⚡ 3.2 ms · 10 rows" plus a disclosure with the exact Cypher that ran. */
function qmeta(el: HTMLElement, env: Env | null, cypher: string, params?: Record<string, unknown>) {
  if (!env) { el.innerHTML = ''; return; }
  const engineMs = env.elapsed_ms ?? env.wallMs;
  const p = params && Object.keys(params).length ? `\n\n// params\n${JSON.stringify(params)}` : '';
  el.innerHTML = `<span class="ms">${fmtMs(engineMs)}</span> in relate · ${env.rows.length} row${env.rows.length === 1 ? '' : 's'}
    <details><summary>show Cypher</summary><pre>${esc(cypher.replace(/^\n+|\s+$/g, '').replace(/^ {4}/gm, ''))}${esc(p)}</pre></details>
    ${env.error ? `<div class="error">${esc(env.error)}</div>` : ''}`;
}

// ---------------------------------------------------------------------------
// State

const state = {
  bookId: null as number | null,
  unreadOnly: false,
  reader: localGet('readgraph-reader') || 'you',
  owner: 'me', // the reader whose Goodreads export this is; read from the Meta node at boot
};
type RecMode = 'graph' | 'vector';
let recMode: RecMode = localGet('readgraph-recmode') === 'vector' ? 'vector' : 'graph';
const lastRecs: Record<RecMode, any[]> = { graph: [], vector: [] };

function localGet(k: string) { try { return localStorage.getItem(k); } catch { return null; } }
function localSet(k: string, v: string | null) {
  try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode */ }
}

// ---------------------------------------------------------------------------
// Tabs

const tabs = [...document.querySelectorAll<HTMLButtonElement>('.tabs button[data-tab]')];
const tabBar = $('.tabs');
const moreBtn = $<HTMLButtonElement>('#more-btn');
const mainEl = $('main');
function setMoreOpen(open: boolean) {
  tabBar.classList.toggle('open', open);
  moreBtn.setAttribute('aria-expanded', String(open));
}
function showTab(name: string) {
  const changed = document.body.dataset.tab !== name;
  for (const b of tabs) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const s of document.querySelectorAll<HTMLElement>('.tab')) s.hidden = s.id !== `tab-${name}`;
  // Mobile: the "More" button stands in for the tabs in its menu.
  const inMore = tabs.find((b) => b.dataset.tab === name && b.closest('.more-menu'));
  moreBtn.classList.toggle('on', !!inMore);
  if (inMore) moreBtn.dataset.fam = inMore.dataset.fam; else delete moreBtn.dataset.fam;
  setMoreOpen(false);
  document.body.dataset.tab = name;
  if (changed) mainEl.scrollTop = 0;
  history.replaceState(null, '', `${location.search}#${name}`);
  if (name === 'next') renderNext();
  if (name === 'taste') renderTaste();
  if (name === 'data') renderData();
  if (name === 'librarian') renderMemory();
  if (name === 'book' && recGraph) setTimeout(() => sizeGraph(recGraph!, $('#viz-rec')), 0);
  if (name === 'path' && pathGraph) setTimeout(() => sizeGraph(pathGraph!, $('#viz-path')), 0);
}
tabs.forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab!)));
moreBtn.addEventListener('click', () => setMoreOpen(!tabBar.classList.contains('open')));
document.addEventListener('click', (e) => { if (!(e.target as HTMLElement).closest('.tabs')) setMoreOpen(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMoreOpen(false); });
window.addEventListener('hashchange', () => {
  const t = location.hash.slice(1);
  if (tabs.some((b) => b.dataset.tab === t && b.getAttribute('aria-selected') !== 'true')) showTab(t);
});

// ---------------------------------------------------------------------------
// Search box with keyboard navigation (shared by the book tab and path pickers)

function attachSearch(input: HTMLInputElement, list: HTMLUListElement, pick: (row: any) => void) {
  let rows: any[] = [];
  let active = -1;
  const render = () => {
    list.innerHTML = rows.length
      ? rows.map((r, i) => `<li role="option" data-i="${i}" aria-selected="${i === active}"><span>${esc(r.title)}</span><span class="meta">${esc(bookMeta(r))}</span></li>`).join('')
      : `<li class="empty">No books found</li>`;
    list.hidden = false;
  };
  const run = debounce(async () => {
    const text = input.value.trim();
    if (!text) { list.hidden = true; return; }
    // Add a fuzzy variant of every word so typos still match.
    const lucene = text.split(/\s+/).map((w) => w.replace(/[+\-!(){}[\]^"~*?:\\/]/g, '')).filter(Boolean)
      .map((w) => (w.length > 3 ? `(${w}* OR ${w}~)` : `${w}*`)).join(' AND ');
    if (!lucene) return;
    const env = await q(Q.search, { q: lucene });
    rows = env.error ? [] : env.rows;
    active = rows.length ? 0 : -1;
    render();
  }, 120);
  input.addEventListener('input', run);
  input.addEventListener('focus', () => { if (input.value.trim() && rows.length) list.hidden = false; });
  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { active = Math.min(rows.length - 1, active + 1); render(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); render(); e.preventDefault(); }
    else if (e.key === 'Enter' && rows[active]) { pick(rows[active]); list.hidden = true; e.preventDefault(); }
    else if (e.key === 'Escape') list.hidden = true;
  });
  list.addEventListener('mousedown', (e) => {
    const li = (e.target as HTMLElement).closest('li[data-i]') as HTMLElement | null;
    if (li) { pick(rows[+li.dataset.i!]); list.hidden = true; e.preventDefault(); }
  });
  input.addEventListener('blur', () => setTimeout(() => (list.hidden = true), 150));
}

// ---------------------------------------------------------------------------
// Books tab

const searchInput = $<HTMLInputElement>('#search');
attachSearch(searchInput, $<HTMLUListElement>('#search-results'), (row) => {
  searchInput.value = row.title;
  selectBook(row.id);
});
$<HTMLInputElement>('#unread-only').addEventListener('change', (e) => {
  state.unreadOnly = (e.target as HTMLInputElement).checked;
  if (state.bookId != null) selectBook(state.bookId);
});

function recList(ol: HTMLElement, rows: any[], opts: { score?: (r: any) => string; why?: (r: any) => string; empty?: string } = {}) {
  ol.innerHTML = rows.length
    ? rows.map((r) => `<li data-id="${r.id}" title="Open ${esc(r.title)}">
        <span class="name">${esc(r.title)}</span>
        <span class="score">${opts.score ? opts.score(r) : ''}</span>
        <span class="why">${esc(bookMeta(r))}${opts.why ? ' · ' + esc(opts.why(r)) : ''}</span>
      </li>`).join('')
    : `<li class="empty">${opts.empty ?? 'Nothing found.'}</li>`;
}
document.addEventListener('click', (e) => {
  const li = (e.target as HTMLElement).closest('.recs li[data-id]') as HTMLElement | null;
  if (!li || (e.target as HTMLElement).closest('button')) return;
  showTab('book');
  selectBook(+li.dataset.id!);
  window.scrollTo({ top: 0, behavior: 'smooth' });
  mainEl.scrollTo({ top: 0, behavior: 'smooth' }); // mobile: main is the scroller
});

/** Open Library cover: by the enriched cover id, else by ISBN. */
const coverUrl = (b: any) => b.coverId ? `https://covers.openlibrary.org/b/id/${b.coverId}-M.jpg?default=false`
  : b.isbn13 ? `https://covers.openlibrary.org/b/isbn/${b.isbn13}-M.jpg?default=false` : null;

async function selectBook(id: number, pushViz = true) {
  state.bookId = id;
  const params = { id, unreadOnly: state.unreadOnly };
  const [book, graph, vector, rating] = await Promise.all([
    q(Q.book, { id }),
    q(Q.similarGraph, params),
    q(Q.similarVector(state.unreadOnly), { id }),
    q(`MATCH (:Reader {name: $reader})-[r:LIKES|DISLIKES]->(:Book {id: $id}) RETURN type(r) AS verdict`, { reader: state.reader, id }),
  ]);
  const b = book.rows[0];
  if (!b) return;
  searchInput.value = b.title;
  const verdict = rating.rows[0]?.verdict;
  const tag = (cls: string, text: unknown, title = '') => `<span class="tag ${cls}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;
  const when = b.status === 'read' ? (b.dateRead ? `read ${b.dateRead}` : 'read') : `${status(b.status)}${b.dateAdded ? ` since ${b.dateAdded}` : ''}`;
  $('#book-card').innerHTML = `
    <div class="book-main">
      ${coverUrl(b) ? `<img class="cover" alt="" loading="lazy" referrerpolicy="no-referrer" src="${esc(coverUrl(b))}" onerror="this.hidden=true">` : ''}
      <div>
        <h3>${esc(b.title)}${b.subtitle ? `<small>${esc(b.subtitle)}</small>` : ''}</h3>
        <p class="byline">${esc(b.author ?? 'unknown author')}${b.contributors.length ? `, with ${esc(b.contributors.join(', '))}` : ''}${b.series ? ` · ${esc(b.series)}${b.seriesPosition != null ? ` #${b.seriesPosition}` : ''}` : ''}</p>
        <div class="facts-inline">
          ${tag(b.status === 'read' ? 'read' : 'unread', when)}
          ${b.rating != null ? tag('stars', stars(b.rating), `${state.owner} rated it ${b.rating}/5`) : ''}
          ${b.originalYear ? tag('plain', b.originalYear, 'first published') : ''}
          ${b.pages ? tag('plain', `${b.pages} p.`) : ''}
          ${b.language ? tag('plain', b.language) : ''}
          ${b.forms.map((f: string) => tag('plain', f)).join('')}
          ${b.shelves.map((s: string) => tag('shelf', s, `${state.owner}'s shelf`)).join('')}
          ${b.subjects.map((s: string) => tag('subject', s, 'subject from Open Library')).join('')}
        </div>
        <p class="detail">${b.publisher ? esc(b.publisher) + ' · ' : ''}<a href="https://www.goodreads.com/book/show/${esc(b.goodreadsId)}" target="_blank" rel="noopener">on Goodreads</a>${b.olWorkKey ? ` · <a href="https://openlibrary.org${esc(b.olWorkKey)}" target="_blank" rel="noopener">on Open Library</a>` : ''}</p>
        ${b.review ? `<p class="review">${esc(b.review)}</p>` : ''}
      </div>
    </div>
    <div class="rate" role="group" aria-label="Rate this book">
      <button data-verdict="like" class="${verdict === 'LIKES' ? 'on-like' : ''}">I like this</button>
      <button data-verdict="dislike" class="${verdict === 'DISLIKES' ? 'on-dislike' : ''}">Not for me</button>
    </div>`;
  $('#book-card').querySelectorAll<HTMLButtonElement>('.rate button').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const v = btn.dataset.verdict!;
      const already = (v === 'like' && verdict === 'LIKES') || (v === 'dislike' && verdict === 'DISLIKES');
      if (already) await q(Q.unrate, { reader: state.reader, id });
      else await q(Q.rate, { reader: state.reader, id, verdict: v, at: Date.now() });
      selectBook(id, false);
    }),
  );

  recList($('#rec-graph'), graph.rows, { score: (r) => r.score.toFixed(1), why: (r) => r.why.join(', ') });
  qmeta($('#qm-graph'), graph, Q.similarGraph, params);
  recList($('#rec-vector'), vector.rows, { score: (r) => r.score.toFixed(3) });
  qmeta($('#qm-vector'), vector, Q.similarVector(state.unreadOnly), { id });
  lastRecs.graph = graph.rows;
  lastRecs.vector = vector.rows;
  if (pushViz) drawNeighbourhood(id);
}

// ---- Graph walk | Vector neighbours sub-tabs ----

const subtabs = [...document.querySelectorAll<HTMLButtonElement>('.subtabs button')];
function setRecMode(mode: RecMode, focus = false) {
  recMode = mode;
  localSet('readgraph-recmode', mode);
  for (const b of subtabs) {
    const on = b.dataset.mode === mode;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  }
  $('#panel-graph').hidden = mode !== 'graph';
  $('#panel-vector').hidden = mode !== 'vector';
  $('#rec-card').dataset.fam = mode === 'graph' ? 'red' : 'blue';
  legend($('#legend-rec'));
  if (state.bookId != null) drawNeighbourhood(state.bookId);
}
// ---- Mobile: list or neighbourhood graph, one at a time ----

const mviewTabs = [...document.querySelectorAll<HTMLButtonElement>('.mview button')];
function setMobileView(view: string) {
  $('#tab-book').dataset.mview = view;
  for (const b of mviewTabs) b.setAttribute('aria-selected', String(b.dataset.mview === view));
  localSet('readgraph-mview', view);
}
mviewTabs.forEach((b) => b.addEventListener('click', () => setMobileView(b.dataset.mview!)));
setMobileView(localGet('readgraph-mview') === 'graph' ? 'graph' : 'list');

subtabs.forEach((b) => {
  b.addEventListener('click', () => setRecMode(b.dataset.mode as RecMode));
  b.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      setRecMode(recMode === 'graph' ? 'vector' : 'graph', true);
    }
  });
});

// ---------------------------------------------------------------------------
// Graph visualisation (force-graph on canvas)

interface VNode { id: string; label: string; name: string; bookId?: number; main?: boolean; rec?: boolean; x?: number; y?: number }
interface VLink { source: string; target: string; type: string }

const LABEL_COLOURS: Record<string, () => [string, string]> = {
  Book: () => [css('--yellow'), css('--ink')],
  Author: () => [css('--red'), '#fff'],
  Shelf: () => [css('--blue'), '#fff'],
  Subject: () => [css('--blue-tint'), css('--ink')],
  Series: () => [css('--ink'), '#fff'],
  Publisher: () => ['#ffffff', css('--ink')],
  Decade: () => [css('--red-tint'), css('--ink')],
  Form: () => [css('--yellow-tint'), css('--ink')],
};
const LABEL_NAMES: Record<string, string> = { Book: 'Book', Author: 'Author', Shelf: 'Shelf', Subject: 'Subject', Series: 'Series', Publisher: 'Publisher', Decade: 'Decade', Form: 'Form' };

function legend(el: HTMLElement) {
  el.innerHTML = Object.keys(LABEL_COLOURS).map((k) => `<span style="--c:${LABEL_COLOURS[k]()[0]}">${LABEL_NAMES[k]}</span>`).join('')
    + `<span style="--c:${css('--yellow')}; outline: 3px solid ${css('--red')}; outline-offset: -1px">top ${recMode === 'graph' ? 'graph-walk' : 'vector'} picks</span>`
    + (recMode === 'vector' ? `<span class="dash">vector similarity (not stored in the graph)</span>` : '');
}

function makeGraph(el: HTMLElement) {
  const g = new ForceGraph<VNode, VLink>(el)
    .backgroundColor('#ffffff')
    .nodeId('id')
    .linkColor((l) => (l.type === 'SIMILAR' ? css('--blue') : 'rgba(17,17,17,0.35)'))
    .linkWidth((l) => (l.type === 'SIMILAR' ? 2 : 1.2))
    .linkLineDash((l) => (l.type === 'SIMILAR' ? [4, 3] : null))
    .nodeRelSize(5)
    .cooldownTicks(120)
    .nodeLabel((n) => `${LABEL_NAMES[n.label] ?? n.label}: ${n.name}`)
    .nodeCanvasObject((n, ctx, scale) => {
      const [fill] = (LABEL_COLOURS[n.label] ?? LABEL_COLOURS.Book)();
      const size = n.main ? 13 : n.label === 'Book' ? 7 : 10;
      const x = n.x ?? 0, y = n.y ?? 0;
      ctx.fillStyle = fill;
      ctx.strokeStyle = n.rec ? css('--red') : css('--ink');
      ctx.lineWidth = (n.rec ? 3 : 1.5) / Math.max(scale * 0.6, 0.6);
      ctx.beginPath();
      ctx.rect(x - size / 2, y - size / 2, size, size); // Mondrian: squares, not circles
      ctx.fill();
      ctx.stroke();
      const show = n.main || n.label !== 'Book' || n.rec || scale > 2.2;
      if (!show) return;
      const fs = Math.max(10 / scale, n.main ? 5 : 3.2);
      ctx.font = `${n.main || n.label !== 'Book' ? 700 : 500} ${fs}px Helvetica Neue, Helvetica, Arial, sans-serif`;
      const label = n.name.length > 28 ? n.name.slice(0, 27) + '…' : n.name;
      const w = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillRect(x - w / 2 - 1, y + size / 2 + 1, w + 2, fs + 2);
      ctx.fillStyle = css('--ink');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(label, x, y + size / 2 + 2);
    })
    .nodePointerAreaPaint((n, color, ctx) => {
      const size = n.main ? 13 : n.label === 'Book' ? 7 : 10;
      ctx.fillStyle = color;
      ctx.fillRect((n.x ?? 0) - size / 2 - 2, (n.y ?? 0) - size / 2 - 2, size + 4, size + 4);
    })
    .onNodeClick((n) => { if (n.bookId != null) selectBook(n.bookId); });
  g.d3Force('charge')?.strength(-90);
  sizeGraph(g, el);
  const refit = debounce(() => g.zoomToFit(300, 30), 150);
  new ResizeObserver(() => { sizeGraph(g, el); refit(); }).observe(el);
  return g;
}
function sizeGraph(g: ForceGraph<VNode, VLink>, el: HTMLElement) {
  if (el.clientWidth) g.width(el.clientWidth).height(el.clientHeight);
}

let recGraph: ForceGraph<VNode, VLink> | null = null;
let pathGraph: ForceGraph<VNode, VLink> | null = null;

let drawSeq = 0;
async function drawNeighbourhood(id: number) {
  const mode = recMode;
  const recs = lastRecs[mode];
  const token = ++drawSeq;
  const env = await q(Q.neighbourhood, { id });
  if (token !== drawSeq || env.error || !env.rows.length) return;
  const nodes = new Map<string, VNode>();
  const links: VLink[] = [];
  const recIds = new Set(recs.slice(0, 5).map((r) => r.id));
  const main = `b${id}`;
  nodes.set(main, { id: main, label: 'Book', name: env.rows[0].bname, bookId: id, main: true });
  for (const r of env.rows) {
    const hub = `${r.xlabel}:${r.xname}`;
    nodes.set(hub, { id: hub, label: r.xlabel, name: r.xname });
    links.push({ source: main, target: hub, type: r.rel });
    for (const o of r.others) {
      const oid = `b${o.id}`;
      if (!nodes.has(oid)) nodes.set(oid, { id: oid, label: 'Book', name: o.name, bookId: o.id, rec: recIds.has(o.id) });
      links.push({ source: oid, target: hub, type: r.rel });
    }
  }
  // Make sure the top recommendations are drawn even if they fell outside the sample.
  for (const r of recs.slice(0, 5)) {
    const oid = `b${r.id}`;
    if (nodes.has(oid)) continue;
    nodes.set(oid, { id: oid, label: 'Book', name: r.title, bookId: r.id, rec: true });
    const conn = await q(`MATCH (:Book {id: $a})-[:WRITTEN_BY|PART_OF|ON_SHELF|ABOUT|PUBLISHED_BY|FROM_DECADE|OF_FORM]->(x)<-[r:WRITTEN_BY|PART_OF|ON_SHELF|ABOUT|PUBLISHED_BY|FROM_DECADE|OF_FORM]-(:Book {id: $b})
                          RETURN labels(x)[0] AS l, coalesce(x.name, toString(x.value) + 's') AS n, type(r) AS t`, { a: id, b: r.id });
    for (const c of conn.rows) {
      const hub = `${c.l}:${c.n}`;
      if (nodes.has(hub)) links.push({ source: oid, target: hub, type: c.t });
    }
  }
  // Vector similarity is computed, not stored: draw it as a dashed link from the book.
  if (mode === 'vector') {
    for (const r of recs.slice(0, 5)) links.push({ source: main, target: `b${r.id}`, type: 'SIMILAR' });
  }
  if (token !== drawSeq) return;
  recGraph ??= makeGraph($('#viz-rec'));
  recGraph.graphData({ nodes: [...nodes.values()], links });
  recGraph.onEngineStop(() => recGraph!.zoomToFit(400, 30));
}

// ---------------------------------------------------------------------------
// Read next tab: the owner's unread pile, ranked

async function renderNext() {
  const p = { reader: state.owner };
  const [next, nextVec, years] = await Promise.all([q(Q.readNext, p), q(Q.readNextVector, p), q(Q.byYear, p)]);
  const empty = 'No unread books, or no rated books to learn from.';
  recList($('#rec-next'), next.rows, { score: (r) => r.score.toFixed(1), why: (r) => r.why.join(', '), empty });
  qmeta($('#qm-next'), next, Q.readNext, p);
  recList($('#rec-nextvec'), nextVec.rows, { score: (r) => r.score.toFixed(3), empty });
  qmeta($('#qm-nextvec'), nextVec, Q.readNextVector, p);
  const max = Math.max(1, ...years.rows.map((r) => r.books));
  $('#history').innerHTML = years.rows.length
    ? years.rows.map((r) => `<div><b>${esc(r.year)}</b><i style="width:${(100 * r.books) / max}%"></i><span>${r.books} books${r.pages ? ` · ${r.pages.toLocaleString()} p.` : ''}${r.avgRating ? ` · ${r.avgRating}★` : ''}</span></div>`).join('')
    : `<p class="hint">No read dates in the data.</p>`;
  qmeta($('#qm-history'), years, Q.byYear, p);
}

// ---------------------------------------------------------------------------
// Your taste tab

const readerInput = $<HTMLInputElement>('#reader');
readerInput.value = state.reader;
readerInput.addEventListener('change', () => {
  state.reader = readerInput.value.trim() || 'you';
  readerInput.value = state.reader;
  localSet('readgraph-reader', state.reader);
  renderTaste();
  librarian.reset();
  if (state.bookId != null) selectBook(state.bookId, false);
});

async function renderTaste() {
  const d = { reader: state.reader };
  const [ratings, forMe, forMeVec, peers, readers] = await Promise.all([
    q(Q.ratings, d), q(Q.forMe, d), q(Q.forMeVector, d), q(Q.peers, d), q(Q.readers),
  ]);
  $('#reader-list').innerHTML = readers.rows.map((r) => `<option value="${esc(r.name)}">${r.likes} likes${r.owner ? ' · library owner' : ''}</option>`).join('');
  ratingList($('#ratings'), ratings.rows, 'No likes yet. Open a book on the Books tab and press “I like this”, or tell the librarian what you like.');
  const noLikes = 'Like a few books first.';
  recList($('#rec-forme'), forMe.rows, { score: (r) => String(r.score), why: (r) => 'because of ' + r.because.join(', '), empty: noLikes });
  qmeta($('#qm-forme'), forMe, Q.forMe, d);
  recList($('#rec-formevec'), forMeVec.rows, { score: (r) => r.score.toFixed(3), empty: noLikes });
  qmeta($('#qm-formevec'), forMeVec, Q.forMeVector, d);
  recList($('#rec-peers'), peers.rows, { score: (r) => String(r.score), why: (r) => 'liked by ' + r.because.join(', '), empty: `Like a few books ${esc(state.owner)} also rated 4 or 5 stars, and the books they loved show up here.` });
  qmeta($('#qm-peers'), peers, Q.peers, d);
}

function ratingList(el: HTMLElement, rows: any[], empty: string) {
  el.innerHTML = rows.length
    ? rows.map((r) => `<li data-id="${r.id}"><span class="name">${esc(r.title)}</span>
        <span><span class="verdict ${r.verdict}">${r.verdict === 'LIKES' ? 'likes' : 'dislikes'}</span>${r.source ? '' : `<button class="x" data-unrate="${r.id}" title="Remove" aria-label="Remove">✕</button>`}</span>
        <span class="why">${esc(bookMeta(r))}${r.source ? ' · from Goodreads ratings' : ''}</span></li>`).join('')
    : `<li class="empty">${empty}</li>`;
  el.querySelectorAll<HTMLButtonElement>('[data-unrate]').forEach((b) =>
    b.addEventListener('click', async () => {
      await q(Q.unrate, { reader: state.reader, id: +b.dataset.unrate! });
      renderTaste();
      renderMemory();
    }),
  );
}

// ---------------------------------------------------------------------------
// Path finder

const pathSel: { from: any; to: any } = { from: null, to: null };
for (const side of ['from', 'to'] as const) {
  const input = $<HTMLInputElement>(`#path-${side}`);
  attachSearch(input, input.nextElementSibling as HTMLUListElement, (row) => {
    input.value = row.title;
    pathSel[side] = row;
    findPath();
  });
}

async function findPath() {
  if (!pathSel.from || !pathSel.to) return;
  const params = { from: pathSel.from.id, to: pathSel.to.id };
  const env = await q(Q.path, params);
  qmeta($('#qm-path'), env, Q.path, params);
  const hops: any[] = env.rows[0]?.hops ?? [];
  if (!hops.length) { $('#path-chain').innerHTML = `<span class="error">${esc(env.error ?? 'No path within 10 hops.')}</span>`; return; }
  $('#path-chain').innerHTML = hops.map((h, i) => {
    const [c, on] = (LABEL_COLOURS[h.label] ?? LABEL_COLOURS.Book)();
    return `${i ? '<span class="link">→</span>' : ''}<span class="hop" style="--c:${c};--on:${on}"><small>${LABEL_NAMES[h.label] ?? h.label}</small>${esc(h.name)}</span>`;
  }).join('');
  const nodes: VNode[] = hops.map((h, i) => ({
    id: `${h.label}:${h.id ?? h.name}`, label: h.label, name: h.name, bookId: h.label === 'Book' ? h.id : undefined, main: i === 0 || i === hops.length - 1,
  }));
  const links: VLink[] = nodes.slice(1).map((n, i) => ({ source: nodes[i].id, target: n.id, type: '' }));
  pathGraph ??= makeGraph($('#viz-path'));
  pathGraph.onNodeClick((n) => { if (n.bookId != null) { showTab('book'); selectBook(n.bookId); } });
  pathGraph.graphData({ nodes, links });
  pathGraph.onEngineStop(() => pathGraph!.zoomToFit(400, 40));
}

// ---------------------------------------------------------------------------
// Cypher console

const cypherBox = $<HTMLTextAreaElement>('#cypher');
$('#samples').innerHTML = SAMPLE_QUERIES.map((s, i) => `<button data-i="${i}">${esc(s.title)}</button>`).join('');
$('#samples').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button[data-i]') as HTMLButtonElement | null;
  if (!b) return;
  cypherBox.value = SAMPLE_QUERIES[+b.dataset.i!].cypher;
  runConsole();
});
cypherBox.value = SAMPLE_QUERIES[0].cypher;
cypherBox.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runConsole(); }
});
$('#run').addEventListener('click', runConsole);

function cell(v: any): string {
  if (v == null) return '<span style="opacity:.4">null</span>';
  if (typeof v === 'object' && v.kind === 'node') return `(:${esc(v.labels.join(':'))} ${esc(v.properties.title ?? v.properties.name ?? v.properties.value ?? '')})`;
  if (typeof v === 'object' && v.type === 'FLOAT32' && Array.isArray(v.values)) return `vector[${v.dim}]`;
  if (typeof v === 'object') return esc(JSON.stringify(v));
  return esc(v);
}
async function runConsole() {
  const cypher = cypherBox.value;
  const env = await q(cypher);
  if (env.error) {
    $('#qm-console').innerHTML = '';
    $('#console-out').innerHTML = `<div class="error">${esc(env.error)}</div>`;
    return;
  }
  $('#qm-console').innerHTML = `<span class="ms">${fmtMs(env.elapsed_ms ?? env.wallMs)}</span> in relate · ${env.rows.length} rows`;
  const cols = env.columns;
  $('#console-out').innerHTML = cols.length
    ? `<table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${env.rows.map((r) => `<tr>${cols.map((c) => `<td>${cell(r[c])}</td>`).join('')}</tr>`).join('')}</tbody></table>`
    : `<p class="hint">Done. ${esc(JSON.stringify(Object.fromEntries(Object.entries(env.stats ?? {}).filter(([, v]) => v))))}</p>`;
}

// ---------------------------------------------------------------------------
// Data & storage tab

let initInfo: InitInfo;
let lastLoadMs: number | null = null;

async function renderData() {
  const [meta, counts] = await Promise.all([q(Q.meta), q(Q.counts)]);
  const m = meta.rows[0] ?? {};
  $('#dataset').innerHTML = `
    <dt>Source</dt><dd>${esc(m.source)}</dd>
    <dt>Reader</dt><dd>${esc(m.reader)}</dd>
    <dt>Exported</dt><dd>${esc(m.exported ? new Date(m.exported).toLocaleString() : 'n/a')}</dd>
    <dt>Books</dt><dd>${esc(m.books)}</dd>
    <dt>Reviews</dt><dd>${m.withReviews ? 'included' : 'not included'}</dd>
    <dt>Subjects</dt><dd>${m.enrichedAt ? `Open Library, ${esc(new Date(m.enrichedAt).toLocaleDateString())}` : 'not enriched (run <code>npm run enrich</code>)'}</dd>
    <dt>Topic space</dt><dd>${esc((m.vocabulary ?? []).join(', '))}</dd>`;
  $('#engine').innerHTML = `
    <dt>Engine</dt><dd>relate ${__RELATE_VERSION__} (WebAssembly, in a dedicated worker)</dd>
    <dt>Storage</dt><dd>${initInfo.persistent ? 'OPFS <code>opfs://readgraph</code>, durable across reloads' : `in memory only (${esc(initInfo.storageError ?? 'OPFS unavailable')})`}</dd>
    <dt>WASM start</dt><dd>${fmtMs(initInfo.wasmMs)}</dd>
    <dt>Open store</dt><dd>${fmtMs(initInfo.openMs)}</dd>
    ${lastLoadMs != null ? `<dt>Import</dt><dd>${fmtMs(lastLoadMs)}</dd>` : ''}`;
  $('#counts').innerHTML = counts.rows.map((r) => {
    const [c, on] = LABEL_COLOURS[r.label]?.() ?? ['#fff', css('--ink')];
    return `<div style="--c:${c};--on:${on}"><b>${r.n.toLocaleString()}</b><span>${esc(r.label)}</span></div>`;
  }).join('');
}

async function importBooks(books: Book[], meta: Record<string, unknown>, log: (s: string) => void) {
  onProgress = (done, total) => { pill('data', `importing <b>${done}/${total}</b>`, 'busy'); };
  const res = await call<{ ms: number; counts: any[] }>('import', { books, meta });
  onProgress = null;
  lastLoadMs = res.ms;
  log(`Imported ${books.length} books in ${fmtMs(res.ms)}: ${res.counts.map((c) => `${c.n} ${c.label}`).join(', ')}`);
  await loadOwner();
  await refreshCounts();
}

const csvInput = $<HTMLInputElement>('#import-csv-file');
$('#import-csv').addEventListener('click', () => csvInput.click());
csvInput.addEventListener('change', async () => {
  const files = [...(csvInput.files ?? [])];
  csvInput.value = '';
  if (!files.length) return;
  const logEl = $('#import-log');
  const log = (s: string) => (logEl.textContent += s + '\n');
  logEl.textContent = '';
  const btn = $<HTMLButtonElement>('#import-csv');
  btn.disabled = true;
  try {
    const rows = [];
    for (const f of files) {
      const r = parseCsv(await f.text());
      if (r.length && !('Book Id' in r[0])) throw new Error(`${f.name} does not look like a Goodreads export (no "Book Id" column).`);
      log(`${f.name}: ${r.length} rows`);
      rows.push(...r);
    }
    const withReviews = $<HTMLInputElement>('#import-reviews').checked;
    const books = toBooks(rows, { withReviews }) as Book[];
    if (!confirm(`Replace the books in this browser with ${books.length} books from ${files.map((f) => f.name).join(', ')}?`)) { log('Cancelled.'); return; }
    const reader = $<HTMLInputElement>('#reader-name-import').value.trim() || 'me';
    await importBooks(books, { source: files.map((f) => f.name).join(', '), reader, exported: new Date(files[0].lastModified).toISOString(), withReviews }, log);
    renderData();
  } catch (e) {
    log(`Failed: ${(e as Error).message}`);
  } finally {
    btn.disabled = false;
  }
});

$('#reset-store').addEventListener('click', async () => {
  if (!confirm('Delete the reading graph, all likes and the agent memory from this browser?')) return;
  await call('reset');
  location.reload();
});

// Backup and restore of relate's store files
const backupLog = $('#backup-log');
const blog = (t: string) => (backupLog.textContent += t + '\n');
const fmtSize = (n: number) => n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1024).toFixed(0)} KB`;

$('#download-db').addEventListener('click', async () => {
  const btn = $<HTMLButtonElement>('#download-db');
  btn.disabled = true;
  backupLog.textContent = '';
  try {
    const t = performance.now();
    const { bytes, header } = await call<{ bytes: ArrayBuffer; header: { books: number; readerRatings: number; files: { size: number }[] } }>('snapshot');
    const raw = header.files.reduce((s, f) => s + f.size, 0);
    const name = `readgraph-${new Date().toISOString().slice(0, 10)}.relate`;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/gzip' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    blog(`Saved ${name}: ${header.books.toLocaleString()} books, ${header.readerRatings} likes, ${header.files.length} store files (${fmtSize(raw)}, ${fmtSize(bytes.byteLength)} gzipped) in ${fmtMs(performance.now() - t)}`);
  } catch (e) {
    blog(`Download failed: ${(e as Error).message}`);
  } finally {
    btn.disabled = false;
  }
});

const uploadInput = $<HTMLInputElement>('#upload-db-file');
$('#upload-db').addEventListener('click', () => uploadInput.click());
uploadInput.addEventListener('change', async () => {
  const file = uploadInput.files?.[0];
  uploadInput.value = '';
  if (!file) return;
  if (!confirm(`Replace the reading graph, likes and agent memory in this browser with ${file.name}?`)) return;
  backupLog.textContent = '';
  const btn = $<HTMLButtonElement>('#upload-db');
  btn.disabled = true;
  try {
    blog(`Reading ${file.name} (${fmtSize(file.size)})…`);
    const t = performance.now();
    const bytes = await file.arrayBuffer();
    const r = await call<{ created: string; appVersion: string; restoredBooks: number; restoredRatings: number }>('restore', { bytes });
    blog(`Restored ${r.restoredBooks.toLocaleString()} books and ${r.restoredRatings} likes from ${r.created.slice(0, 16).replace('T', ' ')} (app ${r.appVersion}) in ${fmtMs(performance.now() - t)}. Reloading…`);
    setTimeout(() => location.reload(), 1200);
  } catch (e) {
    blog((e as Error).message);
    btn.disabled = false;
  }
});

async function refreshCounts() {
  const c = await q(Q.counts);
  const get = (l: string) => c.rows.find((r) => r.label === l)?.n ?? 0;
  pill('data', `<b>${get('Book').toLocaleString()}</b> books · <b>${get('Author')}</b> authors · <b>${get('Shelf') + get('Subject')}</b> topics`, '');
  pill('nodes', `<b>${c.rows.reduce((s, r) => s + r.n, 0).toLocaleString()}</b> nodes`, '');
}

async function loadOwner() {
  const m = await q(Q.meta);
  state.owner = m.rows[0]?.reader ?? 'me';
  document.querySelectorAll('.owner-name').forEach((el) => (el.textContent = state.owner));
}

// ---------------------------------------------------------------------------
// Librarian tab

const librarian = new Librarian(q, () => state.reader, () => state.owner);
const keyInput = $<HTMLInputElement>('#api-key');
const rememberKey = $<HTMLInputElement>('#remember-key');
const modelSelect = $<HTMLSelectElement>('#model');
const chatLog = $('#chat-log');
const chatInput = $<HTMLTextAreaElement>('#chat-input');
const chatSend = $<HTMLButtonElement>('#chat-send');
modelSelect.innerHTML = MODELS.map((m) => `<option value="${m.id}">${m.label}</option>`).join('');
modelSelect.value = localGet('readgraph-model') ?? MODELS[0].id;
modelSelect.addEventListener('change', () => localSet('readgraph-model', modelSelect.value));

const savedKey = localGet('readgraph-anthropic-key');
if (savedKey) { keyInput.value = savedKey; rememberKey.checked = true; }
// Without a relay address the page works as before: own key only.
$('#free-hint').hidden = $('#key-optional').hidden = !RELAY_URL;
const applyKey = () => {
  const k = keyInput.value.trim();
  librarian.setKey(k);
  localSet('readgraph-anthropic-key', rememberKey.checked && k ? k : null);
  chatEmptyState();
  // The model choice only applies to your own key: the relay picks its own model.
  modelSelect.hidden = !librarian.ownKey && librarian.ready;
  // The full explanation sits in the folded key settings, so keep the gist by the question box.
  $('#free-note').hidden = librarian.ownKey || !librarian.ready;
  // Mobile: once the agent can answer, fold the key settings into one line.
  $('#tab-librarian').classList.toggle('has-key', librarian.ready);
  updateKeyToggle();
};
const keyToggle = $<HTMLButtonElement>('#key-toggle');
function updateKeyToggle() {
  const open = $('#tab-librarian').classList.contains('key-open');
  const model = modelSelect.selectedOptions[0]?.textContent ?? '';
  keyToggle.textContent = open ? 'Hide key settings ▴' : librarian.ownKey ? `Key set · ${model} ▾` : 'Free questions · or use your own key ▾';
  keyToggle.setAttribute('aria-expanded', String(open));
}
keyToggle.addEventListener('click', () => { $('#tab-librarian').classList.toggle('key-open'); updateKeyToggle(); });
modelSelect.addEventListener('change', updateKeyToggle);
// Mobile: the chat fills the screen under the key card, so track its height.
new ResizeObserver(() => $('#tab-librarian').style.setProperty('--key-h', `${$('.keycard').offsetHeight}px`)).observe($('.keycard'));
keyInput.addEventListener('change', applyKey);
rememberKey.addEventListener('change', applyKey);
$('#forget-key').addEventListener('click', () => { keyInput.value = ''; rememberKey.checked = false; applyKey(); });
applyKey();

const starters = () => [
  `Which book from the to-read pile should ${state.owner} start next, and why?`,
  `Who are ${state.owner}'s favourite authors, going by the ratings?`,
  'I loved The Fire Next Time. What else in this library would I like?',
  'How has the reading changed over the years: more fiction or non-fiction, which languages?',
  'What do you remember about my taste?',
];
function renderStarters() {
  $('#starters').innerHTML = starters().map((s) => `<button type="button">${esc(s)}</button>`).join('');
}
$('#starters').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  chatInput.value = b.textContent ?? '';
  chatInput.focus();
});

function chatEmptyState() {
  if (chatLog.querySelector('.msg')) return;
  chatLog.innerHTML = `<p class="chat-empty">${librarian.ready
    ? `Ask anything about this reading life. The agent looks things up in the graph, and every tool call shows the Cypher it ran and how long relate took. It remembers what you like as <b>${esc(state.reader)}</b>, even after a reload.`
    : `Paste an Anthropic API key above to start. Without one, everything else in this demo still works: the recommendations are plain graph queries, no LLM involved.`}</p>`;
}

/** Tiny formatter: escape, then **bold** and line breaks. */
function richText(s: string) {
  return esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

function addMsg(cls: string, html: string) {
  chatLog.querySelector('.chat-empty')?.remove();
  const div = document.createElement('div');
  div.className = `msg ${cls}`;
  div.innerHTML = html;
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
  return div;
}

const TOOL_FAM: Record<string, string> = {
  search_books: 'yellow', recommend_similar: 'blue', read_next: 'red', get_taste_profile: 'red', remember_preference: 'red', run_cypher: 'blue',
};
function renderTool(div: HTMLElement, ev: ToolEvent) {
  const args = Object.entries(ev.input).filter(([k]) => k !== 'query' || ev.name !== 'run_cypher').map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ');
  div.className = `toolcall ${ev.error ? 'err' : ''}`;
  div.dataset.fam = TOOL_FAM[ev.name] ?? 'blue';
  div.innerHTML = `<span class="tn">${esc(ev.name)}</span>(${esc(args)})
    ${ev.ms != null ? `<span class="ms">${fmtMs(ev.ms)}</span> ${ev.rows ?? 0} rows` : ev.error ? '' : ' …'}
    ${ev.error ? `<div class="error">${esc(ev.error)}</div>` : ''}
    ${ev.cypher ? `<details><summary>Cypher</summary><pre>${esc(ev.cypher.replace(/^ {2,4}/gm, ''))}</pre></details>` : ''}`;
}

$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text || chatSend.disabled) return;
  if (!librarian.ready) { keyInput.focus(); return; }
  chatInput.value = '';
  chatSend.disabled = true;
  addMsg('user', esc(text));
  const toolDivs = new Map<ToolEvent, HTMLElement>();
  const status = $('#chat-status');
  const t0 = performance.now();
  try {
    await librarian.ask(text, modelSelect.value, {
      tool: (ev) => {
        let div = toolDivs.get(ev);
        if (!div) { div = addMsg('', ''); toolDivs.set(ev, div); }
        renderTool(div, ev);
      },
      text: (t) => addMsg('assistant', richText(t)),
      status: (s) => (status.textContent = s),
    });
    const calls = [...toolDivs.keys()];
    const dbMs = calls.reduce((s, c) => s + (c.ms ?? 0), 0);
    status.innerHTML = `${calls.length} graph call${calls.length === 1 ? '' : 's'}, <span class="ms">${fmtMs(dbMs)}</span> in relate, ${((performance.now() - t0) / 1000).toFixed(1)} s in total${
      !librarian.ownKey && librarian.questionsLeft != null ? `, ${librarian.questionsLeft} free question${librarian.questionsLeft === 1 ? '' : 's'} left today` : ''}`;
  } catch (err) {
    status.textContent = '';
    addMsg('error', esc(apiErrorText(err)));
  } finally {
    chatSend.disabled = false;
    renderMemory();
  }
});
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $<HTMLFormElement>('#chat-form').requestSubmit(); }
});
$('#chat-new').addEventListener('click', () => {
  librarian.reset();
  chatLog.innerHTML = '';
  $('#chat-status').textContent = '';
  chatEmptyState();
});

function apiErrorText(err: unknown) {
  const e = err as { status?: number; message?: string; relay?: boolean };
  if (e.relay && e.message) return e.message;
  if (e.status === 401) return 'The API key was rejected (401). Check that it is correct.';
  if (e.status === 429) return 'Rate limited (429). Wait a moment and try again.';
  if (e.status === 529 || e.status === 503) return 'The API is overloaded right now. Try again shortly.';
  return `Request failed: ${e.message ?? String(err)}`;
}

async function renderMemory() {
  $('#mem-reader').textContent = state.reader;
  const d = { reader: state.reader };
  const [ratings, questions] = await Promise.all([
    q(Q.ratings, d),
    q(`MATCH (:Reader {name: $reader})-[:ASKED]->(qq:Question)
       OPTIONAL MATCH (qq)-[:LOOKED_AT]->(b:Book)
       WITH qq, count(b) AS books
       RETURN qq.text AS text, qq.at AS at, books ORDER BY at DESC LIMIT 8`, d),
  ]);
  ratingList($('#mem-ratings'), ratings.rows.slice(0, 30), 'Nothing yet. Tell the librarian which books you like.');
  $('#mem-questions').innerHTML = questions.rows.length
    ? questions.rows.map((r) => `<li style="cursor:default"><span class="name" style="font-weight:600">${esc(r.text)}</span><span class="score">${r.books} books</span><span class="why">${new Date(r.at).toLocaleString()}</span></li>`).join('')
    : `<li class="empty">No conversations yet.</li>`;
}

// ---------------------------------------------------------------------------
// Boot

const versionEl = $('#app-version');
versionEl.innerHTML = ` · <a href="https://github.com/rvanbruggen/neo4j-relatedb-readgraph/releases/tag/v${__APP_VERSION__}" target="_blank" rel="noopener">v${__APP_VERSION__}</a>`;

// ---- the bundled dataset (public/books.json) and keeping the store up to date ----

const fetchBundled = async () => (await fetch(`${import.meta.env.BASE_URL}books.json`, { cache: 'no-cache' })).json();
const bundledMeta = (data: any) => ({
  source: data.source, reader: data.reader, exported: data.exported, withReviews: data.withReviews, enrichedAt: data.enriched?.at ?? null,
});

/**
 * The store only loads books.json when it is empty. When a newer books.json has
 * been deployed (a new Goodreads export or enrichment), import it again; likes
 * and the librarian's memory are kept by the worker's import. A store filled
 * from an uploaded export is left alone, and so is everything when offline.
 */
async function refreshIfNewer() {
  try {
    const m = (await q(Q.meta)).rows[0];
    if (!m || m.source !== 'Goodreads library export') return; // the visitor's own upload
    const data = await fetchBundled();
    const next = bundledMeta(data);
    if (next.exported === m.exported && next.enrichedAt === (m.enrichedAt ?? null)) return;
    const before = m.books;
    pill('data', `updating to the latest books.json…`, 'busy');
    await importBooks(data.books, next, (s) => console.info(s));
    const diff = data.books.length - before;
    pill('first', `books updated: <b>${data.books.length}</b> books${diff ? ` (${diff > 0 ? '+' : ''}${diff})` : ''}, likes kept`, 'busy');
  } catch (e) {
    console.info('books.json not refreshed (offline?)', e);
  }
}

async function boot() {
  const t0 = performance.now();
  initInfo = await call<InitInfo>('init');
  const storage = initInfo.persistent ? 'OPFS' : 'memory';
  pill('engine', `relate <span class="wide">ready in </span><b>${fmtMs(initInfo.wasmMs + initInfo.openMs)}</b> · ${storage}`, initInfo.persistent ? 'ok' : 'warn');
  if (!initInfo.persistent) {
    pill('storage', 'not persistent: is the app open in another tab?', 'warn');
  }
  if (!initInfo.books) {
    pill('data', 'first run: loading books.json…', 'busy');
    const data = await fetchBundled();
    await importBooks(data.books, bundledMeta(data), (s) => console.info(s));
    pill('first', initInfo.persistent
      ? `first load: imported in <b>${fmtMs(lastLoadMs!)}</b>. Reload to see it open from OPFS.`
      : `imported in <b>${fmtMs(lastLoadMs!)}</b> (memory only)`, 'busy');
  } else {
    await loadOwner();
    await refreshCounts();
    if (initInfo.readerRatings) pill('memory', `<b>${initInfo.readerRatings}</b> likes remembered`, '');
    await refreshIfNewer();
  }
  console.info(`reading graph ready in ${fmtMs(performance.now() - t0)}`);
  setRecMode(recMode);
  renderStarters();
  $('#mem-reader').textContent = state.reader;

  // Start on the book the owner finished most recently.
  const start = await q(`MATCH (b:Book) WHERE b.status = 'read' RETURN b.id AS id ORDER BY b.dateRead DESC LIMIT 1`);
  if (start.rows[0]) selectBook(start.rows[0].id);
  const hash = location.hash.slice(1);
  showTab(tabs.some((t) => t.dataset.tab === hash) ? hash : 'book');
  chatEmptyState();
}

boot().catch((e) => {
  console.error(e);
  pill('engine', `failed to start: ${esc((e as Error).message)}`, 'warn');
});
