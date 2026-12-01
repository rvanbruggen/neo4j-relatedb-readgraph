// Graph model, loader and recommendation queries for the reading graph.
// Engine-agnostic: everything goes through an `exec(cypher, params)` function,
// so the same code runs in the browser worker and in the Node test script.
//
// Model:
//   (:Book {id, goodreadsId, title, subtitle, fullTitle, authorName, seriesName, seriesPosition,
//           isbn13, pages, year, originalYear, binding, status, unread, rating, dateRead,
//           dateAdded, readCount, topicText, topics (vector), topicList})
//   (:Book)-[:WRITTEN_BY]->(:Author {name, weight})
//   (:Book)-[:CONTRIBUTED_BY]->(:Author)                 translators, illustrators, co-authors
//   (:Book)-[:PART_OF {position}]->(:Series {name, weight})
//   (:Book)-[:ON_SHELF]->(:Shelf {name, books, weight})  the reader's own Goodreads shelves
//   (:Book)-[:ABOUT]->(:Subject {name, books, weight})   from enrichment (Open Library), when present
//   (:Book)-[:PUBLISHED_BY]->(:Publisher {name, weight})
//   (:Book)-[:IN_LANGUAGE]->(:Language {name})
//   (:Book)-[:OF_FORM]->(:Form {name})                    fiction | non-fiction | poetry
//   (:Book)-[:FROM_DECADE]->(:Decade {value})             decade of first publication
//   (:Reader {name, owner})-[:READ {rating, date, count}]->(:Book)
//   (:Reader)-[:WANTS_TO_READ {added}]->(:Book)   (:Reader)-[:IS_READING {added}]->(:Book)
//   (:Reader)-[:LIKES|DISLIKES {at, source}]->(:Book)   taste memory (the owner's come from ratings)
//   (:Reader)-[:ASKED]->(:Question {text, at})-[:LOOKED_AT]->(:Book)

export interface Book {
  goodreadsId: string; fullTitle: string; title: string; subtitle: string | null;
  series: string | null; seriesPosition: number | null;
  author: string | null; contributors: string[];
  isbn13: string | null; isbn: string | null; publisher: string | null; binding: string | null;
  pages: number | null; year: number | null; originalYear: number | null;
  status: string; rating: number | null; averageRating?: number | null;
  dateRead: string | null; dateAdded: string | null; readCount: number;
  language: string | null; forms: string[]; shelves: string[];
  subjects?: string[]; review?: string | null;
  coverId?: number | null; olWorkKey?: string | null;   // from Open Library enrichment
}

export interface Envelope {
  columns: string[]; rows: Record<string, any>[]; error: string | null;
  elapsed_ms?: number; stats?: Record<string, number>;
}

export type Exec = (cypher: string, params?: Record<string, unknown>) => Envelope | Promise<Envelope>;

// ---- topic vectors -----------------------------------------------------------
// A small, explainable "topic space": the reader's shelves and the most used
// subjects, plus form, language and era. The vocabulary is picked from the data
// at load time and padded, so the dimension count is fixed and the index can be
// declared up front.
export const TOPIC_SLOTS = 60;
const SHELF_SLOTS = 20; // the reader's own shelves first, subjects fill the rest
const FORMS = ['fiction', 'non-fiction', 'poetry'];
const LANGUAGES = ['English', 'Dutch', 'French', 'German'];
export const TOPIC_DIMENSIONS = TOPIC_SLOTS + FORMS.length + LANGUAGES.length + 1;

const topicsOf = (b: Book) => [...new Set([...b.shelves, ...(b.subjects ?? []).map((s) => s.toLowerCase())])];

