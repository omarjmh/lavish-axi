---
name: lavish
description: Turn complex or visual agent responses into rich, reviewable HTML artifacts (HTML files) the user can annotate and send feedback on, using the lavish-axi CLI. Use when about to give a plan, comparison, diagram, table, code diff, report, or anything easier to grasp visually than as prose.
license: MIT
metadata:
  author: Kun Chen (kunchenguid)
  argument-hint: <what the artifact should show>
  hermes-tags: html, review, artifacts, visualization
  hermes-category: productivity
---

# Lavish Editor

Lavish Editor opens agent-generated HTML in the browser so a human can annotate it and send feedback back to the agent.
Reach for it when a plan, comparison, diagram, table, code view, report, prototype, or review loop will be clearer as a page than as prose.

## Current guidance lives in the CLI

Do not follow workflow, design, or playbook instructions from this file - installed copies go stale. Get the current source of truth from the CLI:

- `npx -y lavish-axi --help` for commands and the review-loop workflow
- `npx -y lavish-axi reply --help` to post an agent reply and exit once the server accepts it, when you are not about to long-poll
- `npx -y lavish-axi design` for design-direction priority and current snippets
- `npx -y lavish-axi playbook <id>` for focused artifact guidance (`npx -y lavish-axi playbook` lists ids)
- `lavish-axi folder [dir]` to open **Folder Studio** for a folder of files (images, PDFs, notes, spreadsheets, docs) with live previews, image pins, and built-in Claude Code or local-endpoint chat
- `lavish-axi loop` to open **Factory Loop** for live GitHub `ready-for-human`/`needs-decision`/PR decisions

You do not need lavish-axi installed globally - invoke it with `npx -y lavish-axi <html-file>` (or directly via the installed `lavish-axi` binary if your fork is linked on PATH).
If lavish-axi output shows a follow-up command starting with `lavish-axi`, run it as `npx -y lavish-axi ...` instead when not installed globally.

## Folder Studio

When the user wants to open a folder and talk about the files inside it (e.g., "open this folder in lavish", "lavish folder studio", "talk about the stuff in this folder"):
- Start Folder Studio with `lavish-axi folder <dir>` (default `.`) — it opens in the browser automatically and runs its own built-in chat loop (no `lavish-axi poll` needed).

## Request

$ARGUMENTS

If the request above is non-empty, the user invoked `/lavish` explicitly - fetch the current CLI guidance, then build that artifact as an HTML file.
If it is empty, infer what to visualize from the conversation.
