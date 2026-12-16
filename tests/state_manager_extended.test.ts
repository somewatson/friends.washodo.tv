import * as fs from 'fs';
import * as path from 'path';
import { StateManager } from '../src/services/state.manager';

describe('StateManager Extended', () => {
    let stateManager: StateManager;
    
    const TEST_USER_LIVE = 'test_user_live_verification';
    const TEST_USER_TIME = 'test_user_time_verification';

    beforeAll(async () => {
        const dataDir = path.join(process.cwd(), 'data');
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }
        stateManager = new StateManager();
        await stateManager.load();
    });

    afterAll(async () => {
        await stateManager.setLive(TEST_USER_LIVE, false);
        stateManager.clearOfflineObserved(TEST_USER_TIME);
    });

    it('should correctly persist and retrieve streamer live status', async () => {
        await stateManager.setLive(TEST_USER_LIVE, true);
        expect(await stateManager.isLive(TEST_USER_LIVE)).toBe(true);
        
        await stateManager.setLive(TEST_USER_LIVE, false);
        expect(await stateManager.isLive(TEST_USER_LIVE)).toBe(false);
    });

    it('offline debounce: confirms after the window, then exactly once (observation consumed)', async () => {
        stateManager.markOfflineObserved(TEST_USER_TIME);
        expect(stateManager.confirmOffline(TEST_USER_TIME, 0)).toBe(true); // zero window → immediate
        expect(stateManager.confirmOffline(TEST_USER_TIME, 0)).toBe(false); // consumed — no double confirmation
    });

    it('offline debounce: a blip that returns before the window clears the observation', async () => {
        stateManager.markOfflineObserved(TEST_USER_TIME);
        stateManager.clearOfflineObserved(TEST_USER_TIME);
        expect(stateManager.confirmOffline(TEST_USER_TIME, 0)).toBe(false); // never confirmed
    });

    it('should handle non-existent users gracefully', async () => {
        expect(await stateManager.isLive('totally_fake_user_12345')).toBe(false);
        expect(stateManager.confirmOffline('totally_fake_user_12345', 0)).toBe(false);
    });
});
