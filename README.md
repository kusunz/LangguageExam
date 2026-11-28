# Japanese Practice

Language exam practice (JLPT N5-N1; HSK 1-6). Exams are generated 100% by AI.

## Features

- JLPT N5-N1 and HSK 1-6 practice
- AI-generated, fully randomized questions
- TTS audio (Gemini / Deepgram / browser fallback)
- Overall and per-group timers
- Vietnamese explanations and mini-lessons
- Mistake book for error review
- Mobile-first, responsive UI

## Quick Start

Install all dependencies from the repo root:

```bash
npm install            # server + web
```

Configure the server environment:

```bash
cd server
cp ../.env.local.template .env     # then fill in placeholders
```

Run locally:

```bash
npm start                           # server: http://localhost:3000
cd ../web && npm run dev            # web (Vite, proxies to API): http://localhost:5173
```

## Authentication

Visitors can start a seven-day guest session from the login screen. Authentication stays in an opaque `HttpOnly` cookie; learning progress and notebook entries remain browser-local, while exam-generation credits are enforced in Postgres (default: 15 daily credits).

For production auth, the app uses Dasun OAuth Authorization Code + PKCE. The server derives OAuth and introspection endpoints from `PUBLIC_BASE_URL`, exchanges the code with the backend-only `OAUTH_SERVICE_TOKEN`, and creates a local `HttpOnly` session cookie. Set `PUBLIC_BASE_URL`, `OAUTH_CLIENT_ID`, `OAUTH_REDIRECT_URI`, `OAUTH_SERVICE_TOKEN`, and `APP_SESSION_SECRET` in `.env.production.template`. The Dasun administrator must approve the exact redirect URI before login works.

## Project Structure

```
japanesePractice/
api/                 # Vercel serverless entry (api/index.js)
server/              # Express API, providers, scripts
web/                 # Vite SPA (HTML/CSS/JS)
.env.local.template  # local dev template (copy to server/.env)
.env.production.template
vercel.json
package.json
README.md
DEPLOYMENT.md
```

## Test Modes

| Mode | Time | Questions |
|------|------|-----------|
| Basic | ~35m | ~33% |
| Standard | ~70m | ~67% |
| Official | ~155m | 100% |

## Environment

Required: `DATABASE_URL` plus at least one LLM provider (NVIDIA NIM, OpenRouter, or Gemini).
Optional: `DEEPGRAM_API_KEY` for TTS.
Template values are placeholders only; never commit a real `.env`.

## Deployment

See `DEPLOYMENT.md` (Vercel).

## License

MIT
