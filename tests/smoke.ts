// Loads the reading data into an in-memory relate database (WASM, run under
// Node) and runs every query the app uses. `npm test`.
// Uses public/books.json when it exists, otherwise the small fixture export.
import { existsSync, readFileSync } from 'node:fs';
import * as relate from '@relate/relate-wasm';
import { parseCsv, toBooks } from '../src/goodreads.js';
import { loadBooks, Q, SAMPLE_QUERIES, type Book, type Envelope } from '../src/readgraph.ts';

relate.initSync({ module: readFileSync(new URL('../node_modules/@relate/relate-wasm/relate_bg.wasm', import.meta.url)) });
const db = new relate.RelateDb();
let failures = 0;
const exec = (q: string, p?: Record<string, unknown>): Envelope => JSON.parse(db.execute(q, p ? JSON.stringify(p) : null));
const fail = (msg: string) => { failures++; console.log(`✗ ${msg}`); };
const run = (label: string, q: string, p?: Record<string, unknown>) => {
  const t = performance.now();
  const r = exec(q, p);
  const ms = (performance.now() - t).toFixed(1);
  if (r.error) { fail(`${label}: ${r.error}`); return r; }
  console.log(`✓ ${label} (${ms} ms, ${r.rows.length} rows)`, JSON.stringify(r.rows.slice(0, 3)).slice(0, 300));
  return r;
};

// ---- parser checks on the fixture ----
const fixture = toBooks(parseCsv(readFileSync(new URL('./fixture-goodreads.csv', import.meta.url), 'utf8'))) as Book[];
const hyper = fixture.find((b) => b.goodreadsId === '233717440')!;
if (fixture.length !== 10) fail(`fixture: expected 10 books, got ${fixture.length}`);
if (JSON.stringify(hyper).includes('secret private note')) fail('private notes leaked into books');
if (JSON.stringify(hyper).includes('must not leak')) fail('review leaked without withReviews');
if (hyper.title !== 'Hyperpolitics' || hyper.subtitle !== 'Extreme Politicization without Political Consequences') fail(`title split: ${hyper.title} / ${hyper.subtitle}`);
if (fixture[1].isbn13 !== '9780679744726') fail(`isbn cleanup: ${fixture[1].isbn13}`);
if (fixture[2].author !== 'Virginia Evans') fail(`author whitespace: ${fixture[2].author}`);
if (fixture[4].language !== 'Dutch' || fixture[0].language !== 'English') fail('language from shelves');
if (fixture[0].shelves.includes('2026') || fixture[0].shelves.includes('english') || fixture[0].shelves.includes('non-fiction')) fail('year/language/form shelves not split off');
if (fixture[8].language !== 'English' || fixture[8].status !== 'to-read' || fixture[8].rating !== null) fail('to-read book fields');
const withReviews = toBooks(parseCsv(readFileSync(new URL('./fixture-goodreads.csv', import.meta.url), 'utf8')), { withReviews: true });
if (!withReviews.find((b: any) => b.goodreadsId === '233717440').review?.includes('must not leak\nunless')) fail('review kept with withReviews');
const series = (await import('../src/goodreads.js')).splitTitle('Leviathan Wakes (The Expanse, #1)');
if (series.title !== 'Leviathan Wakes' || series.series !== 'The Expanse' || series.seriesPosition !== 1) fail(`series split: ${JSON.stringify(series)}`);
// ---- enrichment checks ----
const { cleanSubject, sameBook, applyEnrichment } = await import('../scripts/enrichment.mjs');
const cases: [string, string | null][] = [
  ['FICTION / Coming of Age', 'coming of age'], ['Fiction, historical, general', 'historical fiction'],
  ['African americans, fiction', 'african americans'], ['nyt:combined-print-and-e-book-fiction=2019-08-04', null],
  ['Large type books', null], ['Civil rights.', 'civil rights'], ['Social sciences - general & miscellaneous', null],
  ['Fiction, science fiction, general', 'science fiction'], ['Science fiction fiction', 'science fiction'], ['Histoire', 'history'], ['Romans, nouvelles', null],
];
for (const [raw, want] of cases) if (cleanSubject(raw) !== want) fail(`cleanSubject(${raw}) = ${cleanSubject(raw)}, want ${want}`);
if (!sameBook({ title: 'The Nickel Boys', author_name: ['Colson Whitehead'] }, { title: 'The Nickel Boys', author: 'Colson Whitehead' })) fail('sameBook match');
if (sameBook({ title: 'The Nickel Boys', author_name: ['Someone Else'] }, { title: 'The Nickel Boys', author: 'Colson Whitehead' })) fail('sameBook wrong author');
if (sameBook({ title: 'Nickel and Dimed', author_name: ['Barbara Ehrenreich'] }, { title: 'The Nickel Boys', author: 'Barbara Ehrenreich' })) fail('sameBook wrong title');
const eb = structuredClone(fixture.slice(0, 3)) as any[];
eb[2].language = null;
const ec = {
  [eb[0].goodreadsId]: { via: 'isbn', subjects: ['Civil rights', 'Race relations', 'Only here'], coverId: 1, languages: ['eng', 'fre'] },
  [eb[1].goodreadsId]: { via: 'title', subjects: ['Civil rights', 'race relations', 'Large type books'], coverId: 2, languages: ['eng'] },
  [eb[2].goodreadsId]: { via: 'title', subjects: ['Race relations'], languages: ['dut'], firstYear: 1999 },
};
applyEnrichment(eb, ec);
if (JSON.stringify(eb[0].subjects) !== '["race relations","civil rights"]') fail(`applyEnrichment subjects: ${JSON.stringify(eb[0].subjects)} (want shared subjects, most common first; not "only here")`);
if (eb[2].language !== 'Dutch' || eb[0].language !== 'English' || eb[2].originalYear !== 2025) fail('applyEnrichment must only fill gaps');
console.log(`parser checks done (${failures} failures)`);