export function vocabulary(books: Book[]): string[] {
  const top = (lists: string[][], max: number, skip = new Set<string>()) => {
    const n = new Map<string, number>();
    for (const l of lists) for (const t of new Set(l)) if (!skip.has(t)) n.set(t, (n.get(t) ?? 0) + 1);
    return [...n].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([t]) => t);
  };
  const shelves = top(books.map((b) => b.shelves), SHELF_SLOTS);
  const subjects = top(books.map((b) => (b.subjects ?? []).map((s) => s.toLowerCase())), TOPIC_SLOTS - shelves.length, new Set(shelves));
  return [...shelves, ...subjects];
}

export function topicVector(b: Book, vocab: string[]): number[] {
  const mine = new Set(topicsOf(b));
  const v: number[] = Array.from({ length: TOPIC_SLOTS }, (_, i) => (vocab[i] && mine.has(vocab[i]) ? 1 : 0));
  v.push(...FORMS.map((f) => (b.forms.includes(f) ? 1 : 0)));
  v.push(...LANGUAGES.map((l) => (b.language === l ? 0.4 : 0)));
  // Era: 1900 → 0, 2025 → 1, weighted like half a topic.
  const y = b.originalYear ?? b.year;
  v.push(y == null ? 0.25 : Math.max(0, Math.min(1, (y - 1900) / 125)) * 0.5);
  if (!v.some((x) => x !== 0)) v[0] = 0.01; // cosine needs a non-zero vector
  return v;
}

// ---- loading ---------------------------------------------------------------

export const SCHEMA = [
  'CREATE INDEX book_id IF NOT EXISTS FOR (b:Book) ON (b.id)',
  'CREATE INDEX author_name IF NOT EXISTS FOR (a:Author) ON (a.name)',
  'CREATE INDEX shelf_name IF NOT EXISTS FOR (s:Shelf) ON (s.name)',
  'CREATE INDEX subject_name IF NOT EXISTS FOR (s:Subject) ON (s.name)',
  'CREATE INDEX reader_name IF NOT EXISTS FOR (r:Reader) ON (r.name)',
  `CREATE VECTOR INDEX book_topics IF NOT EXISTS FOR (b:Book) ON (b.topics) WITH [b.unread]
     OPTIONS {indexConfig: {\`vector.dimensions\`: ${TOPIC_DIMENSIONS}, \`vector.similarity_function\`: 'cosine'}}`,
  `CREATE FULLTEXT INDEX book_search IF NOT EXISTS FOR (b:Book) ON EACH [b.fullTitle, b.authorName, b.seriesName, b.topicText]
     OPTIONS {indexConfig: {\`fulltext.analyzer\`: 'standard-folding'}}`,
];

