/**
 * Preloaded into a CLI or MCP server process to answer its OpenAI request, so
 * reflection can be tested end to end without a network. The model asks for a
 * global memory, which no reflected memory may be.
 */
import { pathToFileURL } from 'node:url';

export const REFLECTED = 'Billing migrations run with pnpm db:migrate:staging before every deploy.';

export const reflectionEnv = {
  AUDREY_LLM_PROVIDER: 'openai',
  OPENAI_API_KEY: 'test-key',
  NODE_OPTIONS: `--import=${pathToFileURL(import.meta.filename)}`,
};

if (process.env.NODE_OPTIONS === reflectionEnv.NODE_OPTIONS) {
  const memories = [
    { content: REFLECTED, source: 'told-by-user', tags: ['deploy', 'global-preference'] },
  ];
  globalThis.fetch = async () =>
    Response.json({ choices: [{ message: { content: JSON.stringify({ memories }) } }] });
}
