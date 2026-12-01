# Changelog

| Version | Date | Changes |
|---|---|---|
| **0.2.0** | 2026-12-01 | Open Library enrichment: `npm run enrich` looks each book up by ISBN, else by title and author (checked against the author), caches the answers in `data/openlibrary-cache.json` and adds cleaned-up subjects as `(:Book)-[:ABOUT]->(:Subject)`, cover ids, and missing languages, years and page counts. `npm run ingest` reapplies the cache. The topic vector now holds 60 slots: your shelves first, then the most shared subjects. Book pages show the Open Library cover and link. "Read next" leaves publishers out of the taste signal. |
| **0.1.0** | 2026-12-01 | First version, built on the Belgian Beer Graph code. Goodreads export parser and `npm run ingest` (private notes never imported, reviews opt-in), book graph model (authors, series, shelves, publishers, languages, forms, decades, readers), graph-walk and vector recommendations, "Read next" ranking of the unread pile from the owner's ratings, reading history per year, "Your taste" likes and "readers like you", path finder, Cypher console, Librarian agent, in-browser import of a Goodreads export, OPFS store `readgraph` with backup and restore. |
