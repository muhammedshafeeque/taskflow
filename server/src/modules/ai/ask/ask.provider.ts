/**
 * A conversation with tools, over whichever AI provider is on. It only ever grows: each turn is added to the
 * ones before and sent back unchanged, which keeps the prompt cache and Claude's thinking blocks valid.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { FALLBACK_MODELS, claude, claudeError, openAiChat, type ProviderConfig } from '../../../services/ai.service';

export type ToolSpec = { name: string; description: string; schema: Record<string, unknown> };
/** `input` is undefined when the model wrote arguments that are not valid JSON. */
export type ToolCall = { id: string; name: string; input: unknown };
export type ToolOutput = { id: string; text: string; isError?: boolean };
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type Turn = { text: string; calls: ToolCall[]; stop: 'tools' | 'end' | 'refusal' | 'cut'; model: string; usage: Usage };
export interface Chat {
  next(): Promise<Turn>;
  /** The results of every call of the last turn, with an optional note after them. */
  addResults(results: ToolOutput[], note?: string): void;
  addUser(text: string): void;
}

const MAX_TOKENS = 16_000;

export function startChat(cfg: ProviderConfig, system: string, tools: ToolSpec[], user: string): Chat {
  return cfg.provider === 'claude' ? claudeChat(cfg, system, tools, user) : openAiCompatibleChat(cfg, system, tools, user);
}

function claudeChat(cfg: ProviderConfig, system: string, tools: ToolSpec[], user: string): Chat {
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: user }];
  return {
    async next() {
      try {
        const res = await claude(cfg).beta.messages.create({
          model: cfg.model,
          max_tokens: MAX_TOKENS,
          system,
          tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Beta.BetaTool.InputSchema })),
          messages,
          cache_control: { type: 'ephemeral' },
          output_config: { effort: 'medium' },
          ...(FALLBACK_MODELS.has(cfg.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
        });
        messages.push({ role: 'assistant', content: res.content });
        const calls = res.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, input: b.input }] : []));
        return {
          text: res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('').trim(),
          calls,
          stop: res.stop_reason === 'refusal' ? 'refusal' : res.stop_reason === 'max_tokens' ? 'cut' : calls.length ? 'tools' : 'end',
          model: res.model,
          usage: {
            input: res.usage.input_tokens,
            output: res.usage.output_tokens,
            cacheRead: res.usage.cache_read_input_tokens ?? 0,
            cacheWrite: res.usage.cache_creation_input_tokens ?? 0,
          },
        };
      } catch (err) {
        throw claudeError(err);
      }
    },
    addResults(results, note) {
      messages.push({
        role: 'user',
        content: [
          ...results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.text, is_error: r.isError })),
          ...(note ? [{ type: 'text' as const, text: note }] : []),
        ],
      });
    },
    addUser(text) {
      messages.push({ role: 'user', content: text });
    },
  };
}

type OpenAiReply = {
  model?: string;
  choices?: Array<{ finish_reason?: string; message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return undefined;
  }
}

function openAiCompatibleChat(cfg: ProviderConfig, system: string, tools: ToolSpec[], user: string): Chat {
  const messages: unknown[] = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  return {
    async next() {
      const res = (await openAiChat(cfg, {
        max_tokens: MAX_TOKENS,
        messages,
        tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.schema } })),
      })) as OpenAiReply;
      const choice = res.choices?.[0];
      const raw = choice?.message?.tool_calls ?? [];
      messages.push({ role: 'assistant', content: choice?.message?.content ?? '', ...(raw.length ? { tool_calls: raw } : {}) });
      return {
        text: String(choice?.message?.content ?? '').trim(),
        calls: raw.map((c) => ({ id: c.id, name: c.function.name, input: parseArgs(c.function.arguments) })),
        stop: choice?.finish_reason === 'length' ? 'cut' : choice?.finish_reason === 'content_filter' ? 'refusal' : raw.length ? 'tools' : 'end',
        model: res.model ?? cfg.model,
        usage: { input: res.usage?.prompt_tokens ?? 0, output: res.usage?.completion_tokens ?? 0, cacheRead: 0, cacheWrite: 0 },
      };
    },
    addResults(results, note) {
      for (const r of results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `Error: ${r.text}` : r.text });
      if (note) messages.push({ role: 'user', content: note });
    },
    addUser(text) {
      messages.push({ role: 'user', content: text });
    },
  };
}

// ── Cost ─────────────────────────────────────────────────────────────────

/** US dollars per million tokens. Checked November 2026; prices in the workspace's settings win. */
const PRICES: Record<string, { input: number; output: number; cacheRead?: number }> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  // The price of long prompts (over 100,000 tokens), so the limit is never passed unnoticed.
  'claude-haiku-5-5': { input: 0.5, output: 2.5 },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

export type Price = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** The price of a model, or null when it is neither known nor set. */
export function priceOf(model: string, set?: { inputPrice?: number | null; outputPrice?: number | null } | null): Price | null {
  const known = PRICES[model];
  const input = set?.inputPrice ?? known?.input;
  const output = set?.outputPrice ?? known?.output;
  if (input == null || output == null) return null;
  return { input, output, cacheRead: set?.inputPrice == null && known?.cacheRead != null ? known.cacheRead : input * 0.1, cacheWrite: input * 1.25 };
}

export const costOf = (u: Usage, p: Price) => (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1_000_000;
