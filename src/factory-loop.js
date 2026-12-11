import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { promisify } from "node:util";

import express from "express";
import open from "open";

import { detectTailscale } from "./tailscale.js";

const execFileAsync = promisify(execFile);

const DEFAULT_STATUS_URL = process.env.FACTORY_STATUS_URL || "https://rtx5090.tail540f34.ts.net:9443/status.json";
const DEFAULT_OWNER = process.env.FACTORY_GH_OWNER || "omarjmh";

async function runGh(args, timeoutMs = 20_000) {
  const { stdout } = await execFileAsync("gh", args, {
    maxBuffer: 8 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return stdout;
}

async function runGhJson(args, timeoutMs = 20_000) {
  const out = await runGh(args, timeoutMs);
  return JSON.parse(out || "null");
}

async function fetchFactoryStatus(statusUrl) {
  if (!statusUrl) return { ok: false, error: "No status URL configured", data: null };
  try {
    const res = await fetch(statusUrl, { signal: AbortSignal.timeout(6_000) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, data: null };
    const data = await res.json();
    return { ok: true, error: null, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), data: null };
  }
}

async function fetchGithubQueue(owner) {
  const [humanRes, decisionRes, prsRes] = await Promise.allSettled([
    runGhJson([
      "search",
      "issues",
      "--owner",
      owner,
      "--state",
      "open",
      "--label",
      "ready-for-human",
      "--limit",
      "40",
      "--json",
      "repository,number,title,url,labels,updatedAt,createdAt",
    ]),
    runGhJson([
      "search",
      "issues",
      "--owner",
      owner,
      "--state",
      "open",
      "--label",
      "needs-decision",
      "--limit",
      "40",
      "--json",
      "repository,number,title,url,labels,updatedAt,createdAt",
    ]),
    runGhJson([
      "search",
      "prs",
      "--owner",
      owner,
      "--state",
      "open",
      "--limit",
      "25",
      "--json",
      "repository,number,title,url,labels,updatedAt,createdAt,isDraft",
    ]),
  ]);

  const errors = [];
  const human = humanRes.status === "fulfilled" && Array.isArray(humanRes.value) ? humanRes.value : [];
  if (humanRes.status === "rejected") errors.push(`ready-for-human: ${humanRes.reason?.message || humanRes.reason}`);

  const decisions = decisionRes.status === "fulfilled" && Array.isArray(decisionRes.value) ? decisionRes.value : [];
  if (decisionRes.status === "rejected")
    errors.push(`needs-decision: ${decisionRes.reason?.message || decisionRes.reason}`);

  const prs = prsRes.status === "fulfilled" && Array.isArray(prsRes.value) ? prsRes.value : [];
  if (prsRes.status === "rejected") errors.push(`open prs: ${prsRes.reason?.message || prsRes.reason}`);

  return { human, decisions, prs, errors };
}

function buildCards({ statusPayload, ghQueue }) {
  const snap = statusPayload?.snapshot || null;
  const factoryRepoMap = new Map(); // "omarjmh/hushbot" -> { key, repoData }
  if (snap?.repos) {
    for (const [key, r] of Object.entries(snap.repos)) {
      if (r?.repo) factoryRepoMap.set(r.repo.toLowerCase(), { key, data: r });
    }
  }

  const cardMap = new Map(); // "issue:omarjmh/hushbot#35" or "pr:omarjmh/hushbot#144"

  function priorityRank(labels) {
    const names = (labels || []).map((l) => (typeof l === "string" ? l : l?.name || "").toLowerCase());
    if (names.includes("p1")) return 1;
    if (names.includes("p2")) return 2;
    if (names.includes("p3")) return 3;
    return 4;
  }

  // 1. Live Factory waiting items (highest urgency — active handbacks & human merge approvals)
  if (snap?.repos) {
    for (const [repoKey, repoObj] of Object.entries(snap.repos)) {
      const repoFull = repoObj.repo || repoKey;
      for (const w of repoObj.waiting || []) {
        const isApproval = Boolean(w.approval && w.approval.pr);
        const key = isApproval
          ? `pr:${repoFull.toLowerCase()}#${w.approval.pr}`
          : `issue:${repoFull.toLowerCase()}#${w.issue}`;
        cardMap.set(key, {
          id: key,
          itemType: isApproval ? "pr" : "issue",
          kind: isApproval ? "pr-approval" : "factory-waiting",
          repo: repoFull,
          repoKey,
          inFactory: true,
          number: isApproval ? w.approval.pr : w.issue,
          issueNumber: w.issue,
          title: w.title || `Issue #${w.issue}`,
          url: isApproval
            ? `https://github.com/${repoFull}/pull/${w.approval.pr}`
            : `https://github.com/${repoFull}/issues/${w.issue}`,
          labels: isApproval ? ["factory-approval", "ready-for-human"] : ["ready-for-human"],
          priority: 0,
          handbackComment: w.comment || "",
          approval: w.approval || null,
          updatedAt: snap.at || new Date().toISOString(),
          badge: isApproval ? "factory · merge gate" : "factory · waiting on you",
          badgeTone: isApproval ? "gold" : "stall",
          source: isApproval ? "Factory Approval" : "Factory Worker",
          sourceBadge: isApproval ? "FA" : "FW",
        });
      }

      // Active review PRs in Factory (so Omar can inspect live PRs even while reviewers run)
      for (const rev of repoObj.reviews || []) {
        if (!rev?.pr) continue;
        const key = `pr:${repoFull.toLowerCase()}#${rev.pr}`;
        if (!cardMap.has(key)) {
          const revStates = (rev.reviewers || []).map((r) => `${r.name}:${r.state}`).join(", ");
          cardMap.set(key, {
            id: key,
            itemType: "pr",
            kind: "factory-pr",
            repo: repoFull,
            repoKey,
            inFactory: true,
            number: rev.pr,
            issueNumber: rev.issue,
            title: `PR #${rev.pr} (for #${rev.issue})`,
            url: `https://github.com/${repoFull}/pull/${rev.pr}`,
            labels: ["factory-review"],
            priority: 1,
            handbackComment: `Round ${rev.round || 1} · prep: ${rev.prep || "pending"}${revStates ? ` · reviewers: ${revStates}` : ""}`,
            reviewMeta: rev,
            updatedAt: snap.at || new Date().toISOString(),
            badge: `review round ${rev.round || 1}`,
            badgeTone: "patina",
            source: "Factory Review",
            sourceBadge: "FR",
          });
        }
      }
    }
  }

  // 2. GitHub ready-for-human issues
  for (const item of ghQueue.human || []) {
    const repoFull = item.repository?.nameWithOwner || "";
    if (!repoFull) continue;
    const key = `issue:${repoFull.toLowerCase()}#${item.number}`;
    const labelNames = (item.labels || []).map((l) => l.name);
    const inFactory = factoryRepoMap.has(repoFull.toLowerCase());
    if (cardMap.has(key)) {
      const existing = cardMap.get(key);
      existing.title = item.title || existing.title;
      existing.labels = Array.from(new Set([...existing.labels, ...labelNames]));
      existing.updatedAt = item.updatedAt || existing.updatedAt;
      existing.url = item.url || existing.url;
    } else {
      cardMap.set(key, {
        id: key,
        itemType: "issue",
        kind: "ready-for-human",
        repo: repoFull,
        repoKey: factoryRepoMap.get(repoFull.toLowerCase())?.key || item.repository?.name || repoFull,
        inFactory,
        number: item.number,
        title: item.title,
        url: item.url,
        labels: labelNames,
        priority: priorityRank(labelNames),
        handbackComment: "",
        updatedAt: item.updatedAt || item.createdAt,
        badge: "ready-for-human",
        badgeTone: "gold",
        source: inFactory ? "Factory Queue" : "GitHub",
        sourceBadge: inFactory ? "FQ" : "GH",
      });
    }
  }

  // 3. GitHub needs-decision issues
  for (const item of ghQueue.decisions || []) {
    const repoFull = item.repository?.nameWithOwner || "";
    if (!repoFull) continue;
    const key = `issue:${repoFull.toLowerCase()}#${item.number}`;
    const labelNames = (item.labels || []).map((l) => l.name);
    const inFactory = factoryRepoMap.has(repoFull.toLowerCase());
    if (cardMap.has(key)) {
      const existing = cardMap.get(key);
      existing.labels = Array.from(new Set([...existing.labels, ...labelNames]));
      if (existing.kind === "ready-for-human") existing.badge = "ready-for-human · decision";
    } else {
      cardMap.set(key, {
        id: key,
        itemType: "issue",
        kind: "needs-decision",
        repo: repoFull,
        repoKey: factoryRepoMap.get(repoFull.toLowerCase())?.key || item.repository?.name || repoFull,
        inFactory,
        number: item.number,
        title: item.title,
        url: item.url,
        labels: labelNames,
        priority: priorityRank(labelNames) + 0.5,
        handbackComment: "",
        updatedAt: item.updatedAt || item.createdAt,
        badge: "needs-decision",
        badgeTone: "gold",
        source: "Decision Call",
        sourceBadge: "DC",
      });
    }
  }

  // 4. Open PRs (enrich factory PRs + include open PRs across factory repos)
  for (const pr of ghQueue.prs || []) {
    const repoFull = pr.repository?.nameWithOwner || "";
    if (!repoFull) continue;
    const key = `pr:${repoFull.toLowerCase()}#${pr.number}`;
    const labelNames = (pr.labels || []).map((l) => l.name);
    const inFactory = factoryRepoMap.has(repoFull.toLowerCase());
    if (cardMap.has(key)) {
      const existing = cardMap.get(key);
      existing.title = pr.title || existing.title;
      existing.updatedAt = pr.updatedAt || existing.updatedAt;
      existing.isDraft = Boolean(pr.isDraft);
      existing.labels = Array.from(new Set([...existing.labels, ...labelNames]));
    } else if (inFactory || labelNames.some((l) => l === "ready-for-human" || l === "needs-decision")) {
      cardMap.set(key, {
        id: key,
        itemType: "pr",
        kind: "open-pr",
        repo: repoFull,
        repoKey: factoryRepoMap.get(repoFull.toLowerCase())?.key || pr.repository?.name || repoFull,
        inFactory,
        number: pr.number,
        title: pr.title,
        url: pr.url,
        labels: labelNames,
        isDraft: Boolean(pr.isDraft),
        priority: inFactory ? 1.5 : 2.5,
        handbackComment: "",
        updatedAt: pr.updatedAt || pr.createdAt,
        badge: pr.isDraft ? "draft PR" : "open PR",
        badgeTone: "patina",
        source: inFactory ? "Factory PR" : "GitHub PR",
        sourceBadge: "PR",
      });
    }
  }

  const cards = [...cardMap.values()];
  cards.sort((a, b) => {
    if (a.inFactory !== b.inFactory) return a.inFactory ? -1 : 1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });

  // Compact Factory overview strip
  let activeWorkers = [];
  let activeReviews = [];
  let weeklyMerged = 0;
  let weeklyHandedBack = 0;
  let readyQueueCount = 0;

  if (snap?.repos) {
    for (const [repoKey, r] of Object.entries(snap.repos)) {
      for (const w of r.workers || []) activeWorkers.push({ repoKey, repo: r.repo, ...w });
      for (const rv of r.reviews || []) activeReviews.push({ repoKey, repo: r.repo, ...rv });
      weeklyMerged += Number(r.record?.counts?.merged || 0);
      weeklyHandedBack += Number(r.record?.counts?.["handed-back"] || 0);
      readyQueueCount += Number(r.queue?.ready || 0);
    }
  }

  return {
    cards,
    factory: {
      reachable: Boolean(snap),
      asOf: statusPayload?.as_of || null,
      ageSeconds: statusPayload?.age_s ?? null,
      stale: Boolean(statusPayload?.stale),
      line: snap?.line || null,
      repoCount: snap?.repos ? Object.keys(snap.repos).length : 0,
      activeWorkers,
      activeReviews,
      readyQueueCount,
      weeklyMerged,
      weeklyHandedBack,
    },
  };
}

async function fetchItemDetail(itemType, repo, number) {
  if (itemType === "pr") {
    const [view, diffOut] = await Promise.all([
      runGhJson([
        "pr",
        "view",
        String(number),
        "--repo",
        repo,
        "--json",
        "number,title,body,state,isDraft,mergeable,headRefName,baseRefName,additions,deletions,changedFiles,url,author,labels,comments,reviews,statusCheckRollup,files",
      ]),
      runGh(["pr", "diff", String(number), "--repo", repo], 15_000).catch(() => ""),
    ]);
    return {
      itemType: "pr",
      ...view,
      diffPreview: diffOut.slice(0, 14_000),
      diffTruncated: diffOut.length > 14_000,
    };
  }
  const view = await runGhJson([
    "issue",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "number,title,body,state,url,author,labels,comments,createdAt,updatedAt",
  ]);
  return { itemType: "issue", ...view };
}

async function executeAction({ itemType, repo, number, action, note }) {
  const trimmedNote = String(note || "").trim();

  if (itemType === "issue") {
    if (action === "send-to-agent") {
      if (trimmedNote) {
        await runGh(["issue", "comment", String(number), "--repo", repo, "--body", trimmedNote]);
      }
      await runGh([
        "issue",
        "edit",
        String(number),
        "--repo",
        repo,
        "--remove-label",
        "ready-for-human",
        "--remove-label",
        "needs-decision",
        "--add-label",
        "ready-for-agent",
      ]).catch(async () => {
        // Fallback if one of the remove labels isn't present on this repo
        await runGh(["issue", "edit", String(number), "--repo", repo, "--add-label", "ready-for-agent"]);
        await runGh(["issue", "edit", String(number), "--repo", repo, "--remove-label", "ready-for-human"]).catch(
          () => {},
        );
        await runGh(["issue", "edit", String(number), "--repo", repo, "--remove-label", "needs-decision"]).catch(
          () => {},
        );
      });
      return { summary: `Handed #${number} back to Factory (ready-for-agent)` };
    }

    if (action === "mark-needs-decision") {
      if (trimmedNote) {
        await runGh(["issue", "comment", String(number), "--repo", repo, "--body", trimmedNote]);
      }
      await runGh(["issue", "edit", String(number), "--repo", repo, "--add-label", "needs-decision"]);
      await runGh(["issue", "edit", String(number), "--repo", repo, "--remove-label", "ready-for-human"]).catch(
        () => {},
      );
      return { summary: `Marked #${number} as needs-decision` };
    }

    if (action === "comment-only") {
      if (!trimmedNote) throw new Error("Write a note first to post a comment.");
      await runGh(["issue", "comment", String(number), "--repo", repo, "--body", trimmedNote]);
      return { summary: `Posted comment on #${number}` };
    }

    if (action === "close-issue") {
      const args = ["issue", "close", String(number), "--repo", repo];
      if (trimmedNote) args.push("--comment", trimmedNote);
      await runGh(args);
      return { summary: `Closed #${number}` };
    }

    if (action === "skip") {
      return { summary: `Deferred #${number} (no GitHub changes)` };
    }
  }

  if (itemType === "pr") {
    if (action === "merge-pr") {
      if (trimmedNote) {
        await runGh(["pr", "comment", String(number), "--repo", repo, "--body", trimmedNote]);
      }
      await runGh(["pr", "merge", String(number), "--repo", repo, "--squash", "--delete-branch"]);
      return { summary: `Squash-merged PR #${number}` };
    }

    if (action === "request-changes") {
      if (!trimmedNote) throw new Error("Add a note explaining what should change.");
      await runGh(["pr", "comment", String(number), "--repo", repo, "--body", trimmedNote]);
      return { summary: `Posted feedback on PR #${number}` };
    }

    if (action === "close-pr") {
      const args = ["pr", "close", String(number), "--repo", repo];
      if (trimmedNote) args.push("--comment", trimmedNote);
      await runGh(args);
      return { summary: `Closed PR #${number}` };
    }

    if (action === "skip") {
      return { summary: `Deferred PR #${number} (no GitHub changes)` };
    }
  }

  throw new Error(`Unsupported action "${action}" for ${itemType}`);
}

async function askAboutCard({ card, detail, question, backend }) {
  const contextParts = [
    `Item: ${card.itemType.toUpperCase()} ${card.repo}#${card.number}`,
    `Title: ${card.title}`,
    `Labels: ${(card.labels || []).join(", ") || "none"}`,
  ];
  if (card.handbackComment) contextParts.push(`Factory note: ${card.handbackComment}`);
  if (detail?.body) contextParts.push(`\nBody:\n${String(detail.body).slice(0, 8000)}`);
  if (Array.isArray(detail?.comments) && detail.comments.length) {
    const recent = detail.comments.slice(-5).map((c) => {
      const who = c.author?.login || "unknown";
      return `[${who}]: ${String(c.body || "").slice(0, 1200)}`;
    });
    contextParts.push(`\nRecent comments:\n${recent.join("\n---\n")}`);
  }
  if (detail?.diffPreview) {
    contextParts.push(`\nPR Diff preview:\n${detail.diffPreview.slice(0, 6000)}`);
  }

  const prompt = `${contextParts.join("\n")}\n\nOmar's question:\n${question}`;
  const sys =
    "You are Omar's concise engineering co-pilot inside Factory Loop. Give crisp, opinionated, high-signal answers (verdict first, key tradeoffs/risks, recommended next click). Never pad or flatter.";

  if (backend === "codex") {
    const dir = await mkdtemp(join(tmpdir(), "factory-loop-"));
    const output = join(dir, "reply.txt");
    try {
      const call = execFileAsync(
        "codex",
        [
          "exec",
          "-c",
          'approval_policy="never"',
          "-c",
          'service_tier="priority"',
          "--skip-git-repo-check",
          "--ephemeral",
          "-s",
          "read-only",
          "-o",
          output,
          "-",
        ],
        { cwd: dir, timeout: 90_000, maxBuffer: 8 * 1024 * 1024 },
      );
      // An early process exit can close stdin before the prompt is written.
      call.child.stdin.on("error", () => {});
      call.child.stdin.end(sys + "\n\n" + prompt);
      await call;
      const reply = (await readFile(output, "utf8")).trim();
      if (!reply) throw new Error("Codex returned an empty reply.");
      return reply;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(
      "claude",
      ["-p", prompt, "--output-format", "json", "--append-system-prompt", sys, "--allowedTools", ""],
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error if process already exited.
      }
      reject(new Error("Claude timed out."));
    }, 90_000);
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout.trim());
        if (parsed.is_error) return reject(new Error(parsed.result || stderr || `Exit ${code}`));
        return resolve(String(parsed.result || "").trim());
      } catch {
        if (code === 0 && stdout.trim()) return resolve(stdout.trim());
        return reject(new Error(stderr.trim() || stdout.trim() || `Claude exited ${code}`));
      }
    });
  });
}

