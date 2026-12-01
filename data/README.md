# data/

Put your Goodreads export here as `goodreads_library_export.csv`
(Goodreads: My Books → Import and export → Export Library), then run
`npm run ingest` to write `public/books.json`.

CSV files in this folder are git-ignored on purpose: the raw export holds your
private notes and reviews. Only `public/books.json` is published, and it never
contains private notes. Reviews go in only with `npm run ingest -- --with-reviews`.
