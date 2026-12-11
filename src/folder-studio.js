import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";

import chokidar from "chokidar";
import express from "express";
import open from "open";
import { WebSocketServer } from "ws";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([".git", "node_modules", ".lavish", "__pycache__", ".Trash", ".tmp"]);
const MAX_SCAN_DEPTH = 4;
const MAX_FILES = 400;
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_ENDPOINT_CONTEXT_CHARS = 48_000;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif"]);
const DOC_EXTS = new Set([".docx", ".doc", ".rtf", ".odt", ".rtfd"]);
const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
const DATA_EXTS = new Set([".csv", ".tsv"]);
const TEXT_EXTS = new Set([
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".css",
  ".js",
  ".ts",
  ".py",
  ".sh",
  ".log",
]);

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const STUDIO_SYSTEM_PROMPT = [
  "You are a warm, clear, practical studio collaborator helping the user explore, understand, compare, and make decisions about the files inside their current folder.",
  "Speak in plain, friendly, well-structured prose (never coding-CLI jargon unless the user is asking about code).",
  "Always inspect the actual files in the folder before answering questions about them.",
  "When referencing a file, wrap its relative filename in backticks (for example `budget.csv` or `floorplan.png`) so the interface can link straight to it.",
  "Keep answers concise and easy to scan with short headings or bullets when helpful.",
].join(" ");

function classifyExt(ext) {
  const e = ext.toLowerCase();
  if (IMAGE_EXTS.has(e)) return "image";
  if (e === ".pdf") return "pdf";
  if (MARKDOWN_EXTS.has(e)) return "markdown";
  if (DATA_EXTS.has(e)) return "data";
  if (e === ".html" || e === ".htm") return "html";
  if (DOC_EXTS.has(e)) return "doc";
  if (TEXT_EXTS.has(e)) return "text";
  return "other";
}

function isHiddenName(name) {
  return name.startsWith(".") || name === "Icon\r";
}

async function resolveInsideRoot(rootReal, relPath) {
  const cleaned = String(relPath || "")
    .replaceAll("\\", "/")
    .replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) return null;
  const candidate = path.resolve(rootReal, cleaned);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + path.sep)) return null;
  try {
    const targetReal = await realpath(candidate);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) return null;
    return targetReal;
  } catch {
    return null;
  }
}

async function scanFolder(rootReal) {
  const files = [];
  async function walk(dir, depth) {
    if (depth > MAX_SCAN_DEPTH || files.length >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    for (const entry of entries) {
      if (files.length >= MAX_FILES) break;
      if (isHiddenName(entry.name)) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const full = path.join(dir, entry.name);
        let st;
        try {
          st = await stat(full);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        const relPath = path.relative(rootReal, full).replaceAll("\\", "/");
        const ext = path.extname(entry.name).toLowerCase();
        const folder = path.dirname(relPath) === "." ? "" : path.dirname(relPath);
        files.push({
          relPath,
          name: entry.name,
          folder,
          ext,
          kind: classifyExt(ext),
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
    }
  }
  await walk(rootReal, 0);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function parseCsvRows(text, delimiter = ",", maxRows = 120) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
      if (rows.length >= maxRows) break;
    } else {
      field += ch;
    }
  }
  if (rows.length < maxRows && (field !== "" || row.length > 0)) {
    row.push(field);
    if (row.some((cell) => cell !== "")) rows.push(row);
  }
  return rows;
}

async function extractReadableText(fullPath, kind) {
  if (kind === "doc" && process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("/usr/bin/textutil", ["-convert", "txt", "-stdout", fullPath], {
        maxBuffer: 4 * 1024 * 1024,
        timeout: 10_000,
      });
      return stdout.slice(0, MAX_TEXT_PREVIEW_BYTES);
    } catch {
      return null;
    }
  }
  if (kind === "markdown" || kind === "text" || kind === "data" || kind === "html") {
    try {
      const buf = await readFile(fullPath);
      return buf.subarray(0, MAX_TEXT_PREVIEW_BYTES).toString("utf8");
    } catch {
      return null;
    }
  }
  return null;
}

async function sanitizeUniqueDest(rootReal, filename) {
  const base =
    path
      .basename(String(filename || "file"))
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/\p{Cc}/gu, "_")
      .trim() || "untitled";
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let candidate = path.join(rootReal, base);
  let n = 1;
  while (true) {
    try {
      await stat(candidate);
      candidate = path.join(rootReal, `${stem} (${n})${ext}`);
      n++;
    } catch {
      return candidate;
    }
  }
}

