const state = {
  sessionId: null,
  status: null,
  selectedWikiId: null,
  busy: false,
};

const elements = {
  agentBadge: document.querySelector("#agentBadge"),
  kbBadge: document.querySelector("#kbBadge"),
  statusCards: document.querySelector("#statusCards"),
  wikiMeta: document.querySelector("#wikiMeta"),
  wikiPages: document.querySelector("#wikiPages"),
  wikiViewer: document.querySelector("#wikiViewer"),
  sampleQuestions: document.querySelector("#sampleQuestions"),
  sessionHint: document.querySelector("#sessionHint"),
  messages: document.querySelector("#messages"),
  askForm: document.querySelector("#askForm"),
  questionInput: document.querySelector("#questionInput"),
  submitBtn: document.querySelector("#submitBtn"),
  errorText: document.querySelector("#errorText"),
  refreshBtn: document.querySelector("#refreshBtn"),
  resetBtn: document.querySelector("#resetBtn"),
  messageTemplate: document.querySelector("#messageTemplate"),
  hubPanel: document.querySelector("#hubPanel"),
  panelDivider: document.querySelector("#panelDivider"),
  previewPanel: document.querySelector("#previewPanel"),
};

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatDate(value) {
  if (!value) return "未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未知";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function markdownToHtml(markdown) {
  const lines = markdown.split(/\r?\n/);
  const html = [];
  let inList = false;
  let inCode = false;

  function closeList() {
    if (inList) {
      html.push("</ul>");
      inList = false;
    }
  }

  for (const line of lines) {
    if (line.startsWith("```")) {
      closeList();
      if (inCode) {
        html.push("</code></pre>");
      } else {
        html.push("<pre><code>");
      }
      inCode = !inCode;
      continue;
    }

    if (inCode) {
      html.push(`${escapeHtml(line)}\n`);
      continue;
    }

    if (line.startsWith("# ")) {
      closeList();
      html.push(`<h1>${escapeHtml(line.slice(2))}</h1>`);
    } else if (line.startsWith("## ")) {
      closeList();
      html.push(`<h2>${escapeHtml(line.slice(3))}</h2>`);
    } else if (line.startsWith("### ")) {
      closeList();
      html.push(`<h3>${escapeHtml(line.slice(4))}</h3>`);
    } else if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) {
        html.push("<ul>");
        inList = true;
      }
      html.push(`<li>${escapeHtml(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
    } else if (line.trim().startsWith("|")) {
      closeList();
      html.push(`<pre class="markdown-table">${escapeHtml(line)}</pre>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      html.push(`<p>${escapeHtml(line)}</p>`);
    }
  }

  closeList();
  if (inCode) html.push("</code></pre>");
  return html.join("");
}

