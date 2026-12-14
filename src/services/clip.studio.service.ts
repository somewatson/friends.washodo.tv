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
