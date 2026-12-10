import { WebhookNotifier } from '../src/webhookNotifier';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('WebhookNotifier', () => {
    let notifier: WebhookNotifier;
    let mockStateRepo: any;

    function buildStateRepo(webhooks: any[], mattermost: any[] = []) {
        return {
            getWebhooks: jest.fn().mockResolvedValue(webhooks),
            getMattermostConfigs: jest.fn().mockResolvedValue(mattermost),
        };
    }

    beforeEach(() => {
        mockStateRepo = buildStateRepo([
            { id: 1, url: 'http://test-webhook1.com', is_active: 1 },
            { id: 2, url: 'http://test-webhook2.com', is_active: 1 },
        ]);
        notifier = new WebhookNotifier(mockStateRepo);
        jest.clearAllMocks();
    });

    it('should send notification to all configured webhooks', async () => {
        const mockStreamer = {
            user_name: 'Streamer One',
            user_login: 'streamer1',
            game_name: 'Just Chatting',
            title: 'Welcome to the stream!'
        };
        
        mockedAxios.post.mockResolvedValue({ data: {} });
        
        await notifier.sendNotification(mockStreamer);
        
        expect(mockedAxios.post).toHaveBeenCalledTimes(2);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-webhook1.com',
            expect.objectContaining({
                text: expect.stringContaining('Streamer One [Streamer] is LIVE!')
            }),
            expect.any(Object)
        );
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-webhook2.com',
            expect.objectContaining({
                text: expect.stringContaining('Streamer One [Streamer] is LIVE!')
            }),
            expect.any(Object)
        );
    });

    it('should not send notification when there are no webhooks or mattermost targets', async () => {
        notifier = new WebhookNotifier(buildStateRepo([]));
        const mockStreamer = { user_name: 'test' };
        
        await notifier.sendNotification(mockStreamer);
        
        expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('should skip inactive webhooks', async () => {
        notifier = new WebhookNotifier(buildStateRepo([
            { id: 1, url: 'http://test-webhook1.com', is_active: 1 },
            { id: 2, url: 'http://test-webhook2.com', is_active: 0 },
        ]));
        const mockStreamer = {
            user_name: 'Streamer One',
            user_login: 'streamer1',
            game_name: 'Just Chatting',
            title: 'Welcome to the stream!'
        };
        
        mockedAxios.post.mockResolvedValue({ data: {} });
        
        await notifier.sendNotification(mockStreamer);
        
        const posted = mockedAxios.post.mock.calls.map((c) => String(c[0]));
        expect(posted).toEqual(['http://test-webhook1.com']);
    });
});
