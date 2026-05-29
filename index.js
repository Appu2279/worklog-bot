const express = require("express");
const axios = require("axios");
const crypto = require("crypto");

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ─── Config ───────────────────────────────────────────────────────────────────
const {
  SLACK_SIGNING_SECRET,
  ATLASSIAN_CLIENT_ID,     // from developer.atlassian.com
  ATLASSIAN_CLIENT_SECRET,
  APP_URL,                 // your server's public URL, e.g. https://yourapp.up.railway.app
  PORT = 3000,
} = process.env;

// ─── In-memory user store ─────────────────────────────────────────────────────
// In production, swap this for a real DB (Postgres, Redis, etc.)
// Maps: slackUserId -> { accessToken, cloudId, cloudUrl, displayName }
const userStore = new Map();

// Maps: state -> slackUserId (for OAuth CSRF protection)
const oauthStates = new Map();

// ─── Helpers ──────────────────────────────────────────────────────────────────
function parseTime(timeStr) {
  timeStr = timeStr.toLowerCase().trim();
  const hm = timeStr.match(/^(\d+)h(\d+)m$/);
  if (hm) return parseInt(hm[1]) * 3600 + parseInt(hm[2]) * 60;
  const h = timeStr.match(/^(\d+\.?\d*)h$/);
  if (h) return Math.round(parseFloat(h[1]) * 3600);
  const m = timeStr.match(/^(\d+)m$/);
  if (m) return parseInt(m[1]) * 60;
  return null;
}

function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

async function sendDelayedResponse(url, payload) {
  try {
    await axios.post(url, payload);
  } catch (e) {
    console.error("Failed to send delayed response:", e.message);
  }
}

// ─── Atlassian OAuth ──────────────────────────────────────────────────────────

// Step 1: Generate the Atlassian OAuth URL for a user
function getAtlassianAuthUrl(slackUserId) {
  const state = crypto.randomBytes(16).toString("hex");
  oauthStates.set(state, slackUserId);

  // Clean up stale states after 10 minutes
  setTimeout(() => oauthStates.delete(state), 10 * 60 * 1000);

  const params = new URLSearchParams({
    audience: "api.atlassian.com",
    client_id: ATLASSIAN_CLIENT_ID,
    scope: "read:jira-user write:jira-work read:jira-work offline_access",
    redirect_uri: `${APP_URL}/auth/callback`,
    state,
    response_type: "code",
    prompt: "consent",
  });

  return `https://auth.atlassian.com/authorize?${params}`;
}

// Step 2: Exchange the code for tokens
async function exchangeCodeForToken(code) {
  const res = await axios.post("https://auth.atlassian.com/oauth/token", {
    grant_type: "authorization_code",
    client_id: ATLASSIAN_CLIENT_ID,
    client_secret: ATLASSIAN_CLIENT_SECRET,
    code,
    redirect_uri: `${APP_URL}/auth/callback`,
  });
  return res.data; // { access_token, refresh_token, expires_in, ... }
}