async function runClaudeTurn({ rootReal, prompt, sessionId, allowWrite, model }) {
  const tools = allowWrite ? "Read,Glob,Grep,Write" : "Read,Glob,Grep";
  const args = [
    "-p",
    prompt,
    "--output-format",
    "json",
    "--allowedTools",
    tools,
    "--permission-mode",
    allowWrite ? "acceptEdits" : "default",
    "--append-system-prompt",
    STUDIO_SYSTEM_PROMPT,
  ];
  if (sessionId) {
    args.push("--resume", sessionId);
  }
  if (model) {
    args.push("--model", model);
  }

  return await new Promise((resolve, reject) => {
    const child = spawn("claude", args, {
      cwd: rootReal,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error if process already exited.
      }
      reject(new Error("Claude Code timed out after 3 minutes."));
    }, 180_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      reject(
        new Error(
          code === "ENOENT"
            ? "Could not find the `claude` CLI on PATH. Switch to Local Endpoint in Settings or install Claude Code."
            : err.message,
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.is_error) {
            return reject(new Error(parsed.result || stderr.trim() || `Claude Code exited with code ${code}`));
          }
          return resolve({
            reply: String(parsed.result || "").trim() || "(No reply returned.)",
            sessionId: parsed.session_id || sessionId || null,
            model: parsed.model || model || "claude-code",
          });
        } catch {
          if (code === 0) {
            return resolve({ reply: trimmed, sessionId: sessionId || null, model: model || "claude-code" });
          }
        }
      }
      reject(new Error(stderr.trim() || trimmed || `Claude Code exited with code ${code}`));
    });
  });
}

