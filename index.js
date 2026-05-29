const express = require("express");
const axios = require("axios");

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ─── Config from environment variables ───────────────────────────────────────
const {
  SLACK_SIGNING_SECRET,
  JIRA_BASE_URL,      // e.g. https://yourcompany.atlassian.net
  JIRA_EMAIL,         // your Atlassian account email
  JIRA_API_TOKEN,     // from https://id.atlassian.com/manage-profile/security/api-tokens
} = process.env;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Parse time strings like: 2h, 30m, 1h30m, 1.5h
 * Returns seconds (Jira worklog uses seconds)
 */
function parseTime(timeStr) {
  timeStr = timeStr.toLowerCase().trim();

  // e.g. 1h30m
  const hm = timeStr.match(/^(\d+)h(\d+)m$/);
  if (hm) return parseInt(hm[1]) * 3600 + parseInt(hm[2]) * 60;

  // e.g. 2h or 1.5h
  const h = timeStr.match(/^(\d+\.?\d*)h$/);
  if (h) return Math.round(parseFloat(h[1]) * 3600);

  // e.g. 45m
  const m = timeStr.match(/^(\d+)m$/);
  if (m) return parseInt(m[1]) * 60;

  return null;
}

/**
 * Format seconds back to human-readable
 */
function formatTime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/**
 * Log work to Jira Cloud
 */
async function logWorkToJira(issueKey, timeSpentSeconds, comment) {
  const url = `${JIRA_BASE_URL}/rest/api/3/issue/${issueKey}/worklog`;

  const body = {
    timeSpentSeconds,
    ...(comment && {
      comment: {
        type: "doc",
        version: 1,
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: comment }],
          },
        ],
      },
    }),
  };

  const response = await axios.post(url, body, {
    auth: {
      username: JIRA_EMAIL,
      password: JIRA_API_TOKEN,
    },
    headers: { "Content-Type": "application/json" },
  });

  return response.data;
}

/**
 * Fetch Jira issue summary for confirmation message
 */
async function getIssueSummary(issueKey) {
  try {
    const url = `${JIRA_BASE_URL}/rest/api/3/issue/${issueKey}?fields=summary,status`;
    const res = await axios.get(url, {
      auth: { username: JIRA_EMAIL, password: JIRA_API_TOKEN },
    });
    return {
      summary: res.data.fields.summary,
      status: res.data.fields.status.name,
    };
  } catch {
    return null;
  }
}

// ─── Slack Slash Command Handler ──────────────────────────────────────────────
// Usage: /log PROJ-123 2h fixing the login bug
app.post("/slack/worklog", async (req, res) => {
  const { text, user_name, user_id, response_url } = req.body;

  // Immediate ACK to Slack (must respond within 3s)
  res.json({
    response_type: "ephemeral",
    text: "⏳ Logging your work...",
  });

  // Parse: /log <TICKET> <TIME> [optional description]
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

  // Validate ticket format
  if (!/^[A-Z]+-\d+$/i.test(issueKey)) {
    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      text: `❌ *"${issueKey}"* doesn't look like a valid Jira ticket (e.g. \`PROJ-123\`)`,
    });
    return;
  }

  // Validate time
  const seconds = parseTime(timeStr);
  if (!seconds) {
    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      text: `❌ *"${timeStr}"* isn't a valid time. Use: \`2h\`, \`30m\`, \`1h30m\`, \`1.5h\``,
    });
    return;
  }

  try {
    // Log work + fetch issue info in parallel
    const [worklog, issue] = await Promise.all([
      logWorkToJira(issueKey.toUpperCase(), seconds, comment || undefined),
      getIssueSummary(issueKey.toUpperCase()),
    ]);

    const issueUrl = `${JIRA_BASE_URL}/browse/${issueKey.toUpperCase()}`;
    const issueLine = issue
      ? `*<${issueUrl}|${issueKey.toUpperCase()}>* — ${issue.summary}`
      : `*<${issueUrl}|${issueKey.toUpperCase()}>*`;

    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `✅ *Worklog added!*`,
          },
        },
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
            {
              type: "mrkdwn",
              text: `Logged by <@${user_id}> · <${issueUrl}/worklog|View all worklogs>`,
            },
          ],
        },
      ],
    });
  } catch (err) {
    console.error("Jira API error:", err?.response?.data || err.message);

    const jiraErr = err?.response?.data?.errorMessages?.[0] || err?.response?.data?.errors;
    const hint = jiraErr
      ? `\n\n*Jira says:* ${typeof jiraErr === "object" ? JSON.stringify(jiraErr) : jiraErr}`
      : "";

    await sendDelayedResponse(response_url, {
      response_type: "ephemeral",
      text: `❌ Failed to log work on *${issueKey.toUpperCase()}*. Check the ticket exists and you have permission.${hint}`,
    });
  }
});

async function sendDelayedResponse(url, payload) {
  try {
    await axios.post(url, payload);
  } catch (e) {
    console.error("Failed to send delayed response:", e.message);
  }
}

// ─── Health check ─────────────────────────────────────────────────────────────
app.get("/", (req, res) => res.send("Jira Worklog Bot is running ✅"));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