// Step 3: Get the user's accessible Jira Cloud sites
async function getAccessibleResources(accessToken) {
  const res = await axios.get("https://api.atlassian.com/oauth/token/accessible-resources", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res.data; // array of { id, url, name, ... }
}

// Step 4: Refresh an expired access token
async function refreshAccessToken(slackUserId) {
  const user = userStore.get(slackUserId);
  if (!user?.refreshToken) throw new Error("No refresh token stored");

  const res = await axios.post("https://auth.atlassian.com/oauth/token", {
    grant_type: "refresh_token",
    client_id: ATLASSIAN_CLIENT_ID,
    client_secret: ATLASSIAN_CLIENT_SECRET,
    refresh_token: user.refreshToken,
  });

  user.accessToken = res.data.access_token;
  if (res.data.refresh_token) user.refreshToken = res.data.refresh_token;
  userStore.set(slackUserId, user);

  return user.accessToken;
}

// ─── Jira API calls ───────────────────────────────────────────────────────────
async function logWork(cloudId, accessToken, issueKey, timeSpentSeconds, comment) {
  const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/issue/${issueKey}/worklog`;
  const body = {
    timeSpentSeconds,
    ...(comment && {
      comment: {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: comment }] }],
      },
    }),
  };
  const res = await axios.post(url, body, {
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
  });
  return res.data;
}

async function getIssueSummary(cloudId, accessToken, issueKey) {
  try {
    const url = `https://api.atlassian.com/ex/jira/${cloudId}/rest/api/3/issue/${issueKey}?fields=summary,status`;
    const res = await axios.get(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    return { summary: res.data.fields.summary, status: res.data.fields.status.name };
  } catch {
    return null;
  }
}

// ─── Slack: /log slash command ────────────────────────────────────────────────
app.post("/slack/worklog", async (req, res) => {
  const { text, user_id, user_name, response_url } = req.body;

  // Acknowledge immediately
  res.json({ response_type: "ephemeral", text: "⏳ Working on it..." });

  // Check if this user is connected
  if (!userStore.has(user_id)) {
    const authUrl = getAtlassianAuthUrl(user_id);
    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `👋 Hey <@${user_id}>! You need to connect your Jira account first.\n\nThis takes 30 seconds and only needs to be done once.`,
          },
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "🔗 Connect Jira Account" },
              style: "primary",
              url: authUrl,
            },
          ],
        },
      ],
    });
    return;
  }

  // Parse: /log <TICKET> <TIME> [description]
  const parts = (text || "").trim().split(/\s+/);
  if (parts.length < 2) {
    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      text: "❌ *Usage:* `/log PROJ-123 2h fixing login bug`\n\n*Time formats:* `2h` · `30m` · `1h30m` · `1.5h`",
    });
    return;
  }

  const [issueKey, timeStr, ...descParts] = parts;
  const comment = descParts.join(" ");

  if (!/^[A-Z]+-\d+$/i.test(issueKey)) {
    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      text: `❌ *"${issueKey}"* doesn't look like a Jira ticket (expected format: \`PROJ-123\`)`,
    });
    return;
  }

  const seconds = parseTime(timeStr);
  if (!seconds) {
    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      text: `❌ *"${timeStr}"* isn't a valid time format. Try: \`2h\`, \`30m\`, \`1h30m\`, \`1.5h\``,
    });
    return;
  }

  let user = userStore.get(user_id);

  const attemptLog = async (token) => {
    const [worklog, issue] = await Promise.all([
      logWork(user.cloudId, token, issueKey.toUpperCase(), seconds, comment || undefined),
      getIssueSummary(user.cloudId, token, issueKey.toUpperCase()),
    ]);
    return { worklog, issue };
  };

  try {
    let result;
    try {
      result = await attemptLog(user.accessToken);
    } catch (err) {
      // If 401, try refreshing the token
      if (err?.response?.status === 401) {
        const freshToken = await refreshAccessToken(user_id);
        result = await attemptLog(freshToken);
      } else {
        throw err;
      }
    }

    const { issue } = result;
    const issueUrl = `${user.cloudUrl}/browse/${issueKey.toUpperCase()}`;
    const issueLine = issue
      ? `*<${issueUrl}|${issueKey.toUpperCase()}>* — ${issue.summary}`
      : `*<${issueUrl}|${issueKey.toUpperCase()}>*`;

    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: `✅ *Worklog added!*` } },
        {
          type: "section",
          fields: [
            { type: "mrkdwn", text: `*Ticket*\n${issueLine}` },
            { type: "mrkdwn", text: `*Time Logged*\n${formatTime(seconds)}` },
            ...(comment ? [{ type: "mrkdwn", text: `*Note*\n${comment}` }] : []),
            ...(issue ? [{ type: "mrkdwn", text: `*Status*\n${issue.status}` }] : []),
          ],
        },
        {
          type: "context",
          elements: [
            { type: "mrkdwn", text: `Logged by <@${user_id}> · <${issueUrl}/worklog|View worklogs>` },
          ],
        },
      ],
    });
  } catch (err) {
    console.error("Error logging work:", err?.response?.data || err.message);
    const jiraMsg = err?.response?.data?.errorMessages?.[0];

    // If still 401 after refresh, their token is dead — ask to reconnect
    if (err?.response?.status === 401) {
      userStore.delete(user_id);
      const authUrl = getAtlassianAuthUrl(user_id);
      await sendDelayedResponse(response_url, {
        response_type: "ephemeral",
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: `🔄 Your Jira session has expired. Please reconnect your account.` },
          },
          {
            type: "actions",
            elements: [
              { type: "button", text: { type: "plain_text", text: "🔗 Reconnect Jira" }, style: "primary", url: authUrl },
            ],
          },
        ],
      });
      return;
    }

    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      text: `❌ Failed to log work on *${issueKey.toUpperCase()}*.${jiraMsg ? `\n\n*Jira:* ${jiraMsg}` : " Check the ticket exists and you have permission."}`,
    });
  }
});

