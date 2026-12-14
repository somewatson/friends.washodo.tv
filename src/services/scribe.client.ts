import axios from 'axios';
import { Logger } from './logger.service';

/**
 * Thin HTTP proxy for the Scribe worker (self-hosted FastAPI + yt-dlp + ffmpeg
 * + whisper clip/VOD cutter & transcriber). Same shape as TwitchChatClient /
 * DiscordNotifier: no state, reads config from .env each call —
 *   SCRIBE_URL, SCRIBE_API_KEY, SCRIBE_WEBHOOK_SECRET, SCRIBE_UPLOAD_PREFIX.
 *
 * The app never runs ffmpeg/yt-dlp and never stores media — Scribe cuts and
 * pushes finished files to Copyparty (upload_prefix); Ward keeps only
 * metadata + permalinks. Webhooks (POST /hooks/scribe) are a hint; code that
 * needs a guaranteed end state polls via pollJob() (Scribe's own contract).
 */

export type ScribeJobStatus =
    | 'queued' | 'downloading' | 'processing' | 'waiting' | 'transcribing'
    | 'uploading' | 'completed' | 'failed' | 'cancelled';

export interface ScribeJobFile {
    name: string;
    kind: string;
    size?: number | null;
    url?: string;
    remote_url?: string | null;
    duration?: number | null;
    local?: boolean;
    time?: number | null;
    source_time?: number | null;
}

export interface ScribeJobResult {
    source?: {
        type?: string; id?: string; title?: string; channel?: string; duration?: number;
        timestamp?: number | null; published_at?: string | null; created_at?: string | null;
    };
    section?: { start?: number; end?: number | null; requested_end?: number; end_clamped?: boolean };
    warnings?: string[];
    files?: ScribeJobFile[];
    upload?: { target?: string; folder_url?: string; files?: string[]; uploaded_at?: string | null };
    transcript?: { urls?: Record<string, string>; language?: string; duration?: number; segments?: ScribeTranscriptSegment[] } | null;
}

export interface ScribeJob {
    id: string;
    status: ScribeJobStatus | string;
    stage?: string | null;
    progress?: number | null;
    error?: string | null;
    error_code?: string | null;
    result?: ScribeJobResult | null;
    created_at?: string;
    updated_at?: string;
    finished_at?: string | null;
    metadata?: Record<string, unknown> | null;
}

export interface ScribeTranscriptSegment {
    id?: number;
    start?: number;
    end?: number;
    source_start?: number;
    source_end?: number;
    text?: string;
    no_speech_prob?: number;
    words?: Array<{ word: string; start: number; end: number; probability: number }>;
}

export interface ScribeTranscript {
    language?: string;
    duration?: number;
    segments?: ScribeTranscriptSegment[];
    source_offset?: number;
    text?: string;
}

export interface ScribeHealthz {
    status?: string;
    version?: string;
    whisper_ready?: boolean;
    copyparty_enabled?: boolean;
    cookies_enabled?: boolean;
    ytdlp_version?: string;
    ffmpeg_version?: string;
    jobs_queued?: number;
    jobs_active?: number;
}

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled']);

export class ScribeClient {
    private static baseUrl(): string { return (process.env.SCRIBE_URL || '').replace(/\/+$/, ''); }
    private static apiKey(): string { return process.env.SCRIBE_API_KEY || ''; }

    /** Whether the app is configured to reach Scribe at all. */
    isConfigured(): boolean {
        return Boolean(ScribeClient.baseUrl() && ScribeClient.apiKey());
    }

