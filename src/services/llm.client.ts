import axios from 'axios';
import { Logger } from './logger.service';
import { LlmRepository, LlmEndpointRow } from '../repositories/llmRepository';

/**
 * Thin OpenAI-compatible client for the self-hosted llama.cpp endpoint.
 *
 * Server facts we honour:
 *  - POST {base_url}/chat/completions, GET {base_url}/models, GET /health (no auth)
 *  - Bearer auth from the endpoint's api_key_env (secret lives ONLY in env)
 *  - structured output: response_format {type: json_schema}
 *  - output is slow (~48 tok/s) → keep max_tokens small and replies short
 *  - requests are queued per endpoint (never more than one in flight — the
 *    server has a few slots and other agents share the box)
 *  - llama.cpp timings (prompt/predicted per second) flow back for telemetry
 */

export interface LlmCompletionOptions {
    systemPrompt: string;
    userContent: string;
    jsonSchema?: Record<string, any> | null;
    maxTokens?: number | null;
    /** Base64 data-URL images — only sent when the endpoint supports_images. */
    images?: Array<{ mime: string, base64: string }> | null;
    /**
     * Enable the model's thinking/reasoning. Defaults to false: the analysis
     * pipeline wants direct answers, and thinking consumes the output budget
     * (a Qwen4 thinking pass can eat max_tokens and return empty). Only
     * llama.cpp supports per-request toggles (chat_template_kwargs); vLLM
     * controls thinking at server launch and ignores this.
     */
    thinking?: boolean;
}

export interface LlmCompletionResult {
    content: string;
    /** Parsed structured output (null when not valid JSON). */
    data: Record<string, any> | null;
    promptTokens: number;
    completionTokens: number;
    promptPerSecond: number | null;
    predictedPerSecond: number | null;
    durationMs: number;
    /** HTTP status of the completion response. */
    status: number;
    /** Reasoning/thinking text when the model produces it (DeepSeek/Qwen). */
    reasoning: string | null;
    /** finish_reason from the provider (e.g. 'length', 'stop'). */
    finishReason: string | null;
}

