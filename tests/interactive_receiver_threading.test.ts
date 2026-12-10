import axios from 'axios';
import { InteractiveReceiver } from '../src/services/interactive.receiver';
import { TwitchClient } from '../src/clients/twitch.client';
import request from 'supertest';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('InteractiveReceiver Threading', () => {
    let receiver: InteractiveReceiver;
    let app: any;
    let mockTwitchClient: TwitchClient;

    beforeEach(() => {
        jest.clearAllMocks();
        
        // Mock dependencies
        mockTwitchClient = {
            getStreamStatus: jest.fn().mockResolvedValue([]),
        } as TwitchClient;

        // Configure the server from the DB (the legacy MATTERMOST_BOTS env
        // fallback has been removed). The bare-token key lets any channel
        // with a valid token through, matching the old env behaviour.
        const mockStateRepo = {
            getMattermostConfigs: jest.fn().mockResolvedValue([
                { webhook_token: 'test-token', server_url: 'http://test-server.com', bot_token: 'test-bot-token', channel_id: 'channel_abc' },
            ]),
            getStreamerUsernamesByCategory: jest.fn().mockResolvedValue([]),
            saveMattermostLog: jest.fn().mockResolvedValue(undefined),
        };
        
        receiver = new InteractiveReceiver(mockTwitchClient, mockStateRepo);
        app = receiver.getApp();
    });

    it('should include root_id in the response to Mattermost when provided in the webhook', async () => {
        const testRootId = 'root_12345';
        const testChannelId = 'channel_abc';
        
        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!status',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                channel_id: testChannelId,
                root_id: testRootId,
                message: expect.stringContaining('Bot is active')
            }),
            expect.objectContaining({
                headers: { 'Authorization': 'Bearer test-bot-token' }
            })
        );
    });

    it('should handle root_id correctly for !streamers command', async () => {
        const testRootId = 'root_67890';
        const testChannelId = 'channel_xyz';
        
        // Mock TwitchClient to return a live streamer
        (mockTwitchClient.getStreamStatus as jest.Mock) = jest.fn().mockResolvedValue([
            { user_login: 'teststreamer', user_name: 'Test Streamer', title: 'Test Stream' }
        ]);

        // Mock a 24/7 streamer from the database to verify the new group
        const mockStateRepo = {
            getMattermostConfigs: jest.fn().mockResolvedValue([]),
            getStreamerUsernamesByCategory: jest.fn().mockImplementation((category: string) =>
                Promise.resolve(category === '247' ? ['teststreamer'] : [])
            ),
            saveMattermostLog: jest.fn().mockResolvedValue(undefined),
        };
        (receiver as any).stateRepo = mockStateRepo;

        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!streamers',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('**24/7 Streamers**')
            }),
            expect.anything()
        );
    });

    it('should list only live streamers for !live command', async () => {
        const testRootId = 'root_live_123';
        const testChannelId = 'channel_live';
        
        // Mock TwitchClient to return a live streamer
        (mockTwitchClient.getStreamStatus as jest.Mock) = jest.fn().mockResolvedValue([
            { user_login: 'teststreamer', user_name: 'Test Streamer', title: 'Test Stream' }
        ]);

        // Mock a 24/7 streamer from the database plus an offline member
        const mockStateRepo = {
            getMattermostConfigs: jest.fn().mockResolvedValue([]),
            getStreamerUsernamesByCategory: jest.fn().mockImplementation((category: string) =>
                Promise.resolve(category === '247' ? ['teststreamer'] : category === 'member' ? ['offlinemember'] : [])
            ),
            saveMattermostLog: jest.fn().mockResolvedValue(undefined),
        };
        (receiver as any).stateRepo = mockStateRepo;

        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!live',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('**Currently Live**')
            }),
            expect.anything()
        );
    });

    it('should reply that nobody is live for !live command when nobody is streaming', async () => {
        const testRootId = 'root_live_none';
        const testChannelId = 'channel_live_none';

        // Mock a tracked member but no live streams
        const mockStateRepo = {
            getMattermostConfigs: jest.fn().mockResolvedValue([]),
            getStreamerUsernamesByCategory: jest.fn().mockImplementation((category: string) =>
                Promise.resolve(category === 'member' ? ['offlinemember'] : [])
            ),
            saveMattermostLog: jest.fn().mockResolvedValue(undefined),
        };
        (receiver as any).stateRepo = mockStateRepo;

        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!live',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('Nobody is live right now.')
            }),
            expect.anything()
        );
    });

    it('should report uptime for !uptime command', async () => {
        const testRootId = 'root_uptime_123';
        const testChannelId = 'channel_uptime';

        // Mock a live stream that started 2 hours ago
        const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        (mockTwitchClient.getStreamStatus as jest.Mock) = jest.fn().mockResolvedValue([
            { user_login: 'teststreamer', user_name: 'Test Streamer', title: 'Test Stream', started_at: startedAt }
        ]);

        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!uptime teststreamer',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('Uptime: 2h')
            }),
            expect.anything()
        );
    });

    it('should report offline for !uptime when the user is not streaming', async () => {
        const testRootId = 'root_uptime_off';
        const testChannelId = 'channel_uptime_off';

        (mockTwitchClient.getStreamStatus as jest.Mock) = jest.fn().mockResolvedValue([]);

        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!uptime offlinestreamer',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('is currently offline.')
            }),
            expect.anything()
        );
    });

    it('should require a username argument for !uptime command', async () => {
        const testRootId = 'root_uptime_arg';
        const testChannelId = 'channel_uptime_arg';

        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!uptime',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('Please provide a username')
            }),
            expect.anything()
        );
    });

    it('should include the live count in !status command', async () => {
        const testRootId = 'root_status_live';
        const testChannelId = 'channel_status_live';

        // One live streamer tracked
        (mockTwitchClient.getStreamStatus as jest.Mock) = jest.fn().mockResolvedValue([
            { user_login: 'teststreamer', user_name: 'Test Streamer', title: 'Test Stream' }
        ]);

        const mockStateRepo = {
            getMattermostConfigs: jest.fn().mockResolvedValue([]),
            getStreamerUsernamesByCategory: jest.fn().mockImplementation((category: string) =>
                Promise.resolve(category === '247' ? ['teststreamer'] : [])
            ),
            saveMattermostLog: jest.fn().mockResolvedValue(undefined),
        };
        (receiver as any).stateRepo = mockStateRepo;

        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!status',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('Currently live: 1')
            }),
            expect.anything()
        );
    });

    it('should propagate root_id even for unrecognized commands', async () => {
        const testRootId = 'root_unknown';
        const testChannelId = 'channel_unknown';
        
        mockedAxios.post.mockResolvedValueOnce({ data: {} });

        const response = await request(app)
            .post('/mattermost/webhook')
            .send({
                token: 'test-token',
                text: '!unknowncommand',
                channel_id: testChannelId,
                root_id: testRootId,
                user_name: 'testuser'
            });

        expect(response.status).toBe(200);
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'http://test-server.com/api/v4/posts',
            expect.objectContaining({
                root_id: testRootId,
                message: expect.stringContaining('don\'t recognize a command')
            }),
            expect.anything()
        );
    });
});
