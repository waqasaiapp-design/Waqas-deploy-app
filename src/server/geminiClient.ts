import { GenerateContentParameters, GenerateContentResponse, GoogleGenAI } from '@google/genai';

export const AI_ASSISTANT_MODEL = process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash';

export class GeminiApiError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode = 502, code = 'GEMINI_ERROR') {
    super(message);
    this.name = 'GeminiApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function resolveServerGeminiKey(): string {
  return (
    process.env.GEMINI_API_KEY?.trim() ||
    process.env.GOOGLE_API_KEY?.trim() ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
    ''
  );
}

export function isGeminiConfigured(): boolean {
  return Boolean(resolveServerGeminiKey());
}

export function getGeminiClient(): GoogleGenAI {
  const apiKey = resolveServerGeminiKey();
  if (!apiKey) {
    throw new GeminiApiError(
      'AI Assistant is not configured on this server yet: add GEMINI_API_KEY in Railway Service -> Variables (and redeploy), or use AI Studio Settings > Secrets. (Railway par AI chalane ke liye Railway Variables mein GEMINI_API_KEY add karein.)',
      503,
      'GEMINI_KEY_MISSING'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function classifyGeminiError(err: unknown): GeminiApiError {
  if (err instanceof GeminiApiError) return err;
  const rawMessage = err instanceof Error ? err.message : String(err || 'Unknown Gemini API error');
  const status =
    typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : typeof (err as { statusCode?: number })?.statusCode === 'number'
      ? (err as { statusCode: number }).statusCode
      : 0;

  if (status === 400 || rawMessage.includes('API_KEY_INVALID') || rawMessage.includes('INVALID_ARGUMENT')) {
    return new GeminiApiError(
      `Gemini request rejected (${rawMessage}). Check GEMINI_API_KEY in Settings > Secrets.`,
      400,
      'API_KEY_INVALID'
    );
  }
  if (status === 403 || rawMessage.includes('PERMISSION_DENIED')) {
    return new GeminiApiError(
      'Gemini API permission denied (403). Verify GEMINI_API_KEY in Settings > Secrets.',
      403,
      'PERMISSION_DENIED'
    );
  }
  if (status === 404 || rawMessage.includes('NOT_FOUND')) {
    return new GeminiApiError(
      `Gemini model "${AI_ASSISTANT_MODEL}" returned not found (404): ${rawMessage}`,
      502,
      'MODEL_NOT_FOUND'
    );
  }
  if (status === 429 || rawMessage.includes('RESOURCE_EXHAUSTED') || rawMessage.includes('429')) {
    return new GeminiApiError(
      'Gemini API rate limit or quota exceeded (429). Please retry shortly or upgrade your key quota in Settings > Secrets.',
      429,
      'RESOURCE_EXHAUSTED'
    );
  }
  if (
    rawMessage.includes('fetch failed') ||
    rawMessage.includes('ECONNREFUSED') ||
    rawMessage.includes('ENOTFOUND') ||
    rawMessage.includes('ETIMEDOUT') ||
    rawMessage.includes('ECONNRESET')
  ) {
    return new GeminiApiError(
      `AI service network unreachable (${rawMessage}). Check outbound network access or retry shortly.`,
      503,
      'AI_NETWORK_UNREACHABLE'
    );
  }
  return new GeminiApiError(`Gemini AI request failed: ${rawMessage}`, status >= 400 && status < 600 ? status : 502);
}

function isTransientError(err: unknown): boolean {
  const status =
    typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : 0;
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('fetch failed')
  );
}

export async function generateContentWithRetry(
  params: Omit<GenerateContentParameters, 'model'> & { model?: string }
): Promise<GenerateContentResponse> {
  const ai = getGeminiClient();
  const model = params.model || AI_ASSISTANT_MODEL;
  const delays = [800, 1800];

  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await ai.models.generateContent({
        ...params,
        model,
      });
    } catch (err) {
      lastErr = err;
      if (attempt < delays.length && isTransientError(err)) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        continue;
      }
      throw classifyGeminiError(err);
    }
  }
  throw classifyGeminiError(lastErr);
}
