/**
 * One-off maintenance script: backfill YouTube API stats (views/likes/comments,
 * duration, hi-res thumbnail) into EVERY stored digest that was recorded BEFORE
 * enrichment existed. Idempotent (already-enriched rows are skipped). Shares
 * the same logic the /digest page uses on render, so this is optional — run it
 * on the host (full node_modules) to sweep history up front:
 *
 *   npm run backfill:digest-stats
 *
 * tsconfig excludes scripts/ from the build; this runs via ts-node.
 */
import dotenv from 'dotenv';
import { YouTubeStateRepository } from '../src/youtubeStateRepository';
import { YouTubeClient } from '../src/clients/youtube.client';
import { backfillDigestStatsInRepo } from '../src/services/youtube.notification.service';

dotenv.config();

async function main(): Promise<void> {
    if (!process.env.YOUTUBE_API_KEY) {
        console.error('❌ YOUTUBE_API_KEY is not set — cannot backfill.');
        process.exit(1);
    }

    const repo = new YouTubeStateRepository();
    await repo.init();
    const client = new YouTubeClient();

    console.log('Backfilling digest video stats…');
    const { rows, items } = await backfillDigestStatsInRepo(repo, client);
    console.log(`\nDone — ${rows} digest(s) rewritten, ${items} item(s) enriched.`);
}

main().catch((err) => {
    console.error('Backfill failed:', err);
    process.exit(1);
});
