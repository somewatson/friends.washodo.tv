import { Logger } from './logger.service';
import { ScribeClient } from './scribe.client';
import { formatClock } from '../utils/twitchTime';
import { getEnvPrefix } from '../utils/env';
import { mmAttachments, mmColor, mmField } from '../utils/mattermostAttachments';

/**
 * Shared end-of-job logic for internal clips — used by BOTH the VOD-clips
 * poll/page path and the /hooks/scribe webhook fast-path, so a cut lands the
 * same way whoever notices it first.
 *
 *  1. reconcileScribeJob — write-through persistence of status/progress, and
 *     on completion, the Copyparty permalinks (video/poster/folder) + the
 *     wall-clock window + the captured-chat snapshot.
 *  2. maybePostInternalClipCard — one-time Mattermost 'clips' card when the
 *     row first completes (guarded by mm_posted_at).
 *  3. runScribeCanary — nightly probe that actually cuts a 10s slice of a
 *     tracked streamer's newest VOD (upload:false, then delete) so a Twitch/
 *     yt-dlp break catches the health pill within 24h.
 */

export async function reconcileScribeJob(
    scribe: ScribeClient,
    llmRepo: any,
    row: Record<string, any>,
    knownJob?: any,
): Promise<void> {
    const job = knownJob || (row?.job_id ? await scribe.getJob(String(row.job_id)) : null);
    if (!job) return;
    const update: Record<string, string | number | null> = { id: String(row.id), channel: String(row.channel) };
    if (String(job.status || '') !== String(row.status || '')) update.status = String(job.status || '');
    if (typeof job.progress === 'number') update.progress = job.progress;
    if (job.status === 'failed') {
        update.errorCode = job.error_code || null;
        update.error = job.error || null;
    }
    if (job.status === 'completed') {
        const files = Array.isArray(job.result?.files) ? job.result.files : [];
        const video = files.find((f: any) => f.kind === 'video');
        const poster = files.find((f: any) => f.kind === 'image');
        if (!row.video_url) update.videoUrl = video?.remote_url || video?.url || null;
        if (!row.poster_url) update.posterUrl = poster?.remote_url || poster?.url || null;
        if (!row.folder_url) update.folderUrl = job.result?.upload?.folder_url || null;

        // Whisper transcript: grab it once from Scribe and keep OUR copy
        // (Scribe retention deletes its files after RETENTION_HOURS). Only ask
        // when the job actually transcribed — transcribe:false jobs have no
        // transcript and would 404 (per the Scribe API contract).
        const hasTranscript = Boolean(
            job.result?.transcript?.urls
            || (Array.isArray(files) && files.some((f: any) => f.kind === 'transcript'))
        );
        if (!row.transcript && hasTranscript) {
            const t = await scribe.fetchTranscript(String(job.id)).catch(() => null);
            if (t && Array.isArray(t.segments) && t.segments.length) {
                update.transcript = JSON.stringify({ language: t.language ?? null, duration: t.duration ?? null, segments: t.segments });
                update.transcriptAt = new Date().toISOString();
            }
        }

        if (!row.wall_clock_start && llmRepo?.listMessagesBetween) {
            const src = job.result?.source || {};
            const anchor = src.published_at || (src.timestamp ? new Date(Number(src.timestamp) * 1000).toISOString() : null);
            const startSec = Number(row.start_seconds) || 0;
            const endSec = Number(row.end_seconds) || startSec + 30;
            if (anchor) {
                const anchorMs = new Date(anchor).getTime();
                const fromIso = new Date(anchorMs + startSec * 1000).toISOString();
                const toIso = new Date(anchorMs + endSec * 1000 + 60000).toISOString(); // + the reaction
                const msgs = llmRepo.listMessagesBetween(String(row.channel), fromIso, toIso, 30);
                update.wallClockStart = fromIso;
                update.wallClockEnd = toIso;
                update.chatCount = msgs.length;
                update.chatSnippet = JSON.stringify(msgs.map((m: any) => ({
                    u: m.username, m: String(m.message || '').slice(0, 200), t: m.tmi_sent_ts,
                })));
            }
        }
    }
    const keys = Object.keys(update).filter((k) => k !== 'id' && k !== 'channel');
    if (keys.length) llmRepo.upsertInternalClip(update);
}

