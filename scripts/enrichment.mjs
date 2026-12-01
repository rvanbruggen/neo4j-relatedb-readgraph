// Open Library enrichment: looking books up (with an on-disk cache) and
// merging what came back into the books. Used by enrich-openlibrary.mjs, and
// by ingest-goodreads.mjs so a fresh ingest keeps the enrichment.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

export const CACHE_URL = new URL('../data/openlibrary-cache.json', import.meta.url);
const FIELDS = 'key,title,author_name,first_publish_year,subject,language,cover_i,number_of_pages_median';
// A generic client name, as Open Library asks; no personal details.
const HEADERS = { 'User-Agent': 'ReadGraph-enrichment/0.1' };

export function readCache() {
  return existsSync(CACHE_URL) ? JSON.parse(readFileSync(CACHE_URL, 'utf8')) : {};
}
export function writeCache(cache) {
  // Sorted keys keep the committed file's diffs small.
  writeFileSync(CACHE_URL, JSON.stringify(Object.fromEntries(Object.entries(cache).sort()), null, 1) + '\n');
}

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const lastName = (a) => norm(a).split(' ').pop();

/** Is this search result the same book: similar title, and the author's last name among its authors? */
export function sameBook(doc, book) {
  const t1 = norm(doc.title), t2 = norm(book.title);
  if (!t1 || !t2 || !(t1.startsWith(t2) || t2.startsWith(t1))) return false;
  if (!book.author) return true;
  const ln = lastName(book.author);
  return (doc.author_name ?? []).some((a) => norm(a).split(' ').includes(ln));
}

