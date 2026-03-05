# On-Call Incident Dashboard

## What is this?
A web dashboard for the on-call team to analyze and solve Make.com scenario incidents from Jira Service Desk (project BASD, queue #1207).

## Architecture
- **Backend**: Node.js + Express (`server.js`) — handles Atlassian OAuth 2.0 (3LO) and proxies Jira REST API calls with 5-min caching
- **Frontend**: Vanilla HTML/CSS/JS (`public/`) — no build step, Chart.js via CDN
- Jira site: `appsflyer.atlassian.net`

## Key Features
- Incidents grouped by normalized error title (strips UUIDs, timestamps, IDs to cluster similar errors)
- Past resolution history: shows how previous similar incidents were resolved (comments, status)
- Trend charts (Chart.js): incident frequency by week, top error groups, priority breakdown
- Summary cards: total, open, top recurring error, avg resolution time
- Filters: date range, status, priority, text search

## Files
- `server.js` — Express server, OAuth flow, Jira API proxy endpoints
- `public/index.html` — Dashboard HTML structure
- `public/styles.css` — All styling (CSS variables, responsive)
- `public/app.js` — Frontend logic: data fetching, grouping, charts, modals
- `.env` — Atlassian OAuth credentials (not committed)

## Running
```bash
npm start        # production
npm run dev      # with --watch for auto-reload
```
Runs at http://localhost:3000

## Jira API
- JQL: `project = BASD AND issuetype = Incident`
- Uses Jira REST API v3 via Atlassian Cloud (`api.atlassian.com/ex/jira/{cloudId}/rest/api/3/`)
- OAuth scopes: `read:jira-work`, `read:jira-user`, `offline_access`
