# Implementation Plan: Professional Logging with Pino

## Objective
Replace the current custom logging mechanism and `console.log` calls with a professional, structured logging system using **Pino**. This will improve performance, provide persistent logs for debugging, and eliminate database contention caused by logging.

## 🛠 Technical Strategy

### 1. Dependency Integration
- Install `pino` for the core logging engine.
- Install `pino-pretty` as a development dependency for human-readable console output.

### 2. Logger Service Overhaul (`src/services/logger.service.ts`)
- **Remove Database Dependency**: Completely remove all logic that saves logs to the SQLite database to prevent `database is locked` errors.
- **Singleton Configuration using Native Transports**:
    - Create a Pino instance using `pino.transport({ targets: [...] })`.
    - **Console Transport**: Use `pino-pretty` to output human-readable logs to `stdout`.
    - **File Transport**: Use `pino/file` to output raw JSON logs to `logs/app.log` for persistence and agent analysis.
    - Implement "Child Loggers" for different modules (e.g., `YouTubeService`, `DiscordNotifier`) to provide contextual metadata.
- **Environment-Aware Formatting**:
    - In `production`: Use a single JSON file transport for efficiency.
    - In `development`: Enable the dual-output (Pretty Console + JSON File).


### 3. Global Replacement of `console.log`
- Perform a codebase-wide migration from `console.log`, `console.error`, and `console.warn` to the new `logger` methods:
    - `console.log` $\rightarrow$ `logger.info()`
    - `console.error` $\rightarrow$ `logger.error()`
    - `console.warn` $\rightarrow$ `logger.warn()`
    - Debugging statements $\rightarrow$ `logger.debug()`

### 4. Observability Setup (Log Persistence)
- Configure the dev server to pipe logs to a persistent file while maintaining console output.
- **Recommended Dev Command**: 
  `npm run dev | pino-pretty` (for console) 
  OR
  `npm run dev | tee -a logs/app.log | pino-pretty` (for both file and console).

## 📋 Checklist
- [x] Install `pino` and `pino-pretty`.
- [x] Implement `Logger` class using Pino in `src/services/logger.service.ts`.
- [x] Remove `saveLog` and associated DB calls from `StreamerStateRepository`.
- [x] Migrate all `console.*` calls across `src/` to `logger.*`.
- [x] Verify that logs are correctly formatted in development.
- [x] Verify that no database locks occur during heavy logging.

## 🚀 Expected Outcomes
- **Zero DB Contention**: Logging no longer impacts database performance.
- **Searchable Logs**: JSON format allows for fast filtering by level or module.
- **Better Debugging**: The agent can reliably `read` the log file to diagnose issues without guessing.
- **Professional Standard**: Application follows modern Node.js observability patterns.