async function search(params) {
  const url = `https://openlibrary.org/search.json?${new URLSearchParams({ ...params, fields: FIELDS, limit: '5' })}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: HEADERS });
    if (res.ok) return (await res.json()).docs ?? [];
    if (res.status === 429 || res.status >= 500) { await sleep(5000 * (attempt + 1)); continue; }
    throw new Error(`Open Library ${res.status} for ${url}`);
  }
  throw new Error(`Open Library kept failing for ${url}`);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One lookup: by ISBN13 first, then by title and author. Returns a cache entry. */
export async function lookup(book, pause) {
  const entry = { at: new Date().toISOString().slice(0, 10), via: null };
  let doc = null;
  if (book.isbn13) {
    doc = (await search({ isbn: book.isbn13 }))[0] ?? null;
    if (doc) entry.via = 'isbn';
    await pause();
  }
  if (!doc && book.title) {
    const docs = await search(book.author ? { title: book.title, author: book.author } : { title: book.title });
    doc = docs.find((d) => sameBook(d, book)) ?? null;
    if (doc) entry.via = 'title';
    await pause();
  }
  if (doc) {
    Object.assign(entry, {
      workKey: doc.key ?? null, title: doc.title ?? null, authors: doc.author_name ?? [],
      firstYear: doc.first_publish_year ?? null, languages: doc.language ?? [], coverId: doc.cover_i ?? null,
      pages: doc.number_of_pages_median ?? null, subjects: doc.subject ?? [],
    });
  }
  return entry;
}

// ---- cleaning subjects ---------------------------------------------------------

// Library and bookshop bookkeeping, not what a book is about.
const JUNK = new Set([
  'fiction', 'nonfiction', 'non-fiction', 'general', 'literature', 'novel', 'novels', 'roman', 'romans', 'essays', 'essay',
  'large type books', 'accessible book', 'protected daisy', 'in library', 'lending library', 'pictorial works',
  'new york times bestseller', 'new york times reviewed', 'history and criticism', 'biography', 'translations into english',
  'open library staff picks', 'long now manual for civilization', 'reading level-grade 11', 'reading level-grade 12',
  'english language', 'english literature', 'american literature', 'literary', 'literary fiction', 'fiction in english',
  'textbooks', 'juvenile literature', 'juvenile fiction', 'social sciences', 'nederlands', 'english', 'dutch',
  // facets that only mean something next to another subject
  'social aspects', 'psychological aspects', 'historical', 'social science', 'history and criticism',
  // other-language catalogue headings that duplicate English ones
  'romans, nouvelles', 'aspect social', 'ficción', 'novela', 'gestion', 'roman', 'fictie',
  'englisch', 'anglais', 'inglés', 'engels', 'belletristik',
]);
// Same subject, other language or spelling.
const ALIASES = { historia: 'history', histoire: 'history', geschiedenis: 'history', geschichte: 'history', psicología: 'psychology', psychologie: 'psychology',
  'historischer roman': 'historical fiction', 'roman historique': 'historical fiction', 'novela histórica': 'historical fiction' };

export function cleanSubject(raw) {
  let s = String(raw ?? '').trim();
  if (!s || /[:=]/.test(s)) return null; // nyt:..., machine tags
  if (s.includes(' / ')) s = s.split(' / ').pop(); // "FICTION / Coming of Age"
  s = s.toLowerCase().replace(/\.$/, '')
    .replace(/\s+-\s+general & miscellaneous$/, '').replace(/\s+-\s+social aspects$/, '')
    .replace(/,\s*general$/, '').replace(/,\s*fiction$/, '');
  const fiction = s.match(/^fiction,\s*(.+)$/); // "fiction, historical" → "historical fiction"
  if (fiction) s = fiction[1].replace(/,\s*general$/, '');
  if (fiction && !/fiction$/.test(s)) s += ' fiction';
  s = s.replace(/\bfiction fiction$/, 'fiction').replace(/\s+/g, ' ').trim();
  s = ALIASES[s] ?? s;
  if (s.length < 3 || s.length > 40 || JUNK.has(s) || /^(study and teaching|juvenile|reading level|nyt)/.test(s)) return null;
  return s;
}

const LANGS = { eng: 'English', dut: 'Dutch', fre: 'French', ger: 'German' };

/**
 * Merge cached lookups into the books. A subject is kept only when at least
 * two books in the library share it (one-off subjects connect nothing) and
 * fewer than 40% have it (too generic to say anything). Goodreads data wins:
 * Open Library only fills gaps.
 */
export function applyEnrichment(books, cache, { maxPerBook = 15 } = {}) {
  const perBook = new Map();
  const count = new Map();
  for (const b of books) {
    const e = cache[b.goodreadsId];
    const subjects = [...new Set((e?.subjects ?? []).map(cleanSubject).filter(Boolean))];
    perBook.set(b, subjects);
    for (const s of subjects) count.set(s, (count.get(s) ?? 0) + 1);
  }
  // The "too generic" cut only makes sense for a real library, not a handful of books.
  const max = books.length >= 20 ? books.length * 0.4 : Infinity;
  const stats = { matched: 0, viaIsbn: 0, viaTitle: 0, withSubjects: 0, coverFilled: 0, languageFilled: 0, yearFilled: 0, pagesFilled: 0 };
  for (const b of books) {
    const e = cache[b.goodreadsId];
    if (!e?.via) { b.subjects = []; continue; }
    stats.matched++;
    stats[e.via === 'isbn' ? 'viaIsbn' : 'viaTitle']++;
    b.subjects = perBook.get(b).filter((s) => count.get(s) >= 2 && count.get(s) < max)
      .sort((x, y) => count.get(y) - count.get(x) || x.localeCompare(y)).slice(0, maxPerBook);
    if (b.subjects.length) stats.withSubjects++;
    b.olWorkKey = e.workKey ?? null;
    b.coverId = e.coverId ?? null;
    if (b.coverId && !b.isbn13) stats.coverFilled++;
    // Only trust a work's language when it lists a single one.
    if (!b.language && e.languages?.length === 1 && LANGS[e.languages[0]]) { b.language = LANGS[e.languages[0]]; stats.languageFilled++; }
    if (b.originalYear == null && e.firstYear) { b.originalYear = e.firstYear; stats.yearFilled++; }
    if (b.pages == null && e.pages) { b.pages = e.pages; stats.pagesFilled++; }
  }
  return { stats, subjects: [...count].filter(([, n]) => n >= 2 && n < max).length };
}
