#!/usr/bin/env node
/**
 * Fetch an Azure DevOps work item and output it as structured JSON.
 *
 * Usage:
 *   node scripts/fetch-ado-ticket.mjs <work-item-url>
 *
 * Environment:
 *   ADO_TOKEN  — Azure DevOps Personal Access Token (required)
 *
 * Example:
 *   ADO_TOKEN=xxx node scripts/fetch-ado-ticket.mjs \
 *     https://dev.azure.com/myorg/myproject/_workitems/edit/12345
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
 * Parse an ADO work item URL into { org, project, id }.
 * Supports both:
 *   https://dev.azure.com/{org}/{project}/_workitems/edit/{id}
 *   https://{org}.visualstudio.com/{project}/_workitems/edit/{id}
 */
function parseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    die(`Invalid URL: ${raw}`);
  }

  const parts = url.pathname.split("/").filter(Boolean);

  if (url.hostname === "dev.azure.com") {
    // /org/project/_workitems/edit/id
    const [org, project, , , id] = parts;
    if (!org || !project || !id) die(`Could not parse org/project/id from URL: ${raw}`);
    return { org, project, id };
  }

  // {org}.visualstudio.com
  const match = url.hostname.match(/^(.+)\.visualstudio\.com$/);
  if (match) {
    const org = match[1];
    const [project, , , id] = parts;
    if (!project || !id) die(`Could not parse project/id from URL: ${raw}`);
    return { org, project, id };
  }

  die(`Unsupported ADO hostname: ${url.hostname}`);
}

/** Make an HTTPS GET request and return parsed JSON. */
function get(url, token) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`:${token}`).toString("base64")}`,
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

/** Strip HTML tags (ADO descriptions are HTML). */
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
if (!url) die("Usage: node scripts/fetch-ado-ticket.mjs <work-item-url>");

const token = process.env.ADO_TOKEN;
if (!token) die("ADO_TOKEN environment variable is required.");

const { org, project, id } = parseUrl(url);

const apiUrl =
  `https://dev.azure.com/${org}/${project}/_apis/wit/workitems/${id}` +
  `?$expand=relations&api-version=7.1`;

try {
  const item = await get(apiUrl, token);
  const f = item.fields || {};

  // Extract linked work items from relations
  const relations = item.relations || [];
  const linkMap = {
    "System.LinkTypes.Hierarchy-Reverse": "parent",
    "System.LinkTypes.Hierarchy-Forward": "child",
  };

  const links = relations
    .filter((r) => linkMap[r.rel])
    .map((r) => {
      const linkId = r.url.split("/").pop();
      return {
        type: linkMap[r.rel],
        id: Number(linkId),
        url: `https://dev.azure.com/${org}/${project}/_workitems/edit/${linkId}`,
      };
    });

  // Fetch titles for linked items in parallel
  if (links.length > 0) {
    const ids = links.map((l) => l.id).join(",");
    const batchUrl =
      `https://dev.azure.com/${org}/${project}/_apis/wit/workitems` +
      `?ids=${ids}&fields=System.Title,System.State,System.WorkItemType&api-version=7.1`;
    try {
      const batch = await get(batchUrl, token);
      const byId = new Map((batch.value || []).map((wi) => [wi.id, wi.fields]));
      for (const link of links) {
        const lf = byId.get(link.id);
        if (lf) {
          link.title = lf["System.Title"] || "";
          link.state = lf["System.State"] || "";
          link.workItemType = lf["System.WorkItemType"] || "";
        }
      }
    } catch {
      // Non-fatal — links will just lack titles
    }
  }

  const output = {
    id: Number(id),
    url,
    type: f["System.WorkItemType"] || "Work Item",
    title: f["System.Title"] || "",
    state: f["System.State"] || "Unknown",
    assignedTo: f["System.AssignedTo"]?.displayName || null,
    priority: f["Microsoft.VSTS.Common.Priority"] ?? null,
    tags: f["System.Tags"] ? f["System.Tags"].split("; ").map((t) => t.trim()) : [],
    iterationPath: f["System.IterationPath"] || null,
    areaPath: f["System.AreaPath"] || null,
    description: stripHtml(f["System.Description"]) || null,
    acceptanceCriteria: stripHtml(f["Microsoft.VSTS.Common.AcceptanceCriteria"]) || null,
    parent: links.find((l) => l.type === "parent") || null,
    children: links.filter((l) => l.type === "child"),
  };

  console.log(JSON.stringify(output, null, 2));
} catch (err) {
  die(err.message);
}