function currentTimeLabel() {
  return new Date().toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function setBusy(busy) {
  state.busy = busy;
  elements.submitBtn.disabled = busy;
  elements.questionInput.disabled = busy;
}

function setError(message = "") {
  elements.errorText.textContent = message;
}

function updateSessionHint() {
  const agent = state.status?.agent;
  const configuredText = agent?.configured
    ? `DeepSeek 已配置（${agent.apiKeySource === "file" ? "从本地文件自动读取" : "环境变量"}）`
    : "DeepSeek 未配置";
  const sessionText = state.sessionId ? `会话 ${state.sessionId.slice(0, 8)}` : "新会话";
  elements.sessionHint.textContent = `Agent 模式 · ${configuredText} · ${sessionText}`;
}

function renderStatus() {
  const { statusCards, sampleQuestions, agentBadge, kbBadge } = elements;
  const status = state.status;
  if (!status) return;

  const configured = status.agent?.configured;
  const initialized = status.kb?.initialized !== false;
  const wikiReady = status.wiki?.pageCount > 0;
  agentBadge.textContent = configured
    ? `Agent: ${status.agent.provider} / ${status.agent.model}`
    : "Agent: 未配置";
  agentBadge.className = `top-badge ${configured ? "" : "is-warning"}`.trim();

  kbBadge.textContent = initialized
    ? `KB: ${status.kb.fileCount} 份报表 / ${status.kb.datasetCount} 个数据集`
    : "KB: 尚未构建";
  kbBadge.className = `top-badge ${initialized ? "" : "is-warning"}`.trim();

  statusCards.innerHTML = `
    <div class="card capability-card ${initialized ? "ready" : "pending"}">
      <div class="card-title-row">
        <h3>① 报表知识库</h3>
        <span class="mini-badge">${initialized ? "已构建" : "待构建"}</span>
      </div>
      <p>${status.kb.fileCount} 份报表，${status.kb.datasetCount} 个数据集，${status.kb.aliasCount} 个别名。</p>
      <p class="muted">${initialized ? escapeHtml(status.kb.kbDir) : "请先运行 npm run kb:build，或直接运行 npm run kb:curate 自动构建。"}</p>
    </div>
    <div class="card capability-card ${wikiReady ? "ready" : "pending"}">
      <div class="card-title-row">
        <h3>② Agent Wiki</h3>
        <span class="mini-badge">${wikiReady ? `${status.wiki.pageCount} 页` : "待生成"}</span>
      </div>
      <p>${wikiReady ? "已接入 kb/wiki，可预览总览、主体、模板、指标和演示脚本。" : "还没有 wiki 页面。"}</p>
      <p class="muted">${wikiReady ? escapeHtml(status.wiki.wikiDir) : "运行 npm run kb:curate 生成 Agent Wiki。"}</p>
    </div>
    <div class="card capability-card ${configured ? "ready" : "pending"}">
      <div class="card-title-row">
        <h3>③ 问数 Agent</h3>
        <span class="mini-badge">${configured ? "可演示" : "未配置"}</span>
      </div>
      <p>${escapeHtml(status.agent.provider)} / ${escapeHtml(status.agent.model)}</p>
      <p class="muted">${configured ? "支持流式回答和 cell/range provenance。" : "缺少 DeepSeek API 配置，Agent 模式会报错。"}</p>
    </div>
  `;

  renderWikiPanel(status.wiki);

  sampleQuestions.innerHTML = "";
  for (const question of status.sampleQuestions || []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chip";
    button.textContent = question;
    button.addEventListener("click", () => {
      elements.questionInput.value = question;
      elements.questionInput.focus();
    });
    sampleQuestions.appendChild(button);
  }

  updateSessionHint();
}

function renderWikiPanel(wiki) {
  if (!wiki || !wiki.exists || !wiki.pages?.length) {
    elements.wikiMeta.textContent = "未生成";
    elements.wikiPages.innerHTML = "";
    elements.wikiViewer.innerHTML = `
      <p class="muted">尚未发现 <code>kb/wiki</code> 页面。</p>
      <p class="muted">运行 <code>npm run kb:curate</code> 后，这里会展示 Agent 生成的 wiki。</p>
    `;
    return;
  }

  elements.wikiMeta.textContent = `${wiki.pageCount} 页`;
  elements.wikiPages.innerHTML = wiki.pages
    .map((page) => `
      <button class="wiki-page ${state.selectedWikiId === page.id ? "active" : ""}" data-wiki-id="${escapeHtml(page.id)}">
        <span>${escapeHtml(page.title)}</span>
        <small>${formatBytes(page.bytes)} · ${formatDate(page.updatedAt)}</small>
      </button>
    `)
    .join("");

  elements.wikiPages.querySelectorAll(".wiki-page").forEach((button) => {
    button.addEventListener("click", () => {
      loadWikiPage(button.dataset.wikiId);
    });
  });

  const selectedExists = wiki.pages.some((page) => page.id === state.selectedWikiId);
  if (!state.selectedWikiId || !selectedExists) {
    loadWikiPage(wiki.pages[0].id).catch((error) => {
      elements.wikiViewer.innerHTML = `<p class="error-text">${escapeHtml(error.message)}</p>`;
    });
  }
}

async function loadWikiPage(pageId) {
  if (!pageId) return;
  state.selectedWikiId = pageId;
  elements.wikiPages.querySelectorAll(".wiki-page").forEach((button) => {
    button.classList.toggle("active", button.dataset.wikiId === pageId);
  });
  elements.wikiViewer.innerHTML = `<p class="muted">正在读取 wiki 页面…</p>`;

  const response = await fetch(`/api/wiki/${encodeURIComponent(pageId)}`);
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "读取 wiki 页面失败");
  }

  elements.wikiViewer.innerHTML = `
    <div class="wiki-viewer-meta">
      <span>${escapeHtml(payload.page.fileName)}</span>
      <span>${formatBytes(payload.page.bytes)} · ${formatDate(payload.page.updatedAt)}</span>
    </div>
    <div class="markdown-preview">${markdownToHtml(payload.page.content)}</div>
  `;
}