// ─── OAuth callback ───────────────────────────────────────────────────────────
app.get("/auth/callback", async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.send(`
      <html><body style="font-family:sans-serif;padding:40px;text-align:center">
        <h2>❌ Authorization cancelled</h2>
        <p>You can close this tab and try again from Slack with <code>/log</code>.</p>
      </body></html>
    `);
  }

  const slackUserId = oauthStates.get(state);
  if (!slackUserId) {
    return res.status(400).send(`
      <html><body style="font-family:sans-serif;padding:40px;text-align:center">
        <h2>❌ Invalid or expired link</h2>
        <p>Please run <code>/log</code> again in Slack to get a fresh link.</p>
      </body></html>
    `);
  }

  oauthStates.delete(state);

  try {
    const tokens = await exchangeCodeForToken(code);
    const resources = await getAccessibleResources(tokens.access_token);

    if (!resources.length) {
      return res.send(`
        <html><body style="font-family:sans-serif;padding:40px;text-align:center">
          <h2>⚠️ No Jira sites found</h2>
          <p>Your Atlassian account doesn't have access to any Jira Cloud sites.</p>
        </body></html>
      `);
    }

    // Use first accessible cloud (for multi-site, you'd let user pick)
    const cloud = resources[0];

    userStore.set(slackUserId, {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      cloudId: cloud.id,
      cloudUrl: cloud.url,
      cloudName: cloud.name,
    });

    res.send(`
      <html><body style="font-family:sans-serif;padding:40px;text-align:center;max-width:480px;margin:0 auto">
        <h2 style="color:#1a7f5a">✅ Jira connected!</h2>
        <p>Your account is linked to <strong>${cloud.name}</strong>.</p>
        <p>Head back to Slack and start logging time:</p>
        <code style="display:inline-block;background:#f4f4f4;padding:8px 16px;border-radius:6px;font-size:15px">/log PROJ-123 2h description</code>
        <p style="color:#888;margin-top:24px;font-size:14px">You can close this tab.</p>
      </body></html>
    `);
  } catch (err) {
    console.error("OAuth error:", err?.response?.data || err.message);
    res.status(500).send(`
      <html><body style="font-family:sans-serif;padding:40px;text-align:center">
        <h2>❌ Connection failed</h2>
        <p>Something went wrong. Please try again from Slack.</p>
        <p style="color:#888;font-size:13px">${err.message}</p>
      </body></html>
    `);
  }
});

// ─── Disconnect command ───────────────────────────────────────────────────────
// Usage: /log disconnect
app.post("/slack/worklog/disconnect", async (req, res) => {
  const { user_id } = req.body;
  userStore.delete(user_id);
  res.json({
    response_type: "ephemeral",
    text: "🔌 Your Jira account has been disconnected. Run `/log` again to reconnect.",
  });
});

// ─── Health check ─────────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.send(`Jira Worklog Bot running ✅ — ${userStore.size} user(s) connected`);
});

if (process.env.APP_URL) {
  setInterval(() => {
    axios.get(process.env.APP_URL).catch(() => {});
  }, 10 * 60 * 1000);
}

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));