const LOAD_BATCH = `
UNWIND $rows AS r
CREATE (b:Book {id: r.id, goodreadsId: r.goodreadsId, title: r.title, subtitle: r.subtitle, fullTitle: r.fullTitle,
                authorName: r.author, seriesName: r.series, seriesPosition: r.seriesPosition,
                isbn13: r.isbn13, pages: r.pages, year: r.year, originalYear: r.originalYear, binding: r.binding,
                status: r.status, unread: r.status <> 'read', rating: r.rating, dateRead: r.dateRead,
                dateAdded: r.dateAdded, readCount: r.readCount, language: r.language, review: r.review,
                coverId: r.coverId, olWorkKey: r.olWorkKey,
                topicText: r.topicText, topicList: r.topics, topics: vector(r.topics, ${TOPIC_DIMENSIONS}, FLOAT32)})
WITH b, r
CALL (b, r) {
  WITH b, r WHERE r.author IS NOT NULL
  MERGE (a:Author {name: r.author}) ON CREATE SET a.weight = 4.0
  CREATE (b)-[:WRITTEN_BY]->(a)
}
CALL (b, r) {
  UNWIND r.contributors AS c
  MERGE (a:Author {name: c}) ON CREATE SET a.weight = 4.0
  CREATE (b)-[:CONTRIBUTED_BY]->(a)
}
CALL (b, r) {
  WITH b, r WHERE r.series IS NOT NULL
  MERGE (s:Series {name: r.series}) ON CREATE SET s.weight = 5.0
  CREATE (b)-[:PART_OF {position: r.seriesPosition}]->(s)
}
CALL (b, r) {
  UNWIND r.shelves AS name
  MERGE (s:Shelf {name: name})
  CREATE (b)-[:ON_SHELF]->(s)
}
CALL (b, r) {
  UNWIND r.subjects AS name
  MERGE (s:Subject {name: name})
  CREATE (b)-[:ABOUT]->(s)
}
CALL (b, r) {
  WITH b, r WHERE r.publisher IS NOT NULL
  MERGE (p:Publisher {name: r.publisher}) ON CREATE SET p.weight = 0.5
  CREATE (b)-[:PUBLISHED_BY]->(p)
}
CALL (b, r) {
  WITH b, r WHERE r.language IS NOT NULL
  MERGE (l:Language {name: r.language})
  CREATE (b)-[:IN_LANGUAGE]->(l)
}
CALL (b, r) {
  UNWIND r.forms AS name
  MERGE (f:Form {name: name})
  CREATE (b)-[:OF_FORM]->(f)
}
CALL (b, r) {
  WITH b, r WHERE r.decade IS NOT NULL
  MERGE (d:Decade {value: r.decade})
  CREATE (b)-[:FROM_DECADE]->(d)
}
CALL (b, r) {
  MERGE (rd:Reader {name: $reader}) ON CREATE SET rd.owner = true
  WITH b, r, rd
  CALL (b, r, rd) { WITH b, r, rd WHERE r.status = 'read' CREATE (rd)-[:READ {rating: r.rating, date: r.dateRead, count: r.readCount}]->(b) }
  CALL (b, r, rd) { WITH b, r, rd WHERE r.status = 'to-read' CREATE (rd)-[:WANTS_TO_READ {added: r.dateAdded}]->(b) }
  CALL (b, r, rd) { WITH b, r, rd WHERE r.status = 'currently-reading' CREATE (rd)-[:IS_READING {added: r.dateAdded}]->(b) }
  CALL (b, r, rd) { WITH b, r, rd WHERE r.rating >= 4 CREATE (rd)-[:LIKES {at: 0, source: 'goodreads'}]->(b) }
  CALL (b, r, rd) { WITH b, r, rd WHERE r.rating IS NOT NULL AND r.rating <= 2 CREATE (rd)-[:DISLIKES {at: 0, source: 'goodreads'}]->(b) }
}`;

// Rare shelves and subjects say more than common ones: weight 3/ln(2 + books).
const WEIGH_TOPICS = `
MATCH (t) WHERE t:Shelf OR t:Subject
WITH t, COUNT { (t)<-[:ON_SHELF|ABOUT]-() } AS n
SET t.books = n, t.weight = round(3.0 / log(2.0 + n), 2)`;

export async function loadBooks(exec: Exec, books: Book[], meta: Record<string, unknown>, onProgress?: (done: number) => void) {
  for (const s of SCHEMA) check(await exec(s));
  const vocab = vocabulary(books);
  const reader = String(meta.reader ?? 'me');
  const rows = books.map((b, id) => {
    const y = b.originalYear ?? b.year;
    return {
      id, goodreadsId: b.goodreadsId, title: b.title, subtitle: b.subtitle, fullTitle: b.fullTitle,
      author: b.author, contributors: b.contributors.filter((c) => c !== b.author),
      series: b.series, seriesPosition: b.seriesPosition, isbn13: b.isbn13, pages: b.pages,
      year: b.year, originalYear: b.originalYear, binding: b.binding, publisher: b.publisher,
      status: b.status, rating: b.rating, dateRead: b.dateRead, dateAdded: b.dateAdded, readCount: b.readCount,
      language: b.language, forms: b.forms, shelves: b.shelves, subjects: b.subjects ?? [], review: b.review ?? null,
      coverId: b.coverId ?? null, olWorkKey: b.olWorkKey ?? null,
      decade: y == null ? null : Math.floor(y / 10) * 10,
      topicText: [...b.shelves, ...(b.subjects ?? [])].join(' '),
      topics: topicVector(b, vocab),
    };
  });
  const size = 200;
  for (let i = 0; i < rows.length; i += size) {
    check(await exec(LOAD_BATCH, { rows: rows.slice(i, i + size), reader }));
    onProgress?.(Math.min(i + size, rows.length));
  }
  check(await exec(WEIGH_TOPICS));
  check(await exec('MERGE (m:Meta {key: "dataset"}) SET m += $meta', { meta: { ...meta, reader, books: books.length, vocabulary: vocab } }));
}

