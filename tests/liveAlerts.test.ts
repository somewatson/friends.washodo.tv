import { filterNotifyEnabled, LIVE_ALERTS_DEFAULTS, LIVE_TUNING_KEYS, loadLiveAlertsTuning, saveLiveAlertsTuning } from '../src/utils/liveAlerts';

function botSettings(values: Record<string, string>) {
    return {
        getBotSetting: jest.fn(async (key: string) => (key in values ? { value: values[key] } : null)),
        setBotSetting: jest.fn(async () => undefined),
    };
}

describe('live-alert tuning', () => {
    it('defaults: batching on, 15/2 window, solo grace 3, recurring 240, 24/7 1440, friends digest floor 60/heartbeat 1440/quiet 60, no crew channel', async () => {
        const tuning = await loadLiveAlertsTuning(botSettings({}));
        expect(tuning).toEqual(LIVE_ALERTS_DEFAULTS);
        expect(LIVE_ALERTS_DEFAULTS).toMatchObject({
            batchingEnabled: true, batchWindowMin: 15, batchThreshold: 2, soloGraceMin: 3,
            recurringMinutes: 240, alwaysOnMinutes: 1440, crewChannel: '',
            friendsDigestMinutes: 60, friendsDigestHeartbeatMinutes: 1440, friendsDigestQuietMinutes: 60,
        });
    });

    it('reads DB values and clamps nonsense', async () => {
        const tuning = await loadLiveAlertsTuning(botSettings({
            [LIVE_TUNING_KEYS.recurringMinutes]: '300',
            [LIVE_TUNING_KEYS.alwaysOnMinutes]: '99999',
            [LIVE_TUNING_KEYS.friendsDigestMinutes]: '99999',
            [LIVE_TUNING_KEYS.friendsDigestHeartbeatMinutes]: '7',
            [LIVE_TUNING_KEYS.friendsDigestQuietMinutes]: '-5',
            [LIVE_TUNING_KEYS.soloGraceMin]: '99',
            [LIVE_TUNING_KEYS.batchWindowMin]: 'abc',
            [LIVE_TUNING_KEYS.crewChannel]: '  crew-123 ',
        }));
        expect(tuning.recurringMinutes).toBe(300);
        expect(tuning.alwaysOnMinutes).toBe(10080); // clamped to the max
        expect(tuning.friendsDigestMinutes).toBe(1440); // clamped to the max
        expect(tuning.friendsDigestHeartbeatMinutes).toBe(60); // clamped to the min
        expect(tuning.friendsDigestQuietMinutes).toBe(0); // clamped to the min
        expect(tuning.soloGraceMin).toBe(15); // clamped to the max
        expect(tuning.batchWindowMin).toBe(15);     // garbage → default
        expect(tuning.crewChannel).toBe('crew-123');
    });

    it('batchingEnabled false when the key says 0', async () => {
        const tuning = await loadLiveAlertsTuning(botSettings({ [LIVE_TUNING_KEYS.batchingEnabled]: '0' }));
        expect(tuning.batchingEnabled).toBe(false);
    });

    it('saves every knob through bot_settings', async () => {
        const repo = botSettings({});
        await saveLiveAlertsTuning(repo, {
            batchingEnabled: false, batchWindowMin: 10, batchThreshold: 3, soloGraceMin: 5,
            recurringMinutes: 360, alwaysOnMinutes: 720, friendsDigestMinutes: 480, crewChannel: 'crew-id',
            friendsDigestHeartbeatMinutes: 720, friendsDigestQuietMinutes: 30,
        });
        expect(repo.setBotSetting).toHaveBeenCalledWith(LIVE_TUNING_KEYS.recurringMinutes, '360');
        expect(repo.setBotSetting).toHaveBeenCalledWith(LIVE_TUNING_KEYS.friendsDigestMinutes, '480');
        expect(repo.setBotSetting).toHaveBeenCalledWith(LIVE_TUNING_KEYS.friendsDigestHeartbeatMinutes, '720');
        expect(repo.setBotSetting).toHaveBeenCalledWith(LIVE_TUNING_KEYS.friendsDigestQuietMinutes, '30');
        expect(repo.setBotSetting).toHaveBeenCalledWith(LIVE_TUNING_KEYS.soloGraceMin, '5');
        expect(repo.setBotSetting).toHaveBeenCalledWith(LIVE_TUNING_KEYS.crewChannel, 'crew-id');
        expect(repo.setBotSetting).toHaveBeenCalledWith(LIVE_TUNING_KEYS.batchWindowMin, '10');
    });
});

describe('filterNotifyEnabled (batch flush re-verification)', () => {
    it('keeps only streamers with notifications currently enabled', () => {
        const events = [{ username: 'alice' }, { username: 'bob' }, { username: 'dax' }];
        const allowed = new Set(['alice', 'DAX']);
        expect(filterNotifyEnabled(events, allowed)).toEqual([{ username: 'alice' }, { username: 'dax' }]);
    });

    it('matches usernames case-insensitively', () => {
        expect(filterNotifyEnabled([{ username: 'MiXeD' }], ['mixed'])).toEqual([{ username: 'MiXeD' }]);
    });

    it('returns [] when every streamer is disabled — nothing to dispatch', () => {
        expect(filterNotifyEnabled([{ username: 'alice' }], new Set())).toEqual([]);
    });

    it('tolerates empty or missing input', () => {
        expect(filterNotifyEnabled([], new Set(['alice']))).toEqual([]);
        expect(filterNotifyEnabled(undefined as any, new Set())).toEqual([]);
    });
});