export async function startFactoryLoop({
  port = 4391,
  host = "127.0.0.1",
  statusUrl = DEFAULT_STATUS_URL,
  owner = DEFAULT_OWNER,
  openBrowser = true,
} = {}) {
  const htmlPath = new URL("./factory-loop.html", import.meta.url);
  const app = express();
  app.use(express.json({ limit: "4mb" }));

  const detailCache = new Map();
  /** @type {Array<{ ts: string, itemType: string, repo: string, number: number, action: string, summary: string, url: string }>} */
  const actionLog = [];
  let lastSnapshot = null;

  async function refreshAll() {
    const [statusRes, ghQueue] = await Promise.all([fetchFactoryStatus(statusUrl), fetchGithubQueue(owner)]);
    const built = buildCards({ statusPayload: statusRes.data, ghQueue });
    lastSnapshot = {
      fetchedAt: new Date().toISOString(),
      statusUrl,
      owner,
      statusError: statusRes.error,
      ghErrors: ghQueue.errors,
      actionLog,
      ...built,
    };
    return lastSnapshot;
  }

  app.get("/", async (_req, res, next) => {
    try {
      const html = await readFile(htmlPath, "utf8");
      res.type("text/html; charset=utf-8").send(html);
    } catch (err) {
      next(err);
    }
  });

  const pwaIcons = {
    "/apple-touch-icon.png": new URL("./pwa/runsheet-180.png", import.meta.url),
    "/icon-192.png": new URL("./pwa/runsheet-192.png", import.meta.url),
    "/icon-512.png": new URL("./pwa/runsheet-512.png", import.meta.url),
  };

  for (const [route, fileUrl] of Object.entries(pwaIcons)) {
    app.get(route, async (_req, res, next) => {
      try {
        const buf = await readFile(fileUrl);
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.type("image/png").send(buf);
      } catch (err) {
        next(err);
      }
    });
  }

  app.get("/manifest.webmanifest", (_req, res) => {
    res.type("application/manifest+json").json({
      name: "Runsheet",
      short_name: "Runsheet",
      description: "They sprint. You flow. Live GitHub and Factory decision deck.",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#f7f5f0",
      theme_color: "#faf8f3",
      icons: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      ],
    });
  });

  app.get("/api/loop", async (req, res) => {
    try {
      if (req.query.activity === "1") return res.json({ actionLog, tailscaleUrl });
      const force = req.query.refresh === "1" || !lastSnapshot;
      const data = force ? await refreshAll() : lastSnapshot;
      res.json({ ...data, tailscaleUrl });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/detail", async (req, res) => {
    try {
      const itemType = req.query.type === "pr" ? "pr" : "issue";
      const repo = String(req.query.repo || "").trim();
      const number = Number(req.query.number);
      if (!repo || !Number.isInteger(number) || number <= 0) {
        return res.status(400).json({ error: "Valid repo and number are required." });
      }
      const cacheKey = `${itemType}:${repo}#${number}`;
      const cached = detailCache.get(cacheKey);
      if (cached && req.query.refresh !== "1" && Date.now() - cached.at < 60_000) {
        return res.json(cached.data);
      }
      const data = await fetchItemDetail(itemType, repo, number);
      detailCache.set(cacheKey, { at: Date.now(), data });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/action", async (req, res) => {
    try {
      const { itemType, repo, number, action, note } = req.body || {};
      if (!repo || !number || !action) {
        return res.status(400).json({ error: "Missing repo, number, or action." });
      }
      const result = await executeAction({ itemType, repo, number: Number(number), action, note });
      detailCache.delete(`${itemType}:${repo}#${number}`);
      const logEntry = {
        ts: new Date().toISOString(),
        itemType,
        repo,
        number: Number(number),
        action,
        summary: result.summary,
        url: `https://github.com/${repo}/${itemType === "pr" ? "pull" : "issues"}/${number}`,
      };
      if (action !== "skip") actionLog.unshift(logEntry);
      res.json({ ok: true, ...result, actionLog });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/ask", async (req, res) => {
    try {
      const { card, question, backend = "codex" } = req.body || {};
      if (!["codex", "claude"].includes(backend)) return res.status(400).json({ error: "Unknown Co-Pilot backend." });
      if (!card || !question) return res.status(400).json({ error: "card and question required." });
      const cacheKey = `${card.itemType}:${card.repo}#${card.number}`;
      let detail = detailCache.get(cacheKey)?.data;
      if (!detail) {
        detail = await fetchItemDetail(card.itemType, card.repo, card.number);
        detailCache.set(cacheKey, { at: Date.now(), data: detail });
      }
      const reply = await askAboutCard({ card, detail, question, backend });
      res.json({ ok: true, reply });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const servers = [];
  const primaryServer = http.createServer(app);
  let boundPort = port;
  let tailscaleUrl = null;
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const listening = () => {
          primaryServer.off("error", failed);
          resolve();
        };
        function failed(error) {
          primaryServer.off("listening", listening);
          reject(error);
        }
        primaryServer.once("error", failed);
        primaryServer.once("listening", listening);
        primaryServer.listen(boundPort, host);
      });
      break;
    } catch (error) {
      if (error.code !== "EADDRINUSE" || attempt >= 20 || boundPort >= 65535) throw error;
      boundPort++;
    }
  }
  boundPort = /** @type {import("node:net").AddressInfo} */ (primaryServer.address()).port;
  servers.push(primaryServer);

  if (host === "127.0.0.1") {
    const ts = await detectTailscale().catch(() => null);
    if (ts && ts.ipv4 && ts.magicDnsName) {
      try {
        const tsServer = http.createServer(app);
        await new Promise((resolve, reject) => {
          tsServer.once("error", reject);
          tsServer.listen(boundPort, ts.ipv4, () => resolve());
        });
        servers.push(tsServer);
        tailscaleUrl = `http://${ts.magicDnsName}:${boundPort}/`;
      } catch {
        // Tailscale listener is best-effort; loopback still works.
      }
    }
  }

  const url = `http://${host}:${boundPort}/`;
  if (openBrowser) open(url).catch(() => {});

  return {
    url,
    tailscaleUrl,
    port: boundPort,
    server: primaryServer,
    close: async () => {
      await Promise.all(servers.map((s) => new Promise((resolve) => s.close(() => resolve()))));
    },
  };
}
