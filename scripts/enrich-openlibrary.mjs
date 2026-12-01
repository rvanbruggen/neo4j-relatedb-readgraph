// Enriches public/books.json with Open Library: subjects, cover ids, and
// missing languages, first-publication years and page counts.
//
//   npm run enrich            # look up books not in the cache yet, then merge
//   npm run enrich -- --retry # also retry books that were not found last time
//
// Lookups are cached in data/openlibrary-cache.json (committed), so this only
// hits Open Library for new books. About one request per second, as Open
// Library asks of anonymous clients.
import { readFileSync, writeFileSync } from 'node:fs';
import { applyEnrichment, lookup, readCache, sleep, writeCache } from './enrichment.mjs';

const retry = process.argv.includes('--retry');
const file = new URL('../public/books.json', import.meta.url);
const data = JSON.parse(readFileSync(file, 'utf8'));
const cache = readCache();

const todo = data.books.filter((b) => !cache[b.goodreadsId] || (retry && !cache[b.goodreadsId].via));
console.log(`${data.books.length} books, ${data.books.length - todo.length} cached, ${todo.length} to look up`);
let i = 0;
for (const b of todo) {
  try {
    cache[b.goodreadsId] = await lookup(b, () => sleep(1100));
  } catch (e) {
    console.log(`  ! ${b.title}: ${e.message}`);
    continue;
  }
  const e = cache[b.goodreadsId];
  console.log(`  ${++i}/${todo.length} ${e.via ? `✓ ${e.via.padEnd(5)}` : '✗ none '} ${b.title} (${b.author ?? '?'})${e.via ? ` · ${e.subjects.length} subjects` : ''}`);
  if (i % 20 === 0) writeCache(cache); // keep progress if interrupted
}
writeCache(cache);

const { stats, subjects } = applyEnrichment(data.books, cache);
data.enriched = { source: 'Open Library', at: new Date().toISOString(), subjects };
writeFileSync(file, JSON.stringify(data));
console.log('merged into public/books.json:', stats, `${subjects} subjects shared by 2+ books`);