function createMessage(role, html) {
  const fragment = elements.messageTemplate.content.cloneNode(true);
  const root = fragment.querySelector(".message");
  const metaNode = fragment.querySelector(".message-meta");
  const bodyNode = fragment.querySelector(".message-body");

  root.classList.add(role);
  metaNode.textContent = role === "user"
    ? `你 · ${currentTimeLabel()}`
    : `Report Agent · ${currentTimeLabel()}`;
  bodyNode.innerHTML = html;
  elements.messages.appendChild(fragment);
  elements.messages.scrollTop = elements.messages.scrollHeight;
  return { root, body: bodyNode };
}

function clearMessages() {
  elements.messages.innerHTML = `
    <div class="empty-state">
      <h3>会话已清空</h3>
      <p>请提问关于报表知识库的问题，例如：<br><code>2025年12月财务报表的总资产是多少？</code></p>
    </div>
  `;
}

function appendUserMessage(question) {
  createMessage("user", `<div class="message-copy">${escapeHtml(question)}</div>`);
}

function parseEventBlock(block) {
  const dataLines = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  return JSON.parse(dataLines.join("\n"));
}

function scrollBottom() {
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

// ── Timeline-based streaming ──────────────────────────────────────
// All content goes into ONE container in arrival order.
// Each text segment and each tool call is a separate child,
// so the visual order matches the event stream exactly:
//
//   [thinking indicator]
//   [text block 1]          ← first text_delta batch
//   [tool step 1]           ← tool_start
//   [text block 2]          ← text after tool
//   [tool step 2]           ← tool_start
//   [text block 3]          ← final answer
// ──────────────────────────────────────────────────────────────────

function createLiveAgentMessage() {
  const { body } = createMessage("assistant", `
    <div class="stream-timeline">
      <div class="stream-thinking">
        <span class="thinking-dot"></span>
        <span>Agent 正在思考…</span>
      </div>
    </div>
  `);

  const timeline = body.querySelector(".stream-timeline");
  const thinkingEl = body.querySelector(".stream-thinking");

  return {
    timeline,
    thinkingEl,
    thinkingRemoved: false,
    // Track the current "cursor" — new elements are inserted after this.
    // When text arrives, we accumulate into the current text block.
    // When a tool call starts, we create a new step and advance the cursor.
    // After a tool ends, the next text creates a fresh text block.
    currentTextEl: null,
    lastInsertedEl: thinkingEl,
    toolBlocks: new Map(), // toolCallId -> { wrapper, header, bodyEl }
  };
}

function removeThinking(live) {
  if (!live.thinkingRemoved && live.thinkingEl) {
    live.thinkingEl.remove();
    live.thinkingRemoved = true;
  }
}

function ensureTextBlock(live) {
  // Reuse the current text block if it's the last element in the timeline.
  // Otherwise create a new one after the last inserted element.
  if (live.currentTextEl && live.currentTextEl.nextSibling === null) {
    return live.currentTextEl;
  }
  removeThinking(live);
  const el = document.createElement("div");
  el.className = "stream-text message-copy";
  // Insert after lastInsertedEl, or append if lastInsertedEl is gone
  if (live.lastInsertedEl && live.lastInsertedEl.parentNode === live.timeline) {
    live.lastInsertedEl.after(el);
  } else {
    live.timeline.appendChild(el);
  }
  live.currentTextEl = el;
  live.lastInsertedEl = el;
  return el;
}

function appendText(live, delta) {
  const el = ensureTextBlock(live);
  el.textContent += delta || "";
  scrollBottom();
}

function addToolStep(live, step) {
  removeThinking(live);
  // Seal current text block — next text will create a fresh one
  live.currentTextEl = null;

  const toolName = step.toolName || "unknown";
  const wrapper = document.createElement("div");
  wrapper.className = "stream-step";

  const details = document.createElement("details");
  details.open = true; // expanded while running

  const summary = document.createElement("summary");
  summary.className = "stream-step-header";
  summary.innerHTML = `
    <span class="step-status running">running</span>
    <span class="stream-step-label">正在调用 <strong>${escapeHtml(toolName)}</strong></span>
  `;
  details.appendChild(summary);

  const bodyEl = document.createElement("div");
  bodyEl.className = "stream-step-body";
  bodyEl.style.display = "none";
  details.appendChild(bodyEl);

  wrapper.appendChild(details);

  // Insert after last element
  if (live.lastInsertedEl && live.lastInsertedEl.parentNode === live.timeline) {
    live.lastInsertedEl.after(wrapper);
  } else {
    live.timeline.appendChild(wrapper);
  }
  live.lastInsertedEl = wrapper;
  live.toolBlocks.set(step.toolCallId, { wrapper, details, summary, bodyEl });
  scrollBottom();
}

function updateToolStep(live, step) {
  const block = live.toolBlocks.get(step.toolCallId);
  if (!block) return;
  const { wrapper, details, summary, bodyEl } = block;

  if (step.status) {
    const statusEl = summary.querySelector(".step-status");
    statusEl.className = `step-status ${escapeHtml(step.status)}`;
    statusEl.textContent = step.status;

    if (step.status === "ok") {
      summary.querySelector(".stream-step-label").innerHTML =
        `已调用 <strong>${escapeHtml(step.toolName || "tool")}</strong>${step.preview ? " — " + escapeHtml(step.preview) : ""}`;
      wrapper.classList.add("done");
      details.open = false; // collapse on completion
    } else if (step.status === "error") {
      summary.querySelector(".stream-step-label").innerHTML =
        `调用失败 <strong>${escapeHtml(step.toolName || "tool")}</strong>`;
      wrapper.classList.add("error");
      details.open = true; // keep open on error
    }
  }

  if (step.output) {
    bodyEl.style.display = "";
    bodyEl.innerHTML = `<pre>${escapeHtml(step.output)}</pre>`;
  }
  scrollBottom();
}

function finalizeAnswer(live, event) {
  removeThinking(live);
  // Render any accumulated text as markdown
  if (live.currentTextEl) {
    const raw = live.currentTextEl.textContent || "";
    if (raw.trim()) {
      live.currentTextEl.innerHTML = markdownToHtml(raw);
      live.currentTextEl.classList.add("markdown-preview");
    }
  }
  if (event.answer && !live.currentTextEl?.textContent?.trim()) {
    const el = ensureTextBlock(live);
    el.innerHTML = markdownToHtml(event.answer);
    el.classList.add("markdown-preview");
  }
  scrollBottom();
}

async function submitAgentStream(question) {
  const live = createLiveAgentMessage();

  const response = await fetch("/api/agent/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      question,
      sessionId: state.sessionId,
      provider: state.status?.agent?.provider,
      model: state.status?.agent?.model,
    }),
  });

  if (!response.ok || !response.body) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || "流式请求失败");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });

    const blocks = buffer.split(/\n\n/);
    buffer = blocks.pop() || "";

    for (const block of blocks) {
      const event = parseEventBlock(block);
      if (!event) continue;

      if (event.type === "meta") {
        state.sessionId = event.sessionId || state.sessionId;
        updateSessionHint();
        continue;
      }

      if (event.type === "text_delta") {
        appendText(live, event.delta);
        continue;
      }

      if (event.type === "tool_start") {
        addToolStep(live, event.step);
        continue;
      }

      if (event.type === "tool_update") {
        updateToolStep(live, event.step);
        continue;
      }

      if (event.type === "tool_end") {
        updateToolStep(live, event.step);
        continue;
      }

      if (event.type === "final") {
        state.sessionId = event.sessionId || state.sessionId;
        finalizeAnswer(live, event);
        updateSessionHint();
        continue;
      }

      if (event.type === "error") {
        removeThinking(live);
        throw new Error(event.error || "Agent 执行失败");
      }
    }

    if (done) break;
  }
}

