import os from 'os';
import path from 'path';
import fs from 'fs';
import { LlmRepository } from '../src/repositories/llmRepository';
import { condenseTranscript } from '../src/services/chat.intelligence';

describe('condenseTranscript (caption prompt lines)', () => {
    it('formats stamped lines and drops non-speech segments', () => {
        const lines = condenseTranscript([
            { start: 0.48, end: 4.2, text: 'okay chat we are back', no_speech_prob: 0.02 },
            { start: 4.2, end: 8.0, text: 'pew pew pew gameplay sounds', no_speech_prob: 0.91 }, // dropped (music/sfx)
            { source_start: 3723.48, text: 'so here is the plan', no_speech_prob: 0.1 },
        ]);
        expect(lines).toEqual([
            '[00:00] okay chat we are back',
            '[1:02:03] so here is the plan', // source_start used when start is absent
        ]);
    });

    it('caps the number of lines and trims long text', () => {
        const segs = Array.from({ length: 30 }, (_, i) => ({ start: i * 5, text: 'x'.repeat(300), no_speech_prob: 0 }));
        const lines = condenseTranscript(segs, 6);
        expect(lines).toHaveLength(6);
        expect(lines[0].length).toBeLessThanOrEqual(6 + 160 + 2); // "[mm:ss] " + 160
    });

    it('handles empty input', () => {
        expect(condenseTranscript([])).toEqual([]);
        expect(condenseTranscript(null as any)).toEqual([]);
    });
});

describe('llmRepository transcript + internal_clips round-trip', () => {
    let dbPath: string;
    let repo: LlmRepository;

    beforeAll(async () => {
        dbPath = path.join(os.tmpdir(), `scribe-repo-test-${Date.now()}.db`);
        process.env.DATABASE_PATH = dbPath;
        repo = new LlmRepository();
        await repo.init();
    });

    afterAll(() => {
        try { fs.unlinkSync(dbPath); } catch { /* ignore */ }
        delete process.env.DATABASE_PATH;
    });

    it('stores and reads back a clip transcript', () => {
        repo.upsertClip({ clip_id: 'cl_x', channel: 'alice', title: 't' });
        expect(repo.getClipTranscript('cl_x')).toBeNull();

        repo.saveClipTranscript('cl_x', {
            language: 'english',
            duration: 30.019,
            segments: [{ start: 0.48, end: 4.2, text: 'hi chat', no_speech_prob: 0.02 }],
            jobId: 'j1',
        });
        const got = repo.getClipTranscript('cl_x');
        expect(got?.language).toBe('english');
        expect(got?.duration).toBeCloseTo(30.019);
        expect(got?.segments?.[0]?.text).toBe('hi chat');
        expect(got?.transcriptAt).toBeTruthy();
    });

    it('upserts, lists and deletes internal_clips rows', () => {
        const id = 'ic_1_abc';
        repo.upsertInternalClip({ id, channel: 'bob', vodId: 'v1', vodTitle: 'Stream', startSeconds: 60, endSeconds: 120, durationSeconds: 60, status: 'completed', jobId: 'sj1', videoUrl: 'https://files/c.mp4', posterUrl: 'https://files/p.jpg', folderUrl: 'https://files/f/' });
        expect(repo.getInternalClip(id)?.channel).toBe('bob');
        expect(repo.getInternalClip(id)?.video_url).toBe('https://files/c.mp4');

        // status transition (COALESCE keeps metadata, updates status)
        repo.upsertInternalClip({ id, channel: 'bob', status: 'ready' });
        expect(repo.getInternalClip(id)?.status).toBe('ready');
        expect(repo.getInternalClip(id)?.start_seconds).toBe(60);

        const all = repo.listInternalClips({});
        expect(all.some((r) => r.id === id)).toBe(true);
        expect(repo.listInternalClips({ channel: 'nobody' })).toHaveLength(0);

        expect(repo.deleteInternalClip(id)).toBe(true);
        expect(repo.getInternalClip(id)).toBeNull();
        expect(repo.deleteInternalClip(id)).toBe(false);
    });
});