/** One-time Mattermost 'clips' card for a completed internal clip. */
export async function maybePostInternalClipCard(deps: { notifier?: any; llmRepo: any; row: Record<string, any> }): Promise<void> {
    const { notifier, llmRepo, row } = deps;
    if (!notifier?.postToAction) return;
    if (String(row.status || '') !== 'completed' || !row.video_url) return;
    if (row.mm_posted_at) return;

    const channel = String(row.channel || '').replace(/^#/, '');
    const start = Number(row.start_seconds) || 0;
    const end = Number(row.end_seconds) || start;
    const title = String(row.title || `#${channel} ${String(row.vod_title || '').trim()}`.trim() || 'Internal clip').slice(0, 140);
    const att = mmAttachments({
        color: mmColor('purple'),
        title,
        fields: [
            mmField('Streamer', '#' + channel, true),
            mmField('Window (VOD)', `${formatClock(start)} – ${formatClock(end)} (${Math.max(0, end - start)}s)`, true),
            mmField('Wall clock', row.wall_clock_start ? String(row.wall_clock_start).replace('T', ' ').slice(0, 16) + ' UTC' : '—', true),
            mmField('Chat captured', `${Number(row.chat_count) || 0} msgs`, true),
        ],
        text: `▶ [Play the clip](${row.video_url})${row.folder_url ? ` · [Copyparty folder](${row.folder_url})` : ''} · [Open in warden](/warden/vod-clips)`,
    });
    try {
        const sent = await notifier.postToAction('clips', `${getEnvPrefix()}🎥 Internal clip — #${channel}`, att);
        if (sent > 0) {
            llmRepo.upsertInternalClip({ id: String(row.id), channel, mmPostedAt: new Date().toISOString() });
        } else {
            Logger.debug('ClipStudio', `Internal clip MM card skipped (no clips channel) | Context: { id: ${row.id} }`);
        }
    } catch (err: any) {
        Logger.debug('ClipStudio', `Internal clip MM card failed | Context: ${err?.message || err}`);
    }
}

// --- Scribe canary ---------------------------------------------------------

const CANARY_ALERT_COOLDOWN = 6 * 60 * 60 * 1000; // alert the errors channel at most every 6h
const canaryAlertedAt: Record<string, number> = {};

/**
 * Nightly probe: actually cut a 10s slice of a tracked streamer's newest VOD
 * (upload:false, then delete) so a Twitch/yt-dlp breakage lights the health
 * pill within 24h instead of on a user's cut. Logs its verdict; alerts the
 * 'errors' channel (throttled) only for genuine toolchain failures —
 * subscriber-only/not-found just mean "no usable VOD today", no alert.
 */
export async function runScribeCanary(deps: {
    twitch: any;
    stateRepo: any;
    llmRepo: any;
    notifier?: any;
}): Promise<{ ok: boolean; detail: string }> {
    const scribe = new ScribeClient();
    if (!scribe.isConfigured()) return { ok: false, detail: 'Scribe not configured — skip' };
    if (!deps?.twitch?.getUsers || !deps?.twitch?.getVideos) return { ok: false, detail: 'Twitch client unavailable — skip' };
    const hz = await scribe.healthz().catch(() => null);
    if (!hz) return { ok: false, detail: 'Scribe unhealthy/unreachable' };

    // Find the first tracked streamer with an archive VOD.
    const rows = ((await deps.stateRepo?.getStreamers?.().catch(() => [])) || []) as any[];
    const usernames = (rows || [])
        .map((s: any) => String(s?.username || '').replace(/^#/, '').trim().toLowerCase())
        .filter(Boolean);
    if (!usernames.length) return { ok: false, detail: 'no tracked streamers' };

    let lastError = '';
    for (const username of usernames.slice(0, 5)) {
        const users = (await deps.twitch.getUsers([username]).catch(() => [])) || [];
        const uid = users[0]?.id;
        if (!uid) continue;
        const { videos } = (await deps.twitch.getVideos(uid, { first: 1 }).catch(() => ({ videos: [] as any[], cursor: null })));
        const vod = videos?.[0];
        if (!vod) continue;
        const key = `canary_${new Date().toISOString().slice(0, 10)}`;
        const sub = await scribe.submitJob({
            url: `https://www.twitch.tv/videos/${String(vod.id)}`,
            start: 0, end: 10,
            media: 'video', quality: '160p', precise_cuts: false,
            transcribe: false, poster: false, upload: false,
            idempotency_key: key,
            metadata: { source: 'ward-canary' },
        });
        if (!sub.ok || !sub.job?.id) {
            lastError = `submit failed: ${sub.error || sub.status}`;
            continue;
        }
        const t0 = Date.now();
        const { job, terminal } = await scribe.pollJob(sub.job.id, { timeoutMs: 120000, intervalMs: 1500 });
        await scribe.deleteJob(sub.job.id).catch(() => false);
        if (terminal && job.status === 'completed') {
            return { ok: true, detail: `ok — cut 10s of #${username} (${String(vod.id)}) in ${Math.round((Date.now() - t0) / 1000)}s` };
        }
        const code = String(job.error_code || '');
        if (['subscriber_only', 'login_required', 'not_found', 'geo_restricted', 'unavailable', 'live_stream'].includes(code)) {
            return { ok: false, detail: `${code} on #${username} — not a toolchain break, no alert` };
        }
        lastError = `#${username}: ${code || job.error || 'incomplete'}`;
    }
    await maybeAlertCanaryFailure(deps.notifier, `Canary failed: ${lastError || 'no VOD candidates'}`);
    return { ok: false, detail: `failed — ${lastError || 'no VOD candidates'}` };
}

async function maybeAlertCanaryFailure(notifier: any, detail: string): Promise<void> {
    if (!notifier?.postToAction) return;
    const now = Date.now();
    if (now - (canaryAlertedAt.last || 0) < CANARY_ALERT_COOLDOWN) return;
    canaryAlertedAt.last = now;
    await notifier.postToAction('errors', `${getEnvPrefix()}🚨 Scribe canary failed`, mmAttachments({
        color: mmColor('red'),
        title: 'Nightly probe caught a problem',
        text: `${detail}\n\nScribe's VOD cutting pipeline may be broken (Twitch internals changed, network, or the worker is down). Check /healthz and Scribe's logs; the next canary runs tomorrow.`,
    })).catch(() => null);
}

// --- Re-transcribe + transcript editing -------------------------------------

/** Parse the editor's "[mm:ss] text" lines back into transcript segments. */
export function transcriptLinesToSegments(lines: Array<string>): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = [];
    for (const raw of lines || []) {
        const line = String(raw || '').trim();
        if (!line) continue;
        const m = /^\[(?:(\d+):)?(\d{1,2}):(\d{1,2})\]\s?(.*)$/.exec(line);
        if (m) {
            const secs = (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
            out.push({ start: secs, end: secs + 3, text: String(m[4] || '').trim() || null, no_speech_prob: 0 });
        } else {
            out.push({ text: line });
        }
    }
    return out;
}

/**
 * (Re-)transcribe a clip on demand: submit an audio-only Scribe job for the
 * same VOD window (media:"none" = cheap), poll, and OVERWRITE the stored
 * transcript. An empty result (music/silence) is stored as segments:[] so a
 * "transcribed, nothing spoken" is distinct from "never attempted".
 */
export async function retranscribeInternalClip(scribe: ScribeClient, llmRepo: any, row: Record<string, any>): Promise<{ ok: boolean; segments?: number; language?: string | null; error?: string }> {
    if (!llmRepo?.setInternalClipTranscript) return { ok: false, error: 'clip library not initialized' };
    const vodUrl = String(row?.vod_url || (row?.vod_id ? `https://www.twitch.tv/videos/${String(row.vod_id)}` : '')).trim();
    if (!vodUrl) return { ok: false, error: 'this clip has no VOD source to re-transcribe' };
    const start = Number(row.start_seconds) || 0;
    const end = Number(row.end_seconds) || start + 30;
    const sub = await scribe.submitJob({
        url: vodUrl, start, end,
        media: 'none', transcribe: true, upload: false,
        idempotency_key: `rt_${String(row.id)}_${Date.now()}`,
        metadata: { source: 'ward-retranscribe', internal_clip_id: row.id },
    });
    if (!sub.ok || !sub.job?.id) return { ok: false, error: String(sub.error || 'transcribe submit failed').slice(0, 300) };
    const { job, terminal } = await scribe.pollJob(sub.job.id, { timeoutMs: 180000, intervalMs: 1500 });
    if (!terminal || job.status !== 'completed') {
        await scribe.deleteJob(sub.job.id).catch(() => false);
        return { ok: false, error: String(job.error_code || job.error || 'transcription did not complete').slice(0, 300) };
    }
    // Fetch the transcript BEFORE deleting the job — Scribe's DELETE removes its
    // local files (transcript.json included); deleting first silently emptied
    // every manual transcription (real bug, fixed: order matters here).
    const t = await scribe.fetchTranscript(sub.job.id).catch(() => null);
    await scribe.deleteJob(sub.job.id).catch(() => false);
    const segments = t && Array.isArray(t.segments) ? t.segments.filter((s) => String(s?.text || '').trim()) : [];
    llmRepo.setInternalClipTranscript(String(row.id), JSON.stringify({
        language: t?.language ?? null,
        duration: t?.duration ?? null,
        segments,
    }));
    return { ok: true, segments: segments.length, language: t?.language || null };
}
