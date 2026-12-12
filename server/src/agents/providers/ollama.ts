import { config } from '../../config';
import { buildPrompt } from '../prompt';
import { decisionJsonSchema } from '../schema';
import { AgentError, type LLMProvider } from '../types';
import { parseDecision } from './parse';

export interface OllamaOptions {
  /** Defaults to config.ollamaBaseUrl at call time. */
  baseUrl?: string;
  /** Defaults to config.ollamaModel at call time. */
  model?: string;
  /** Context window in tokens. Defaults to config.ollamaNumCtx at call time. */
  numCtx?: number;
  fetch?: typeof fetch;
}

interface ChatResponse {
  message?: { content?: string | null };
  prompt_eval_count?: number;
  eval_count?: number;
}

/**
 * Ollama's native chat endpoint with a JSON-schema `format`. The OpenAI-compatible endpoint is
 * not used because it cannot set `num_ctx`: Ollama then silently cuts the prompt to its default
 * window (about 2k tokens), dropping the rules and the portfolio from the front.
 */
export function createOllamaProvider(opts: OllamaOptions = {}): LLMProvider {
  return {
    async decide(input, signal) {
      const baseUrl = (opts.baseUrl ?? config.ollamaBaseUrl)?.replace(/\/+$/, '');
      if (!baseUrl) throw new AgentError('error', 'OLLAMA_BASE_URL 미설정');
      const { system, user } = buildPrompt(input);
      const doFetch = opts.fetch ?? fetch;
      const numCtx = opts.numCtx ?? config.ollamaNumCtx;

      const res = await doFetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: opts.model ?? config.ollamaModel,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          format: decisionJsonSchema,
          options: { temperature: 0, num_ctx: numCtx },
          stream: false,
        }),
        signal,
      }).catch((err: unknown) => {
        if (signal.aborted) throw err;
        throw new AgentError('error', `connection_failed: Ollama 연결 실패 (${(err as Error).message ?? err})`);
      });

      const body = await res.text();
      if (!res.ok) {
        throw new AgentError('error', `ollama_http_${res.status}: ${body.slice(0, 300)}`);
      }
      let completion: ChatResponse;
      try {
        completion = JSON.parse(body) as ChatResponse;
      } catch {
        throw new AgentError('error', 'Ollama 응답을 해석할 수 없습니다.', body);
      }
      // A prompt that fills the window was cut: the model did not see the rules or the portfolio.
      const promptTokens = completion.prompt_eval_count;
      if (promptTokens !== undefined && promptTokens >= numCtx) {
        throw new AgentError(
          'error',
          `context_overflow: 프롬프트가 컨텍스트(${numCtx} 토큰)를 넘어 잘렸습니다. OLLAMA_NUM_CTX 를 늘리세요.`,
          body,
        );
      }
      const content = completion.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        throw new AgentError('invalid', '응답에 내용이 없습니다.', body);
      }
      return {
        decision: parseDecision(content),
        raw: content,
        input_tokens: promptTokens,
        output_tokens: completion.eval_count,
      };
    },
  };
}