async function runLocalEndpointTurn({
  rootReal,
  files,
  history,
  userMessage,
  focusedFiles,
  pins,
  endpointUrl,
  model,
  apiKey,
}) {
  const base = String(endpointUrl || "").replace(/\/+$/, "");
  if (!base) throw new Error("Set a Local Endpoint URL in Settings first (e.g. http://127.0.0.1:11434/v1).");

  const manifestLines = files.slice(0, 120).map((f) => `- ${f.relPath} (${f.kind}, ${Math.round(f.size / 1024)} KB)`);
  const prioritized = [
    ...focusedFiles,
    ...files
      .filter((f) => !focusedFiles.includes(f.relPath) && ["markdown", "text", "data", "doc"].includes(f.kind))
      .slice(0, 8)
      .map((f) => f.relPath),
  ];

  let contextBudget = MAX_ENDPOINT_CONTEXT_CHARS;
  const excerpts = [];
  for (const rel of prioritized) {
    if (contextBudget <= 0) break;
    const entry = files.find((f) => f.relPath === rel);
    if (!entry) continue;
    const full = await resolveInsideRoot(rootReal, rel);
    if (!full) continue;
    const text = await extractReadableText(full, entry.kind);
    if (!text) continue;
    const slice = text.slice(0, Math.min(12_000, contextBudget));
    contextBudget -= slice.length;
    excerpts.push(`### File: ${rel}\n${slice}`);
  }

  const systemContent = [
    STUDIO_SYSTEM_PROMPT,
    `\nFolder contents (${files.length} files):\n${manifestLines.join("\n") || "(empty folder)"}`,
    excerpts.length ? `\nReadable file excerpts:\n${excerpts.join("\n\n")}` : "",
  ].join("\n");

  const messages = [{ role: "system", content: systemContent }];
  for (const m of history.slice(-14)) {
    messages.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.content });
  }
  let enrichedUser = userMessage;
  if (focusedFiles.length) {
    enrichedUser = `[Focused files: ${focusedFiles.join(", ")}]\n${enrichedUser}`;
  }
  if (pins.length) {
    const pinLines = pins.map((p, i) => `Pin #${i + 1} on ${p.file} (${p.x}%, ${p.y}%): ${p.note || "(marked)"}`);
    enrichedUser += `\n\nVisual pins placed by user:\n${pinLines.join("\n")}`;
  }
  messages.push({ role: "user", content: enrichedUser });

  const headers = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: model || "default",
        messages,
        temperature: 0.4,
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Endpoint error (${res.status}): ${text.slice(0, 260)}`);
    }
    const data = JSON.parse(text);
    const reply = data?.choices?.[0]?.message?.content?.trim();
    if (!reply) throw new Error("Local endpoint returned an empty response.");
    return { reply, sessionId: null, model: data.model || model || "local-endpoint" };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * @param {{
 *   dir?: string,
 *   port?: number,
 *   host?: string,
 *   backend?: string,
 *   endpointUrl?: string,
 *   model?: string,
 *   apiKey?: string,
 *   openBrowser?: boolean,
 * }} [options]
 */
export async function startFolderStudio({
  dir = "",
  port = 4390,
  host = "127.0.0.1",
  backend = "claude",
  endpointUrl = "",
  model = "",
  apiKey = "",
  openBrowser = true,
} = {}) {
  let rootReal = await realpath(path.resolve(dir || process.cwd()));
  const rootStat = await stat(rootReal);
  if (!rootStat.isDirectory()) {
    throw new Error(`Not a directory: ${rootReal}`);
  }

  const uiHtmlPath = new URL("./folder-studio.html", import.meta.url);
  const app = express();
  app.use(express.json({ limit: "50mb" }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/ws" });

  let config = {
    backend: backend === "endpoint" ? "endpoint" : "claude",
    endpointUrl: endpointUrl || process.env.LAVISH_ENDPOINT_URL || "http://127.0.0.1:11434/v1",
    model: model || process.env.LAVISH_MODEL || "",
    apiKey: apiKey || process.env.LAVISH_ENDPOINT_API_KEY || "",
    allowWrite: false,
  };

  let claudeSessionId = null;
  let chatHistory = [];
  let cachedFiles = await scanFolder(rootReal);
  let watcher = null;
  let watchTimer = null;

  function broadcast(payload) {
    const raw = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(raw);
    }
  }

  async function refreshFiles() {
    cachedFiles = await scanFolder(rootReal);
    broadcast({ type: "files", rootName: path.basename(rootReal), rootPath: rootReal, files: cachedFiles });
  }

  function startWatcher() {
    if (watcher) {
      watcher.close().catch(() => {});
    }
    watcher = chokidar.watch(rootReal, {
      ignored: /(^|[/\\])\..|node_modules|\.git/,
      ignoreInitial: true,
      depth: MAX_SCAN_DEPTH,
      awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 100 },
    });
    const scheduleRefresh = () => {
      clearTimeout(watchTimer);
      watchTimer = setTimeout(() => {
        refreshFiles().catch(() => {});
      }, 220);
    };
    watcher.on("all", scheduleRefresh);
  }

  startWatcher();

  app.get("/", async (_req, res, next) => {
    try {
      const html = await readFile(uiHtmlPath, "utf8");
      res.type("text/html; charset=utf-8").send(html);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/state", async (_req, res) => {
    cachedFiles = await scanFolder(rootReal);
    res.json({
      rootName: path.basename(rootReal),
      rootPath: rootReal,
      files: cachedFiles,
      history: chatHistory,
      config: {
        backend: config.backend,
        endpointUrl: config.endpointUrl,
        model: config.model,
        hasApiKey: Boolean(config.apiKey),
        allowWrite: config.allowWrite,
      },
      platform: process.platform,
    });
  });

  app.post("/api/config", (req, res) => {
    const body = req.body || {};
    if (body.backend === "claude" || body.backend === "endpoint") config.backend = body.backend;
    if (typeof body.endpointUrl === "string") config.endpointUrl = body.endpointUrl.trim();
    if (typeof body.model === "string") config.model = body.model.trim();
    if (typeof body.apiKey === "string") config.apiKey = body.apiKey.trim();
    if (typeof body.allowWrite === "boolean") config.allowWrite = body.allowWrite;
    res.json({
      ok: true,
      config: {
        backend: config.backend,
        endpointUrl: config.endpointUrl,
        model: config.model,
        hasApiKey: Boolean(config.apiKey),
        allowWrite: config.allowWrite,
      },
    });
  });

  app.get("/api/endpoint/models", async (req, res) => {
    const base = String(req.query.url || config.endpointUrl || "").replace(/\/+$/, "");
    if (!base) return res.json({ models: [] });
    try {
      /** @type {Record<string, string>} */
      const headers = {};
      if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
      const r = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(4000) });
      if (!r.ok) return res.json({ models: [], error: `HTTP ${r.status}` });
      const data = await r.json();
      const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
      res.json({ models });
    } catch (err) {
      res.json({ models: [], error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/folder/pick", async (_req, res) => {
    if (process.platform !== "darwin") {
      return res.status(400).json({ error: "Native folder picker is macOS-only. Pass a folder path instead." });
    }
    try {
      const { stdout } = await execFileAsync("osascript", [
        "-e",
        'POSIX path of (choose folder with prompt "Choose a folder to open in Folder Studio")',
      ]);
      const chosen = stdout.trim();
      if (!chosen) return res.json({ cancelled: true });
      rootReal = await realpath(chosen);
      claudeSessionId = null;
      chatHistory = [];
      startWatcher();
      await refreshFiles();
      res.json({
        ok: true,
        rootName: path.basename(rootReal),
        rootPath: rootReal,
        files: cachedFiles,
      });
    } catch (err) {
      const msg = String(err?.stderr || err?.message || "");
      if (msg.includes("-128") || msg.toLowerCase().includes("cancel")) {
        return res.json({ cancelled: true });
      }
      res.status(500).json({ error: msg || "Could not open folder picker." });
    }
  });

  app.post("/api/folder/set", async (req, res) => {
    try {
      const nextDir = String(req.body?.path || "").trim();
      if (!nextDir) return res.status(400).json({ error: "Folder path is required." });
      const resolved = await realpath(path.resolve(nextDir.replace(/^~(?=\/|$)/, process.env.HOME || "")));
      const st = await stat(resolved);
      if (!st.isDirectory()) return res.status(400).json({ error: "Path is not a folder." });
      rootReal = resolved;
      claudeSessionId = null;
      chatHistory = [];
      startWatcher();
      await refreshFiles();
      res.json({
        ok: true,
        rootName: path.basename(rootReal),
        rootPath: rootReal,
        files: cachedFiles,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/file/raw", async (req, res) => {
    const rel = String(req.query.path || "");
    const full = await resolveInsideRoot(rootReal, rel);
    if (!full) return res.status(404).send("File not found");
    const ext = path.extname(full).toLowerCase();
    res.setHeader("Content-Type", MIME_BY_EXT[ext] || "application/octet-stream");
    res.setHeader("Content-Disposition", "inline");
    createReadStream(full).pipe(res);
  });

  app.get("/api/file/preview", async (req, res) => {
    const rel = String(req.query.path || "");
    const full = await resolveInsideRoot(rootReal, rel);
    if (!full) return res.status(404).json({ error: "File not found" });
    const ext = path.extname(full).toLowerCase();
    const kind = classifyExt(ext);
    if (kind === "data") {
      const text = (await extractReadableText(full, kind)) || "";
      const rows = parseCsvRows(text, ext === ".tsv" ? "\t" : ",");
      return res.json({ kind, rows, truncated: text.length >= MAX_TEXT_PREVIEW_BYTES });
    }
    const text = await extractReadableText(full, kind);
    res.json({
      kind,
      text: text ?? "",
      readable: text !== null,
      truncated: Boolean(text && text.length >= MAX_TEXT_PREVIEW_BYTES),
    });
  });

  app.post("/api/files/upload", async (req, res) => {
    try {
      const items = Array.isArray(req.body?.files) ? req.body.files : [];
      if (!items.length) return res.status(400).json({ error: "No files provided." });
      const saved = [];
      for (const item of items) {
        const buf = Buffer.from(String(item.base64 || ""), "base64");
        if (buf.length > MAX_UPLOAD_BYTES) {
          return res.status(413).json({ error: `${item.name} exceeds 40 MB limit.` });
        }
        const dest = await sanitizeUniqueDest(rootReal, item.name);
        await writeFile(dest, buf);
        saved.push(path.relative(rootReal, dest).replaceAll("\\", "/"));
      }
      await refreshFiles();
      res.json({ ok: true, saved });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/notes/save", async (req, res) => {
    try {
      const title = String(req.body?.title || "Studio Note").trim();
      const content = String(req.body?.content || "").trim();
      if (!content) return res.status(400).json({ error: "Empty note." });
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 48);
      const stamp = new Date().toISOString().slice(0, 10);
      const dest = await sanitizeUniqueDest(rootReal, `${stamp}-${slug || "studio-note"}.md`);
      await writeFile(dest, `# ${title}\n\n${content}\n`, "utf8");
      await refreshFiles();
      res.json({ ok: true, relPath: path.relative(rootReal, dest).replaceAll("\\", "/") });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/chat/reset", (_req, res) => {
    claudeSessionId = null;
    chatHistory = [];
    res.json({ ok: true });
  });

  app.post("/api/chat", async (req, res) => {
    try {
      const message = String(req.body?.message || "").trim();
      const focusedFiles = Array.isArray(req.body?.focusedFiles) ? req.body.focusedFiles.map(String) : [];
      const pins = Array.isArray(req.body?.pins) ? req.body.pins : [];
      if (!message) return res.status(400).json({ error: "Message is required." });

      cachedFiles = await scanFolder(rootReal);
      const userEntry = {
        id: `u-${Date.now()}`,
        role: "user",
        content: message,
        focusedFiles,
        pins,
        ts: Date.now(),
      };
      chatHistory.push(userEntry);

      let promptForClaude = message;
      if (focusedFiles.length) {
        promptForClaude = `Focus specifically on these files in the folder: ${focusedFiles.map((f) => `\`${f}\``).join(", ")}.\n\nUser request:\n${message}`;
      }
      if (pins.length) {
        const pinLines = pins.map(
          (p, i) => `- Pin #${i + 1} on \`${p.file}\` at (${p.x}%, ${p.y}%): ${p.note || "marked area"}`,
        );
        promptForClaude += `\n\nThe user placed visual pins on the image:\n${pinLines.join("\n")}`;
      }

      let result;
      if (config.backend === "claude") {
        result = await runClaudeTurn({
          rootReal,
          prompt: promptForClaude,
          sessionId: claudeSessionId,
          allowWrite: config.allowWrite,
          model: config.model,
        });
        if (result.sessionId) claudeSessionId = result.sessionId;
      } else {
        result = await runLocalEndpointTurn({
          rootReal,
          files: cachedFiles,
          history: chatHistory.slice(0, -1),
          userMessage: message,
          focusedFiles,
          pins,
          endpointUrl: config.endpointUrl,
          model: config.model,
          apiKey: config.apiKey,
        });
      }

      const assistantEntry = {
        id: `a-${Date.now()}`,
        role: "assistant",
        content: result.reply,
        model: result.model,
        backend: config.backend,
        ts: Date.now(),
      };
      chatHistory.push(assistantEntry);
      res.json({ ok: true, message: assistantEntry });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  let boundPort = port;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(boundPort, host);
      });
      break;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === "EADDRINUSE" && attempt < 19) {
        boundPort += 1;
        continue;
      }
      throw err;
    }
  }

  const url = `http://${host}:${boundPort}/`;
  if (openBrowser) {
    open(url).catch(() => {});
  }

  return {
    url,
    port: boundPort,
    server,
    close: async () => {
      if (watcher) await watcher.close();
      wss.close();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