    /** A short config descriptor for status pills ("Scribe «1.1.0»", etc.). */
    descriptor(): string {
        const url = ScribeClient.baseUrl();
        return url ? url.replace(/^https?:\/\//, '') : '(not configured)';
    }

    private headers() {
        return {
            Authorization: 'Bearer ' + ScribeClient.apiKey(),
            'Content-Type': 'application/json',
        };
    }

    /** GET /healthz — no auth needed. null when unreachable or unconfigured. */
    async healthz(): Promise<ScribeHealthz | null> {
        const base = ScribeClient.baseUrl();
        if (!base || !ScribeClient.apiKey()) return null;
        try {
            const r = await axios.get(base + '/healthz', { timeout: 8000 });
            return (r.data || {}) as ScribeHealthz;
        } catch (error: any) {
            Logger.debug('ScribeClient', `healthz failed | Context: ${error?.message || error}`);
            return null;
        }
    }

    /** POST /v1/jobs. 202/200 → ok; 409 → conflict (same key, different body); 422 → validation. */
    async submitJob(body: Record<string, unknown>): Promise<{ ok: boolean; status: number; job?: ScribeJob; conflict?: boolean; error?: string }> {
        const base = ScribeClient.baseUrl();
        if (!base || !ScribeClient.apiKey()) return { ok: false, status: 0, error: 'Scribe is not configured (SCRIBE_URL / SCRIBE_API_KEY)' };
        try {
            const r = await axios.post(base + '/v1/jobs', body, { headers: this.headers(), timeout: 15000 });
            return { ok: [200, 202].includes(r.status), status: r.status, job: (r.data as ScribeJob) || undefined };
        } catch (error: any) {
            const status = error?.response?.status || 0;
            const detail = error?.response?.data?.detail || error?.message || 'request failed';
            return {
                ok: false,
                status,
                conflict: status === 409,
                error: status === 409 ? 'idempotency conflict (same key, different request)' : String(detail).slice(0, 300),
            };
        }
    }

    /** GET /v1/jobs/{id}. */
    async getJob(jobId: string): Promise<ScribeJob | null> {
        const base = ScribeClient.baseUrl();
        if (!base || !jobId) return null;
        try {
            const r = await axios.get(base + '/v1/jobs/' + encodeURIComponent(jobId), { headers: this.headers(), timeout: 10000 });
            return (r.data as ScribeJob) || null;
        } catch (error: any) {
            Logger.debug('ScribeClient', `getJob(${jobId}) failed | Context: ${error?.response?.status || error?.message}`);
            return null;
        }
    }

    /** POST /v1/jobs/{id}/cancel. True when Scribe accepted. */
    async cancelJob(jobId: string): Promise<boolean> {
        const base = ScribeClient.baseUrl();
        if (!base || !jobId) return false;
        try {
            await axios.post(base + '/v1/jobs/' + encodeURIComponent(jobId) + '/cancel', {}, { headers: this.headers(), timeout: 10000 });
            return true;
        } catch { return false; }
    }

    /** DELETE /v1/jobs/{id} — removes Scribe-LOCAL files only (Copyparty is never touched). */
    async deleteJob(jobId: string): Promise<boolean> {
        const base = ScribeClient.baseUrl();
        if (!base || !jobId) return false;
        try {
            const r = await axios.delete(base + '/v1/jobs/' + encodeURIComponent(jobId), { headers: this.headers(), timeout: 10000 });
            return r.status < 300;
        } catch { return false; }
    }

    /** Poll until terminal (or timeout). Returns the last job + whether it ended. */
    async pollJob(jobId: string, opts: { timeoutMs?: number; intervalMs?: number; onStatus?: (job: ScribeJob) => void } = {}): Promise<{ job: ScribeJob; terminal: boolean }> {
        const timeoutMs = Number(opts.timeoutMs) || 180000;
        const intervalMs = Math.max(500, Number(opts.intervalMs) || 1500);
        const started = Date.now();
        let job: ScribeJob | null = await this.getJob(jobId);
        while (job && !TERMINAL.has(String(job.status || ''))) {
            if (Date.now() - started > timeoutMs) break;
            await sleep(intervalMs);
            job = await this.getJob(jobId);
        }
        if (!job) return { job: { id: jobId, status: 'failed', error: 'could not read job from Scribe' }, terminal: false };
        if (opts.onStatus) opts.onStatus(job);
        return { job, terminal: TERMINAL.has(String(job.status || '')) };
    }

    /** GET the transcript document for a job (file-timeline JSON). null on failure. */
    async fetchTranscript(jobId: string): Promise<ScribeTranscript | null> {
        const base = ScribeClient.baseUrl();
        if (!base || !jobId) return null;
        try {
            const r = await axios.get(base + '/v1/jobs/' + encodeURIComponent(jobId) + '/transcript?format=json', { headers: this.headers(), timeout: 10000 });
            return (r.data as ScribeTranscript) || null;
        } catch (error: any) {
            Logger.debug('ScribeClient', `fetchTranscript(${jobId}) failed | Context: ${error?.response?.status || error?.message}`);
            return null;
        }
    }

    /**
     * One-shot audio-only transcription of a clip/VOD URL: submit with
     * media:"none" (cheapest), poll (bounded), return the transcript. Never
     * uploads to Copyparty. Best-effort by design — callers must tolerate null.
     */
    async transcribeClip(opts: { url: string; idempotencyKey?: string; timeoutMs?: number }): Promise<ScribeTranscript | null> {
        const url = String(opts.url || '').trim();
        if (!url) return null;
        const sub = await this.submitJob({
            url,
            media: 'none',
            transcribe: true,
            upload: false,
            ...(opts.idempotencyKey ? { idempotency_key: String(opts.idempotencyKey).slice(0, 200) } : {}),
            metadata: { source: 'ward-caption-transcript' },
        });
        if (!sub.ok || !sub.job?.id) {
            Logger.debug('ScribeClient', `transcribeClip submit failed | Context: ${sub.error || sub.status}`);
            return null;
        }
        const { job, terminal } = await this.pollJob(sub.job.id, {
            timeoutMs: Number(opts.timeoutMs) || 90000,
            onStatus: (j) => Logger.debug('ScribeClient', `transcribeClip ${sub.job?.id} → ${j.status}${j.stage ? ' (' + j.stage + ')' : ''}`),
        });
        if (!terminal || job.status !== 'completed') {
            Logger.debug('ScribeClient', `transcribeClip(${sub.job.id}) ended ${job.status}${job.error_code ? ' ' + job.error_code : ''}`);
            return null;
        }
        // transcribe jobs that came back without a transcript (silence/music)
        // have nothing to fetch — skip per the Scribe contract.
        const files = Array.isArray(job.result?.files) ? job.result.files : [];
        if (!job.result?.transcript?.urls && !files.some((f: any) => f.kind === 'transcript')) {
            Logger.debug('ScribeClient', `transcribeClip(${sub.job.id}) produced no transcript (silent window?)`);
            return null;
        }
        return this.fetchTranscript(sub.job.id);
    }

    /** Map a Scribe error_code to short, actionable UX copy. */
    errorToCopy(errorCode: string): string {
        const map: Record<string, string> = {
            subscriber_only: 'This VOD is subscriber-only (no cookies on Scribe). Cut it in Twitch and import the clip instead.',
            login_required: 'Twitch wants a logged-in account — add cookies to Scribe.',
            not_found: 'This VOD/clip no longer exists or was deleted.',
            geo_restricted: 'Not available from Scribe\u2019s region. Cut it in Twitch and import the clip instead.',
            unavailable: 'Twitch refused access (HTTP 403). Cut it in Twitch and import the clip instead.',
            live_stream: 'That URL is a live stream — retry once the VOD exists.',
            not_a_video: 'That URL isn\u2019t a video — double-check the link.',
            out_of_range: 'The start time is past the end of the VOD.',
            too_long: 'That section is too long — shorten it.',
            download_failed: 'Download failed (network or Twitch changes). Retry; if it persists Scribe\u2019s yt-dlp may need updating.',
            no_audio: 'This source has no audio, so it can\u2019t be transcribed.',
            media_error: 'ffmpeg failed on Scribe — retry or check its logs.',
            whisper_unavailable: 'Whisper isn\u2019t ready yet — retry shortly.',
            transcription_failed: 'Transcription failed — retry or check Scribe\u2019s logs.',
            upload_failed: 'Copyparty upload failed — the files are still on Scribe; retry the upload.',
            internal_error: 'Scribe hit an internal error — check its logs.',
        };
        const key = String(errorCode || '').replace('error:', '').trim();
        return map[key] || (key ? `Scribe error: ${key}` : '');
    }
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
