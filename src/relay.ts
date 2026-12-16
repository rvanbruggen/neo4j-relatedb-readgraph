// Free questions: without an API key, the librarian asks the model through a small
// Cloudflare Worker (relay/ in the neo4j-relatedb-beergraph repo). The Worker
// holds the OpenRouter key, so it is never in this page, and picks the model.

import type Anthropic from '@anthropic-ai/sdk';

// The Worker's public address, not a secret. Make it empty to switch free questions
// off: visitors then need their own key. VITE_RELAY_URL overrides it for local testing.
export const RELAY_URL: string = import.meta.env.VITE_RELAY_URL ?? 'https://graphs-ai-relay.rik-vanbruggen.workers.dev/';

export interface RelayReply { message: Anthropic.Beta.BetaMessage; questionsLeft: number | null }

export async function askRelay(messages: Anthropic.Beta.BetaMessageParam[]): Promise<RelayReply> {
  const res = await fetch(RELAY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app: 'readgraph', messages }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(body?.content)) {
    // The relay writes its messages for visitors, so the page shows them as they are.
    throw Object.assign(new Error(body?.error?.message ?? 'The AI model did not answer. Try again in a moment.'), { relay: true });
  }
  const left = res.headers.get('X-Questions-Left');
  return { message: body, questionsLeft: left === null ? null : Number(left) };
}
