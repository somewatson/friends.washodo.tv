import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { LlmRepository } from '../src/repositories/llmRepository';
import { LlmClient } from '../src/services/llm.client';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

const created: string[] = [];
let seq = 0;

afterAll(() => {
    process.env.DATABASE_PATH = './data/streamers.db';
    for (const f of created) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

async function freshClient(): Promise<{ llm: LlmRepository, client: LlmClient }> {
    const p = path.join(os.tmpdir(), `llm-client-test-${Date.now()}-${seq++}.db`);
    created.push(p);
    process.env.DATABASE_PATH = p;
    const llm = new LlmRepository();
    await llm.init();
    return { llm, client: new LlmClient(llm) };
}

describe('LlmClient gate + health', () => {
    it('isConfigured is false until an enabled primary with url+model exists', async () => {
        const { llm, client } = await freshClient();
        expect(client.isConfigured()).toBe(false);
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host/v1' }); // no model yet
        expect(client.isConfigured()).toBe(false);
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host/v1', model: 'qwen' });
        expect(client.isConfigured()).toBe(true);
        llm.setEndpointEnabled('primary', false);
        expect(client.isConfigured()).toBe(false);
    });

    it('healthCheck hits /health and reports ok/fail', async () => {
        const { llm, client } = await freshClient();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host:8090/v1', model: 'qwen' });
        mockedAxios.get.mockResolvedValueOnce({ data: { status: 'ok' } });
        const ok = await client.healthCheck(llm.getEndpoint('primary')!);
        expect(ok.ok).toBe(true);
        expect(ok.detail).toBe('ok');

        mockedAxios.get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        const bad = await client.healthCheck(llm.getEndpoint('primary')!);
        expect(bad.ok).toBe(false);
    });
});

describe('LlmClient completion', () => {
    it('sends chat_template_kwargs on llama.cpp (thinking off) but never on vLLM', async () => {
        const { llm, client } = await freshClient();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://a:8090/v1', model: 'qwen', engine: 'llama.cpp' });
        llm.saveEndpoint({ name: 'verifier', base_url: 'http://b:8000/v1', model: 'deepseek', engine: 'vllm' });
        const okBody = () => ({ choices: [{ message: { content: '{"note":"hi"}' } }], usage: {}, timings: {} });

        mockedAxios.post.mockReset();
        mockedAxios.post
            .mockResolvedValueOnce({ data: okBody(), status: 200 })
            .mockResolvedValueOnce({ data: okBody(), status: 200 });
        await client.complete(llm.getEndpoint('primary')!, { systemPrompt: 's', userContent: 'u', jsonSchema: { name: 'x' } });
        await client.complete(llm.getEndpoint('verifier')!, { systemPrompt: 's', userContent: 'u', jsonSchema: { name: 'x' } });

        const llamaBody = (mockedAxios.post.mock.calls[0] as any[])[1];
        const vllmBody = (mockedAxios.post.mock.calls[1] as any[])[1];
        expect(llamaBody.chat_template_kwargs).toEqual({ enable_thinking: false });
        expect(vllmBody.chat_template_kwargs).toBeUndefined();
    });

    it('posts a JSON-schema completion and parses structured output + timings', async () => {
        const { llm, client } = await freshClient();
        const oldKey = process.env.LLM_API_KEY;
        process.env.LLM_API_KEY = 'secret123';
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host:8090/v1', model: 'qwen', api_key_env: 'LLM_API_KEY' });

        mockedAxios.post.mockClear();
        mockedAxios.post.mockResolvedValueOnce({
            data: {
                choices: [{ message: { content: '{"summary":"hi","highlights":[],"flags":[]}' } }],
                usage: { prompt_tokens: 120, completion_tokens: 9 },
                timings: { prompt_per_second: 1500, predicted_per_second: 48 },
            },
        });

        const res = await client.complete(llm.getEndpoint('primary')!, {
            systemPrompt: 'sys',
            userContent: '[1] bob: hi',
            jsonSchema: { name: 'x', schema: { type: 'object' } },
            maxTokens: 96,
        });

        expect(res.data).toEqual({ summary: 'hi', highlights: [], flags: [] });
        expect(res.promptTokens).toBe(120);
        expect(res.predictedPerSecond).toBe(48);

        const [url, body] = mockedAxios.post.mock.calls[0] as [string, any, any];
        expect(url).toBe('http://host:8090/v1/chat/completions');
        expect(body.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' } } });
        expect(body.max_tokens).toBe(96);
        expect(body.messages[0].role).toBe('system');
        const headers = (mockedAxios.post.mock.calls[0][2] as any).headers;
        expect(headers.Authorization).toBe('Bearer secret123');

        process.env.LLM_API_KEY = oldKey;
    });

    it('promptProbe runs a real completion and reports parses', async () => {
        const { llm, client } = await freshClient();
        const oldKey = process.env.LLM_API_KEY;
        process.env.LLM_API_KEY = 'secret123';
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host:8090/v1', model: 'qwen', api_key_env: 'LLM_API_KEY' });
        mockedAxios.post.mockClear();
        mockedAxios.post.mockResolvedValueOnce({
            data: {
                choices: [{ message: { content: '{"note":"hi"}' } }],
                usage: { prompt_tokens: 20, completion_tokens: 2 },
                timings: { prompt_per_second: 1200, predicted_per_second: 40 },
            },
        });
        const res = await client.promptProbe(llm.getEndpoint('primary')!);
        expect(res.ok).toBe(true);
        expect(res.detail).toContain('completion ok — 2 tok out');
        expect(res.detail).toContain('tok/s out');
        // The prompt sent + raw output are captured for the admin log.
        expect(res.prompt).toContain('You are a self-test.');
        expect(res.output).toBe('{"note":"hi"}');
        // It went through the JSON-schema completion path.
        const body = (mockedAxios.post.mock.calls[0] as any[])[1];
        expect(body.response_format.type).toBe('json_schema');
        if (oldKey === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = oldKey;
    });

    it('listModels reports what the provider is serving', async () => {
        const { llm, client } = await freshClient();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://a:8090/v1', model: 'qwen', engine: 'llama.cpp' });
        llm.saveEndpoint({ name: 'verifier', base_url: 'http://b:8000/v1', model: 'deepseek', engine: 'vllm' });

        mockedAxios.post.mockReset();
        mockedAxios.get.mockClear();
        mockedAxios.get
            .mockResolvedValueOnce({ data: { object: 'list', data: [{ id: 'qwen4-35b-a3b' }] }, status: 200 })
            .mockResolvedValueOnce({ data: { object: 'list', data: [{ id: 'deepseek-ai/DeepSeek-V4-Flash-0731' }, { id: 'alias2' }] }, status: 200 });
        const llama = await client.listModels(llm.getEndpoint('primary')!);
        const vllm = await client.listModels(llm.getEndpoint('verifier')!);
        expect(llama.ok).toBe(true);
        expect(llama.models).toEqual(['qwen4-35b-a3b']);
        expect(vllm.models).toHaveLength(2);
        expect(vllm.models[0]).toContain('DeepSeek-V4-Flash');

        mockedAxios.get.mockClear();
        mockedAxios.get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        const down = await client.listModels(llm.getEndpoint('primary')!);
        expect(down.ok).toBe(false);
        expect(down.models).toHaveLength(0);
    });

    it('promptProbe reports failure (missing key / bad model) instead of throwing', async () => {
        const { llm, client } = await freshClient();
        const oldKey = process.env.LLM_API_KEY;
        delete process.env.LLM_API_KEY;
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host/v1', model: 'qwen', api_key_env: 'LLM_API_KEY' });
        const res = await client.promptProbe(llm.getEndpoint('primary')!);
        expect(res.ok).toBe(false);
        expect(res.detail).toMatch(/LLM_API_KEY/);
        if (oldKey === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = oldKey;
    });

    it('sends LLM_API_KEY even when api_key_env is blank (old-row fallback)', async () => {
        const { llm, client } = await freshClient();
        const oldKey = process.env.LLM_API_KEY;
        process.env.LLM_API_KEY = 'fallback-secret';
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host:8090/v1', model: 'qwen' }); // api_key_env left blank (pre-defaulting row)

        mockedAxios.post.mockClear();
        mockedAxios.post.mockResolvedValueOnce({ data: { choices: [{ message: { content: '{"note":"hi"}' } }], usage: {}, timings: {} }, status: 200 });
        await client.complete(llm.getEndpoint('primary')!, { systemPrompt: 's', userContent: 'u' });
        const headers = (mockedAxios.post.mock.calls[0] as any[])[2].headers;
        expect(headers.Authorization).toBe('Bearer fallback-secret');

        if (oldKey === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = oldKey;
    });

    it('reports the reasoning-model case instead of a bare empty reply', async () => {
        const { llm, client } = await freshClient();
        llm.saveEndpoint({ name: 'verifier', base_url: 'http://b:8000/v1', model: 'deepseek', engine: 'vllm' });
        const body = {
            choices: [{ message: { content: '', reasoning_content: 'Hmm, let me think about this deeply... and keep thinking until the budget runs out.' }, finish_reason: 'length' }],
            usage: { prompt_tokens: 20, completion_tokens: 32 },
            timings: {},
        };
        mockedAxios.post.mockClear();
        // The schemac call → empty; the plain fallback retry → still empty.
        mockedAxios.post.mockResolvedValueOnce({ data: body, status: 200 }).mockResolvedValueOnce({ data: body, status: 200 });

        const res = await client.promptProbe(llm.getEndpoint('verifier')!);
        expect(res.ok).toBe(false);
        expect(res.detail).toContain('thinking');
        expect(res.detail).toContain('finish_reason=length');
        // The stored output shows why (the reasoning text), not nothing.
        expect(res.output).toContain('thinking');
    });

    it('streams SSE deltas and counts characters', async () => {
        const { llm, client } = await freshClient();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://a:8090/v1', model: 'qwen', engine: 'llama.cpp' });
        const { PassThrough } = require('stream') as typeof import('stream');
        const stream = new PassThrough();
        mockedAxios.post.mockReset();
        mockedAxios.post.mockResolvedValueOnce({ data: stream, status: 200 });

        const progress: number[] = [];
        const promise = client.completeStream(llm.getEndpoint('primary')!, { systemPrompt: 's', userContent: 'u' }, (info) => progress.push(info.cumulativeChars));
        stream.write('data: {"choices":[{"delta":{"content":"{\\"n"}}]}\n');
        stream.write('data: {"choices":[{"delta":{"content":"ote\\":\\"he"}}]}\n');
        stream.write('data: {"choices":[{"delta":{"content":"llo\\"}"},"finish_reason":"stop"}]}\n');
        stream.write('data: {"usage":{"prompt_tokens":10,"completion_tokens":3}}\n');
        stream.write('data: [DONE]\n');
        stream.end();

        const res = await promise;
        expect(res.content).toBe('{"note":"hello"}');
        expect(res.data).toEqual({ note: 'hello' });
        expect(res.finishReason).toBe('stop');
        expect(res.completionTokens).toBe(3);
        expect(progress.length).toBeGreaterThan(0);
        expect(progress[progress.length - 1]).toBe(res.content.length);
    });

    it('drops images (with a warning) for endpoints that do not support vision', async () => {
        const { llm, client } = await freshClient();
        llm.saveEndpoint({ name: 'verifier', base_url: 'http://b:8000/v1', model: 'deepseek', engine: 'vllm' }); // supports_images defaults off
        mockedAxios.post.mockReset();
        mockedAxios.post.mockResolvedValueOnce({ data: { choices: [{ message: { content: '{"note":"ok"}' } }], usage: {}, timings: {} }, status: 200 });
        await client.complete(llm.getEndpoint('verifier')!, {
            systemPrompt: 's',
            userContent: 'whats in the frame',
            images: [{ mime: 'image/png', base64: 'iVBORw0KGgo=' }],
        });
        const body = (mockedAxios.post.mock.calls[0] as any[])[1];
        // The user message is a plain string — no image_url content parts.
        expect(body.messages[1].content).toBe('whats in the frame');
        expect(Array.isArray(body.messages[1].content)).toBe(false);
    });

    it('fails clearly when the named env key is missing and never calls the server', async () => {
        const { llm, client } = await freshClient();
        const oldKey = process.env.LLM_API_KEY;
        delete process.env.LLM_API_KEY;
        mockedAxios.post.mockClear();
        llm.saveEndpoint({ name: 'primary', base_url: 'http://host/v1', model: 'qwen', api_key_env: 'LLM_API_KEY' });
        await expect(client.complete(llm.getEndpoint('primary')!, { systemPrompt: 's', userContent: 'u' }))
            .rejects.toThrow(/LLM_API_KEY is not set/);
        expect(mockedAxios.post).not.toHaveBeenCalled();
        if (oldKey === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = oldKey;
    });
});
