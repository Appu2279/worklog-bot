# Jira Slack Worklog Bot

Log work to Jira tickets directly from Slack using a slash command.

```
/log PROJ-123 2h fixing the login bug
```

---

## Setup Guide

### Step 1 — Get a Jira API Token

1. Go to https://id.atlassian.com/manage-profile/security/api-tokens
2. Click **Create API token**
3. Give it a name (e.g. "Slack Worklog Bot") and copy the token

---

### Step 2 — Deploy the server

#### Option A: Railway (recommended, free tier)
1. Push this folder to a GitHub repo
2. Go to https://railway.app → New Project → Deploy from GitHub
3. Add environment variables (see Step 4)
4. Railway gives you a public URL like `https://yourapp.up.railway.app`

#### Option B: Render (also free)
1. Push to GitHub
2. Go to https://render.com → New Web Service → Connect repo
3. Build command: `npm install`
4. Start command: `node index.js`
5. Add environment variables (see Step 4)

#### Option C: Run locally with ngrok (for testing)
```bash
npm install
cp .env.example .env   # fill in your values
node index.js          # starts on port 3000

# In another terminal:
ngrok http 3000        # gives you a public URL
```

---

### Step 3 — Create the Slack App

1. Go to https://api.slack.com/apps → **Create New App** → From scratch
2. Name it "Worklog Bot", pick your workspace
3. Go to **Slash Commands** → **Create New Command**
   - Command: `/log`
   - Request URL: `https://YOUR_SERVER_URL/slack/worklog`
   - Short description: `Log work to a Jira ticket`
   - Usage hint: `PROJ-123 2h description`
4. Go to **OAuth & Permissions** → **Install to Workspace**
5. Go to **Basic Information** → copy **Signing Secret**

---

### Step 4 — Set Environment Variables

| Variable | Where to get it |
|---|---|
| `SLACK_SIGNING_SECRET` | Slack App → Basic Information → Signing Secret |
| `JIRA_BASE_URL` | Your Jira URL, e.g. `https://yourcompany.atlassian.net` |
| `JIRA_EMAIL` | Your Atlassian account email |
| `JIRA_API_TOKEN` | From Step 1 |

---

## Usage

```
/log PROJ-123 2h                     → logs 2 hours, no comment
/log PROJ-123 30m fixed the bug      → logs 30 minutes with a note
/log PROJ-123 1h30m team standup     → logs 1h 30m
/log PROJ-123 1.5h code review       → logs 1.5 hours
```

Time formats supported: `2h` · `30m` · `1h30m` · `1.5h`

---

## File Structure

```
index.js          ← main server (Express + Jira API calls)
.env.example      ← copy to .env and fill in values
Procfile          ← for Railway/Render deployment
package.json      ← dependencies
```