function parseMaybeJson(content: string): Record<string, any> | null {
    let text = String(content || '').trim();
    if (text.startsWith('```')) {
        text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    try {
        const obj = JSON.parse(text);
        return obj && typeof obj === 'object' ? obj as Record<string, any> : null;
    } catch {
        return null;
    }
}

export class LlmClient {
    private queues = new Map<string, Promise<unknown>>();

    constructor(private repo: LlmRepository) {}

    /** The gate: an enabled "primary" endpoint with a base URL + model is required. */
    isConfigured(): boolean {
        const row = this.repo.getEnabledEndpoint('primary');
        return Boolean(row && String(row.base_url || '').trim() && String(row.model || '').trim());
    }

    /** A named endpoint that is enabled, or null (verifier etc.). */
    endpoint(name: string): LlmEndpointRow | null {
        return this.repo.getEnabledEndpoint(name);
    }

    /** Resolve the runtime secret for an endpoint; null when unset (accepts any key). */
    resolveApiKey(row: LlmEndpointRow): string | null {
        const envName = String(row.api_key_env || '').trim();
        return envName ? (process.env[envName] || null) : null;
    }

    /**
     * The key that will actually be sent. An endpoint with a configured
     * api_key_env uses that env var; a blank api_key_env falls back to
     * LLM_API_KEY when it is present in the environment (covers rows saved
     * before the key defaulting existed). Never throws here — the missing-key
     * error is raised by call() only when the row explicitly named an env var
     * that isn't set.
     */
    effectiveApiKey(row: LlmEndpointRow): string | null {
        const explicit = this.resolveApiKey(row);
        if (explicit !== null) return explicit;
        if (!String(row.api_key_env || '').trim() && process.env.LLM_API_KEY) return process.env.LLM_API_KEY || null;
        return null;
    }

    /** llama.cpp /health probe (no auth). Strips a trailing /v1 from base_url. */
    async healthCheck(row: LlmEndpointRow): Promise<{ ok: boolean, detail: string, ms: number }> {
        const base = String(row.base_url || '').replace(/\/+$/, '').replace(/\/v1$/, '');
        const started = Date.now();
        try {
            const res = await axios.get(`${base}/health`, { timeout: 8000 });
            return { ok: true, detail: String(res.data?.status || 'ok'), ms: Date.now() - started };
        } catch (error: any) {
            return { ok: false, detail: error?.message || String(error), ms: Date.now() - started };
        }
    }

    /**
     * Full-chain self-test: one tiny real completion (auth + model + JSON-schema
     * structured output) against the endpoint. Probes what GET /health cannot:
     * the API key, the model name, OpenAI-compatibility and response_format.
     * Also returns the exact prompt sent + the raw output so the admin can
     * inspect failures (saved to the health-check log).
     */
    async promptProbe(row: LlmEndpointRow): Promise<{ ok: boolean, detail: string, ms: number, prompt: string, output: string }> {
        const systemPrompt = 'You are a self-test. Respond with JSON matching the schema.';
        const userContent = 'Say hello in the note field.';
        const prompt = `${systemPrompt}\n\n${userContent}`;
        const started = Date.now();
        try {
            const res = await this.complete(row, {
                systemPrompt,
                userContent,
                jsonSchema: {
                    name: 'self_test',
                    schema: {
                        type: 'object',
                        properties: { note: { type: 'string' } },
                        required: ['note'],
                    },
                },
                maxTokens: 256,
            });
            const output = String(res.content || '').trim().slice(0, 800);
            // Rate reporting: real llama.cpp timings when present; otherwise a
            // measured gen tok/s from tokens÷duration; never fake 0s (vLLM has
            // no timings field — Number(null) used to render as 0).
            const inRate = res.promptPerSecond != null && Number.isFinite(Number(res.promptPerSecond))
                ? `${Number(res.promptPerSecond).toFixed(0)} tok/s in`
                : null;
            const predicted = res.predictedPerSecond != null && Number.isFinite(Number(res.predictedPerSecond))
                ? Number(res.predictedPerSecond)
                : null;
            const measured = res.durationMs > 0 && res.completionTokens > 0
                ? res.completionTokens / (res.durationMs / 1000)
                : null;
            const outRate = predicted != null
                ? `${predicted.toFixed(0)} tok/s out`
                : (measured != null ? `~${measured.toFixed(0)} tok/s out` : null);
            const ratePart = [inRate, outRate].filter(Boolean).join(' · ');
            return {
                ok: res.data !== null && Boolean(output.trim()),
                detail: res.data !== null && Boolean(output.trim())
                    ? `completion ok — ${res.completionTokens} tok out${ratePart ? ` · ${ratePart}` : ''}`
                    : this.emptyReplyDetail(res),
                ms: res.durationMs,
                prompt,
                output: output || String(res.reasoning || '').slice(0, 400) || '',
            };
        } catch (err: any) {
            return { ok: false, detail: String(err?.message || err).slice(0, 300), ms: Date.now() - started, prompt, output: '' };
        }
    }

    /** Explain an HTTP-200-but-empty reply (the reasoning-model case). */
    private emptyReplyDetail(res: LlmCompletionResult): string {
        const reasonChars = String(res.reasoning || '').length;
        if (reasonChars > 0) {
            return `reply came back empty (HTTP ${res.status}) — the model spent its budget on thinking (${reasonChars} chars of reasoning${res.finishReason ? `, finish_reason=${res.finishReason}` : ''}). This is a reasoning model on a server that controls thinking at launch: serve the verifier with thinking OFF, or raise max_tokens.`;
        }
        if (res.finishReason === 'length') {
            return `reply empty (HTTP ${res.status}) — hit finish_reason=length (max_tokens too low) — raise max_tokens or check the model.`;
        }
        return `server replied (HTTP ${res.status}) but the completion content was empty — check the model name / that chat completions are enabled on this engine`;
    }

    /**
     * Ask the provider what it's serving: GET {base}/models (OpenAI-style).
     * llama.cpp returns the single loaded model; vLLM lists every served one.
     */
    async listModels(row: LlmEndpointRow): Promise<{ ok: boolean, detail: string, ms: number, models: string[] }> {
        const base = String(row.base_url || '').replace(/\/+$/, '');
        const headers: Record<string, string> = {};
        const apiKey = this.effectiveApiKey(row);
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        const started = Date.now();
        try {
            const res = await axios.get(`${base}/models`, { headers, timeout: 10000 });
            const data = (res.data && Array.isArray(res.data.data) ? res.data.data : []) || [];
            const models = data.map((d: any) => String(d?.id || '')).filter(Boolean).slice(0, 20);
            const detail = models.length ? models.join(', ') : 'server returned no models';
            return { ok: models.length > 0, detail, ms: Date.now() - started, models };
        } catch (error: any) {
            return { ok: false, detail: String(error?.response?.data?.message || error?.message || error).slice(0, 300), ms: Date.now() - started, models: [] };
        }
    }

    /**
     * Streaming variant of `complete`: request `stream: true` and push each
     * delta of the reply to `onProgress` as it arrives, then return the
     * assembled result (usage + finish_reason land in the final SSE chunk).
     * Same per-endpoint serial queue. Used by the manual re-caption job so the
     * admin panel can show a live token/character counter.
     */
    async completeStream(
        row: LlmEndpointRow,
        opts: LlmCompletionOptions,
        onProgress?: (info: { deltaChars: number, cumulativeChars: number }) => void,
    ): Promise<LlmCompletionResult> {
        return this.enqueue<LlmCompletionResult>(String(row.name || 'primary'), () => this.callStream(row, opts, onProgress));
    }

    private async callStream(
        row: LlmEndpointRow,
        opts: LlmCompletionOptions,
        onProgress?: (info: { deltaChars: number, cumulativeChars: number }) => void,
    ): Promise<LlmCompletionResult> {
        const base = String(row.base_url || '').replace(/\/+$/, '');
        const apiKey = this.effectiveApiKey(row);
        if (String(row.api_key_env || '').trim() && !apiKey) {
            throw new Error(`LLM endpoint "${row.name}": env var ${row.api_key_env} is not set — set it in .env (or clear api_key_env to accept any key).`);
        }
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

        const body: Record<string, any> = {
            model: String(row.model || ''),
            temperature: Number(row.temperature) || 0.2,
            max_tokens: Number(opts.maxTokens) || Number(row.max_output_tokens) || 1024,
            stream: true,
            messages: [{ role: 'system', content: String(opts.systemPrompt || '') }],
        };
        if (opts.jsonSchema) body.response_format = { type: 'json_schema', json_schema: opts.jsonSchema };
        const engine = String(row.engine || 'llama.cpp').toLowerCase();
        if (engine === 'llama.cpp') body.chat_template_kwargs = { enable_thinking: opts.thinking === true };
        if (Number(row.supports_images) === 1 && Array.isArray(opts.images) && opts.images.length) {
            const parts: any[] = [{ type: 'text', text: String(opts.userContent || '') }];
            for (const img of opts.images) {
                parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } });
            }
            body.messages.push({ role: 'user', content: parts });
        } else {
            if (Array.isArray(opts.images) && opts.images.length && Number(row.supports_images) !== 1) {
                // A caller asked for images but this model can't see them — never
                // silently degrade (a verifier/thin model would misread a
                // text-only prompt with image references).
                Logger.warn(`LlmClient(${row.name})`, `Dropped ${opts.images.length} image(s): endpoint ${row.name} does not support images (supports_images=0).`);
            }
            body.messages.push({ role: 'user', content: String(opts.userContent || '') });
        }

        const started = Date.now();
        const res = await axios.post(`${base}/chat/completions`, body, {
            headers,
            responseType: 'stream' as any,
            // Streaming holds the connection open for the whole generation —
            // allow the full endpoint timeout, with a generous floor.
            timeout: Math.max(30000, (Number(row.timeout_seconds) || 300) * 1000),
        });

        let content = '';
        let usage: Record<string, any> = {};
        let finishReason: string | null = null;
        let cumulativeChars = 0;
        const stream = res.data as NodeJS.ReadableStream;
        await new Promise<void>((resolve, reject) => {
            let buffer = '';
            let settled = false;
            const finish = () => { if (!settled) { settled = true; resolve(); } };
            (stream as any).on('data', (buf: Buffer) => {
                buffer += buf.toString('utf8');
                let idx: number;
                while ((idx = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line.startsWith('data:')) continue;
                    const payload = line.slice(5).trim();
                    if (!payload || payload === '[DONE]') { finish(); continue; }
                    try {
                        const obj = JSON.parse(payload);
                        const delta = obj?.choices?.[0]?.delta?.content;
                        if (typeof delta === 'string' && delta) {
                            content += delta;
                            cumulativeChars += delta.length;
                            if (onProgress) onProgress({ deltaChars: delta.length, cumulativeChars });
                        }
                        if (obj?.choices?.[0]?.finish_reason) finishReason = String(obj.choices[0].finish_reason);
                        if (obj?.usage) usage = obj.usage;
                    } catch { /* skip fragmented lines */ }
                }
            });
            (stream as any).on('end', finish);
            (stream as any).on('close', finish);
            (stream as any).on('error', (err: any) => { if (!settled) { settled = true; reject(err); } });
        });

        // Usage usually arrives in the final chunk; many streamed responses omit
        // it — then estimate BOTH token counts from character lengths so the
        // telemetry always has prompt/gen numbers (marked estimated in the UI).
        const promptChars = String(opts.systemPrompt || '').length + String(opts.userContent || '').length;
        const promptTokens = Number(usage?.prompt_tokens) || Math.max(1, Math.round(promptChars / 3.5));
        const completionTokens = Number(usage?.completion_tokens) || Math.max(1, Math.round(cumulativeChars / 3.5));
        const durationMs = Date.now() - started;
        const genPerSecond = durationMs > 0 ? (completionTokens / (durationMs / 1000)) : null;
        Logger.debug('LlmClient', `streamed ${row.name} | Context: { prompt: ${promptTokens}, gen: ${completionTokens}, chars: ${cumulativeChars}, finish: ${finishReason || '?'}, ms: ${durationMs} }`);
        return {
            content,
            data: parseMaybeJson(content),
            promptTokens,
            completionTokens,
            // Prompt tok/s is not measurable on a stream (no prompt timings);
            // generation rate is derived from the measured duration.
            promptPerSecond: null,
            predictedPerSecond: Number.isFinite(genPerSecond) ? genPerSecond : null,
            durationMs,
            status: 200,
            reasoning: null,
            finishReason,
        };
    }

    /** Serial-queue per endpoint so we never exceed one concurrent request. */
    private enqueue<T = unknown>(endpointName: string, fn: () => Promise<T>): Promise<T> {
        const prev = this.queues.get(endpointName) || Promise.resolve();
        const run = prev.then(fn, fn);
        this.queues.set(endpointName, run.catch(() => { /* keep the chain usable */ }));
        return run;
    }

    /** Run a completion against an enabled endpoint (queued per endpoint). */
    complete(row: LlmEndpointRow, opts: LlmCompletionOptions): Promise<LlmCompletionResult> {
        return this.enqueue<LlmCompletionResult>(String(row.name || 'primary'), () => this.call(row, opts));
    }

    private async call(row: LlmEndpointRow, opts: LlmCompletionOptions): Promise<LlmCompletionResult> {
        const base = String(row.base_url || '').replace(/\/+$/, '');
        const apiKey = this.effectiveApiKey(row);
        if (String(row.api_key_env || '').trim() && !apiKey) {
            throw new Error(`LLM endpoint "${row.name}": env var ${row.api_key_env} is not set — set it in .env (or clear api_key_env to accept any key).`);
        }
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
        const authSent = Boolean(apiKey);

        const body: Record<string, any> = {
            model: String(row.model || ''),
            temperature: Number(row.temperature) || 0.2,
            max_tokens: Number(opts.maxTokens) || Number(row.max_output_tokens) || 1024,
            messages: [{ role: 'system', content: String(opts.systemPrompt || '') }],
        };

        if (opts.jsonSchema) {
            body.response_format = { type: 'json_schema', json_schema: opts.jsonSchema };
        }
        // Engine-aware request shaping: llama.cpp supports per-request thinking
        // (chat_template_kwargs.enable_thinking — Qtwen4-35B template honours
        // it); vLLM and plain OpenAI servers control reasoning server-side and
        // must not receive the llama.cpp-only kwarg.
        const engine = String(row.engine || 'llama.cpp').toLowerCase();
        if (engine === 'llama.cpp') {
            body.chat_template_kwargs = { enable_thinking: opts.thinking === true };
        }
        if (Number(row.supports_images) === 1 && Array.isArray(opts.images) && opts.images.length) {
            const parts: any[] = [{ type: 'text', text: String(opts.userContent || '') }];
            for (const img of opts.images) {
                parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.base64}` } });
            }
            body.messages.push({ role: 'user', content: parts });
        } else {
            if (Array.isArray(opts.images) && opts.images.length && Number(row.supports_images) !== 1) {
                // A caller asked for images but this model can't see them — never
                // silently degrade (a verifier/thin model would misread a
                // text-only prompt with image references).
                Logger.warn(`LlmClient(${row.name})`, `Dropped ${opts.images.length} image(s): endpoint ${row.name} does not support images (supports_images=0).`);
            }
            body.messages.push({ role: 'user', content: String(opts.userContent || '') });
        }

        const timeoutMs = Math.max(5000, (Number(row.timeout_seconds) || 300) * 1000);
        const url = `${base}/chat/completions`;

        const exec = async (withSchema: boolean): Promise<{ data: any, status: number }> => {
            const b = { ...body };
            if (!withSchema) delete b.response_format;
            const res = await axios.post(url, b, { headers, timeout: timeoutMs });
            return { data: res.data, status: res.status };
        };

        const durationMsStart = Date.now();
        let res: { data: any, status: number };
        try {
            res = await exec(true);
        } catch (error: any) {
            const status = Number(error?.response?.status);
            if (status === 401) {
                // Distinguish "key sent but rejected" from "no key sent at all"
                // so the admin knows exactly what to check.
                const hint = authSent
                    ? `the API key (${row.api_key_env || 'LLM_API_KEY'}) was rejected — check ${row.api_key_env || 'LLM_API_KEY'} in .env matches what the server/gateway expects`
                    : `no Authorization header was sent (api_key_env is blank AND LLM_API_KEY is not in this process's env) — set api_key_env (e.g. LLM_API_KEY) or add LLM_API_KEY to .env and restart`;
                throw new Error(`401 from ${url} — ${hint}`);
            }
            const detail = String(error?.response?.data?.message || error?.message || error);
            throw new Error(`LLM ${url} failed (${status || 'network'}): ${detail.slice(0, 300)}`);
        }
        let durationMs = Date.now() - durationMsStart;

        const contentOf = (d: any): string => {
            const choice = d?.choices && d.choices[0] ? d.choices[0] : null;
            return String(choice?.message?.content || '');
        };
        let content = contentOf(res.data);

        // Some servers (or misconfigured models) reply HTTP 200 with an EMPTY
        // completion when response_format is unsupported. Retry once without
        // structured output so the model can still answer as plain text.
        if (opts.jsonSchema && !content.trim()) {
            const fallback = await exec(false);
            durationMs = Date.now() - durationMsStart;
            content = contentOf(fallback.data) || '';
            res = { data: fallback.data, status: fallback.status };
        }

        const usage = res.data?.usage || {};
        const timings = res.data?.timings || {};
        const parsed = parseMaybeJson(content);
        const choice0 = res.data?.choices && res.data.choices[0] ? res.data.choices[0] : null;
        const reasoning = choice0?.message?.reasoning_content != null ? String(choice0.message.reasoning_content) : null;
        const finishReason = choice0?.finish_reason != null ? String(choice0.finish_reason) : null;

        Logger.debug('LlmClient', `completed ${row.name} | Context: { tokens_in: ${usage.prompt_tokens ?? '?'}, tokens_out: ${usage.completion_tokens ?? '?'}, ms: ${durationMs} }`);

        return {
            content,
            data: parsed,
            promptTokens: Number(usage.prompt_tokens) || 0,
            completionTokens: Number(usage.completion_tokens) || 0,
            promptPerSecond: Number.isFinite(Number(timings.prompt_per_second)) ? Number(timings.prompt_per_second) : null,
            predictedPerSecond: Number.isFinite(Number(timings.predicted_per_second)) ? Number(timings.predicted_per_second) : null,
            durationMs,
            status: res.status,
            reasoning,
            finishReason,
        };
    }
}