// ---- graph ----
const real = new URL('../public/books.json', import.meta.url);
const data = existsSync(real)
  ? JSON.parse(readFileSync(real, 'utf8'))
  : { source: 'fixture', reader: 'Rik', exported: null, books: fixture };
const t0 = performance.now();
await loadBooks(exec, data.books, { source: data.source, reader: data.reader, exported: data.exported });
console.log(`loaded ${data.books.length} books from ${existsSync(real) ? 'public/books.json' : 'the fixture'} in ${(performance.now() - t0).toFixed(0)} ms`);
const reader = data.reader;

run('counts', Q.counts);
run('meta', Q.meta);
const read = exec(`MATCH (b:Book) WHERE NOT b.unread RETURN b.id AS id, b.title AS title ORDER BY b.rating DESC, id LIMIT 2`).rows;
const unread = exec(`MATCH (b:Book) WHERE b.unread RETURN b.id AS id ORDER BY id LIMIT 1`).rows;
const [a, b] = [read[0].id, read[1].id];
const hit = run('search', Q.search, { q: `${read[0].title.split(' ')[0]}*` });
if (!hit.rows.length) fail('search found nothing');
run('search fuzzy', Q.search, { q: 'baldwn~' });
run('book', Q.book, { id: a });
run('similarGraph', Q.similarGraph, { id: a, unreadOnly: false });
run('similarGraph unread', Q.similarGraph, { id: a, unreadOnly: true });
run('similarVector', Q.similarVector(false), { id: a });
run('similarVector unread', Q.similarVector(true), { id: a });
run('readNext', Q.readNext, { reader });
run('readNextVector', Q.readNextVector, { reader });
run('path', Q.path, { from: a, to: b });
run('neighbourhood', Q.neighbourhood, { id: a });
run('rate like', Q.rate, { reader: 'you', id: a, verdict: 'like', at: 1 });
run('rate like 2', Q.rate, { reader: 'you', id: b, verdict: 'like', at: 2 });
run('rate dislike', Q.rate, { reader: 'you', id: unread[0].id, verdict: 'dislike', at: 3 });
run('rate flip', Q.rate, { reader: 'you', id: unread[0].id, verdict: 'like', at: 4 });
run('unrate', Q.unrate, { reader: 'you', id: unread[0].id });
run('ratings', Q.ratings, { reader: 'you' });
run('owner ratings', Q.ratings, { reader });
run('forMe', Q.forMe, { reader: 'you' });
run('forMeVector', Q.forMeVector, { reader: 'you' });
run('peers', Q.peers, { reader: 'you' });
run('readers', Q.readers);
run('byYear', Q.byYear, { reader });
for (const s of SAMPLE_QUERIES) run(s.title, s.cypher);
process.exit(failures ? 1 : 0);
