import { TwitchClient } from '../src/clients/twitch.client';
import axios from 'axios';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('TwitchClient', () => {
    let client: TwitchClient;
    const mockConfig = {
        clientId: 'test_client_id',
        clientSecret: 'test_client_secret'
    };

    beforeEach(() => {
        jest.resetAllMocks();
        client = new TwitchClient(mockConfig);
        // Persistent token response; endpoint responses are queued per test.
        mockedAxios.post.mockResolvedValue({ data: { access_token: 'mock_token', expires_in: 3600 } });
    });

    it('should correctly parse getStreamStatus responses', async () => {
        // getStreamStatus -> getLiveStreamers makes TWO functional axios() calls:
        // 1. /helix/streams  2. /helix/users (to enrich with profile images)
        mockedAxios
            .mockResolvedValueOnce({
                data: {
                    data: [
                        {
                            user_login: 'streamer1',
                            user_id: '123',
                            user_name: 'Streamer One',
                            game_name: 'Just Chatting',
                            title: 'Live Title 1',
                            thumbnail_url: 'http://twitch.tv/thumb1.jpg'
                        }
                    ]
                }
            })
            .mockResolvedValueOnce({
                data: {
                    data: [
                        {
                            id: '123',
                            login: 'streamer1',
                            display_name: 'Streamer One',
                            profile_image_url: 'http://twitch.tv/pic.png'
                        }
                    ]
                }
            });

        const results = await client.getStreamStatus(['streamer1']);

        expect(results).toHaveLength(1);
        expect(results[0].user_login).toBe('streamer1');
        expect(results[0].user_name).toBe('Streamer One');
        expect(results[0].profile_image_url).toBe('http://twitch.tv/pic.png');
    });

    it('should return an empty array when no streams are live', async () => {
        mockedAxios.mockResolvedValueOnce({ data: { data: [] } });

        const results = await client.getStreamStatus(['offline_user']);

        expect(results).toEqual([]);
    });
});
