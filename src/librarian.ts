// The librarian: an LLM with tools that query the local relate graph. It runs
// through the relay (see relay.ts), or straight from the browser with the
// visitor's own Anthropic key. The graph is the
// agent's knowledge (the owner's reading history) and its memory (each
// reader's likes/dislikes and past questions, persisted in OPFS).

import Anthropic from '@anthropic-ai/sdk';
import { Q, type Envelope } from './readgraph';
import { MAX_ROWS, SYSTEM, TOOLS } from './agent';
import { askRelay, RELAY_URL } from './relay';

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

// run_cypher is for reading. The agent changes the graph only through remember_preference.
const WRITE_CLAUSE = /\b(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|LOAD\s+CSV|IN\s+TRANSACTIONS|ALTER|GRANT)\b/i;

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

  /** Free questions left today, as last reported by the relay. */
  questionsLeft: number | null = null;

  setKey(apiKey: string) {
    // Thinking blocks only make sense to the model that wrote them, so drop them when switching.
    if (Boolean(apiKey) !== this.ownKey) {
      this.history = this.history.flatMap((m) => {
        if (!Array.isArray(m.content)) return [m];
        const content = (m.content as Anthropic.Beta.BetaContentBlockParam[]).filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
        return content.length ? [{ ...m, content } as Anthropic.Beta.BetaMessageParam] : [];
      });
    }
    // An own key goes straight from this browser to api.anthropic.com, never to the relay.
    this.client = apiKey ? new Anthropic({ apiKey, dangerouslyAllowBrowser: true }) : null;
  }
  get ownKey() { return this.client != null; }
  get ready() { return this.ownKey || RELAY_URL !== ''; }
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

  private async viaRelay() {
    const { message, questionsLeft } = await askRelay(this.history);
    this.questionsLeft = questionsLeft;
    return message;
  }

  /**
   * One user turn: loops while the model asks for tools. `onEvent` gets each tool
   * call (and later its timing) and the text as it arrives, so the UI can show
   * the agent querying the graph.
   */
  async ask(text: string, model: string, on: {
    tool: (ev: ToolEvent) => void; text: (t: string) => void; status: (s: string) => void;
  }): Promise<void> {
    if (!this.ready) throw new Error('Add an Anthropic API key first.');
    const m = MODELS.find((x) => x.id === model) ?? MODELS[0];
    const seen = new Set<number>();
    const before = this.history.length;
    this.history.push({ role: 'user', content: text });
    let usedModel: string = m.id;

    try {
      for (let step = 0; step < 12; step++) {
        on.status(step === 0 ? 'thinking…' : 'reading the graph…');
        const response = this.client ? await this.client.beta.messages.create({
          model: m.id,
          max_tokens: 16000,
          system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
          tools: TOOLS,
          messages: this.history,
          output_config: { effort: 'medium' },
          ...(m.fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        }) : await this.viaRelay();
        usedModel = response.model;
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
    } catch (e) {
      this.history.length = before; // a failed question must not break the next one
      throw e;
    }
    on.status('');
    // The conversation itself becomes part of the graph.
    await this.exec(LOG_TURN, { reader: this.reader(), text, at: Date.now(), model: usedModel, bookIds: [...seen].slice(0, 50) });
  }
}
