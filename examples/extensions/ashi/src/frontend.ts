import type { ExtensionContext } from "agent-sh/types";
import { theme } from "./theme.js";
import type {
  KeyEvent,
  KeyHandler,
  LoaderView,
  RenderNode,
  Renderer,
  SelectItem,
  SelectView,
  ToolCallView,
  ToolResultView,
} from "./renderer.js";
import { ErrorLine, InfoLine, NoticeLine } from "./chat/lines.js";
import { createDock } from "./docks.js";
import { createDialogs, type ConfirmOpts, type SelectOpts } from "./dialogs.js";
import { createInputPrompt, type InputOpts } from "./input-prompt.js";
import { AssistantMessage } from "./chat/assistant.js";
import { ThinkingBlock } from "./chat/thinking.js";
import { UserMessage } from "./chat/user-message.js";
import { ToolGroup } from "./chat/tool-group.js";
import { ToolSegment } from "./chat/tool-segment.js";
import { createToolHookResolver, type RenderState } from "./hooks.js";
import { loadGroupMaxVisible, loadToolDisplay } from "./display-config.js";
import { classifySubmit, deriveChangeHandlerResult } from "./shell-mode.js";
import { UserShellIntents } from "./user-shell-intents.js";
import { BusAutocompleteProvider } from "./autocomplete.js";
import { createAutocompleteController } from "./autocomplete-controller.js";
import { StatusFooter } from "./status-footer.js";
import { applyOutputMode } from "./terminal-mode.js";
import type { MultiSessionStore } from "./multi-session-store.js";
import { stripContextWrappers, type SessionEntry } from "agent-sh/session-store";
import { formatSessionRow } from "./session-commands.js";
import { formatJobOutput, formatJobRow } from "./jobs-picker.js";
import { formatTaskRow, isLive, type TaskSnapshot } from "./task-rows.js";
import { formatTaskTranscript, type TaskMessage } from "./task-transcript.js";
import type { BackgroundJobs } from "agent-sh/agent/background-jobs";
import { resumeSession } from "./session-commands.js";
import { applyBranchMessages } from "./commands.js";
import type { Capture, NestedDiff } from "./capture.js";
import { execSync } from "node:child_process";
import { readClipboardImage } from "./clipboard-image.js";
import { renderDiff, detectLanguage, highlightLine, expandTabs } from "agent-sh/utils/diff-renderer.js";
import { computeDiff } from "agent-sh/utils/diff.js";
import { renderBoxFrame } from "agent-sh/utils/box-frame.js";

const GROUPABLE_KINDS = new Set(["read", "search"]);
const TOOL_KIND: Record<string, string> = {
  read_file: "read", ls: "read",
  grep: "search", glob: "search",
};
// Kinds for persisted calls, which lack the kind the live event carries.
const REPLAY_KIND: Record<string, string> = {
  ...TOOL_KIND,
  bash: "execute", pwsh: "execute",
  edit_file: "write", write_file: "write",
};

interface DiffStats { added: number; removed: number; isNewFile: boolean; isIdentical: boolean }

function buildDiffRenderer(
  diff: DiffStats & Parameters<typeof renderDiff>[0],
  filePath: string,
  boxed = true,
): (width: number) => string[] {
  // Core's syntax colors target dark terminals. Other modes use the active diff palette.
  const syntaxHighlight = theme.mode === "dark";
  return (width) => {
    if (!boxed) {
      // Drop renderDiff's header (lines[0]); file path is already on the call line.
      const contentW = Math.max(20, width);
      const inner = diff.isNewFile
        ? renderNewFilePreview(diff, 30, filePath, false)
        : renderDiff(diff, {
            width: contentW, filePath, trueColor: true, syntaxHighlight, maxLines: Number.MAX_SAFE_INTEGER, mode: "unified", gutterLine: false,
          }).slice(1);
      return trimBlankEdges(inner);
    }
    const boxW = Math.max(40, width);
    const contentW = Math.max(20, boxW - 4);
    const inner = diff.isNewFile
      ? renderNewFilePreview(diff, 30, filePath)
      : ((): string[] => {
          const lines = renderDiff(diff, {
            width: contentW, filePath, trueColor: true, syntaxHighlight, maxLines: Number.MAX_SAFE_INTEGER, mode: "unified",
          });
          return lines.length > 1 ? ["", ...lines.slice(1), ""] : lines;
        })();
    return renderBoxFrame(inner, {
      width: boxW,
      style: "rounded",
      title: diffFrameTitle(filePath, diff),
    });
  };
}

function trimBlankEdges(lines: string[]): string[] {
  const blank = (s: string): boolean => s.replace(/\x1b\[[0-9;]*m/g, "").trim() === "";
  let a = 0, b = lines.length;
  while (a < b && blank(lines[a])) a++;
  while (b > a && blank(lines[b - 1])) b--;
  return lines.slice(a, b);
}

function renderNewFilePreview(
  diff: { hunks?: { lines: { type: string; text: string }[] }[] },
  maxLines: number,
  filePath: string,
  gutterLine = true,
): string[] {
  const lines = diff.hunks?.[0]?.lines.filter((l) => l.type === "added") ?? [];
  const shown = lines.slice(0, maxLines);
  const overflow = lines.length - shown.length;
  const noW = String(shown.length).length || 1;
  const lang = detectLanguage(filePath);
  const body = shown.map((l, i) => {
    const no = String(i + 1).padStart(noW);
    const text = expandTabs(l.text);
    let code = text;
    if (theme.mode === "dark") code = highlightLine(text, lang);
    else if (lang && text.trim()) {
      try { code = theme.highlight(text, lang).replace(/\n$/, ""); }
      catch { /* Show plain code if the language isn't supported. */ }
    }
    if (gutterLine) return `${theme.fg("muted", `${no} │`)} ${code}`;
    const gutter = theme.mode !== "dark" ? theme.fg("muted", no) : `\x1b[2m${no}\x1b[22m`;
    return `${gutter}  ${code}`;
  });
  if (overflow > 0) body.push(theme.fg("muted", `… ${overflow} more lines`));
  return ["", ...body, ""];
}

function diffFrameTitle(filePath: string, diff: DiffStats): string {
  const stats = diff.isNewFile
    ? theme.fg("success", `+${diff.added}`)
    : `${theme.fg("success", `+${diff.added}`)} ${theme.fg("error", `-${diff.removed}`)}`;
  return `${theme.fg("muted", filePath)}  ${stats}`;
}

function diffStatsSummary(diff: DiffStats): string {
  return diff.isNewFile ? `+${diff.added}` : `+${diff.added} -${diff.removed}`;
}

function readReasoning(m: unknown): string {
  const mm = m as { reasoning?: unknown; reasoning_content?: unknown };
  const r = mm.reasoning ?? mm.reasoning_content;
  return typeof r === "string" ? r : "";
}

function currentGitBranch(cwd: string): string | undefined {
  try {
    const out = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd, stdio: ["ignore", "pipe", "ignore"], timeout: 500,
    }).toString().trim();
    return out || undefined;
  } catch { return undefined; }
}

const fgAccent = (t: string): string => theme.fg("accent", t);
const fgMuted = (t: string): string => theme.fg("muted", t);

function detailFromArgs(argsJson: string | undefined): string {
  if (!argsJson) return "";
  try {
    const args = JSON.parse(argsJson) as Record<string, unknown>;
    if (typeof args.command === "string") return `$ ${args.command}`;
    if (typeof args.pattern === "string") return args.pattern;
    if (typeof args.path === "string") return relativize(args.path);
    if (typeof args.file_path === "string") return relativize(args.file_path);
    if (typeof args.query === "string") return `"${args.query}"`;
    if (typeof args.source === "string") {
      const compact = args.source.replace(/\s+/g, " ").trim();
      return compact.length > 80 ? compact.slice(0, 77) + "…" : compact;
    }
  } catch { /* */ }
  return "";
}

