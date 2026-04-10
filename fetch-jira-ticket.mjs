#!/usr/bin/env node
/**
 * Fetch a Jira issue and output it as structured JSON.
 *
 * Usage:
 *   node scripts/fetch-jira-ticket.mjs <issue-url>
 *
 * Environment:
 *   JIRA_API_TOKEN  — Atlassian API token (required)
 *                     Created at https://id.atlassian.com/manage-profile/security/api-tokens
 *   JIRA_EMAIL      — Atlassian account email (required)
 *
 * Example:
 *   JIRA_EMAIL=me@example.com JIRA_API_TOKEN=xxx node scripts/fetch-jira-ticket.mjs \
 *     https://myorg.atlassian.net/browse/PROJ-123
 */

import https from "node:https";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function die(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}

/**
 * Parse a Jira issue URL into { host, issueKey }.
 * Supports:
 *   https://{domain}.atlassian.net/browse/{KEY-123}
 */
function parseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    die(`Invalid URL: ${raw}`);
  }

  const parts = url.pathname.split("/").filter(Boolean);

  // /browse/KEY-123
  if (parts[0] === "browse" && parts[1]) {
    return { host: url.origin, issueKey: parts[1] };
  }

  die(`Could not parse issue key from URL: ${raw}`);
}

/** Make an HTTPS GET request and return parsed JSON. */
function get(url, email, token) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
          Accept: "application/json",
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode}: ${body}`));
          } else {
            resolve(JSON.parse(body));
          }
        });
      }
    );
    req.on("error", reject);
  });
}

/** Convert Atlassian Document Format (ADF) to plain text. */
function adfToText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (node.type === "text") return node.text || "";
  if (node.type === "hardBreak") return "\n";
  const children = (node.content || []).map(adfToText).join("");
  const block = ["paragraph", "heading", "bulletList", "orderedList", "listItem", "blockquote", "codeBlock", "mediaSingle"];
  if (block.includes(node.type)) return children + "\n";
  return children;
}

/** Strip HTML tags (fallback for rendered descriptions). */
function stripHtml(html) {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|li|ul|ol|h[1-6])[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const url = process.argv[2];
if (!url) die("Usage: node scripts/fetch-jira-ticket.mjs <issue-url>");

const email = process.env.JIRA_EMAIL;
if (!email) die("JIRA_EMAIL environment variable is required.");

const token = process.env.JIRA_API_TOKEN;
if (!token) die("JIRA_API_TOKEN environment variable is required.");

const { host, issueKey } = parseUrl(url);

const apiUrl = `${host}/rest/api/3/issue/${issueKey}`;

try {
  const issue = await get(apiUrl, email, token);
  const f = issue.fields || {};

  // Extract description
  let description = null;
  if (f.description) {
    // API v3 returns ADF; fall back to rendered HTML
    description = adfToText(f.description).trim() || null;
  }

  // Extract subtasks
  const subtasks = (f.subtasks || []).map((s) => ({
    key: s.key,
    url: `${host}/browse/${s.key}`,
    title: s.fields?.summary || "",
    state: s.fields?.status?.name || "",
    type: s.fields?.issuetype?.name || "",
  }));

  const output = {
    key: issue.key,
    url,
    type: f.issuetype?.name || "Issue",
    title: f.summary || "",
    state: f.status?.name || "Unknown",
    assignedTo: f.assignee?.displayName || null,
    priority: f.priority?.name || null,
    labels: f.labels || [],
    sprint: f.sprint?.name || null,
    components: (f.components || []).map((c) => c.name),
    fixVersions: (f.fixVersions || []).map((v) => v.name),
    description,
    parent: f.parent
      ? {
          key: f.parent.key,
          url: `${host}/browse/${f.parent.key}`,
          title: f.parent.fields?.summary || "",
          state: f.parent.fields?.status?.name || "",
          type: f.parent.fields?.issuetype?.name || "",
        }
      : null,
    children: subtasks,
  };

  console.log(JSON.stringify(output, null, 2));
} catch (err) {
  die(err.message);
}
