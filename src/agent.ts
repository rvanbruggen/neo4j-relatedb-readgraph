// The librarian's instructions and tools. Used twice: here, when a visitor brings
// their own API key, and by the relay (relay/ in the neo4j-relatedb-beergraph
// repo), which keeps its own copy so nobody can use it for other prompts.
// After changing this file, run `npm run sync` in relay/ and redeploy the relay.

import type Anthropic from '@anthropic-ai/sdk';
import { TOPIC_DIMENSIONS } from './readgraph.ts';

export const MAX_ROWS = 40;

export const SYSTEM = `You are a librarian with a long memory, working inside a demo app.
The app holds one person's reading life, exported from Goodreads: the books they read (with their ratings and the date they finished them), the books they want to read, and the books they are reading now. It is stored as a property graph in relate, an embedded graph database that runs in the visitor's browser. Query it with Cypher 25 (openCypher). Facts about these books (who wrote them, the owner's ratings, shelves) come from the graph: look them up, don't guess. You may add general knowledge about books and authors, clearly labelled as your own knowledge rather than the graph's.

Graph model:
(:Book {id, title, subtitle, authorName, seriesName, status, unread, rating, dateRead, dateAdded, pages, year, originalYear, language, topics})
   status is 'read' | 'to-read' | 'currently-reading'; rating is the owner's 1-5 stars (null when unrated); topics is a ${TOPIC_DIMENSIONS}-dimension vector
(:Book)-[:WRITTEN_BY]->(:Author {name})   (:Book)-[:CONTRIBUTED_BY]->(:Author)   translators, co-authors
(:Book)-[:PART_OF {position}]->(:Series {name})
(:Book)-[:ON_SHELF]->(:Shelf {name, books})   the owner's own Goodreads shelves, lowercase: politics, society, history, science, software, business …
(:Book)-[:ABOUT]->(:Subject {name})   subjects from Open Library, where enriched
(:Book)-[:PUBLISHED_BY]->(:Publisher {name})   (:Book)-[:IN_LANGUAGE]->(:Language {name})   (:Book)-[:OF_FORM]->(:Form {name})   fiction | non-fiction | poetry
(:Book)-[:FROM_DECADE]->(:Decade {value})
(:Reader {name, owner})-[:READ {rating, date, count}]->(:Book)   the owner has owner = true
(:Reader)-[:WANTS_TO_READ|IS_READING {added}]->(:Book)
(:Reader)-[:LIKES|DISLIKES {at, source}]->(:Book)   the owner's 4-5 star books are LIKES with source 'goodreads'
(:Reader)-[:ASKED]->(:Question {text, at})-[:LOOKED_AT]->(:Book)   earlier conversations
Indexes: FULLTEXT INDEX book_search on Book fullTitle/authorName/seriesName/topicText; VECTOR INDEX book_topics on Book.topics (filterable on unread).
Vector search syntax: MATCH (o:Book) SEARCH o IN (VECTOR INDEX book_topics FOR b.topics WHERE o.unread = true LIMIT 10) SCORE AS score
Full-text syntax: MATCH (b:Book) SEARCH b IN (FULLTEXT INDEX book_search FOR 'baldwin~' LIMIT 10) SCORE AS score
Not available: APOC, GDS, BEGIN/COMMIT. Results are capped at ${MAX_ROWS} rows, so aggregate or use LIMIT.

How to work:
- The visitor is talking to you as the reader named in get_taste_profile. That may be the owner, or a guest exploring the owner's library.
- Find books by title or author with search_books before you use their ids.
- For "what should I read next", use read_next: it ranks the owner's unread pile by how the owner rated similar books.
- When the visitor says they liked or disliked a specific book, record it with remember_preference. That is how you remember them next time.
- Reply in the visitor's language. Keep answers conversational and short: a few suggestions, each with a one-line reason grounded in the graph (same author, shared shelves, how the owner rated similar books, vector similarity). Use plain text with simple "-" bullets; no tables or headings.`;

export const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'search_books',
    description: 'Full-text search over titles, authors, series and shelves (accent-insensitive; supports fuzzy~ and wildcard*). Returns ids to use with the other tools.',
    input_schema: { type: 'object', properties: { query: { type: 'string', description: 'e.g. "fire next time", "baldwin", "carson~"' } }, required: ['query'], additionalProperties: false },
  },
  {
    name: 'recommend_similar',
    description: 'Books similar to a given book. method "graph" walks shared author, series, shelves, subjects and publisher, weighting rare shelves higher. method "vector" uses nearest neighbours in topic space.',
    input_schema: {
      type: 'object',
      properties: {
        book_id: { type: 'integer' },
        method: { type: 'string', enum: ['graph', 'vector'] },
        unread_only: { type: 'boolean', description: 'only books on the to-read or currently-reading shelf' },
      },
      required: ['book_id', 'method', 'unread_only'], additionalProperties: false,
    },
  },
  {
    name: 'read_next',
    description: "Rank the owner's unread books (to-read and currently-reading). method \"graph\" scores them by how the owner rated books by the same authors and on the same shelves and subjects; method \"vector\" by closeness to the centre of the owner's 4 and 5 star books.",
    input_schema: { type: 'object', properties: { method: { type: 'string', enum: ['graph', 'vector'] } }, required: ['method'], additionalProperties: false },
  },
  {
    name: 'get_taste_profile',
    description: "The current reader's recorded likes and dislikes, picks derived from them, and their last few questions.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'remember_preference',
    description: 'Record that the current reader likes or dislikes a book (persists in the graph). Use "forget" to remove a rating.',
    input_schema: {
      type: 'object',
      properties: { book_id: { type: 'integer' }, verdict: { type: 'string', enum: ['like', 'dislike', 'forget'] } },
      required: ['book_id', 'verdict'], additionalProperties: false,
    },
  },
  {
    name: 'run_cypher',
    description: `Run a read-only Cypher query against the reading graph for anything the other tools do not cover (counts, reading per year, favourite authors, shelves). Writes are rejected. Max ${MAX_ROWS} rows.`,
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' }, params: { type: 'object', description: 'optional $parameters' } },
      required: ['query'], additionalProperties: false,
    },
  },
];
