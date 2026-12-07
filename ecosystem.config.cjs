/**
 * pm2 process-manager config for local development.
 *
 * Why this exists: `npm run dev` (concurrently + nodemon + ts-node) can leave an
 * orphaned `ts-node src/index.ts` when the concurrently/nodemon parents die
 * (closed terminal, killed wrapper) - and a bare ts-node does NOT auto-reload,
 * so the app keeps serving stale code. pm2 daemonizes the processes, keeps them
 * alive across terminal close, restarts them on crash, and its `watch` reloads
 * the web app whenever src/ changes (replacing nodemon's job).
 *
 * Start:   npm run dev:pm2          (or: npx pm2 start ecosystem.config.cjs)
 * Stop:    npm run dev:pm2:stop     (or: npx pm2 stop ecosystem.config.cjs)
 * Logs:    npm run dev:pm2:logs     (or: npx pm2 logs washodo-ward)
 *
 * Notes:
 * - The web app watches src/ and auto-restarts on changes (like nodemon).
 * - The Discord bot-runner does NOT watch (matches npm run dev behavior).
 * - Both load the root .env themselves via dotenv.
 */
module.exports = {
  apps: [
    {
      name: 'washodo-ward',
      cwd: __dirname,
      script: 'node_modules/.bin/ts-node',
      args: 'src/index.ts',
      watch: ['src'],
      ignore_watch: ['node_modules', 'dist', 'data', 'logs', 'public'],
      autorestart: true,
      max_restarts: 10,
      restart_delay: 1000,
      env: { NODE_ENV: 'development' },
    },
    {
      name: 'washodo-ward-discord',
      cwd: __dirname,
      script: 'node_modules/.bin/ts-node',
      args: 'src/services/discord/bot-runner.ts',
      watch: false,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 1000,
      env: { NODE_ENV: 'development' },
    },
    {
      name: 'washodo-ward-twitch-chat',
      cwd: __dirname,
      script: 'node_modules/.bin/ts-node',
      args: 'src/services/twitch/chat-runner.ts',
      watch: false,
      autorestart: true,
      max_restarts: 10,
      restart_delay: 1000,
      env: { NODE_ENV: 'development' },
    },
  ],
};
