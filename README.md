# ReadGraph on relate

**Version:** 0.5.2 · [Changelog](CHANGELOG.md) · [Live demo](https://graphs.bruggen.com/readgraph/)

A reading graph built from a Goodreads library export, running entirely in the
browser on [relate](https://relatedb.ai/), Neo4j's embedded graph database,
compiled to WebAssembly. No server: the database runs in a Web Worker and
persists to OPFS. The sister project of the
[Belgian Beer Graph](https://github.com/rvanbruggen/neo4j-relatedb-beergraph),
and built on the same code.

This is an independent project. It is not made, sponsored or endorsed by Neo4j
or Goodreads.

## What's in it

- **Books**: search a book and get similar books two ways: a *graph walk*
  through shared author, series, shelves, subjects and publisher (rare shelves
  weigh more), and *vector neighbours* in a small topic space. Plus a
  force-directed view of the book's neighbourhood, and the cover from Open Library.
- **Read next**: ranks the unread pile (to-read and currently-reading). The graph
  version learns how the owner rates each author, shelf and subject compared to
  their average; the vector version searches near the centre of the 4 and 5 star
  books. Plus books and pages read per year.
- **Librarian**: an optional AI agent with tools that run Cypher on the local graph.
  It uses Claude with your own Anthropic API key, or a few free questions a day when
  the [relay](https://github.com/rvanbruggen/neo4j-relatedb-beergraph/tree/main/relay)
  is switched on (its address goes in `src/relay.ts`). It remembers readers' likes and
  conversations in the graph.
- **Your taste**: likes and dislikes as `(:Reader)-[:LIKES]->(:Book)`, with graph,
  vector and "readers like you" recommendations. The owner's 4 and 5 star books
  count as likes.
- **Path finder**, **Cypher console** with sample queries, and **Data & storage**:
  load your own Goodreads export in the browser, wipe the store, back up and
  restore the whole relate store as one `.relate` file.
- **Installable app (PWA)**: on a phone, use *Add to Home Screen* (iOS Safari)
  or *Install app* (Chrome on Android or desktop) to run it full-screen from its
  own icon. After one online visit it also works offline; only the Librarian and
  the Open Library covers need a connection.
- **Mobile layout**: on phones the app is an app shell with a tab bar at the
  bottom (Path finder, Cypher console, Data & storage and About under *More*).
  Books has a Similar books / Graph switch so the neighbourhood graph fills the
  screen, and the Librarian chat fills the screen with the key settings folded
  away once a key is set.

## Graph model

```
(:Book {id, goodreadsId, title, subtitle, authorName, status, unread, rating, dateRead, dateAdded, pages, originalYear, topics})
(:Book)-[:WRITTEN_BY]->(:Author)        (:Book)-[:CONTRIBUTED_BY]->(:Author)
(:Book)-[:PART_OF {position}]->(:Series)
(:Book)-[:ON_SHELF]->(:Shelf {books, weight})     the reader's own shelves
(:Book)-[:ABOUT]->(:Subject {books, weight})      from enrichment, when present
(:Book)-[:PUBLISHED_BY]->(:Publisher)   (:Book)-[:IN_LANGUAGE]->(:Language)
(:Book)-[:OF_FORM]->(:Form)             (:Book)-[:FROM_DECADE]->(:Decade)
(:Reader {name, owner})-[:READ {rating, date, count}]->(:Book)
(:Reader)-[:WANTS_TO_READ|IS_READING {added}]->(:Book)
(:Reader)-[:LIKES|DISLIKES {at, source}]->(:Book)
(:Reader)-[:ASKED]->(:Question {text, at})-[:LOOKED_AT]->(:Book)
```

From the Goodreads shelves, `english`/`nederlands`/… become `Language` nodes,
`fiction`/`non-fiction`/`poetry` become `Form` nodes, and reading-year shelves
(`2026`) and status shelves are dropped (the dates are on `READ`).

## Your data

1. Export from Goodreads: My Books → Import and export → Export Library.
2. Save it as `data/goodreads_library_export.csv` (git-ignored).
3. `npm run ingest` writes `public/books.json`.
   Options: `--reader "Name"` (default `Rik`), `--with-reviews`, or pass CSV paths.
4. `npm run enrich` looks every book up on [Open Library](https://openlibrary.org/)
   (by ISBN, else by title and author) and adds subjects, cover ids, and missing
   languages, first-publication years and page counts. Goodreads data always wins;
   Open Library only fills gaps.

### Enrichment

- Lookups are cached in `data/openlibrary-cache.json` (committed), so a rerun
  only asks about new books, and `npm run ingest` reapplies the cache.
  `npm run enrich -- --retry` retries the books that were not found.
- About one request per second, with a generic client name and no personal details.
- Open Library subjects are noisy. They are cleaned up (machine tags like `nyt:…`
  and bookkeeping like "Large type books" are dropped, "Fiction, historical"
  becomes "historical fiction"), and a subject is kept only when at least two books
  in the library share it and fewer than 40% have it. Up to 15 per book.
- Subjects become `(:Book)-[:ABOUT]->(:Subject)`, weighted like shelves (rarer
  weighs more), and fill the topic vector after your own shelves.

**Updating:** after a new Goodreads export, run `npm run ingest` and
`npm run enrich`, then push. Browsers that already have the graph (including
the installed app) compare the export date in `books.json` with their store at
startup and re-import when it is newer, keeping likes and the Librarian's
memory. A store filled from an uploaded export on the Data tab is left alone.

**Privacy:** private notes are never read. Reviews are left out unless you pass
`--with-reviews`. Everything in `public/books.json` (titles, ratings, read
dates, shelves) is public once deployed to GitHub Pages.

## Running it

You need Node.js 22.18 or later, npm, and Chrome (or another Chromium browser).

```bash
npm install
npm run dev        # open http://localhost:5173
npm test           # parser and enrichment checks, then loads the data into relate (WASM, under Node) and runs every query
npm run build      # static site in dist/
```

Pushing to `main` deploys to GitHub Pages through `.github/workflows/deploy.yml`.

## Roadmap

- Wikidata for authors: nationality, gender, awards, "influenced by".
- Description embeddings for the vector index.

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
