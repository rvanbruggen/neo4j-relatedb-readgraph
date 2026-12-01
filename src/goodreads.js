// Goodreads export parser, shared by the Node ingest script and the browser
// (Data tab upload). Input: the CSV from Goodreads "Import and export"
// (goodreads_library_export.csv), or the same columns saved from a spreadsheet.
//
// Privacy: "Private Notes" are never read. "My Review" is only kept when
// withReviews is true.

/** RFC 4180 CSV: quoted fields, doubled quotes, newlines inside quotes. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.replace(/^﻿/, '').trim());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])));
}

// Shelves that say which language a book is in, not what it is about.
export const LANGUAGE_SHELVES = {
  english: 'English', engels: 'English', nederlands: 'Dutch', dutch: 'Dutch', vlaams: 'Dutch',
  francais: 'French', français: 'French', french: 'French', frans: 'French',
  deutsch: 'German', german: 'German', duits: 'German',
};
// Shelves that say what kind of book it is: fiction or non-fiction.
export const FORM_SHELVES = { fiction: 'fiction', 'non-fiction': 'non-fiction', nonfiction: 'non-fiction', poetry: 'poetry' };
const STATUS_SHELVES = new Set(['read', 'to-read', 'currently-reading', 'did-not-finish']);

// Registration group of the ISBN13 (after 978/979) as a language guess when no shelf says it.
function languageFromIsbn(isbn13) {
  if (!isbn13 || isbn13.length !== 13) return null;
  const g = isbn13.slice(3);
  if (g.startsWith('90') || g.startsWith('94')) return 'Dutch';
  if (g.startsWith('0') || g.startsWith('1')) return 'English';
  if (g.startsWith('2')) return 'French';
  if (g.startsWith('3')) return 'German';
  return null;
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
// Goodreads writes ISBNs as ="0679744726" so spreadsheets keep the leading zero.
const isbn = (s) => clean(s).replace(/^="?|"$/g, '').replace(/[^0-9X]/gi, '') || null;
const int = (s) => { const n = parseInt(clean(s), 10); return Number.isFinite(n) ? n : null; };
const num = (s) => { const n = parseFloat(clean(s).replace(',', '.')); return Number.isFinite(n) ? n : null; };
const date = (s) => { const m = clean(s).match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null; };

/** "Leviathan Wakes (The Expanse, #1)" → title, series and position. */
export function splitTitle(full) {
  const t = clean(full);
  const m = t.match(/^(.*?)\s*\(([^()]+?),?\s*#\s*([\d.]+)(?:-[\d.]+)?\)\s*$/);
  const base = m ? m[1] : t;
  const [title, ...rest] = base.split(/:\s+/);
  return {
    title: clean(title) || t,
    subtitle: rest.length ? clean(rest.join(': ')) : null,
    series: m ? clean(m[2]) : null,
    seriesPosition: m ? num(m[3]) : null,
  };
}

/**
 * Rows from one or more exports → books. Later rows with the same Book Id win
 * (so a separate "to read" tab can sit next to a "read" tab).
 */
export function toBooks(rows, { withReviews = false } = {}) {
  const byId = new Map();
  for (const r of rows) {
    const goodreadsId = clean(r['Book Id']);
    const fullTitle = clean(r['Title']);
    if (!goodreadsId || !fullTitle) continue;
    const shelvesRaw = clean(r['Bookshelves']).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const exclusive = clean(r['Exclusive Shelf']).toLowerCase() || 'read';
    let language = null;
    const forms = new Set();
    const shelves = [];
    for (const s of shelvesRaw) {
      if (LANGUAGE_SHELVES[s]) language ??= LANGUAGE_SHELVES[s];
      else if (FORM_SHELVES[s]) forms.add(FORM_SHELVES[s]);
      else if (STATUS_SHELVES.has(s) || /^\d{4}$/.test(s)) continue; // status and reading-year shelves
      else shelves.push(s);
    }
    const isbn13 = isbn(r['ISBN13']);
    const parts = splitTitle(fullTitle);
    const rating = num(r['My Rating']);
    const book = {
      goodreadsId,
      fullTitle,
      ...parts,
      author: clean(r['Author']) || null,
      contributors: clean(r['Additional Authors']).split(',').map(clean).filter(Boolean),
      isbn13,
      isbn: isbn(r['ISBN']),
      publisher: clean(r['Publisher']) || null,
      binding: clean(r['Binding']) || null,
      pages: int(r['Number of Pages']),
      year: int(r['Year Published']),
      originalYear: int(r['Original Publication Year']) ?? int(r['Year Published']),
      status: exclusive,
      rating: rating && rating > 0 ? rating : null,
      averageRating: num(r['Average Rating']),
      dateRead: date(r['Date Read']),
      dateAdded: date(r['Date Added']),
      readCount: int(r['Read Count']) ?? 0,
      language: language ?? languageFromIsbn(isbn13),
      forms: [...forms],
      shelves,
    };
    if (withReviews) book.review = String(r['My Review'] ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim() || null;
    byId.set(goodreadsId, book);
  }
  return [...byId.values()];
}