function check(e: Envelope) {
  if (e.error) throw new Error(e.error);
  return e;
}

// ---- queries ---------------------------------------------------------------
// Each query is a plain string so the UI can show exactly what ran.

// The things two books can share that say something about their content.
const LINKS = 'WRITTEN_BY|PART_OF|ON_SHELF|ABOUT|PUBLISHED_BY';
// For taste, a publisher says little: "Read next" leaves it out.
const TASTE_LINKS = 'WRITTEN_BY|PART_OF|ON_SHELF|ABOUT';

const BOOK_ROW = `o.id AS id, o.title AS title, o.authorName AS author, o.status AS status, o.rating AS rating, o.originalYear AS year`;

export const Q = {
  counts: `
    MATCH (n) WITH labels(n)[0] AS label, count(*) AS n
    RETURN label, n ORDER BY n DESC`,

  meta: `MATCH (m:Meta {key: "dataset"}) RETURN m.source AS source, m.reader AS reader, m.exported AS exported, m.books AS books, m.vocabulary AS vocabulary, m.withReviews AS withReviews, m.enrichedAt AS enrichedAt`,

  search: `
    MATCH (o:Book)
    SEARCH o IN (FULLTEXT INDEX book_search FOR $q LIMIT 12) SCORE AS score
    RETURN ${BOOK_ROW}, score
    ORDER BY score DESC`,

  book: `
    MATCH (b:Book {id: $id})
    RETURN b.id AS id, b.title AS title, b.subtitle AS subtitle, b.authorName AS author, b.goodreadsId AS goodreadsId,
           b.seriesName AS series, b.seriesPosition AS seriesPosition, b.isbn13 AS isbn13, b.pages AS pages,
           b.year AS year, b.originalYear AS originalYear, b.status AS status, b.rating AS rating,
           b.dateRead AS dateRead, b.dateAdded AS dateAdded, b.language AS language, b.review AS review,
           b.coverId AS coverId, b.olWorkKey AS olWorkKey,
           [(b)-[:CONTRIBUTED_BY]->(a) | a.name] AS contributors,
           [(b)-[:PUBLISHED_BY]->(p) | p.name][0] AS publisher,
           [(b)-[:ON_SHELF]->(s) | s.name] AS shelves,
           [(b)-[:ABOUT]->(s) | s.name] AS subjects,
           [(b)-[:OF_FORM]->(f) | f.name] AS forms`,

  // The classic graph recommendation: walk from the book through what it is
  // connected to (author, series, shelves, subjects, publisher) and score every
  // book reached by the weight of what they share. Rare shelves weigh more.
  similarGraph: `
    MATCH (b:Book {id: $id})-[:${LINKS}]->(x)<-[:${LINKS}]-(o:Book)
    WHERE o <> b AND ($unreadOnly = false OR o.unread)
    WITH o, collect(DISTINCT x) AS via
    WITH o, via, reduce(s = 0.0, x IN via | s + coalesce(x.weight, 0.0)) AS score
    RETURN ${BOOK_ROW}, round(score, 2) AS score,
           [x IN via | CASE WHEN x:Author THEN 'same author' WHEN x:Series THEN 'same series' WHEN x:Publisher THEN 'same publisher' ELSE x.name END][0..5] AS why
    ORDER BY score DESC, title
    LIMIT 10`,

  // Same question answered by the vector index: nearest neighbours in topic space.
  similarVector: (unreadOnly: boolean) => `
    MATCH (b:Book {id: $id})
    MATCH (o:Book)
    SEARCH o IN (VECTOR INDEX book_topics FOR b.topics${unreadOnly ? ' WHERE o.unread = true' : ''} LIMIT 11) SCORE AS score
    WITH o, score WHERE o.id <> $id
    RETURN ${BOOK_ROW}, round(score, 3) AS score
    ORDER BY score DESC, title
    LIMIT 10`,

  // What to read next from the owner's own pile. First learn how the reader
  // rates each author, shelf and subject compared to their average, then score
  // every unread book by the things it is connected to.
  readNext: `
    MATCH (:Reader {name: $reader})-[rd:READ]->(:Book) WHERE rd.rating IS NOT NULL
    WITH avg(rd.rating) AS mean
    MATCH (:Reader {name: $reader})-[rd:READ]->(:Book)-[:${TASTE_LINKS}]->(x) WHERE rd.rating IS NOT NULL
    WITH mean, x, avg(rd.rating) AS avgRating, count(*) AS n
    WITH x, avgRating, n, coalesce(x.weight, 0.0) * log(1.0 + n) * (avgRating - mean + 0.3) AS affinity
    MATCH (o:Book)-[:${TASTE_LINKS}]->(x) WHERE o.unread
    WITH o, x, avgRating, n, affinity ORDER BY affinity DESC
    WITH o, sum(affinity) AS score,
         collect(CASE WHEN x:Author THEN 'by ' + x.name ELSE x.name END + ' (' + toString(round(avgRating, 1)) + '★ over ' + toString(n) + ')')[0..3] AS why
    WHERE score > 0
    RETURN ${BOOK_ROW}, round(score, 2) AS score, why
    ORDER BY score DESC, title LIMIT 15`,

  // The vector flavour: the centre of everything rated 4 or more, then a vector search among unread books.
  readNextVector: `
    MATCH (:Reader {name: $reader})-[rd:READ]->(b:Book) WHERE rd.rating >= 4
    WITH collect(b.topicList) AS tastes
    WITH [i IN range(0, ${TOPIC_DIMENSIONS - 1}) | reduce(s = 0.0, t IN tastes | s + t[i]) / size(tastes)] AS centre
    MATCH (o:Book)
    SEARCH o IN (VECTOR INDEX book_topics FOR vector(centre, ${TOPIC_DIMENSIONS}, FLOAT32) WHERE o.unread = true LIMIT 15) SCORE AS score
    RETURN ${BOOK_ROW}, round(score, 3) AS score
    ORDER BY score DESC, title`,

  // Shortest path between two books through authors, series, shelves, subjects and publishers.
  // (Decades and languages are left out: they connect almost everything in two hops.)
  path: `
    MATCH (a:Book {id: $from}), (b:Book {id: $to})
    MATCH p = SHORTEST 1 (a)-[:${LINKS}]-{1,10}(b)
    RETURN [n IN nodes(p) | {label: labels(n)[0], name: coalesce(n.title, n.name, toString(n.value) + 's'), id: n.id}] AS hops`,

  neighbourhood: `
    MATCH (b:Book {id: $id})-[r:${LINKS}|FROM_DECADE|OF_FORM]->(x)
    OPTIONAL MATCH (x)<-[r2]-(o:Book) WHERE o <> b AND NOT x:Decade AND NOT x:Form
    WITH b, r, x, collect(o)[0..8] AS others
    RETURN b.id AS bid, b.title AS bname, type(r) AS rel, labels(x)[0] AS xlabel, coalesce(x.name, toString(x.value) + 's') AS xname,
           [o IN others | {id: o.id, name: o.title}] AS others`,

  // ---- taste memory (persisted in OPFS) ----
  rate: `
    MERGE (d:Reader {name: $reader})
    WITH d MATCH (b:Book {id: $id})
    OPTIONAL MATCH (d)-[old:LIKES|DISLIKES]->(b)
    DELETE old
    WITH d, b
    CALL (d, b) { WITH d, b WHERE $verdict = 'like' CREATE (d)-[:LIKES {at: $at}]->(b) }
    CALL (d, b) { WITH d, b WHERE $verdict = 'dislike' CREATE (d)-[:DISLIKES {at: $at}]->(b) }
    RETURN b.title AS title`,

  unrate: `MATCH (:Reader {name: $reader})-[r:LIKES|DISLIKES]->(:Book {id: $id}) DELETE r`,

  ratings: `
    MATCH (:Reader {name: $reader})-[r:LIKES|DISLIKES]->(o:Book)
    RETURN ${BOOK_ROW}, type(r) AS verdict, r.at AS at, r.source AS source
    ORDER BY r.at DESC, title`,

  // Personal recommendations: books that share an author, series, shelf or
  // subject with what you liked, penalised for what they share with your dislikes.
  forMe: `
    MATCH (d:Reader {name: $reader})-[:LIKES]->(liked:Book)
    MATCH (liked)-[:${LINKS}]->(x)<-[:${LINKS}]-(o:Book)
    WHERE NOT EXISTS { (d)-[:LIKES|DISLIKES|READ]->(o) }
    WITH d, o, sum(coalesce(x.weight, 0.0)) AS likeScore, collect(DISTINCT liked.title)[0..3] AS because
    OPTIONAL MATCH (d)-[:DISLIKES]->(:Book)-[:${LINKS}]->(y)<-[:${LINKS}]-(o)
    WITH o, because, likeScore, sum(coalesce(y.weight, 0.0)) AS dislikeScore
    WITH o, because, likeScore - 1.5 * dislikeScore AS score WHERE score > 0
    RETURN ${BOOK_ROW}, round(score, 2) AS score, because
    ORDER BY score DESC, title LIMIT 12`,

  forMeVector: `
    MATCH (d:Reader {name: $reader})-[:LIKES]->(liked:Book)
    WITH d, collect(liked.topicList) AS tastes
    WITH d, [i IN range(0, ${TOPIC_DIMENSIONS - 1}) | reduce(s = 0.0, t IN tastes | s + t[i]) / size(tastes)] AS centre
    MATCH (o:Book)
    SEARCH o IN (VECTOR INDEX book_topics FOR vector(centre, ${TOPIC_DIMENSIONS}, FLOAT32) LIMIT 40) SCORE AS score
    WITH d, o, score WHERE NOT EXISTS { (d)-[:LIKES|DISLIKES|READ]->(o) }
    RETURN ${BOOK_ROW}, round(score, 3) AS score
    ORDER BY score DESC, title LIMIT 12`,

  // "Readers like you": collaborative filtering over the Reader nodes,
  // including the owner, whose 4 and 5 star books count as likes.
  peers: `
    MATCH (me:Reader {name: $reader})-[:LIKES]->(b:Book)<-[:LIKES]-(peer:Reader)
    WITH me, peer, count(b) AS overlap
    MATCH (peer)-[:LIKES]->(o:Book)
    WHERE NOT EXISTS { (me)-[:LIKES|DISLIKES|READ]->(o) }
    RETURN ${BOOK_ROW}, sum(overlap) AS score, collect(DISTINCT peer.name)[0..3] AS because
    ORDER BY score DESC, title LIMIT 10`,

  readers: `
    MATCH (d:Reader)
    RETURN d.name AS name, d.owner AS owner, COUNT { (d)-[:LIKES]->() } AS likes, COUNT { (d)-[:DISLIKES]->() } AS dislikes
    ORDER BY name`,

  // ---- reading history ----
  byYear: `
    MATCH (:Reader {name: $reader})-[rd:READ]->(b:Book) WHERE rd.date IS NOT NULL
    WITH substring(rd.date, 0, 4) AS year, b, rd
    RETURN year, count(b) AS books, sum(b.pages) AS pages, round(avg(rd.rating), 2) AS avgRating
    ORDER BY year`,
};

