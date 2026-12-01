// The librarian: Claude, called straight from the browser with the visitor's
// own API key, given tools that query the local relate graph. The graph is the
// agent's knowledge (the owner's reading history) and its memory (each
// reader's likes/dislikes and past questions, persisted in OPFS).

import Anthropic from '@anthropic-ai/sdk';
import { Q, TOPIC_DIMENSIONS, type Envelope } from './readgraph';

export type Exec = (cypher: string, params?: Record<string, unknown>) => Promise<Envelope & { wallMs?: number }>;

// Haiku is the default: by far the cheapest ($0.10 / $0.50 per million tokens)
// and good at this kind of tool calling. The bigger models are opt-in.
export const MODELS = [
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 · cheapest', fallback: false },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', fallback: true },
  { id: 'claude-opus-5-5', label: 'Opus 5.5 · priciest', fallback: true },
] as const;

export interface ToolEvent {
  name: string; input: Record<string, unknown>; cypher?: string;
  ms?: number; rows?: number; error?: string;
}

const MAX_ROWS = 40;
// run_cypher is for reading. The agent changes the graph only through remember_preference.
const WRITE_CLAUSE = /\b(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|LOAD\s+CSV|IN\s+TRANSACTIONS|ALTER|GRANT)\b/i;

const SYSTEM = `You are a librarian with a long memory, working inside a demo app.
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

const TOOLS: Anthropic.Beta.BetaTool[] = [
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

const LOG_TURN = `
  MERGE (d:Reader {name: $reader})
  CREATE (d)-[:ASKED]->(q:Question {text: $text, at: $at, model: $model})
  WITH q
  UNWIND $bookIds AS id
  MATCH (b:Book {id: id})
  MERGE (q)-[:LOOKED_AT]->(b)`;

const RECENT_QUESTIONS = `
  MATCH (:Reader {name: $reader})-[:ASKED]->(q:Question)
  RETURN q.text AS question, q.at AS at, COUNT { (q)-[:LOOKED_AT]->() } AS booksLookedAt
  ORDER BY q.at DESC LIMIT 5`;

export class Librarian {
  private client: Anthropic | null = null;
  private history: Anthropic.Beta.BetaMessageParam[] = [];
  constructor(private exec: Exec, private reader: () => string, private owner: () => string) {}

  setKey(apiKey: string) {
    // The key goes straight from this browser to api.anthropic.com; there is no backend.
    this.client = apiKey ? new Anthropic({ apiKey, dangerouslyAllowBrowser: true }) : null;
  }
  get ready() { return this.client != null; }
  reset() { this.history = []; }

  private async tool(name: string, input: any, ev: ToolEvent, seen: Set<number>): Promise<unknown> {
    const run = async (cypher: string, params?: Record<string, unknown>) => {
      ev.cypher = cypher.trim();
      const r = await this.exec(cypher, params);
      ev.ms = r.elapsed_ms ?? r.wallMs; ev.rows = r.rows?.length ?? 0;
      if (r.error) { ev.error = r.error; throw new Error(r.error); }
      for (const row of r.rows) if (typeof row.id === 'number') seen.add(row.id);
      return r.rows.slice(0, MAX_ROWS);
    };
    const reader = this.reader();
    switch (name) {
      case 'search_books': return run(Q.search, { q: String(input.query ?? '') });
      case 'recommend_similar': {
        const unreadOnly = input.unread_only === true;
        return input.method === 'vector'
          ? run(Q.similarVector(unreadOnly), { id: input.book_id })
          : run(Q.similarGraph, { id: input.book_id, unreadOnly });
      }
      case 'read_next':
        return input.method === 'vector'
          ? run(Q.readNextVector, { reader: this.owner() })
          : run(Q.readNext, { reader: this.owner() });
      case 'get_taste_profile': {
        const ratings = await run(Q.ratings, { reader });
        const picks = ratings.some((r: any) => r.verdict === 'LIKES') ? await run(Q.forMe, { reader }) : [];
        const recent = await run(RECENT_QUESTIONS, { reader });
        ev.cypher = `${Q.ratings.trim()}\n\n${Q.forMe.trim()}\n\n${RECENT_QUESTIONS.trim()}`;
        return { reader, isOwner: reader === this.owner(), owner: this.owner(), ratings: ratings.slice(0, 25), picks, recentQuestions: recent };
      }
      case 'remember_preference':
        if (input.verdict === 'forget') return run(Q.unrate, { reader, id: input.book_id }).then(() => ({ forgotten: input.book_id }));
        return run(Q.rate, { reader, id: input.book_id, verdict: input.verdict, at: Date.now() });
      case 'run_cypher': {
        const query = String(input.query ?? '');
        if (WRITE_CLAUSE.test(query)) { ev.error = 'rejected: run_cypher is read-only'; throw new Error(ev.error); }
        return run(query, input.params ?? undefined);
      }
      default:
        throw new Error(`unknown tool ${name}`);
    }
  }

  /**
   * One user turn: loops while Claude asks for tools. `onEvent` gets each tool
   * call (and later its timing) and the text as it arrives, so the UI can show
   * the agent querying the graph.
   */
  async ask(text: string, model: string, on: {
    tool: (ev: ToolEvent) => void; text: (t: string) => void; status: (s: string) => void;
  }): Promise<void> {
    if (!this.client) throw new Error('Add an Anthropic API key first.');
    const m = MODELS.find((x) => x.id === model) ?? MODELS[0];
    const seen = new Set<number>();
    this.history.push({ role: 'user', content: text });

    for (let step = 0; step < 12; step++) {
      on.status(step === 0 ? 'thinking…' : 'reading the graph…');
      const response = await this.client.beta.messages.create({
        model: m.id,
        max_tokens: 16000,
        system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
        tools: TOOLS,
        messages: this.history,
        output_config: { effort: 'medium' },
        ...(m.fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      });
      // Keep the full content (thinking and tool_use blocks) so the next request is valid.
      this.history.push({ role: 'assistant', content: response.content });
      for (const block of response.content) if (block.type === 'text' && block.text.trim()) on.text(block.text);

      if (response.stop_reason === 'refusal') { on.text('(The model declined to answer this one.)'); break; }
      if (response.stop_reason === 'max_tokens') { on.text('(The answer was cut off.)'); break; }
      if (response.stop_reason !== 'tool_use') break;

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        const ev: ToolEvent = { name: block.name, input: (block.input ?? {}) as Record<string, unknown> };
        on.tool(ev);
        try {
          const out = await this.tool(block.name, block.input, ev, seen);
          results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(out) });
        } catch (e) {
          results.push({ type: 'tool_result', tool_use_id: block.id, content: String((e as Error).message ?? e), is_error: true });
        }
        on.tool(ev);
      }
      // All tool results go back in one user message.
      this.history.push({ role: 'user', content: results });
    }
    on.status('');
    // The conversation itself becomes part of the graph.
    await this.exec(LOG_TURN, { reader: this.reader(), text, at: Date.now(), model: m.id, bookIds: [...seen].slice(0, 50) });
  }
}
