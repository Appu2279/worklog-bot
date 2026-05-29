# Jira Worklog Bot — Multi-user OAuth Edition

Log work to Jira tickets from Slack. Each colleague connects their own Jira account via OAuth — no API tokens to share.

```
/log PROJ-123 2h fixing the login bug
```

---

## How it works

1. First time a colleague types `/log`, the bot sends them a private "Connect Jira" button
2. They click → Atlassian login page → they authorise the app
3. Bot stores their token against their Slack user ID
4. All future `/log` commands log under their own Jira account
5. Tokens auto-refresh silently — they never need to reconnect unless they revoke access

---

## Setup

### Step 1 — Create an Atlassian OAuth App

1. Go to https://developer.atlassian.com/console/myapps/
2. Click **Create** → **OAuth 2.0 integration**
3. Name it "Slack Worklog Bot"
4. Under **Authorization**, add callback URL:
   `https://YOUR_SERVER_URL/auth/callback`
5. Under **Permissions**, add these Jira scopes:
   - `read:jira-user`
   - `write:jira-work`
   - `read:jira-work`
   - `offline_access` (for token refresh)
6. Copy **Client ID** and **Client Secret**

### Step 2 — Deploy the server

#### Railway (recommended)
1. Push this folder to GitHub
2. https://railway.app → New Project → Deploy from GitHub
3. Add environment variables (Step 4)
4. Note your public URL: `https://yourapp.up.railway.app`

#### Render
1. Push to GitHub
2. https://render.com → New Web Service
3. Build: `npm install` · Start: `node index.js`
4. Add environment variables (Step 4)

#### Local testing with ngrok
```bash
npm install
cp .env.example .env   # fill in values
node index.js
ngrok http 3000
```

### Step 3 — Create the Slack App

1. https://api.slack.com/apps → **Create New App**
2. **Slash Commands** → **Create New Command**:
   - Command: `/log`
   - Request URL: `https://YOUR_SERVER_URL/slack/worklog`
   - Usage hint: `PROJ-123 2h description`
3. **OAuth & Permissions** → Install to workspace
4. **Basic Information** → copy **Signing Secret**

### Step 4 — Environment Variables

| Variable | Where to get it |
|---|---|
| `SLACK_SIGNING_SECRET` | Slack App → Basic Information |
| `ATLASSIAN_CLIENT_ID` | Atlassian developer console |
| `ATLASSIAN_CLIENT_SECRET` | Atlassian developer console |
| `APP_URL` | Your deployed server URL (no trailing slash) |

---

## Usage

```
/log PROJ-123 2h                     → 2 hours, no comment
/log PROJ-123 30m fixed the login    → 30 minutes with note
/log PROJ-123 1h30m team standup
/log PROJ-123 1.5h code review
```

Time formats: `2h` · `30m` · `1h30m` · `1.5h`

---

## Production notes

**Persistent storage**: The user store is in-memory — it resets on server restart. For production, swap `userStore` (Map) for a database:
- Railway: add a Postgres plugin, store tokens in a `users` table
- Render: add a Redis instance via Upstash

**Multi-site Jira**: If colleagues use different Jira Cloud sites, the bot auto-picks the first accessible site after OAuth. To let users pick their site, add a second step to the OAuth flow that lists `accessible-resources` and prompts selection.

**Security**: Tokens are stored server-side. Users never see or handle API tokens.