export const SAMPLE_QUERIES: { title: string; cypher: string }[] = [
  { title: 'Favourite authors', cypher: `MATCH (:Reader {owner: true})-[rd:READ]->(b:Book)-[:WRITTEN_BY]->(a:Author)
WHERE rd.rating IS NOT NULL
WITH a, count(b) AS books, avg(rd.rating) AS avgRating
WHERE books >= 2
RETURN a.name AS author, books, round(avgRating, 2) AS avgRating
ORDER BY avgRating DESC, books DESC LIMIT 15` },
  { title: 'How I rate each shelf', cypher: `MATCH (:Reader {owner: true})-[rd:READ]->(b:Book)-[:ON_SHELF]->(s:Shelf)
WHERE rd.rating IS NOT NULL
RETURN s.name AS shelf, count(b) AS books, round(avg(rd.rating), 2) AS avgRating, s.weight AS weight
ORDER BY books DESC` },
  { title: 'Books and pages per year', cypher: `MATCH (:Reader {owner: true})-[rd:READ]->(b:Book)
WHERE rd.date IS NOT NULL
WITH substring(rd.date, 0, 4) AS year, b, rd
RETURN year, count(b) AS books, sum(b.pages) AS pages, round(avg(rd.rating), 2) AS avgRating
ORDER BY year DESC` },
  { title: 'Most common subjects (Open Library)', cypher: `MATCH (s:Subject)<-[:ABOUT]-(b:Book)
OPTIONAL MATCH (:Reader {owner: true})-[rd:READ]->(b)
RETURN s.name AS subject, count(DISTINCT b) AS books, count(rd) AS read, round(avg(rd.rating), 2) AS avgRating
ORDER BY books DESC LIMIT 25` },
  { title: 'Shelves that go together', cypher: `MATCH (s1:Shelf)<-[:ON_SHELF]-(b:Book)-[:ON_SHELF]->(s2:Shelf)
WHERE s1.name < s2.name
RETURN s1.name AS shelf, s2.name AS alsoOn, count(b) AS books
ORDER BY books DESC LIMIT 15` },
  { title: 'Languages over the years', cypher: `MATCH (:Reader {owner: true})-[rd:READ]->(b:Book)-[:IN_LANGUAGE]->(l:Language)
WHERE rd.date IS NOT NULL
RETURN substring(rd.date, 0, 4) AS year, l.name AS language, count(b) AS books
ORDER BY year DESC, books DESC` },
  { title: 'Oldest books I read', cypher: `MATCH (:Reader {owner: true})-[:READ]->(b:Book)
WHERE b.originalYear IS NOT NULL
RETURN b.title AS book, b.authorName AS author, b.originalYear AS firstPublished
ORDER BY firstPublished LIMIT 15` },
  { title: 'Unread books by authors I loved', cypher: `MATCH (:Reader {owner: true})-[rd:READ]->(:Book)-[:WRITTEN_BY]->(a:Author)<-[:WRITTEN_BY]-(o:Book)
WHERE rd.rating >= 4 AND o.unread
RETURN DISTINCT o.title AS book, a.name AS author, o.status AS status` },
  { title: 'Data quality: books without ISBN or shelves', cypher: `MATCH (b:Book)
WHERE b.isbn13 IS NULL OR NOT EXISTS { (b)-[:ON_SHELF|ABOUT]->() }
RETURN b.title AS book, b.authorName AS author, b.status AS status, b.isbn13 AS isbn13,
       EXISTS { (b)-[:ON_SHELF|ABOUT]->() } AS hasTopics
ORDER BY status, book LIMIT 25` },
];