async function handleSubmit(event) {
  event.preventDefault();
  const question = elements.questionInput.value.trim();
  if (!question || state.busy) return;

  setBusy(true);
  setError("");
  appendUserMessage(question);
  elements.questionInput.value = "";

  try {
    await submitAgentStream(question);
    updateSessionHint();
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  } finally {
    setBusy(false);
  }
}

async function handleReset() {
  state.sessionId = null;
  clearMessages();
  setError("");
  updateSessionHint();
  await fetch("/api/session/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  }).catch(() => {});
}

elements.askForm.addEventListener("submit", handleSubmit);

// Enter to send, Shift+Enter for newline
elements.questionInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    handleSubmit(event);
  }
});

// Resizable panel divider
(function initPanelResize() {
  const divider = elements.panelDivider;
  const panel = elements.hubPanel;
  if (!divider || !panel) return;

  let isResizing = false;
  let startX = 0;
  let startWidth = 0;

  const MIN_WIDTH = 220;
  const MAX_WIDTH = 600;

  divider.addEventListener("mousedown", (e) => {
    isResizing = true;
    startX = e.clientX;
    startWidth = panel.offsetWidth;
    divider.classList.add("active");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    e.preventDefault();
  });

  document.addEventListener("mousemove", (e) => {
    if (!isResizing) return;
    const dx = e.clientX - startX;
    const newWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + dx));
    panel.style.width = newWidth + "px";
  });

  document.addEventListener("mouseup", () => {
    if (!isResizing) return;
    isResizing = false;
    divider.classList.remove("active");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  });
})();

