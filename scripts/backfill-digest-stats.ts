/**
 * One-off maintenance script: backfill YouTube API stats (views/likes/comments,
 * duration, hi-res thumbnail) into digests that were recorded BEFORE enrichment
 * existed. Rewrites youtube_digest_log rows in place; safe to re-run (already
 * enriched items are skipped). Run from the app's root with .env loaded:
 *
 *   npm run backfill:digest-stats
 *
 * tsconfig excludes scripts/ from the build; this runs via ts-node.
 */
import dotenv from 'dotenv';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';
import { YouTubeClient } from '../src/clients/youtube.client';
import { YouTubeNotificationService } from '../src/services/youtube.notification.service';

dotenv.config();

async function main(): Promise<void> {
    if (!process.env.YOUTUBE_API_KEY) {
        console.error('❌ YOUTUBE_API_KEY is not set — cannot backfill.');
        process.exit(1);
    }

    const repo = new YouTubeStateRepository();
    await repo.init();
    const client = new YouTubeClient();

    let enrichedRows = 0;
    let enrichedItems = 0;
    let before: number | null = null;
    let pageNum = 0;

    console.log('Backfilling digest video stats…');
    for (;;) {
        const page = await repo.getDigests({ limit: 100, beforeId: before });
        if (!page.length) break;
        pageNum += 1;
        for (const row of page) {
            const missing = (row.items || []).filter((i: any) => i.view_count == null && i.video_id);
            if (!missing.length) continue;
            const details = await client.getVideoDetails(missing.map((i: any) => i.video_id));
            const merged = YouTubeNotificationService.mergeVideoDetails(row.items, details);
            const changed = missing.some((i: any) => details.has(String(i.video_id)));
            if (!changed) continue;
            await repo.updateDigestItems(row.id, merged);
            enrichedRows += 1;
            enrichedItems += missing.length;
            console.log(`  ✓ digest #${row.id} (${row.sent_at}): +${missing.length} item(s) enriched`);
        }
        if (page.length < 100) break;
        const newest = page[page.length - 1];
        if (newest) before = newest.id;
    }

    console.log(`\nDone — ${enrichedRows} digest(s) rewritten, ${enrichedItems} item(s) enriched across ${pageNum} page(s).`);
}

main().catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
});
