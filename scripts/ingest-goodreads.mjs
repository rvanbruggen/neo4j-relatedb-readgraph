// Turns a Goodreads export into public/books.json, the dataset the app loads.
//
//   npm run ingest                                   # every .csv in data/
//   npm run ingest -- data/read.csv data/to-read.csv # specific files
//   npm run ingest -- --reader "Rik" --with-reviews  # options
//
// The raw CSVs stay in data/ and are git-ignored: they hold private notes.
// Private notes are never copied. Reviews are copied only with --with-reviews.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseCsv, toBooks } from '../src/goodreads.js';
import { applyEnrichment, readCache } from './enrichment.mjs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? (args.splice(i, 1), true) : false; };
const reader = opt('--reader') ?? 'Rik';
const withReviews = flag('--with-reviews');
const dataDir = new URL('../data/', import.meta.url);
const files = args.length ? args : readdirSync(dataDir).filter((f) => f.endsWith('.csv')).map((f) => new URL(f, dataDir).pathname);
if (!files.length) {
  console.error('No CSV found. Put goodreads_library_export.csv in data/ (Goodreads: My Books → Import and export → Export Library).');
  process.exit(1);
}

const rows = files.flatMap((f) => {
  const r = parseCsv(readFileSync(f, 'utf8'));
  if (r.length && !('Book Id' in r[0])) throw new Error(`${f} does not look like a Goodreads export (no "Book Id" column).`);
  console.log(`${f}: ${r.length} rows`);
  return r;
});
const books = toBooks(rows, { withReviews });
// Keep earlier Open Library lookups (npm run enrich) when re-ingesting.
const cache = readCache();
const enrichment = Object.keys(cache).length ? applyEnrichment(books, cache) : null;
const out = {
  source: 'Goodreads library export',
  reader,
  exported: new Date().toISOString(),
  withReviews,
  ...(enrichment ? { enriched: { source: 'Open Library', at: new Date().toISOString(), subjects: enrichment.subjects } } : {}),
  books,
};
writeFileSync(new URL('../public/books.json', import.meta.url), JSON.stringify(out));

const by = (k) => books.reduce((m, b) => m.set(b[k], (m.get(b[k]) ?? 0) + 1), new Map());
console.log(`wrote public/books.json: ${books.length} books`, Object.fromEntries(by('status')));
console.log('languages', Object.fromEntries(by('language')));
if (enrichment) console.log('Open Library (from cache):', enrichment.stats, `run npm run enrich for books not looked up yet`);
console.log(`no ISBN13: ${books.filter((b) => !b.isbn13).length}, in a series: ${books.filter((b) => b.series).length}, shelves: ${new Set(books.flatMap((b) => b.shelves)).size}`);
