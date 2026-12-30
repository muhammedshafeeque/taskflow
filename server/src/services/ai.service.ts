import Anthropic from '@anthropic-ai/sdk';
import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';

/**
 * The AI providers themselves. Claude goes through the official SDK; OpenAI, Groq and Mistral share the
 * OpenAI-compatible chat completions API. Features never call this: they go through `modules/ai/layer`, which checks
 * the workspace's settings and limits, holds back private details and keeps the log (AUT-111).
 */
export const AI_PROVIDERS = ['claude', 'openai', 'groq', 'mistral'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export type ProviderConfig = { provider: AiProvider; apiKey: string; model: string };

export const OPENAI_COMPATIBLE: Record<Exclude<AiProvider, 'claude'>, { baseUrl: string; defaultModel: string }> = {
  openai: { baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b-versatile' },
  mistral: { baseUrl: 'https://api.mistral.ai/v1', defaultModel: 'mistral-small-latest' },
};

const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
/** Models that accept the server-side refusal fallback (`fallbacks: "default"`). */
export const FALLBACK_MODELS = new Set(['claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

export const defaultModel = (p: AiProvider) => (p === 'claude' ? DEFAULT_CLAUDE_MODEL : OPENAI_COMPATIBLE[p].defaultModel);

/** The providers the server has a key for. */
export function configured(): ProviderConfig[] {
  const out: ProviderConfig[] = [];
  if (env.isClaudeEnabled && env.claudeApiKey) {
    out.push({ provider: 'claude', apiKey: env.claudeApiKey, model: env.claudeModel || DEFAULT_CLAUDE_MODEL });
  }
  if (env.isOpenaiEnabled && env.openaiApiKey) {
    out.push({ provider: 'openai', apiKey: env.openaiApiKey, model: env.openaiModel || OPENAI_COMPATIBLE.openai.defaultModel });
  }
  if (env.isGroqEnabled && env.groqApiKey) {
    out.push({ provider: 'groq', apiKey: env.groqApiKey, model: env.groqModel || OPENAI_COMPATIBLE.groq.defaultModel });
  }
  if (env.isMistralEnabled && env.mistralApiKey) {
    out.push({ provider: 'mistral', apiKey: env.mistralApiKey, model: env.mistralModel || OPENAI_COMPATIBLE.mistral.defaultModel });
  }
  return out;
}

/** `AI_PROVIDER` picks one when several are enabled; otherwise the first in the list above. */
export function activeProvider(): ProviderConfig | null {
  const all = configured();
  const wanted = process.env.AI_PROVIDER?.trim().toLowerCase();
  return all.find((p) => p.provider === wanted) ?? all[0] ?? null;
}

/** One client per key: workspaces can bring their own (AUT-111). */
const claudeClients = new Map<string, Anthropic>();

export function claude(cfg: ProviderConfig): Anthropic {
  const known = claudeClients.get(cfg.apiKey);
  if (known) return known;
  if (claudeClients.size >= 100) claudeClients.clear();
  const client = new Anthropic({ apiKey: cfg.apiKey, timeout: 120_000, maxRetries: 2 });
  claudeClients.set(cfg.apiKey, client);
  return client;
}

/** An SDK error as one people can act on. */
export function claudeError(err: unknown): unknown {
  if (err instanceof ApiError) return err;
  if (err instanceof Anthropic.RateLimitError) return new ApiError(429, 'AI rate limit reached — try again shortly.');
  if (err instanceof Anthropic.AuthenticationError) return new ApiError(503, 'AI provider key is invalid.');
  if (err instanceof Anthropic.APIError) return new ApiError(502, `AI request failed (${err.status ?? 'network'})`);
  return err;
}

/** POST to an OpenAI-compatible chat completions API, with its failures as readable errors. */
export async function openAiChat(cfg: ProviderConfig, body: Record<string, unknown>): Promise<unknown> {
  const { baseUrl } = OPENAI_COMPATIBLE[cfg.provider as Exclude<AiProvider, 'claude'>];
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({ model: cfg.model, ...body }),
    signal: AbortSignal.timeout(120_000),
  });
  if (res.status === 429) throw new ApiError(429, 'AI rate limit reached — try again shortly.');
  if (res.status === 401 || res.status === 403) throw new ApiError(503, 'AI provider key is invalid.');
  if (!res.ok) throw new ApiError(502, `AI request failed (${res.status})`);
  return res.json();
}

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type ModelReply = { text: string; model: string; refused: boolean; usage: Usage };
/** A file the model reads with the text: a photo (JPEG, PNG, GIF, WebP) or a PDF (AUT-117). */
export type ModelFile = { mediaType: string; data: Buffer };
export type ModelRequest = { system: string; user: string; maxTokens: number; json: boolean; files?: ModelFile[] };
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
export const readableFile = (mediaType: string) => IMAGE_TYPES.includes(mediaType) || mediaType === 'application/pdf';

async function callClaude(cfg: ProviderConfig, req: ModelRequest): Promise<ModelReply> {
  try {
    const response = await claude(cfg).beta.messages.create({
      model: cfg.model,
      max_tokens: req.maxTokens,
      system: req.system,
      messages: [
        {
          role: 'user',
          content: req.files?.length
            ? [
                ...req.files.map((f) =>
                  f.mediaType === 'application/pdf'
                    ? { type: 'document' as const, source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: f.data.toString('base64') } }
                    : { type: 'image' as const, source: { type: 'base64' as const, media_type: f.mediaType as 'image/jpeg', data: f.data.toString('base64') } }
                ),
                { type: 'text' as const, text: req.user },
              ]
            : req.user,
        },
      ],
      // Short workplace writing tasks — low effort keeps them fast and cheap.
      output_config: { effort: 'low' },
      // If a request is declined by a safety classifier, retry on Anthropic's default fallback model.
      ...(FALLBACK_MODELS.has(cfg.model)
        ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
        : {}),
    });
    return {
      text: response.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('').trim(),
      model: response.model,
      refused: response.stop_reason === 'refusal',
      usage: {
        input: response.usage.input_tokens,
        output: response.usage.output_tokens,
        cacheRead: response.usage.cache_read_input_tokens ?? 0,
        cacheWrite: response.usage.cache_creation_input_tokens ?? 0,
      },
    };
  } catch (err) {
    throw claudeError(err);
  }
}

/** Most characters of a PDF's text sent to a provider that can't read the file. */
const MAX_PDF_TEXT = 200_000;

/**
 * Providers other than Claude can't read PDF files: their text is read on the server and sent with the prompt
 * instead (AUT-304). A scanned PDF has no text, so it is refused with what to do.
 */
export async function pdfFilesAsText(files: ModelFile[] | undefined): Promise<{ files: ModelFile[]; text: string }> {
  const rest: ModelFile[] = [];
  const parts: string[] = [];
  let n = 0;
  for (const f of files ?? []) {
    if (f.mediaType !== 'application/pdf') {
      rest.push(f);
      continue;
    }
    n++;
    const { pdfText } = await import('./pdfText');
    const text = await pdfText(f.data).catch(() => '');
    if (!text) throw new ApiError(422, 'This PDF has no text to read (it may be a scan). Upload a PDF with selectable text, a Word file or a photo of the page, or use Claude.');
    parts.push(`<pdf_file n="${n}">\n${text.slice(0, MAX_PDF_TEXT)}\n</pdf_file>`);
  }
  return { files: rest, text: parts.length ? `The attached PDF files, as text read from them (file n is the nth file mentioned):\n${parts.join('\n\n')}` : '' };
}

async function callOpenAiCompatible(cfg: ProviderConfig, input: ModelRequest): Promise<ModelReply> {
  const pdf = await pdfFilesAsText(input.files);
  const req: ModelRequest = pdf.text ? { ...input, files: pdf.files, user: `${input.user}\n\n${pdf.text}` } : input;
  const user = req.files?.length
    ? [...req.files.map((f) => ({ type: 'image_url', image_url: { url: `data:${f.mediaType};base64,${f.data.toString('base64')}` } })), { type: 'text', text: req.user }]
    : req.user;
  const data = (await openAiChat(cfg, {
    max_tokens: req.maxTokens,
    temperature: 0.3,
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: user },
    ],
    ...(req.json ? { response_format: { type: 'json_object' } } : {}),
  })) as { model?: string; choices?: Array<{ finish_reason?: string; message?: { content?: string } }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  const choice = data.choices?.[0];
  return {
    text: String(choice?.message?.content ?? '').trim(),
    model: data.model ?? cfg.model,
    refused: choice?.finish_reason === 'content_filter',
    usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** One request to a provider. Only for the AI layer: what is passed in is sent as it is. */
export function callModel(cfg: ProviderConfig, req: ModelRequest): Promise<ModelReply> {
  const sent = req.json ? { ...req, system: `${req.system}\n\nRespond with a single JSON object only — no prose, no code fences.` } : req;
  return cfg.provider === 'claude' ? callClaude(cfg, sent) : callOpenAiCompatible(cfg, sent);
}

/** Pull the first JSON object out of a model reply (tolerates stray fences/prose). */
export function extractJson<T>(text: string): T {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end <= start) throw new ApiError(502, 'AI returned an unreadable answer — try again.');
  try {
    return JSON.parse(body.slice(start, end + 1)) as T;
  } catch {
    throw new ApiError(502, 'AI returned an unreadable answer — try again.');
  }
}