elements.refreshBtn.addEventListener("click", async () => {
  setError("");
  try {
    await fetchStatus();
  } catch (error) {
    setError(error instanceof Error ? error.message : String(error));
  }
});
elements.resetBtn.addEventListener("click", handleReset);

async function fetchStatus() {
  const response = await fetch("/api/status");
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "获取状态失败");
  }
  state.status = payload;
  renderStatus();
}

clearMessages();
fetchStatus().catch((error) => setError(error instanceof Error ? error.message : String(error)));

// ── Preview Panel Integration ────────────────────────────────────
function sendPreviewRequest(fileUrl, fileName, keywords) {
  if (!elements.previewPanel) return;
  elements.previewPanel.classList.add("open");
  const payload = { fileUrl, fileName: fileName || "", keywords: keywords || [] };
  const iframe = elements.previewPanel.querySelector("iframe");
  if (iframe && iframe.contentWindow) {
    iframe.contentWindow.postMessage({ type: "preview-request", payload }, "*");
  } else {
    // React root via postMessage to #preview-root
    window.postMessage({ type: "preview-request", payload }, "*");
  }
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

function closePreviewPanel() {
  if (!elements.previewPanel) return;
  elements.previewPanel.classList.remove("open");
}

// Delegate clicks on provenance links and search results to preview panel
document.addEventListener("click", (event) => {
  const target = event.target.closest("[data-preview-url]");
  if (!target) return;
  event.preventDefault();

  const fileUrl = target.getAttribute("data-preview-url");
  const fileName = target.getAttribute("data-preview-name") || "";
  const keywordsRaw = target.getAttribute("data-preview-keywords") || "[]";
  let keywords = [];
  try {
    keywords = JSON.parse(keywordsRaw);
  } catch {
    keywords = keywordsRaw.split(",").map((k) => k.trim()).filter(Boolean);
  }

  if (fileUrl) {
    sendPreviewRequest(fileUrl, fileName, keywords);
  }
});

// Inject provenance links into tool output and final answer
function injectProvenanceLinks(bodyEl) {
  if (!bodyEl || !state.status?.kb?.kbDir) return;

  const provenancePatterns = [
    /来源[：:]\s*(.+?)(?:\s*\/\s*(.+?))?(?:\s*\/\s*(.+?))?$/m,
    /file[：:]\s*(.+)$/m,
  ];

  // Look for provenance references in pre tags and markdown
  const pres = bodyEl.querySelectorAll("pre, .stream-step-body pre, .message-copy");
  pres.forEach((pre) => {
    const text = pre.textContent || "";
    const match = text.match(provenancePatterns[0]);
    if (match) {
      const filePath = match[1]?.trim();
      if (filePath) {
        const link = document.createElement("a");
        link.href = "#";
        link.className = "provenance-link";
        link.setAttribute("data-preview-url", `/api/artifact?path=${encodeURIComponent(filePath)}`);
        link.setAttribute("data-preview-name", filePath.split("/").pop() || filePath);
        link.setAttribute("data-preview-keywords", JSON.stringify(extractKeywordsFromContext(text)));
        link.textContent = `预览: ${filePath.split("/").pop() || filePath}`;
        pre.appendChild(link);
      }
    }
  });
}

function extractKeywordsFromContext(text) {
  const keywords = [];
  // Extract metric keywords
  const metricPatterns = ["营业收入", "净利润", "营业成本", "总资产", "利润总额"];
  for (const m of metricPatterns) {
    if (text.includes(m)) keywords.push(m);
  }
  // Extract period keywords
  const periodMatch = text.match(/(\d{4}年\d{1,2}月|\d{6})/);
  if (periodMatch) keywords.push(periodMatch[1]);
  // Extract entity keywords
  const entityPatterns = ["示例", "分支机构", "合并"];
  for (const e of entityPatterns) {
    if (text.includes(e)) keywords.push(e);
  }
  return keywords;
}

// Patch finalizeAnswer to inject provenance links
const _origFinalizeAnswer = finalizeAnswer;
// Note: finalizeAnswer is a module-level function so we patch the live reference via
// reassigning it isn't possible in const. Instead we patch at the call site.
// We add a MutationObserver to auto-detect and linkify provenance in new content.
const provenanceObserver = new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        injectProvenanceLinks(node);
        node.querySelectorAll?.("pre").forEach(injectProvenanceLinks);
      }
    }
  }
});
if (elements.messages) {
  provenanceObserver.observe(elements.messages, { childList: true, subtree: true });
}