/** resultDisplay isn't persisted; /resume rebuilds these hints from saved tool output. */
function inferSummary(toolName: string, content: unknown): string | undefined {
  if (typeof content !== "string" || content.length === 0) return undefined;
  const lines = content.split("\n").filter((l) => l.length > 0);
  switch (toolName) {
    case "ls":
      if (content === "(empty directory)") return "0 entries";
      return `${lines.length} entries`;
    case "glob":
      if (content === "No files matched.") return "0 files";
      return `${lines.length} files`;
    case "grep":
      if (content === "No matches found.") return "0 matches";
      return `${lines.length} lines`;
    case "read_file":
      if (content.startsWith("File unchanged")) return "cached";
      return `${lines.length} lines`;
    default:
      return undefined;
  }
}

function relativize(fp: string): string {
  const home = process.env.HOME;
  const cwd = process.cwd();
  if (fp.startsWith(`${cwd}/`)) return fp.slice(cwd.length + 1);
  if (home && fp.startsWith(`${home}/`)) return `~/${fp.slice(home.length + 1)}`;
  return fp;
}

export interface AshiHandle {
  stop: () => void;
  openTreePicker: () => Promise<void>;
  openSessionPicker: () => Promise<void>;
  rebuildChat: () => Promise<void>;
}

export function mountAshi(
  ctx: ExtensionContext,
  getStore: () => MultiSessionStore,
  capture: Capture,
  renderer: Renderer,
): AshiHandle {
  const { bus } = ctx;
  const app = renderer.mount();
  const input = app.input;

  const statusFooter = new StatusFooter(
    app.status,
    renderer.measureWidth,
    () => bus.emitPipe("ui:status", { segments: [] }).segments,
  );
  createDock(app, renderer, bus);

  let shellMode = false;
  let pendingPrivate = false;
  let pickerOpen = false;

  const modalGuard = { isOpen: () => pickerOpen, setOpen: (open: boolean) => { pickerOpen = open; } };
  const inputPrompt = createInputPrompt(app, renderer, input, modalGuard);
  const dialogs = createDialogs(app, renderer, modalGuard);
  ctx.define("ui:select", (opts: SelectOpts) => dialogs.select(opts));
  ctx.define("ui:confirm", (opts: ConfirmOpts) => dialogs.confirm(opts));
  ctx.define(
    "ui:diff",
    (opts: { before?: string | null; after?: string; filePath?: string; boxed?: boolean }) => {
      const diff = computeDiff(opts.before ?? null, opts.after ?? "");
      return buildDiffRenderer(
        diff as Parameters<typeof buildDiffRenderer>[0],
        opts.filePath ?? "",
        opts.boxed !== false,
      );
    },
  );
  ctx.define("ui:input", (opts: InputOpts) => inputPrompt.prompt(opts));
  ctx.define("ui:editor:get-text", () => input.getText());
  ctx.define("ui:editor:set-text", (text: string) => { input.setText(text); });

  const autocomplete = createAutocompleteController({
    app,
    input,
    provider: new BusAutocompleteProvider(bus),
    suppressed: () => shellMode || inputPrompt.isActive(),
  });

  const defaultBorderColor = input.defaultBorderColor;
  const shellBorderColor = (t: string): string => theme.fg("bashMode", t);
  const privateBorderColor = (t: string): string => theme.fg("bashModePrivate", t);
  const refreshShellChrome = (): void => {
    input.setBorderColor(shellMode
      ? (pendingPrivate ? privateBorderColor : shellBorderColor)
      : defaultBorderColor);
    input.invalidate();
    statusFooter.update({
      shellMode: shellMode ? (pendingPrivate ? "private" : "on") : "off",
    });
    app.requestRender();
  };
  const setShellMode = (on: boolean): void => {
    if (shellMode === on) return;
    shellMode = on;
    if (!on) pendingPrivate = false;
    refreshShellChrome();
  };
  const setPendingPrivate = (on: boolean): void => {
    if (pendingPrivate === on) return;
    pendingPrivate = on;
    refreshShellChrome();
  };

  input.onChange((text) => {
    if (inputPrompt.isActive()) return;
    const r = deriveChangeHandlerResult(shellMode, pendingPrivate, text);
    // setText fires onChange synchronously; set mode/private before setText or the recursive call clobbers it.
    if (r.mode !== shellMode) setShellMode(r.mode);
    setPendingPrivate(r.pendingPrivate);
    if (r.replaceText !== undefined) input.setText(r.replaceText);
    autocomplete.refresh();
  });

  input.onSubmit((text) => {
    if (inputPrompt.handleSubmit(text)) return;
    const action = classifySubmit(text, shellMode, pendingPrivate);
    if (action.kind === "noop") return;
    input.setText("");
    switch (action.kind) {
      case "shell":
        submitShell(action.line, { private: action.private });
        return;
      case "command":
        bus.emit("command:execute", { name: action.name, args: action.args });
        return;
      case "agent": {
        const matched = pendingImages.filter((p) => action.query.includes(`[Image #${p.id}]`));
        pendingImages = [];
        submitAgentQuery(action.query, matched);
        return;
      }
    }
  });

  const cwd = ctx.call("cwd") as string;
  statusFooter.update({ cwd, branch: currentGitBranch(cwd) });
  let compactions = 0;
  const refreshFooterStats = (): void => {
    const tokens = ctx.call("conversation:estimate-prompt-tokens") as number | undefined;
    statusFooter.update({ tokens: tokens ?? 0 });
  };
  const refreshBranch = (): void => {
    statusFooter.update({ branch: currentGitBranch(cwd) });
  };
  const refreshThinking = (): void => {
    const { level, supported } = bus.emitPipe("config:get-thinking", {
      level: "off", levels: [] as string[], supported: true,
    });
    statusFooter.update({ thinking: supported ? level : undefined });
  };

  type ChatEntry =
    | { t: "group"; group: ToolGroup }
    | { t: "segment"; seg: ToolSegment }
    | { t: "thinking"; ctrl: ThinkingBlock }
    | { t: "assistant"; ctrl: AssistantMessage }
    | { t: "pair"; result: ToolResultView }
    | { t: "user" }
    | { t: "plain" };
  const chatEntries: ChatEntry[] = [];
  const appendEntry = (node: RenderNode, entry: ChatEntry): void => {
    app.scrollback.addChild(node);
    chatEntries.push(entry);
  };
  const clearChat = (): void => {
    app.scrollback.clear();
    chatEntries.length = 0;
  };

  interface ToolPair { call: ToolCallView; result: ToolResultView; startedAt: number }
  type LiveToolEntry = { kind: "pair"; pair: ToolPair } | { kind: "group"; group: ToolGroup };

  let activeAssistant: AssistantMessage | null = null;
  let activeThinking: ThinkingBlock | null = null;
  const activeTools = new Map<string, LiveToolEntry>();
  const groupMaxVisible = loadGroupMaxVisible();

  let allExpanded = false;
  // Compact mode: agent tool calls between pieces of prose share one collapsed segment.
  const compactTools = loadToolDisplay() === "compact";
  let segment: ToolSegment | null = null;
  const segmentOf = new Map<string, ToolSegment>();
  const currentSegment = (): ToolSegment | null => {
    if (!compactTools) return null;
    if (!segment) {
      segment = new ToolSegment(renderer, allExpanded);
      appendEntry(segment.node, { t: "segment", seg: segment });
    }
    return segment;
  };
  const appendTool = (node: RenderNode, entry: ChatEntry): void => {
    const seg = currentSegment();
    if (!seg) return appendEntry(node, entry);
    seg.body.addChild(node);
    chatEntries.push(entry);
  };
  const trackSegmentCall = (id: string, kind: string, name: string, detail: string): void => {
    const seg = currentSegment();
    if (!seg) return;
    seg.addCall(id, kind, name, detail);
    if (id) segmentOf.set(id, seg);
  };
  const completeSegmentCall = (id: string, exitCode: number | null, summary?: string): void => {
    segmentOf.get(id)?.complete(id, exitCode, summary);
    segmentOf.delete(id);
  };

  const makeGroup = (kind: string): ToolGroup => {
    const g = new ToolGroup(renderer, kind, groupMaxVisible);
    g.setExpanded(allExpanded);
    appendTool(g.node, { t: "group", group: g });
    return g;
  };

  let openGroup: ToolGroup | null = null;
  const sealOpenGroup = (): void => {
    if (openGroup) { openGroup.seal(); openGroup = null; }
  };
  /** Prose, a user turn or the end of a turn closes the run of tool calls. */
  const endToolRun = (): void => {
    sealOpenGroup();
    segment = null;
  };

  /** Visible thinking acts as a hard separator; hidden thinking is transparent. */
  const findMergeableGroup = (kind: string): ToolGroup | null => {
    for (let i = chatEntries.length - 1; i >= 0; i--) {
      const e = chatEntries[i]!;
      if (e.t === "group") return e.group.kind === kind ? e.group : null;
      if (e.t === "segment") return null;
      if (e.t === "thinking" && hideThinking) continue;
      if (e.t === "assistant" && !e.ctrl.hasContent()) continue;
      return null;
    }
    return null;
  };
  let loader: LoaderView | null = null;
  let loaderGap: RenderNode | null = null;
  let processing = false;
  // The [Image #N] marker text — not these bytes — is the source of truth for which images
  // a message carries; the slot starts byte-less and `settled` resolves true once the
  // background read fills data/mimeType, false if it found no image or errored.
  type PendingImage = { id: number; data: string; mimeType: string; settled: Promise<boolean> };
  let pendingImages: PendingImage[] = [];
  let imageCounter = 0;
  const toImageContent = (imgs: PendingImage[]) =>
    imgs.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType }));
  const queuedQueries: { query: string; images: PendingImage[] }[] = [];
  const queuedShellLines: { line: string; private: boolean }[] = [];
  const pendingUserShell = new UserShellIntents();

  const renderQueueSlot = (): void => {
    app.queueSlot.clear();
    for (const item of queuedShellLines) {
      const oneLine = item.line.replace(/\s+/g, " ");
      const preview = oneLine.length > 80 ? oneLine.slice(0, 77) + "…" : oneLine;
      const tag = item.private ? "shell·private" : "shell";
      app.queueSlot.addChild(new InfoLine(renderer, `↳ ${tag}: ${preview}`).node);
    }
    for (const q of queuedQueries) {
      const oneLine = q.query.replace(/\s+/g, " ");
      const preview = oneLine.length > 80 ? oneLine.slice(0, 77) + "…" : oneLine;
      app.queueSlot.addChild(new InfoLine(renderer, `↳ queued: ${preview}`).node);
    }
  };

  const submitShell = (line: string, opts?: { private?: boolean }): void => {
    if (processing) {
      queuedShellLines.push({ line, private: !!opts?.private });
      renderQueueSlot();
      app.requestRender();
      return;
    }
    pendingUserShell.push({ private: !!opts?.private, command: line });
    if (opts?.private) bus.emit("shell:user-exec-exclude-next", {});
    bus.emit("shell:pty-write", { data: line + "\n" });
  };

  const stripImageMarker = (text: string, id: number): string =>
    text.replace(`[Image #${id}] `, "").replace(`[Image #${id}]`, "");

  /** Pull a marker out of the live input when its clipboard read came back empty. */
  const dropPendingImage = (id: number): void => {
    pendingImages = pendingImages.filter((p) => p.id !== id);
    const text = input.getText();
    const cleaned = stripImageMarker(text, id);
    if (cleaned !== text) {
      input.setText(cleaned);
      app.requestRender();
    }
  };

  const dispatchAgentQuery = (query: string, images: PendingImage[]): void => {
    if (processing) {
      queuedQueries.push({ query, images });
      bus.emit("agent:steer", { text: query, images: images.length ? toImageContent(images) : undefined });
      renderQueueSlot();
      app.requestRender();
      return;
    }
    bus.emit("agent:submit", { query, images: images.length ? toImageContent(images) : undefined });
  };

  // A submit carrying a still-loading image must await its read; later submits join the
  // same chain so a text-only query can't overtake the image query ahead of it (FIFO).
  // With no submit in flight (the common case) we dispatch synchronously.
  let submitChain: Promise<void> = Promise.resolve();
  let submitsInFlight = 0;
  const submitAgentQuery = (query: string, matched: PendingImage[]): void => {
    if (matched.length === 0 && submitsInFlight === 0) {
      dispatchAgentQuery(query, []);
      return;
    }
    submitsInFlight++;
    submitChain = submitChain.catch(() => {}).then(async () => {
      const ready: PendingImage[] = [];
      let q = query;
      for (const img of matched) {
        if (await img.settled) ready.push(img);
        else q = stripImageMarker(q, img.id);
      }
      dispatchAgentQuery(q, ready);
    }).finally(() => { submitsInFlight--; });
  };
  let hideThinking = true;

  const renderState = (): RenderState => ({
    state: {},
    invalidate: () => app.requestRender(),
    nodes: renderer,
  });

  const tools = createToolHookResolver(ctx, renderer);

  const renderUserMessage = (text: string): RenderNode =>
    (ctx.call("ashi:render-user-message", { text, ...renderState() }) as UserMessage).node;

  const renderAssistantLive = (): AssistantMessage =>
    ctx.call("ashi:render-assistant", { text: "", ...renderState() }) as AssistantMessage;

  const renderAssistantFinal = (text: string): AssistantMessage =>
    ctx.call("ashi:render-assistant", { text, ...renderState() }) as AssistantMessage;

  const renderThinkingLive = (): ThinkingBlock =>
    ctx.call("ashi:render-thinking", { text: "", hidden: hideThinking, ...renderState() }) as ThinkingBlock;

  const renderThinkingFinal = (text: string): ThinkingBlock =>
    ctx.call("ashi:render-thinking", { text, hidden: hideThinking, ...renderState() }) as ThinkingBlock;

  const renderToolPair = (args: {
    toolCallId: string; name: string; title: string;
    kind?: string; displayDetail?: string; rawInput?: unknown;
  }): ToolPair => {
    const call = tools.call(args);
    const result = tools.result({
      toolCallId: args.toolCallId,
      name: args.name,
      kind: args.kind,
      rawInput: args.rawInput,
    });
    result.setExpanded(allExpanded);
    return { call, result, startedAt: Date.now() };
  };

  const ensureAssistant = (): AssistantMessage => {
    if (!activeAssistant) {
      activeAssistant = renderAssistantLive();
      appendEntry(activeAssistant.node, { t: "assistant", ctrl: activeAssistant });
    }
    return activeAssistant;
  };

  const finalizeThinking = (): void => {
    if (activeThinking) {
      activeThinking.finalize();
      activeThinking = null;
    }
  };

  const ensureThinking = (): ThinkingBlock => {
    if (!activeThinking) {
      activeThinking = renderThinkingLive();
      appendEntry(activeThinking.node, { t: "thinking", ctrl: activeThinking });
    }
    return activeThinking;
  };

  const startLoader = (): void => {
    if (loader) return;
    loaderGap = renderer.spacer(1);
    app.footerSlot.addChild(loaderGap);
    loader = app.createLoader("thinking…", fgAccent, fgMuted);
    app.footerSlot.addChild(loader.node);
  };
  const stopLoader = (): void => {
    if (!loader) return;
    loader.stop();
    app.footerSlot.removeChild(loader.node);
    if (loaderGap) app.footerSlot.removeChild(loaderGap);
    loaderGap = null;
    loader = null;
  };

  type ReplayEntry =
    | { kind: "pair"; pair: ToolPair; name: string }
    | { kind: "group"; group: ToolGroup; name: string };

  const replayNestedEdit = (toolCallId: string, nd: NestedDiff): void => {
    const diff = nd.diff as DiffStats & Parameters<typeof renderDiff>[0];
    const summary = diffStatsSummary(diff);
    const pair = renderToolPair({
      toolCallId, name: nd.name, title: nd.name, kind: "edit",
      displayDetail: relativize(nd.filePath), rawInput: { file_path: nd.filePath },
    });
    appendTool(pair.call.node, { t: "plain" });
    appendTool(pair.result.node, { t: "pair", result: pair.result });
    if (!diff.isIdentical) {
      pair.result.setDiffRenderer(buildDiffRenderer(diff, nd.filePath, renderer.capabilities.diffFrame !== false));
    }
    pair.call.setStatus({ exitCode: 0, elapsedMs: 0, summary });
    pair.result.finalize({ exitCode: 0, summary });
  };

  const replayEntry = (entry: SessionEntry, toolMap: Map<string, ReplayEntry>): void => {
    if (entry.type === "session") return;
    if (entry.type !== "message" || entry.message.role === "user") endToolRun();
    if (entry.type === "compaction") {
      appendEntry(
        new InfoLine(renderer, `▼ compacted (firstKept=${entry.firstKeptId.slice(0, 6)}, ${entry.tokensBefore} tokens)`).node,
        { t: "plain" },
      );
      return;
    }
    if (entry.type === "shell-exchange") {
      const name = entry.private ? "user_bash_private" : "user_bash";
      const pair = renderToolPair({
        toolCallId: `user-shell-replay-${entry.id}`, name, title: name,
        kind: "bash", displayDetail: entry.command, rawInput: { command: entry.command },
      });
      appendEntry(pair.call.node, { t: "plain" });
      appendEntry(pair.result.node, { t: "pair", result: pair.result });
      if (entry.output) pair.result.appendChunk(entry.output);
      pair.result.finalize({ exitCode: entry.exitCode });
      pair.call.setStatus({ exitCode: entry.exitCode, elapsedMs: 0 });
      return;
    }
    const m = entry.message;
    if (m.role === "user") {
      const raw = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? (m.content as Array<{ type?: string; text?: string }>)
              .filter((p) => p.type === "text")
              .map((p) => p.text ?? "")
              .join("")
          : "";
      if (raw.startsWith("[Compacted conversation summary]")) return;
      appendEntry(renderUserMessage(stripContextWrappers(raw)), { t: "user" });
    } else if (m.role === "assistant") {
      const reasoning = readReasoning(m);
      const text = typeof m.content === "string" ? m.content : "";
      if (text || (reasoning && !hideThinking)) endToolRun();
      if (reasoning) {
        const tb = renderThinkingFinal(reasoning);
        appendEntry(tb.node, { t: "thinking", ctrl: tb });
      }
      if (text) {
        const am = renderAssistantFinal(text);
        appendEntry(am.node, { t: "assistant", ctrl: am });
      }
      if (m.tool_calls) {
        for (const tc of m.tool_calls) {
          if (tc.type !== "function") continue;
          const id = tc.id ?? "";
          const name = tc.function.name ?? "tool";
          const kind = TOOL_KIND[name];
          const detail = detailFromArgs(tc.function.arguments);
          trackSegmentCall(id, REPLAY_KIND[name] ?? "", name, detail);
          if (kind && GROUPABLE_KINDS.has(kind) && renderer.mountToolGroup) {
            const mergeable = findMergeableGroup(kind);
            const group = mergeable ?? makeGroup(kind);
            group.addCall(id, name, detail);
            if (id) toolMap.set(id, { kind: "group", group, name });
            continue;
          }
          const pair = renderToolPair({
            toolCallId: id, name, title: name, kind: undefined,
            displayDetail: detail,
            rawInput: tc.function.arguments,
          });
          appendTool(pair.call.node, { t: "plain" });
          appendTool(pair.result.node, { t: "pair", result: pair.result });
          if (id) toolMap.set(id, { kind: "pair", pair, name });
        }
      }
    } else if (m.role === "tool") {
      const id = m.tool_call_id ?? "";
      const text = typeof m.content === "string" ? m.content : "";
      const found = id ? toolMap.get(id) : undefined;
      if (!found) {
        appendEntry(new InfoLine(renderer, `tool result (no matching call): ${text.slice(0, 80)}`).node, { t: "plain" });
        return;
      }
      const meta = m.meta as { diff?: unknown; filePath?: string; diffs?: NestedDiff[]; summary?: string } | undefined;
      // Persisted summary wins; diff stats and inferSummary are resume fallbacks for older sessions.
      let summary = meta?.summary ?? inferSummary(found.name, text);
      if (found.kind === "group") {
        found.group.recordCompletion(id, 0, summary);
      } else {
        if (meta?.diff && typeof meta.filePath === "string") {
          const diff = meta.diff as DiffStats & Parameters<typeof renderDiff>[0];
          if (!meta.summary) summary = diffStatsSummary(diff);
          if (!diff.isIdentical) {
            found.pair.result.setDiffRenderer(buildDiffRenderer(diff, meta.filePath, renderer.capabilities.diffFrame !== false));
          }
        }
        found.pair.result.finalize({ exitCode: 0, summary });
        found.pair.call.setStatus({ exitCode: 0, elapsedMs: 0, summary });
        meta?.diffs?.forEach((nd, i) => replayNestedEdit(`${id}-edit-${i}`, nd));
      }
      completeSegmentCall(id, 0, summary);
      if (id) toolMap.delete(id);
    }
  };

  const rebuildChat = async (): Promise<void> => {
    activeAssistant = null;
    activeThinking = null;
    releaseCallTasks();
    activeTools.clear();
    openGroup = null;
    segment = null;
    segmentOf.clear();
    compactions = 0;
    statusFooter.update({ compactions });
    clearChat();
    const branch = getStore().current().getBranch();
    const toolMap = new Map<string, ReplayEntry>();
    for (const e of branch) replayEntry(e, toolMap);
    for (const entry of chatEntries) if (entry.t === "group") entry.group.seal();
    segment = null;
    app.commitScrollback?.();
    app.requestRender();
  };

  bus.on("agent:query", ({ query }) => {
    app.commitScrollback?.();
    endToolRun();
    appendEntry(renderUserMessage(query), { t: "user" });
    activeAssistant = null;
    app.requestRender();
  });

  bus.on("agent:steer-consumed", () => {
    queuedQueries.shift();
    renderQueueSlot();
    app.requestRender();
  });

  bus.on("agent:steer-dropped", ({ texts, reason }) => {
    if (reason === "cancelled") return;
    const dropped = queuedQueries.splice(Math.max(0, queuedQueries.length - texts.length), texts.length);
    const restore = dropped[0];
    if (restore && input.getText().length === 0) {
      input.setText(restore.query);
      pendingImages = restore.images;
    }
    if (dropped.length > 1) {
      bus.emit("ui:info", { message: `(${dropped.length - 1} more queued message(s) discarded)` });
    }
    renderQueueSlot();
    app.requestRender();
  });

  bus.on("agent:processing-start", () => {
    processing = true;
    startLoader();
    app.requestRender();
  });

  const appendImage = (data: Buffer): void => {
    const img = renderer.image(data);
    if (!img) return;
    endToolRun();
    if (activeAssistant) { activeAssistant.finalize(); activeAssistant = null; }
    appendEntry(img, { t: "plain" });
  };

  /** tui-renderer normally owns this hook; ashi disables it and provides its own. */
  ctx.define("render:image", (data: Buffer) => {
    appendImage(data);
    app.requestRender();
  });

  // Ctrl+V (wired below) and /paste attach a clipboard image; Cmd+V stays text paste.
  const captureClipboardImage = (): void => {
    const id = ++imageCounter;
    const slot: PendingImage = { id, data: "", mimeType: "", settled: Promise.resolve(false) };
    slot.settled = (async () => {
      const img = await readClipboardImage();
      if (img) {
        slot.data = img.data;
        slot.mimeType = img.mimeType;
        return true;
      }
      dropPendingImage(id);
      bus.emit("ui:info", { message: "No image found on the clipboard." });
      return false;
    })().catch(() => false); // settled must never reject, or a submit awaiting it wedges
    pendingImages.push(slot);
    input.replaceBeforeCursor(0, `[Image #${id}] `);
    app.requestRender();
  };
  ctx.registerCommand("paste", "Attach an image from the clipboard to your next message", async () => {
    captureClipboardImage();
  });

  bus.on("agent:response-chunk", ({ blocks }) => {
    endToolRun();
    finalizeThinking();
    for (const b of blocks) {
      if (b.type === "text") ensureAssistant().appendText(b.text);
      else if (b.type === "code-block") ensureAssistant().appendCodeBlock(b.language, b.code);
      else if (b.type === "image") appendImage(b.data);
    }
    app.requestRender();
  });

  bus.on("agent:thinking-chunk", ({ text }) => {
    if (!hideThinking) endToolRun();
    if (activeAssistant) { activeAssistant.finalize(); activeAssistant = null; }
    ensureThinking().appendText(text);
    app.requestRender();
  });

  bus.on("agent:tool-started", (e) => {
    finalizeThinking();
    if (activeAssistant) {
      activeAssistant.finalize();
      activeAssistant = null;
    }
    const id = e.toolCallId ?? `${e.title}-${Date.now()}`;
    const title = e.title.split(":")[0]!.trim();
    const lookupName = e.name ?? title;
    const detail = e.displayDetail || detailFromArgs(
      typeof e.rawInput === "string" ? e.rawInput : JSON.stringify(e.rawInput ?? {})
    );

    const kind = e.kind ?? "";
    trackSegmentCall(id, kind, lookupName, detail);
    if (GROUPABLE_KINDS.has(kind) && renderer.mountToolGroup) {
      const mergeable = findMergeableGroup(kind);
      if (!mergeable) sealOpenGroup();
      const group = mergeable ?? makeGroup(kind);
      group.addCall(id, lookupName, detail);
      openGroup = group;
      activeTools.set(id, { kind: "group", group });
      app.requestRender();
      return;
    }

    sealOpenGroup();
    const pair = renderToolPair({
      toolCallId: id, name: lookupName, title, kind: e.kind,
      displayDetail: detail, rawInput: e.rawInput,
    });
    activeTools.set(id, { kind: "pair", pair });
    appendTool(pair.call.node, { t: "plain" });
    appendTool(pair.result.node, { t: "pair", result: pair.result });
    app.requestRender();
  });

  bus.on("agent:tool-output-chunk", ({ chunk, toolCallId }) => {
    const owner = toolCallId ? activeTools.get(toolCallId) : undefined;
    if (owner?.kind === "pair") {
      owner.pair.result.appendChunk(chunk);
      app.requestRender();
      return;
    }
    for (const entry of [...activeTools.values()].reverse()) {
      if (entry.kind === "pair") {
        entry.pair.result.appendChunk(chunk);
        app.requestRender();
        return;
      }
    }
  });

  bus.on("agent:tool-completed", (e) => {
    const id = e.toolCallId;
    if (!id) return;
    const summary = e.resultDisplay?.summary;
    completeSegmentCall(id, e.exitCode, summary);
    const entry = activeTools.get(id);
    if (!entry) return;
    if (entry.kind === "group") {
      entry.group.recordCompletion(id, e.exitCode, summary);
      activeTools.delete(id);
      app.requestRender();
      return;
    }
    const pair = entry.pair;
    const body = e.resultDisplay?.body;
    if (body?.kind === "diff") {
      const diff = body.diff as DiffStats & Parameters<typeof renderDiff>[0];
      if (!diff.isIdentical) {
        pair.result.setDiffRenderer(buildDiffRenderer(diff, body.filePath, renderer.capabilities.diffFrame !== false));
      }
    }
    pair.call.setStatus({ exitCode: e.exitCode, elapsedMs: Date.now() - pair.startedAt, summary });
    pair.result.finalize({ exitCode: e.exitCode, summary });
    activeTools.delete(id);
    releaseCallTasks(id);
    app.requestRender();
  });

  // Live subagent rows (agent:task-update): under the tool call that started them while it runs,
  // in the dock above the input once it has returned (background runs, detached calls).
  const callTasks = new Map<string, Map<string, TaskSnapshot>>();
  const dockTasks = new Map<string, TaskSnapshot>();
  let taskTimer: ReturnType<typeof setInterval> | null = null;

  const pushCallTasks = (toolCallId: string): void => {
    const tasks = [...(callTasks.get(toolCallId)?.values() ?? [])];
    const owner = activeTools.get(toolCallId);
    if (owner?.kind === "pair") owner.pair.result.setTasks?.(tasks);
    segmentOf.get(toolCallId)?.setTasks(toolCallId, tasks);
  };
  /** A call that returned with subagents still going hands them to the dock. */
  function releaseCallTasks(toolCallId?: string): void {
    for (const id of toolCallId === undefined ? [...callTasks.keys()] : [toolCallId]) {
      for (const t of callTasks.get(id)?.values() ?? []) if (isLive(t)) dockTasks.set(t.id, t);
      callTasks.delete(id);
    }
    bus.emit("ashi:dock:invalidate", {});
    syncTaskTimer();
  }
  // Ticks once a second while any row is live, so their elapsed times move.
  function syncTaskTimer(): void {
    const live = dockTasks.size > 0 || [...callTasks.values()].some((m) => [...m.values()].some(isLive));
    if (live && !taskTimer) {
      taskTimer = setInterval(() => {
        for (const id of callTasks.keys()) pushCallTasks(id);
        if (dockTasks.size > 0) bus.emit("ashi:dock:invalidate", {});
        app.requestRender();
      }, 1000);
      taskTimer.unref?.();
    } else if (!live && taskTimer) {
      clearInterval(taskTimer);
      taskTimer = null;
    }
  }

  // Every task seen this process, for /tasks; the oldest go first.
  const recentTasks = new Map<string, TaskSnapshot>();
  const RECENT_TASKS = 100;

  bus.on("agent:task-update", (t) => {
    recentTasks.set(t.id, t);
    for (const old of recentTasks.keys()) {
      if (recentTasks.size <= RECENT_TASKS) break;
      recentTasks.delete(old);
    }
    const id = t.toolCallId;
    if (id && !t.background && activeTools.get(id)?.kind === "pair") {
      let tasks = callTasks.get(id);
      if (!tasks) callTasks.set(id, (tasks = new Map()));
      tasks.set(t.id, t);
      pushCallTasks(id);
    } else {
      if (isLive(t)) dockTasks.set(t.id, t);
      else dockTasks.delete(t.id);
      bus.emit("ashi:dock:invalidate", {});
    }
    syncTaskTimer();
    app.requestRender();
  });

  const DOCK_TASK_ROWS = 4;
  bus.onPipe("ashi:dock:above-input", (p) => {
    if (dockTasks.size === 0) return p;
    const view = p.nodes.text({ paddingX: 1 });
    const tasks = [...dockTasks.values()];
    view.setRenderFn((width) => {
      const w = Math.max(1, width - 2);
      const rows = tasks.slice(0, DOCK_TASK_ROWS).map((t) => formatTaskRow(t, w));
      if (tasks.length > DOCK_TASK_ROWS) rows.push(theme.fg("muted", `+${tasks.length - DOCK_TASK_ROWS} more running · /jobs`));
      return rows;
    });
    return { ...p, views: [...p.views, view.node] };
  });

  // shell:* path is only for user-issued `!` commands; agent bash renders via agent:tool-*.
  let agentShellActive = false;
  let shellForegroundBusy = false;
  bus.on("shell:agent-exec-start", () => { agentShellActive = true; });
  bus.on("shell:agent-exec-done", () => { agentShellActive = false; });
  bus.on("shell:foreground-busy", ({ busy }) => { shellForegroundBusy = busy; });

  let activeUserShell: { pair: ToolPair; command: string; isPrivate: boolean } | null = null;
  bus.on("shell:command-start", () => {
    if (agentShellActive) return;
    const intent = pendingUserShell.consume();
    if (!intent) return;
    endToolRun();
    finalizeThinking();
    if (activeAssistant) { activeAssistant.finalize(); activeAssistant = null; }
    const command = intent.command;
    const isPrivate = intent.private;
    const name = isPrivate ? "user_bash_private" : "user_bash";
    const pair = renderToolPair({
      toolCallId: `user-shell-${Date.now()}`, name, title: name,
      kind: "bash", displayDetail: command, rawInput: { command },
    });
    activeUserShell = { pair, command, isPrivate };
    appendEntry(pair.call.node, { t: "plain" });
    appendEntry(pair.result.node, { t: "pair", result: pair.result });
    app.requestRender();
  });

  bus.on("shell:command-done", ({ output, cwd, exitCode }) => {
    const active = activeUserShell;
    if (!active) return;
    const { pair, command, isPrivate } = active;
    if (output) pair.result.appendChunk(output);
    pair.call.setStatus({ exitCode, elapsedMs: Date.now() - pair.startedAt });
    pair.result.finalize({ exitCode });
    activeUserShell = null;
    app.requestRender();
    void getStore().current().appendShellExchange({
      command, output: output ?? "", exitCode, cwd,
      ...(isPrivate ? { private: true } : {}),
    });
    getStore().markLastSession();
  });

  bus.on("agent:processing-done", () => {
    processing = false;
    stopLoader();
    endToolRun();
    finalizeThinking();
    if (activeAssistant) activeAssistant.finalize();
    refreshFooterStats();
    refreshBranch();
    // Drain shell queue before queries so its output lands in the next turn's <shell_events>.
    while (queuedShellLines.length > 0) {
      const item = queuedShellLines.shift()!;
      pendingUserShell.push({ private: item.private, command: item.line });
      if (item.private) bus.emit("shell:user-exec-exclude-next", {});
      bus.emit("shell:pty-write", { data: item.line + "\n" });
    }
    const next = queuedQueries.shift();
    renderQueueSlot();
    if (next !== undefined) {
      bus.emit("agent:submit", { query: next.query, images: next.images.length ? toImageContent(next.images) : undefined });
    }
    app.requestRender();
  });

  bus.on("agent:usage", (u) => {
    if (u.prompt_tokens > 0) {
      const cacheRatio = typeof u.cached_prompt_tokens === "number"
        ? u.cached_prompt_tokens / u.prompt_tokens
        : undefined;
      statusFooter.update({ tokens: u.prompt_tokens, cacheRatio });
      app.requestRender();
    }
  });

  bus.on("agent:cancelled", () => {
    processing = false;
    stopLoader();
    endToolRun();
    appendEntry(new InfoLine(renderer, "cancelled").node, { t: "plain" });
    app.requestRender();
  });

  bus.on("agent:error", ({ message }) => {
    processing = false;
    stopLoader();
    endToolRun();
    appendEntry(new ErrorLine(renderer, message).node, { t: "plain" });
    app.requestRender();
  });

  bus.on("ui:info", ({ message }) => {
    appendEntry(new InfoLine(renderer, message).node, { t: "plain" });
    app.requestRender();
  });

  bus.on("ui:error", ({ message }) => {
    appendEntry(new ErrorLine(renderer, message).node, { t: "plain" });
    app.requestRender();
  });

  bus.on("ui:notify", ({ message, level }) => {
    appendEntry(new NoticeLine(renderer, message, level).node, { t: "plain" });
    app.requestRender();
  });

  bus.on("ui:status:invalidate", () => {
    statusFooter.refresh();
    app.requestRender();
  });

  bus.on("agent:info", (info) => {
    statusFooter.update({
      model: info.model,
      provider: info.provider,
      contextWindow: info.contextWindow,
    });
    refreshThinking();
    app.requestRender();
  });

  bus.on("config:changed", () => {
    refreshThinking();
    app.requestRender();
  });

  bus.on("agent:jobs-changed", (jobs) => {
    statusFooter.update({ jobs });
    // Keep an open picker in step with jobs that start, finish or are cancelled.
    if (activeJobsPicker && jobsRepopulate) {
      const keep = selectedJobIndex();
      jobsRepopulate(keep);
    }
    app.requestRender();
  });

  bus.on("conversation:after-compact", () => {
    compactions++;
    statusFooter.update({ compactions });
    refreshFooterStats();
    app.requestRender();
  });

  refreshFooterStats();

  let activeSessionPicker: SelectView | null = null;
  let activeSessionRepopulate: ((keepIndex?: number) => boolean) | null = null;
  let activeSessionClose: (() => void) | null = null;

  const openTreePicker = async (): Promise<void> => {
    if (pickerOpen) return;
    const store = getStore().current();
    const all = store.getAllEntries();
    const byId = new Map(all.map((e) => [e.id, e]));
    const rawChildren = new Map<string, string[]>();
    for (const e of all) {
      if (!e.parentId) continue;
      const kids = rawChildren.get(e.parentId) ?? [];
      kids.push(e.id);
      rawChildren.set(e.parentId, kids);
    }
    for (const ids of rawChildren.values()) {
      ids.sort((a, b) => (byId.get(a)?.timestamp ?? 0) - (byId.get(b)?.timestamp ?? 0));
    }

    const isVisible = (e: SessionEntry): boolean => {
      if (e.type === "message" && e.message.role === "user") return true;
      return (rawChildren.get(e.id)?.length ?? 0) === 0;
    };
    const visibleChildren = (id: string): string[] => {
      const out: string[] = [];
      const stack = [...(rawChildren.get(id) ?? [])];
      while (stack.length > 0) {
        const cid = stack.shift()!;
        const e = byId.get(cid);
        if (e && isVisible(e)) out.push(cid);
        else stack.unshift(...(rawChildren.get(cid) ?? []));
      }
      return out;
    };

    const activeLeaf = store.getActiveLeaf();
    type Row = { id: string; entry: SessionEntry; prefix: string; kind: "msg" | "tip" };
    const rows: Row[] = [];
    const walk = (id: string, lineage: string[], isBranchChild: boolean): void => {
      const e = byId.get(id);
      if (!e) return;
      if (isVisible(e)) {
        const cols = isBranchChild
          ? [...lineage.slice(0, -1), lineage[lineage.length - 1] === "│" ? "├" : "└"]
          : lineage;
        const isUserMsg = e.type === "message" && e.message.role === "user";
        rows.push({ id: e.id, entry: e, prefix: cols.join(" "), kind: isUserMsg ? "msg" : "tip" });
      }
      const kids = visibleChildren(id);
      if (kids.length === 0) return;
      if (kids.length === 1) {
        const only = byId.get(kids[0]!);
        const isTip = !!only && !(only.type === "message" && only.message.role === "user");
        if (isTip) {
          walk(kids[0]!, [...lineage, " "], true);
        } else {
          walk(kids[0]!, lineage, false);
        }
      } else {
        for (let i = 0; i < kids.length; i++) {
          const last = i === kids.length - 1;
          walk(kids[i]!, [...lineage, last ? " " : "│"], true);
        }
      }
    };
    const rootId = store.getRootId();
    const rootEntry = byId.get(rootId);
    if (rootEntry && isVisible(rootEntry)) {
      rows.push({ id: rootId, entry: rootEntry, prefix: "", kind: "tip" });
    }
    const rootKids = visibleChildren(rootId);
    if (rootKids.length === 1) {
      walk(rootKids[0]!, [], false);
    } else {
      for (let i = 0; i < rootKids.length; i++) {
        const last = i === rootKids.length - 1;
        walk(rootKids[i]!, [last ? " " : "│"], true);
      }
    }

    if (rows.length === 0) {
      bus.emit("ui:info", { message: "fork: no past prompts yet" });
      return;
    }

    const items: SelectItem[] = rows.map((r) => {
      const treePrefix = r.prefix ? `${r.prefix} ` : "";
      if (r.kind === "msg") {
        const raw = r.entry.type === "message" && typeof r.entry.message.content === "string"
          ? r.entry.message.content : "";
        const text = stripContextWrappers(raw).slice(0, 70).replace(/\n/g, " ");
        return { value: `msg:${r.id}`, label: `${treePrefix}${text}` };
      }
      const label = r.id === activeLeaf ? "● current" : "leaf";
      return { value: `tip:${r.id}`, label: `${treePrefix}${label}` };
    });
    const picker = app.createSelectList(items, { visibleRows: 15 });
    const activeIdx = items.findIndex((it) => it.value === `tip:${activeLeaf}`);
    picker.setSelectedIndex(activeIdx >= 0 ? activeIdx : items.length - 1);
    const hint = new InfoLine(renderer, "↑↓ move · enter: select · esc: cancel");

    const close = (): void => {
      pickerOpen = false;
      app.footerSlot.removeChild(picker.node);
      app.footerSlot.removeChild(hint.node);
      app.focusInput();
      app.requestRender();
    };

    picker.onSelect(async (item) => {
      close();
      const [kind, id] = item.value.split(":") as ["msg" | "tip", string];
      if (kind === "tip") {
        if (id === store.getActiveLeaf()) return;
        store.setActiveLeaf(id);
        applyBranchMessages(ctx, getStore, capture);
        bus.emit("ui:info", { message: `fork: switched to branch tip ${id.slice(0, 6)}` });
        await rebuildChat();
        refreshFooterStats();
        return;
      }
      const entry = byId.get(id);
      if (!entry || entry.type !== "message") return;
      const targetLeaf = entry.parentId;
      store.setActiveLeaf(targetLeaf);
      applyBranchMessages(ctx, getStore, capture);
      const raw = typeof entry.message.content === "string" ? entry.message.content : "";
      input.setText(stripContextWrappers(raw));
      bus.emit("ui:info", { message: `fork: rewound to ${targetLeaf.slice(0, 6)}` });
      await rebuildChat();
      refreshFooterStats();
    });
    picker.onCancel(close);

    pickerOpen = true;
    app.footerSlot.addChild(hint.node);
    app.footerSlot.addChild(picker.node);
    app.setFocus(picker.node);
    app.requestRender();
  };

  const openSessionPicker = async (): Promise<void> => {
    if (pickerOpen) return;

    const hint = new InfoLine(renderer, "↑↓ move · enter: resume · d: delete · esc: cancel");

    const close = (): void => {
      if (activeSessionPicker) app.footerSlot.removeChild(activeSessionPicker.node);
      app.footerSlot.removeChild(hint.node);
      activeSessionPicker = null;
      activeSessionRepopulate = null;
      activeSessionClose = null;
      pickerOpen = false;
      app.focusInput();
      app.requestRender();
    };

    const populate = (keepIndex?: number): boolean => {
      if (activeSessionPicker) app.footerSlot.removeChild(activeSessionPicker.node);
      const currentId = getStore().current().id;
      const list = getStore().listSessions().filter((s) => s.id !== currentId);
      if (list.length === 0) {
        activeSessionPicker = null;
        return false;
      }
      const items: SelectItem[] = list.map((s) => ({
        value: s.id,
        label: formatSessionRow(s, false),
      }));
      const picker = app.createSelectList(items, { visibleRows: 15 });
      if (keepIndex !== undefined) {
        picker.setSelectedIndex(Math.min(keepIndex, items.length - 1));
      }
      picker.onSelect(async (item) => {
        const id = item.value;
        close();
        resumeSession(ctx, getStore, capture, id);
        bus.emit("ui:info", { message: `resumed session ${id}` });
        await rebuildChat();
        refreshFooterStats();
      });
      picker.onCancel(close);
      activeSessionPicker = picker;
      app.footerSlot.addChild(picker.node);
      app.setFocus(picker.node);
      return true;
    };

    app.footerSlot.addChild(hint.node);
    if (!populate()) {
      app.footerSlot.removeChild(hint.node);
      bus.emit("ui:info", { message: "no past sessions in this cwd" });
      return;
    }
    pickerOpen = true;
    activeSessionRepopulate = populate;
    activeSessionClose = close;
    app.requestRender();
  };

  // /jobs with no arguments opens a live picker; "/jobs cancel <id>" still goes to core.
  let activeJobsPicker: SelectView | null = null;
  let jobsRepopulate: ((keepIndex?: number) => boolean) | null = null;
  let jobsClose: (() => void) | null = null;
  const jobService = () => ctx.call("jobs:service") as BackgroundJobs | undefined;
  const jobsNewestFirst = (): ReturnType<BackgroundJobs["list"]> => [...(jobService()?.list() ?? [])].reverse();
  const selectedJobIndex = (): number => {
    const id = activeJobsPicker?.getSelectedItem()?.value;
    return Math.max(0, jobsNewestFirst().findIndex((j) => String(j.id) === id));
  };

  const openJobsPicker = (): void => {
    if (pickerOpen) return;
    const service = jobService();
    const hint = new InfoLine(renderer, "↑↓ move · enter: show output · x: cancel · esc: close");

    const close = (): void => {
      if (activeJobsPicker) app.footerSlot.removeChild(activeJobsPicker.node);
      app.footerSlot.removeChild(hint.node);
      activeJobsPicker = null;
      jobsRepopulate = null;
      jobsClose = null;
      pickerOpen = false;
      app.focusInput();
      app.requestRender();
    };

    const populate = (keepIndex?: number): boolean => {
      if (activeJobsPicker) app.footerSlot.removeChild(activeJobsPicker.node);
      const jobs = jobsNewestFirst();
      if (jobs.length === 0) { activeJobsPicker = null; return false; }
      const items: SelectItem[] = jobs.map((j) => ({ value: String(j.id), label: formatJobRow(j) }));
      const picker = app.createSelectList(items, { visibleRows: 12 });
      if (keepIndex !== undefined) picker.setSelectedIndex(Math.min(keepIndex, items.length - 1));
      picker.onSelect((item) => {
        const job = service?.get(Number(item.value));
        close();
        if (!job || !service) return;
        const view = renderer.text({ paddingX: 1 });
        view.setLines(formatJobOutput(job, service.peek(job.id)));
        appendEntry(renderer.spacer(1), { t: "plain" });
        appendEntry(view.node, { t: "plain" });
        app.requestRender();
      });
      picker.onCancel(close);
      activeJobsPicker = picker;
      app.footerSlot.addChild(picker.node);
      app.setFocus(picker.node);
      return true;
    };

    app.footerSlot.addChild(hint.node);
    if (!populate()) {
      app.footerSlot.removeChild(hint.node);
      bus.emit("ui:info", { message: "No background jobs." });
      return;
    }
    pickerOpen = true;
    jobsRepopulate = populate;
    jobsClose = close;
    app.requestRender();
  };
  ctx.adviseCommand("jobs", (next, args) => (args.trim() ? next(args) : openJobsPicker()));

  /** Shows a subagent's conversation so far, from its producer's agent:task-transcript. */
  const showTaskTranscript = (task: TaskSnapshot): void => {
    const messages = ctx.list().includes("agent:task-transcript")
      ? (ctx.call("agent:task-transcript", task.id) as TaskMessage[] | undefined)
      : undefined;
    if (!messages) {
      bus.emit("ui:info", { message: `No transcript kept for ${task.label} (${task.id}).` });
      return;
    }
    const view = renderer.text({ paddingX: 1 });
    const snapshot = [...messages];
    view.setRenderFn((width) => formatTaskTranscript(task, snapshot, Math.max(1, width - 2)));
    appendEntry(renderer.spacer(1), { t: "plain" });
    appendEntry(view.node, { t: "plain" });
    app.requestRender();
  };

  let activeTasksPicker: SelectView | null = null;
  let tasksClose: (() => void) | null = null;
  const canControlTasks = (): boolean => ctx.list().includes("agent:task-cancel");

  const openTasksPicker = (): void => {
    if (pickerOpen) return;
    const tasks = [...recentTasks.values()].reverse();
    if (tasks.length === 0) {
      bus.emit("ui:info", { message: "No subagents have run yet." });
      return;
    }
    const hint = new InfoLine(renderer, `↑↓ move · enter: show transcript${canControlTasks() ? " · s: steer · x: cancel" : ""} · esc: close`);
    const items: SelectItem[] = tasks.map((t) => ({ value: t.id, label: formatTaskRow(t, 100) }));
    const picker = app.createSelectList(items, { visibleRows: 12 });
    const close = (): void => {
      app.footerSlot.removeChild(picker.node);
      app.footerSlot.removeChild(hint.node);
      activeTasksPicker = null;
      tasksClose = null;
      pickerOpen = false;
      app.focusInput();
      app.requestRender();
    };
    picker.onSelect((item) => {
      close();
      // The latest snapshot: the agent may have moved on while the picker was open.
      const task = recentTasks.get(item.value);
      if (task) showTaskTranscript(task);
    });
    picker.onCancel(close);
    app.footerSlot.addChild(hint.node);
    app.footerSlot.addChild(picker.node);
    app.setFocus(picker.node);
    activeTasksPicker = picker;
    tasksClose = close;
    pickerOpen = true;
    app.requestRender();
  };

  /** `x` in /tasks: stop the selected agent alone; the rest of its run goes on. */
  const cancelSelectedTask = (): void => {
    const task = recentTasks.get(activeTasksPicker?.getSelectedItem()?.value ?? "");
    tasksClose?.();
    if (!task) return;
    const ok = ctx.call("agent:task-cancel", task.id) as boolean;
    bus.emit("ui:info", { message: ok ? `Cancelling ${task.label}.` : `${task.label} isn't running.` });
  };

  /** `s` in /tasks: a message for the selected agent, delivered after its current tool call. */
  const steerSelectedTask = async (): Promise<void> => {
    const task = recentTasks.get(activeTasksPicker?.getSelectedItem()?.value ?? "");
    tasksClose?.();
    if (!task) return;
    if (!isLive(recentTasks.get(task.id) ?? task)) {
      bus.emit("ui:info", { message: `${task.label} isn't running.` });
      return;
    }
    const text = await inputPrompt.prompt({ title: `steer ${task.label} · enter: send · esc: cancel` });
    if (!text?.trim()) return;
    const ok = ctx.call("agent:task-steer", task.id, text) as boolean;
    bus.emit("ui:info", { message: ok ? `Sent to ${task.label}; it sees it after its current step.` : `${task.label} isn't running any more.` });
  };
  ctx.registerCommand("tasks", "Pick a subagent to show its transcript", () => openTasksPicker());

  const toggleThinking = (): void => {
    hideThinking = !hideThinking;
    // Reasoning isn't persisted; toggle live controllers instead of rebuilding.
    for (const e of chatEntries) {
      if (e.t === "thinking") e.ctrl.setHidden(hideThinking);
    }
    app.requestRender();
  };

  const jobControl = process.platform !== "win32";
  let suspended = false;
  let terminalYielded = false;
  const resumeFromSuspend = (): void => {
    if (!suspended) return;
    suspended = false;
    applyOutputMode(renderer.capabilities.rawOutput);
    app.start();
    app.requestRender(true);
  };
  const suspendToShell = (): void => {
    if (suspended || terminalYielded) return;
    suspended = true;
    app.stop();
    process.kill(process.pid, "SIGSTOP");
  };
  if (jobControl) process.on("SIGCONT", resumeFromSuspend);

  ctx.define("ashi:terminal:yield", async (run: () => unknown | Promise<unknown>) => {
    if (terminalYielded || suspended) return;
    terminalYielded = true;
    const wasRaw = process.stdin.isRaw;
    app.stop();
    applyOutputMode(true);
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    try {
      return await run();
    } finally {
      process.stdin.setRawMode?.(wasRaw);
      applyOutputMode(renderer.capabilities.rawOutput);
      app.start();
      app.requestRender(true);
      terminalYielded = false;
    }
  });

  ctx.define("ashi:on-key", (handler: KeyHandler) => app.onKey(handler));

  app.onKey((key: KeyEvent) => {
    if (key.isRelease() || key.isRepeat()) return;
    if (key.matches("ctrl+v")) {
      captureClipboardImage();
      return { consume: true };
    }
    if (key.matches("escape")) {
      if (processing) {
        bus.emit("agent:cancel-request", {});
        return { consume: true };
      }
      if (shellForegroundBusy) {
        // Literal ^C byte; PTY translates to SIGINT for the foreground process.
        bus.emit("shell:pty-write", { data: "\x03" });
        return { consume: true };
      }
    }
    if (activeTasksPicker && canControlTasks() && (key.matches("x") || key.matches("s"))) {
      if (key.matches("x")) cancelSelectedTask();
      else void steerSelectedTask();
      app.requestRender();
      return { consume: true };
    }
    if (activeJobsPicker && key.matches("x")) {
      const id = Number(activeJobsPicker.getSelectedItem()?.value);
      const keep = selectedJobIndex();
      if (!jobService()?.cancel(id)) bus.emit("ui:info", { message: `#${id} isn't running.` });
      else if (!jobsRepopulate?.(keep)) jobsClose?.();
      app.requestRender();
      return { consume: true };
    }
    if (activeSessionPicker && key.matches("d")) {
      const selected = activeSessionPicker.getSelectedItem();
      if (selected) {
        const currentId = getStore().current().id;
        const idx = getStore().listSessions()
          .filter((s) => s.id !== currentId)
          .findIndex((s) => s.id === selected.value);
        try {
          getStore().deleteSession(selected.value);
        } catch (e) {
          bus.emit("ui:error", { message: `delete failed: ${(e as Error).message}` });
          return { consume: true };
        }
        if (!activeSessionRepopulate?.(idx)) activeSessionClose?.();
        app.requestRender();
      }
      return { consume: true };
    }
    if (key.matches("up") && queuedQueries.length > 0 && input.getText().length === 0) {
      const last = queuedQueries.pop()!;
      bus.emit("agent:steer-cancel", {});
      renderQueueSlot();
      input.setText(last.query);
      pendingImages = last.images;
      app.requestRender();
      return { consume: true };
    }
    if (key.matches("backspace") && shellMode && input.getText().length === 0) {
      // Two-step exit: first backspace clears the private signal, second exits shell mode.
      if (pendingPrivate) setPendingPrivate(false);
      else setShellMode(false);
      return { consume: true };
    }
    if (key.matches("ctrl+c")) {
      input.setText("");
      return { consume: true };
    }
    if (key.matches("ctrl+d") && input.getText().length === 0) {
      ctx.quit();
      return { consume: true };
    }
    if (jobControl && key.matches("ctrl+z")) {
      suspendToShell();
      return { consume: true };
    }
    if (key.matches("ctrl+t")) {
      toggleThinking();
      return { consume: true };
    }
    if (key.matches("shift+tab")) {
      const { level, levels, supported } = bus.emitPipe("config:get-thinking", {
        level: "off", levels: [] as string[], supported: true,
      });
      if (supported && levels.length > 0) {
        const next = levels[(levels.indexOf(level) + 1) % levels.length];
        bus.emit("config:set-thinking", { level: next });
      }
      return { consume: true };
    }
    if (key.matches("ctrl+b")) {
      if (activeTools.size === 0) {
        bus.emit("ui:info", { message: "No running tool call to move to the background." });
      } else {
        bus.emit("agent:tool-detach", {});
      }
      return { consume: true };
    }
    if (key.matches("ctrl+o")) {
      allExpanded = !allExpanded;
      // Toggle only the latest turn; re-rendering the whole transcript is O(history).
      let start = 0;
      for (let i = chatEntries.length - 1; i >= 0; i--) {
        if (chatEntries[i]!.t === "user") { start = i; break; }
      }
      for (let i = start; i < chatEntries.length; i++) {
        const e = chatEntries[i]!;
        if (e.t === "group") e.group.setExpanded(allExpanded);
        else if (e.t === "segment") e.seg.setExpanded(allExpanded);
        else if (e.t === "pair") e.result.setExpanded(allExpanded);
      }
      app.requestRender();
      return { consume: true };
    }
    return undefined;
  });

  app.start();

  return {
    stop: () => {
      process.off("SIGCONT", resumeFromSuspend);
      app.stop();
    },
    openTreePicker,
    openSessionPicker,
    rebuildChat,
  };
}
