// Single entry point for Gemini calls, so model fallback (and usage limits) apply everywhere.
import { GoogleGenAI, Content, GenerateContentConfig, GenerateContentResponse } from '@google/genai';
import { assertGeminiBudget, recordGeminiTokens } from './usage.js';

// Tried in order; later models are only used when the earlier ones fail. GEMINI_MODELS overrides the list.
export const MODELS = (process.env.GEMINI_MODELS || 'gemini-3.8-flash,gemini-2.5-flash')
  .split(',')
  .map(m => m.trim())
  .filter(Boolean);

let client: GoogleGenAI | null = null;

function getClient(): GoogleGenAI {
  if (!client) {
    client = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
      // Identifies AI Studio-built apps; kept from the original setup
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return client;
}

export async function generate(
  contents: Content[] | string,
  config: GenerateContentConfig,
  label: string
): Promise<GenerateContentResponse> {
  let lastError: unknown;
  for (const model of MODELS) {
    await assertGeminiBudget();
    try {
      const response = await getClient().models.generateContent({ model, contents, config });
      void recordGeminiTokens(response.usageMetadata?.totalTokenCount);
      return response;
    } catch (err: any) {
      console.warn(`${model} ${label} error:`, err?.message);
      lastError = err;
    }
  }
  throw lastError;
}

export async function generateStream(
  contents: Content[],
  config: GenerateContentConfig,
  label: string
): Promise<AsyncGenerator<GenerateContentResponse>> {
  let lastError: unknown;
  for (const model of MODELS) {
    await assertGeminiBudget();
    try {
      const stream = await getClient().models.generateContentStream({ model, contents, config });
      return countTokens(stream);
    } catch (err: any) {
      console.warn(`${model} ${label} stream error:`, err?.message);
      lastError = err;
    }
  }
  throw lastError;
}

// Passes a stream through and records its token count, which arrives with the last chunks
async function* countTokens(stream: AsyncGenerator<GenerateContentResponse>): AsyncGenerator<GenerateContentResponse> {
  let tokens: number | undefined;
  try {
    for await (const chunk of stream) {
      tokens = chunk.usageMetadata?.totalTokenCount ?? tokens;
      yield chunk;
    }
  } finally {
    void recordGeminiTokens(tokens);
  }
}
