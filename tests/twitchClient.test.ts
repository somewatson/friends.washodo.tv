import { TwitchClient } from '../src/clients/twitch.client';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('TwitchClient', () => {
    let twitchClient: TwitchClient;

    beforeEach(() => {
        jest.resetAllMocks();
        twitchClient = new TwitchClient({ clientId: 'test_client_id', clientSecret: 'test_client_secret' });
        // Persistent token response; individual tests add endpoint mocks on top.
        mockedAxios.post.mockResolvedValue({ data: { access_token: 'test_token', expires_in: 3600 } });
    });

    it('should fetch access token on first call', async () => {
        mockedAxios.post.mockClear();

        const token = await twitchClient.getAccessToken();

        expect(token).toBe('test_token');
        expect(mockedAxios.post).toHaveBeenCalledWith(
            'https://id.twitch.tv/oauth2/token',
            null,
            expect.objectContaining({
                params: {
                    client_id: 'test_client_id',
                    client_secret: 'test_client_secret',
                    grant_type: 'client_credentials',
                }
            })
        );
    });

    it('should reuse access token', async () => {
        mockedAxios.post.mockClear();

        await twitchClient.getAccessToken();
        await twitchClient.getAccessToken();

        expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('should fetch live streamers', async () => {
        // getLiveStreamers issues two functional axios() calls: /helix/streams then /helix/users
        mockedAxios
            .mockResolvedValueOnce({
                data: {
                    data: [{ user_login: 'streamer1', user_id: '123', user_name: 'Streamer One' }]
                }
            })
            .mockResolvedValueOnce({
                data: {
                    data: [{ id: '123', login: 'streamer1', display_name: 'Streamer One', profile_image_url: 'http://pic.png' }]
                }
            });

        const live = await twitchClient.getLiveStreamers(['streamer1']);

        expect(live).toHaveLength(1);
        expect(live[0]).toMatchObject({
            user_login: 'streamer1',
            displayName: 'Streamer One',
            profile_image_url: 'http://pic.png'
        });
        expect(mockedAxios).toHaveBeenCalledWith(
            expect.objectContaining({ url: 'https://api.twitch.tv/helix/streams' })
        );
    });
});
