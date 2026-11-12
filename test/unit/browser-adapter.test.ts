import assert from "node:assert/strict";
import test from "node:test";

import { createCodexIabAdapter } from "../../src/browser/codex-iab/chatgpt-client.js";
import {
  commitDeliveryTimeoutRetry,
  type DeliveryTimeoutRetryCommitResult,
} from "../../src/browser/codex-iab/delivery-timeout.js";
import type {
  BrowserAdapter,
  BrowserTurnInput,
  ControllerTurn,
} from "../../src/browser/browser-adapter.js";
import { deliveryTimeoutEvidenceHash } from "../../src/browser/delivery-timeout.js";
import { CueLineError } from "../../src/core/errors.js";
import { commandHash } from "../../src/core/ids.js";
import {
  readPageChatState,
  readPageComposerState,
  resolveIabBrowser,
  type IabBrowser,
  type IabLocator,
  type IabTab,
  type PageComposerState,
  type PageChatState,
} from "../../src/browser/codex-iab/bootstrap.js";
import { acquireChatGptTab } from "../../src/browser/codex-iab/tab-discovery.js";
/*
 * Keep these browser-runtime tests at the public adapter boundary. The actual
 * page evaluator runs against a tiny DOM double so newline handling cannot be
 * accidentally hidden by fake precomputed composer states.
 */
type BrowserGlobals = typeof globalThis & {
  browser?: IabBrowser;
  iab?: IabBrowser;
  agent?: {
    browsers?: {
      get?(type: string): Promise<IabBrowser>;
    };
  };
  nodeRepl?: {
    requestMeta?: {
      "x-codex-turn-metadata"?: {
        session_id?: unknown;
      };
    };
  };
};

class FakeLocator implements IabLocator {
  readonly fills: string[] = [];
  readonly waits: Array<{ state: string; timeoutMs?: number }> = [];
  clicks = 0;
  countResult = 1;
  failFirstClick = false;
  hangClick = false;
  hangFill = false;
  invokeOnClickBeforeFailure = false;
  firstClickError = "Playwright timeout: detached button";

  constructor(readonly onClick?: () => void) {}

  async count(): Promise<number> {
    return this.countResult;
  }

  async fill(value: string): Promise<void> {
    if (this.hangFill) await new Promise<never>(() => {});
    this.fills.push(value);
  }

  async waitFor(options: { state: string; timeoutMs?: number }): Promise<void> {
    this.waits.push(options);
  }

  async click(): Promise<void> {
    this.clicks += 1;
    if (this.hangClick) {
      await new Promise<never>(() => {});
    }
    if (this.failFirstClick && this.clicks === 1) {
      if (this.invokeOnClickBeforeFailure) this.onClick?.();
      throw new Error(this.firstClickError);
    }
    this.onClick?.();
  }
}

test("submitted-turn observation correlates exact Thinking failed without retry action", async () => {
  const exactConversationUrl = "https://chatgpt.com/c/thinking-failed-adapter";
  const exactRunId = "run_thinking_failed_adapter";
  const exactRequestId = "msg_thinking_failed_adapter";
  const exactPrompt = `controller request ${exactRequestId}`;
  const fixture = fakeBrowser({
    initialUrl: exactConversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [{
      isAnswering: false,
      assistantText: "Thinking failed",
      assistantMessageCount: 24,
      userMessageCount: 32,
      lastMessageRole: "assistant",
      requestMessageFound: true,
      requestMessageFoundBy: "last_text",
      requestMessageScanComplete: true,
      deliveryFailure: null,
      responseFailure: {
        code: "CHATGPT_THINKING_FAILED",
        message: "Thinking failed",
        retryActionAvailable: false,
      },
    }],
    composerStates: [{
      state: "empty",
      inlineTextLength: 0,
      attachmentCount: 0,
      sendButtonEnabled: false,
    }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: exactConversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });
  const observed = await adapter.observeSubmittedTurn!({
    runId: exactRunId,
    round: 24,
    requestId: exactRequestId,
    prompt: exactPrompt,
    durableSubmittedCheckpoint: true,
    baselineUserMessageCount: 31,
    baselineAssistantMessageCount: 23,
    expectedConversationUrl: exactConversationUrl,
  });
  assert.equal(observed.status, "response_failed");
  assert.equal(observed.evidence.responseFailure?.code, "CHATGPT_THINKING_FAILED");
  assert.equal(observed.evidence.responseFailure?.retryActionAvailable, false);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("detached Stopped thinking correlates the exact post-click user turn", async () => {
  const exactConversationUrl = "https://chatgpt.com/c/stopped-thinking-adapter";
  const exactRunId = "run_stopped_thinking_adapter";
  const exactRequestId = "msg_stopped_thinking_adapter";
  const exactPrompt = `controller request ${exactRequestId}`;
  const fixture = fakeBrowser({
    initialUrl: exactConversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [{
      isAnswering: false,
      assistantText: "Thinking failed",
      assistantMessageCount: 23,
      userMessageCount: 32,
      lastMessageRole: "assistant",
      requestMessageFound: false,
      requestMessageFoundBy: null,
      requestMessageScanComplete: true,
      deliveryFailure: null,
      responseFailure: {
        code: "CHATGPT_THINKING_FAILED",
        message: "Thinking failed",
        retryActionAvailable: false,
      },
      responseFailureFoundBy: "conversation_turn",
    }],
    composerStates: [{
      state: "empty",
      inlineTextLength: 0,
      attachmentCount: 0,
      sendButtonEnabled: false,
    }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: exactConversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });
  const observed = await adapter.observeSubmittedTurn!({
    runId: exactRunId,
    round: 24,
    requestId: exactRequestId,
    prompt: exactPrompt,
    durableSubmittedCheckpoint: true,
    baselineUserMessageCount: 31,
    baselineAssistantMessageCount: 23,
    expectedConversationUrl: exactConversationUrl,
  });
  assert.equal(observed.status, "response_failed");
  assert.equal(observed.evidence.responseFailure?.code, "CHATGPT_THINKING_FAILED");
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("Thinking failed while Pro is still answering remains read-only pending", async () => {
  const exactConversationUrl = "https://chatgpt.com/c/thinking-failed-answering";
  const exactRequestId = "msg_thinking_failed_answering";
  const fixture = fakeBrowser({
    initialUrl: exactConversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [{
      isAnswering: true,
      assistantText: "Thinking failed",
      assistantMessageCount: 24,
      userMessageCount: 32,
      lastMessageRole: "assistant",
      requestMessageFound: true,
      requestMessageScanComplete: true,
      deliveryFailure: null,
      responseFailure: {
        code: "CHATGPT_THINKING_FAILED",
        message: "Thinking failed",
        retryActionAvailable: false,
      },
    }],
    composerStates: [{
      state: "empty",
      inlineTextLength: 0,
      attachmentCount: 0,
      sendButtonEnabled: false,
    }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: exactConversationUrl,
    timeoutMs: 1,
    pollIntervalMs: 1,
    stableMs: 0,
  });
  const observed = await adapter.observeSubmittedTurn!({
    runId: "run_thinking_failed_answering",
    round: 24,
    requestId: exactRequestId,
    prompt: `controller request ${exactRequestId}`,
    durableSubmittedCheckpoint: true,
    baselineUserMessageCount: 31,
    baselineAssistantMessageCount: 23,
    expectedConversationUrl: exactConversationUrl,
  });
  assert.equal(observed.status, "pending");
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("rejects a non-conversation URL before touching the Browser runtime", () => {
  let browserTouched = false;
  const browser: IabBrowser = {
    async documentation() {
      browserTouched = true;
    },
    tabs: {
      async new() {
        browserTouched = true;
        throw new Error("BROWSER_MUST_NOT_BE_TOUCHED");
      },
    },
  };

  assert.throws(
    () =>
      createCodexIabAdapter({
        browser,
        conversationUrl: "https://chatgpt.com/c/real-id/not-the-conversation",
      }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_RECONCILIATION_URL_REQUIRED",
  );
  assert.equal(browserTouched, false);
});

function fakeBrowser(options: {
  states: Array<
    Omit<
      PageChatState,
      "pageUrl" | "assistantModelSlug" | "lastUserText" | "lastMessageRole"
    > & {
      pageUrl?: string;
      assistantModelSlug?: string | null;
      lastUserText?: string | null;
      lastMessageRole?: "assistant" | "user" | null;
    }
  >;
  initialUrl?: string;
  submittedUrl?: string;
  failFirstClick?: boolean;
  hangSendClick?: boolean;
  firstSendClickSubmitsBeforeThrow?: boolean;
  cuaAvailable?: boolean;
  coordinateClickError?: string;
  coordinateClickSubmitsBeforeThrow?: boolean;
  deliveryRetryTargetAvailable?: boolean;
  deliveryRetryClickError?: string;
  deliveryRetryCommitResults?: DeliveryTimeoutRetryCommitResult[];
  firstClickError?: string;
  failStateReadAt?: number;
  stateReadError?: string;
  hydratedComposer?: boolean;
  sendButtonAvailable?: boolean;
  initialModel?: string | null;
  /** Labels come from the reasoning-effort button; default: anything that is not a legacy model name. */
  effortModel?: boolean;
  legacyModelPickerPresent?: boolean;
  modelReadSequence?: Array<string | null>;
  proOptionAvailable?: boolean;
  proSelectionSucceeds?: boolean;
  responseModelSlug?: string | null;
  composerStates?: PageComposerState[];
  composerProbeDelayMs?: number;
  sendTargetDelayMs?: number;
  urlReadSequence?: string[];
  archivePostActionUrl?: string;
  archiveClickError?: string;
  archiveClickChangesUrlBeforeThrow?: boolean;
  archiveButtonAvailable?: boolean;
  archiveMenuItemAvailable?: boolean;
  initiallyPinned?: boolean;
  pinMenuItemAvailable?: boolean;
  pinClickError?: string;
  accessibilitySnapshots?: string[];
  documentHasFocus?: boolean | null;
}) {
  const composer = new FakeLocator();
  const hydratedComposer = new FakeLocator();
  const missingHydratedComposer = new FakeLocator();
  missingHydratedComposer.countResult = 0;
  let sendSubmissions = 0;
  const sendButtons = [
    new FakeLocator(() => { sendSubmissions += 1; }),
    new FakeLocator(() => { sendSubmissions += 1; }),
  ];
  const missingSendButton = new FakeLocator();
  missingSendButton.countResult = 0;
  let modelLabel = options.initialModel === undefined ? "Pro" : options.initialModel;
  let modelRead = 0;
  const modelPicker = new FakeLocator();
  const proOption = new FakeLocator(() => {
    if (options.proSelectionSucceeds !== false) modelLabel = "Pro";
  });
  const missingProOption = new FakeLocator();
  missingProOption.countResult = 0;
  let conversationMenuOpen = false;
  const conversationOptionsButton = new FakeLocator(() => {
    conversationMenuOpen = !conversationMenuOpen;
  });
  const missingConversationOptionsButton = new FakeLocator();
  missingConversationOptionsButton.countResult = 0;
  const archiveMenuItem = new FakeLocator(() => {
    url = options.archivePostActionUrl ?? "https://chatgpt.com/";
  });
  const missingArchiveMenuItem = new FakeLocator();
  missingArchiveMenuItem.countResult = 0;
  let pinned = options.initiallyPinned ?? false;
  const pinMenuItem = new FakeLocator(() => {
    pinned = true;
    conversationMenuOpen = false;
  });
  const missingPinMenuItem = new FakeLocator();
  missingPinMenuItem.countResult = 0;
  const unpinMenuItem = new FakeLocator();
  const missingUnpinMenuItem = new FakeLocator();
  missingUnpinMenuItem.countResult = 0;
  if (options.pinClickError) {
    pinMenuItem.failFirstClick = true;
    pinMenuItem.firstClickError = options.pinClickError;
  }
  if (options.archiveClickError) {
    archiveMenuItem.failFirstClick = true;
    archiveMenuItem.firstClickError = options.archiveClickError;
    archiveMenuItem.invokeOnClickBeforeFailure =
      options.archiveClickChangesUrlBeforeThrow ?? false;
  }
  sendButtons[0]!.failFirstClick = options.failFirstClick ?? false;
  sendButtons[0]!.invokeOnClickBeforeFailure =
    options.firstSendClickSubmitsBeforeThrow ?? false;
  sendButtons[0]!.firstClickError = options.firstClickError ?? sendButtons[0]!.firstClickError;
  for (const sendButton of sendButtons) {
    sendButton.hangClick = options.hangSendClick ?? false;
    sendButton.firstClickError = options.firstClickError ?? sendButton.firstClickError;
  }
  const requestedRoles: Array<{ role: string; name: string; exact?: boolean }> = [];
  const legacyModelLabel =
    /^(?:Instant(?:\s+\d+(?:\.\d+)*)?|Medium|High|Extra High|Thinking|Auto|Pro(?:\s+(?:Standard|Extended))?)$/i;
  const modelReading = (label: string | null) =>
    label === null
      ? null
      : { label, effort: options.effortModel ?? !legacyModelLabel.test(label) };
  const requestedSelectors: string[] = [];
  let stateIndex = 0;
  let stateRead = 0;
  let url = options.initialUrl ?? "https://chatgpt.com/";
  let sendLookup = 0;
  let coordinateClicks = 0;
  let deliveryRetryClicks = 0;
  let deliveryRetryTargetInspections = 0;
  let deliveryRetryCommitAttempts = 0;
  let composerStateRead = 0;
  let urlRead = 0;
  let accessibilitySnapshotRead = 0;
  let hangUrlReads = false;

  const playwright = {
    locator(selector: string) {
      requestedSelectors.push(selector);
      if (selector.includes("button.__composer-pill")) return modelPicker;
      if (selector === '[data-testid="conversation-options-button"]') {
        return options.archiveButtonAvailable === false
          ? missingConversationOptionsButton
          : conversationOptionsButton;
      }
      return options.hydratedComposer ? hydratedComposer : missingHydratedComposer;
    },
    getByRole(role: string, query: { name: string; exact?: boolean }) {
      requestedRoles.push(
        query.exact === undefined
          ? { role, name: query.name }
          : { role, name: query.name, exact: query.exact },
      );
      if (role === "textbox") return composer;
      if (role === "menuitemradio" && query.name === "Pro") {
        return options.proOptionAvailable === false ? missingProOption : proOption;
      }
    if (role === "menuitem" && (query.name === "Archive" || query.name === "封存")) {
      return options.archiveMenuItemAvailable === false || !conversationMenuOpen
        ? missingArchiveMenuItem
        : archiveMenuItem;
    }
    if (role === "menuitem" && (query.name === "Pin chat" || query.name === "釘選對話")) {
      return options.pinMenuItemAvailable === false || pinned || !conversationMenuOpen
        ? missingPinMenuItem
        : pinMenuItem;
    }
    if (
      role === "menuitem" &&
      (query.name === "Unpin chat" || query.name === "取消釘選對話")
    ) {
      return pinned && conversationMenuOpen ? unpinMenuItem : missingUnpinMenuItem;
    }
      if (options.sendButtonAvailable === false) {
        return missingSendButton;
      }
      const locator = sendButtons[Math.min(sendLookup, sendButtons.length - 1)]!;
      sendLookup += 1;
      return locator;
    },
    async evaluate<Result, Argument = undefined>(
      _pageFunction: (argument: Argument) => Result | Promise<Result>,
      argument?: Argument,
    ) {
      if (
        typeof argument === "object" &&
        argument !== null &&
        "retryCommit" in argument
      ) {
      const commitResults = options.deliveryRetryCommitResults ?? [
        {
          status: "ready_to_click" as const,
          coordinate: { x: 512, y: 300 },
        },
      ];
        const result =
          commitResults[
            Math.min(deliveryRetryCommitAttempts, commitResults.length - 1)
          ]!;
        deliveryRetryCommitAttempts += 1;
        if (options.deliveryRetryClickError) {
          throw new Error(options.deliveryRetryClickError);
        }
      return result as Result;
      }
      if (
        typeof argument === "object" &&
        argument !== null &&
        "retryProbe" in argument
      ) {
        deliveryRetryTargetInspections += 1;
        if (options.deliveryRetryTargetAvailable === false) return null as Result;
        const retryButton = {
          tagName: "button",
          role: null,
          ariaLabel: null,
          testId: null,
          id: null,
          className: "retry-action",
        };
        return {
          coordinate: { x: 512, y: 300 },
          buttonRect: {
            x: 480,
            y: 280,
            width: 64,
            height: 40,
            top: 280,
            right: 544,
            bottom: 320,
            left: 480,
          },
          viewport: { width: 1440, height: 900 },
          devicePixelRatio: 2,
          elementFromPoint: retryButton,
          elementFromPointButtonAncestor: retryButton,
          elementFromPointMatchesButton: true,
          documentHasFocus: true,
          documentVisibilityState: "visible",
        } as Result;
      }
      if (
        typeof argument === "object" &&
        argument !== null &&
        "composerProbe" in argument
      ) {
        if (options.composerProbeDelayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.composerProbeDelayMs));
        }
        const states = options.composerStates ?? [
          {
            state: "inline_ready",
            inlineTextLength:
              typeof (argument as { expectedPrompt?: unknown }).expectedPrompt === "string"
                ? (argument as unknown as { expectedPrompt: string }).expectedPrompt.length
                : 1,
            attachmentCount: 0,
            sendButtonEnabled: true,
          },
        ];
        const state = states[Math.min(composerStateRead, states.length - 1)]!;
        composerStateRead += 1;
        return state as Result;
      }
      if (
        typeof argument === "object" &&
        argument !== null &&
        "modelPickerSelector" in argument
      ) {
        if (options.modelReadSequence) {
          const value =
            options.modelReadSequence[
              Math.min(modelRead, options.modelReadSequence.length - 1)
            ] ?? null;
          modelRead += 1;
          return modelReading(value) as Result;
        }
        const hasLegacyPicker = options.legacyModelPickerPresent !== false;
        return modelReading(hasLegacyPicker ? modelLabel : null) as Result;
      }
      if (
        typeof argument === "object" &&
        argument !== null &&
        "sendButtonNames" in argument
      ) {
        if (options.sendTargetDelayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.sendTargetDelayMs));
        }
        const sendButton = {
          tagName: "button",
          role: null,
          ariaLabel: "Send prompt",
          testId: "send-button",
          id: null,
          className: "composer-submit",
        };
        return {
          coordinate: { x: 1024, y: 398 },
          buttonRect: {
            x: 1000,
            y: 374,
            width: 48,
            height: 48,
            top: 374,
            right: 1048,
            bottom: 422,
            left: 1000,
          },
          viewport: { width: 1440, height: 900 },
          devicePixelRatio: 2,
          elementFromPoint: sendButton,
          elementFromPointButtonAncestor: sendButton,
          elementFromPointMatchesButton: true,
          documentHasFocus:
            options.documentHasFocus === undefined
              ? true
              : options.documentHasFocus,
          documentVisibilityState: "visible",
        } as Result;
      }
      const currentRead = stateRead;
      stateRead += 1;
      if (options.failStateReadAt === currentRead) {
        throw new Error(options.stateReadError ?? "Browser webview attach timeout");
      }
      const state = options.states[Math.min(stateIndex, options.states.length - 1)]!;
      stateIndex += 1;
      if (!state.isAnswering && options.submittedUrl) {
        url = options.submittedUrl;
      }
      return {
        ...state,
        pageUrl: state.pageUrl ?? url,
        lastUserText: state.lastUserText ?? null,
        lastMessageRole:
          state.lastMessageRole ?? (state.assistantMessageCount > 0 ? "assistant" : null),
        assistantModelSlug:
          state.assistantModelSlug ??
          (state.assistantMessageCount > 0
            ? options.responseModelSlug ?? "gpt-5-6-pro"
            : null),
        requestMessageScanComplete:
          state.requestMessageScanComplete ??
          (typeof argument === "object" &&
            argument !== null &&
            "exactControllerIdentity" in argument),
      } as Result;
    },
    async domSnapshot() {
      const snapshots = options.accessibilitySnapshots ?? [];
      const snapshot = snapshots[
        Math.min(accessibilitySnapshotRead, Math.max(0, snapshots.length - 1))
      ];
      accessibilitySnapshotRead += 1;
      return snapshot ?? "";
    },
    async waitForTimeout() {},
  };

  const tab: IabTab = {
    id: "fake-chatgpt-tab",
    async goto(nextUrl) {
      url = nextUrl;
    },
    async url() {
      if (hangUrlReads) {
        return new Promise<string>(() => {});
      }
      if (options.urlReadSequence) {
        const next = options.urlReadSequence[
          Math.min(urlRead, options.urlReadSequence.length - 1)
        ];
        urlRead += 1;
        if (next !== undefined) return next;
      }
      return url;
    },
    playwright,
  };
  if (options.cuaAvailable) {
    tab.cua = {
      async click({ x, y }) {
        if (x === 512 && y === 300) {
          deliveryRetryClicks += 1;
          if (options.deliveryRetryClickError) {
            throw new Error(options.deliveryRetryClickError);
          }
          return;
        }
        assert.deepEqual({ x, y }, { x: 1024, y: 398 });
        coordinateClicks += 1;
        if (options.coordinateClickSubmitsBeforeThrow) sendSubmissions += 1;
        if (options.coordinateClickError) throw new Error(options.coordinateClickError);
        sendSubmissions += 1;
      },
    };
  }
  const browser: IabBrowser = {
    async documentation() {},
    tabs: { async new() { return tab; } },
  };
  return {
    browser,
    tab,
    composer,
    hydratedComposer,
    modelPicker,
    proOption,
    requestedRoles,
    requestedSelectors,
    sendButtons,
    conversationOptionsButton,
    archiveMenuItem,
    pinMenuItem,
    unpinMenuItem,
    isPinned: () => pinned,
    hangFutureUrlReads: () => {
      hangUrlReads = true;
    },
    coordinateClicks: () => coordinateClicks,
    deliveryRetryClicks: () => deliveryRetryClicks,
    deliveryRetryTargetInspections: () => deliveryRetryTargetInspections,
    deliveryRetryCommitAttempts: () => deliveryRetryCommitAttempts,
    sendSubmissions: () => sendSubmissions,
    accessibilitySnapshotReads: () => accessibilitySnapshotRead,
  };
}

test("rejects unsafe browser timing options before touching the Browser runtime", () => {
  const invalid: Array<{
    options: Parameters<typeof createCodexIabAdapter>[0];
    code: string;
  }> = [
    { options: { timeoutMs: 0 }, code: "IAB_TIMEOUT_INVALID" },
    { options: { timeoutMs: -1 }, code: "IAB_TIMEOUT_INVALID" },
    { options: { timeoutMs: Number.NaN }, code: "IAB_TIMEOUT_INVALID" },
    { options: { timeoutMs: Number.POSITIVE_INFINITY }, code: "IAB_TIMEOUT_INVALID" },
    { options: { timeoutMs: 2_147_483_648 }, code: "IAB_TIMEOUT_INVALID" },
    { options: { composerReadyTimeoutMs: 0 }, code: "IAB_COMPOSER_READY_TIMEOUT_INVALID" },
    { options: { composerReadyTimeoutMs: Number.NaN }, code: "IAB_COMPOSER_READY_TIMEOUT_INVALID" },
    {
      options: { composerReadyTimeoutMs: 2_147_483_648 },
      code: "IAB_COMPOSER_READY_TIMEOUT_INVALID",
    },
    { options: { browserOperationTimeoutMs: 0 }, code: "IAB_BROWSER_OPERATION_TIMEOUT_INVALID" },
    {
      options: { browserOperationTimeoutMs: Number.POSITIVE_INFINITY },
      code: "IAB_BROWSER_OPERATION_TIMEOUT_INVALID",
    },
    { options: { pollIntervalMs: 0 }, code: "IAB_POLL_INTERVAL_INVALID" },
    { options: { pollIntervalMs: -1 }, code: "IAB_POLL_INTERVAL_INVALID" },
    { options: { pollIntervalMs: 0.5 }, code: "IAB_POLL_INTERVAL_INVALID" },
    { options: { pollIntervalMs: 2_147_483_648 }, code: "IAB_POLL_INTERVAL_INVALID" },
    { options: { stableMs: -1 }, code: "IAB_STABLE_WINDOW_INVALID" },
    { options: { stableMs: Number.NaN }, code: "IAB_STABLE_WINDOW_INVALID" },
    { options: { stableMs: 0.5 }, code: "IAB_STABLE_WINDOW_INVALID" },
    { options: { stableMs: 2_147_483_648 }, code: "IAB_STABLE_WINDOW_INVALID" },
  ];

  for (const fixture of invalid) {
    assert.throws(
      () => createCodexIabAdapter(fixture.options),
      (error: unknown) => error instanceof CueLineError && error.code === fixture.code,
    );
  }
});

test("accepts an explicit zero stabilization window for deterministic tests", () => {
  assert.doesNotThrow(() =>
    createCodexIabAdapter({ timeoutMs: 1, pollIntervalMs: 1, stableMs: 0 }),
  );
});

test("pins one exact controller conversation and proves the resulting menu state", async () => {
  const conversationUrl = "https://chatgpt.com/c/pin-browser-adapter";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: true,
        assistantText: "working",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
  });

  const evidence = await adapter.pinConversation!({ conversationUrl });

  assert.equal(fixture.conversationOptionsButton.clicks, 2);
  assert.equal(fixture.pinMenuItem.clicks, 1);
  assert.equal(fixture.isPinned(), true);
  assert.deepEqual(evidence, {
    conversationUrl,
    proof: "unpin_menuitem_observed",
    result: "pinned",
  });
});

test("pin ensure is idempotent for an already pinned conversation", async () => {
  const conversationUrl = "https://chatgpt.com/c/pin-browser-already";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initiallyPinned: true,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({ browser: fixture.browser, conversationUrl });

  const evidence = await adapter.pinConversation!({ conversationUrl });

  assert.equal(fixture.pinMenuItem.clicks, 0);
  assert.equal(evidence.result, "already_pinned");
});

test("multiple adapters pin their exact conversations independently", async () => {
  const urls = [
    "https://chatgpt.com/c/pin-browser-run-a",
    "https://chatgpt.com/c/pin-browser-run-b",
  ];
  const fixtures = urls.map((conversationUrl) =>
    fakeBrowser({
      initialUrl: conversationUrl,
      states: [
        {
          pageUrl: conversationUrl,
          isAnswering: true,
          assistantText: "working",
          assistantMessageCount: 1,
        },
      ],
    }),
  );
  const adapters = fixtures.map((fixture, index) =>
    createCodexIabAdapter({
      browser: fixture.browser,
      conversationUrl: urls[index]!,
    }),
  );

  await Promise.all(
    adapters.map((adapter, index) =>
      adapter.pinConversation!({ conversationUrl: urls[index]! }),
    ),
  );

  assert.deepEqual(fixtures.map((fixture) => fixture.isPinned()), [true, true]);
  assert.deepEqual(fixtures.map((fixture) => fixture.pinMenuItem.clicks), [1, 1]);
});

test("pin ensure never opens controls for a different bound conversation", async () => {
  const conversationUrl = "https://chatgpt.com/c/pin-browser-bound";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({ browser: fixture.browser, conversationUrl });

  await assert.rejects(
    adapter.pinConversation!({
      conversationUrl: "https://chatgpt.com/c/pin-browser-other",
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_PIN_MISMATCH",
  );
  assert.equal(fixture.conversationOptionsButton.clicks, 0);
  assert.equal(fixture.pinMenuItem.clicks, 0);
});

test("conversation rollover never opens a successor while Pro is answering", async () => {
  const conversationUrl = "https://chatgpt.com/c/rollover-pro-active";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: true,
        assistantText: "",
        assistantMessageCount: 0,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
  });

  await assert.rejects(
    adapter.openNewConversation!({
      predecessorConversationUrl: conversationUrl,
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_ROTATION_PRO_ACTIVE",
  );
});

test("archives one exact completed conversation with one Archive click", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-browser-adapter";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    archivePostActionUrl: "https://chatgpt.com/",
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
  });

  const evidence = await adapter.archiveConversation!({ conversationUrl });

  assert.equal(fixture.conversationOptionsButton.clicks, 1);
  assert.equal(fixture.archiveMenuItem.clicks, 1);
  assert.deepEqual(evidence, {
    conversationUrl,
    proof: "conversation_url_changed",
    postActionUrl: "https://chatgpt.com/",
  });
});

test("an ambiguous Archive click is never retried", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-browser-ambiguous";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    archiveClickError: "Playwright timeout after Archive click",
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });

  await assert.rejects(
    adapter.archiveConversation!({ conversationUrl }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_ARCHIVE_AMBIGUOUS",
  );
  assert.equal(fixture.archiveMenuItem.clicks, 1);
});

test("a timed-out Archive click is accepted only when URL change proves completion", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-browser-timeout-proven";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    archiveClickError: "Playwright timeout after accepted Archive click",
    archiveClickChangesUrlBeforeThrow: true,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });

  const evidence = await adapter.archiveConversation!({ conversationUrl });

  assert.equal(evidence.proof, "conversation_url_changed");
  assert.equal(fixture.archiveMenuItem.clicks, 1);
});

test("refuses to archive a conversation other than the adapter binding", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-browser-bound";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });

  await assert.rejects(
    adapter.archiveConversation!({
      conversationUrl: "https://chatgpt.com/c/archive-browser-other",
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_ARCHIVE_MISMATCH",
  );
  assert.equal(fixture.conversationOptionsButton.clicks, 0);
  assert.equal(fixture.archiveMenuItem.clicks, 0);
});

test("never opens archive controls while ChatGPT Pro is answering", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-pro-active";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: true,
        assistantText: "still answering",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });

  await assert.rejects(
    adapter.archiveConversation!({ conversationUrl }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_ARCHIVE_PRO_ACTIVE",
  );
  assert.equal(fixture.conversationOptionsButton.clicks, 0);
  assert.equal(fixture.archiveMenuItem.clicks, 0);
});

test("never clicks Archive when Pro starts answering after the menu opens", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-pro-restarted";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
      {
        pageUrl: conversationUrl,
        isAnswering: true,
        assistantText: "new answer",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });

  await assert.rejects(
    adapter.archiveConversation!({ conversationUrl }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_ARCHIVE_PRO_ACTIVE",
  );
  assert.equal(fixture.conversationOptionsButton.clicks, 1);
  assert.equal(fixture.archiveMenuItem.clicks, 0);
});

test("never clicks Archive when the tab navigates after the menu opens", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-navigation-race";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
      {
        pageUrl: "https://chatgpt.com/c/different-conversation",
        isAnswering: false,
        assistantText: "different conversation",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });

  await assert.rejects(
    adapter.archiveConversation!({ conversationUrl }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_ARCHIVE_MISMATCH",
  );
  assert.equal(fixture.conversationOptionsButton.clicks, 1);
  assert.equal(fixture.archiveMenuItem.clicks, 0);
});

test("never clicks Archive when cancellation arrives at the write-ahead checkpoint", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-cancelled-at-checkpoint";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });
  const controller = new AbortController();

  await assert.rejects(
    adapter.archiveConversation!(
      { conversationUrl, signal: controller.signal },
      {
        async onBeforeArchiveClick() {
          controller.abort();
        },
      },
    ),
  );
  assert.equal(fixture.conversationOptionsButton.clicks, 1);
  assert.equal(fixture.archiveMenuItem.clicks, 0);
});

test("never clicks Archive when Pro starts answering during the durable checkpoint", async () => {
  const conversationUrl = "https://chatgpt.com/c/archive-pro-active-during-checkpoint";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "complete",
        assistantMessageCount: 1,
      },
      {
        pageUrl: conversationUrl,
        isAnswering: true,
        assistantText: "new response started",
        assistantMessageCount: 1,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
  });
  let checkpoints = 0;

  await assert.rejects(
    adapter.archiveConversation!(
      { conversationUrl },
      {
        async onBeforeArchiveClick() {
          checkpoints += 1;
        },
      },
    ),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_CONVERSATION_ARCHIVE_PRO_ACTIVE",
  );
  assert.equal(checkpoints, 1);
  assert.equal(fixture.archiveMenuItem.clicks, 0);
});

test("composer probe prefers the visible live contenteditable after delayed hydration", async () => {
  const expectedPrompt =
    "run_id=run_delayed_hydration request_id=msg_delayed_hydration";
  const staleSendButton = {
    disabled: true,
    hidden: true,
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      if (name === "aria-disabled") return "true";
      if (name === "aria-hidden") return "true";
      return null;
    },
  };
  const liveSendButton = {
    disabled: false,
    hidden: false,
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      if (name === "aria-disabled") return "false";
      return null;
    },
  };
  const staleForm = {
    querySelectorAll(selector: string) {
      return selector === "button" ? [staleSendButton] : [];
    },
  };
  const liveForm = {
    querySelectorAll(selector: string) {
      return selector === "button" ? [liveSendButton] : [];
    },
  };
  const staleComposer = {
    innerText: "",
    textContent: "",
    isConnected: true,
    hidden: true,
    getAttribute(name: string) {
      return name === "aria-hidden" ? "true" : null;
    },
    closest() {
      return staleForm;
    },
    checkVisibility() {
      return false;
    },
  };
  const liveComposer = {
    innerText: expectedPrompt,
    textContent: expectedPrompt,
    isConnected: true,
    hidden: false,
    getAttribute() {
      return null;
    },
    closest() {
      return liveForm;
    },
    checkVisibility() {
      return true;
    },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelector() {
        return staleComposer;
      },
      querySelectorAll(selector: string) {
        return selector === '#prompt-textarea[contenteditable="true"]'
          ? [staleComposer, liveComposer]
          : [];
      },
    },
  });
  const tab = {
    playwright: {
      async evaluate<Result, Argument>(
        pageFunction: (argument: Argument) => Result | Promise<Result>,
        argument: Argument,
      ): Promise<Result> {
        return pageFunction(argument);
      },
    },
  } as unknown as IabTab;

  try {
    const state = await readPageComposerState(tab, expectedPrompt, ["Send prompt"]);
    assert.equal(state.state, "inline_ready");
    assert.equal(state.inlineTextLength, expectedPrompt.length);
    assert.equal(state.attachmentCount, 0);
    assert.equal(state.sendButtonEnabled, true);
  } finally {
    if (documentDescriptor) {
      Object.defineProperty(globalThis, "document", documentDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).document;
    }
  }
});

test("normalizes contenteditable block newlines without erasing indentation", async () => {
  const sendButton = {
    disabled: false,
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      if (name === "aria-disabled") return "false";
      return null;
    },
  };
  const form = {
    querySelectorAll(selector: string) {
      return selector === "button" ? [sendButton] : [];
    },
  };
  const composer = {
    innerText: "first line\n\nsecond line",
    textContent: "first line\n\nsecond line",
    parentElement: null,
    closest() {
      return form;
    },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelector() {
        return composer;
      },
    },
  });
  const tab = {
    playwright: {
      async evaluate<Result, Argument>(
        pageFunction: (argument: Argument) => Result | Promise<Result>,
        argument: Argument,
      ): Promise<Result> {
        return pageFunction(argument);
      },
    },
  } as unknown as IabTab;

  try {
    const state = await readPageComposerState(
      tab,
      "first line\nsecond line",
      ["Send prompt"],
    );
    assert.equal(state.state, "inline_ready");
    assert.equal(state.sendButtonEnabled, true);

    composer.innerText = "Run exactly:\nnpm test";
    composer.textContent = composer.innerText;
    const indentationMismatch = await readPageComposerState(
      tab,
      "Run exactly:\n  npm test",
      ["Send prompt"],
    );
    assert.equal(indentationMismatch.state, "empty");
    assert.equal(indentationMismatch.sendButtonEnabled, true);
  } finally {
    if (documentDescriptor) {
      Object.defineProperty(globalThis, "document", documentDescriptor);
    } else {
      delete (globalThis as { document?: unknown }).document;
    }
  }
});

test("composer probe records one Pasted text attachment as redacted identity evidence", async () => {
  const attachmentParent = { textContent: "" };
  const openPastedTextButton = {
    textContent: "",
    parentElement: attachmentParent,
    getAttribute(name: string) {
      if (name === "aria-label") {
        return "Open pasted text attachment. Too long to show in text field";
      }
      return null;
    },
  };
  const removeFileButton = {
    textContent: "",
    parentElement: attachmentParent,
    getAttribute(name: string) {
      if (name === "aria-label") return "Remove file";
      return null;
    },
  };
  const sendButton = {
    disabled: false,
    hidden: false,
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      if (name === "aria-disabled") return "false";
      return null;
    },
    closest() { return null; },
    getBoundingClientRect() { return { width: 20, height: 20 }; },
    getClientRects() { return [{}]; },
  };
  const form = {
    querySelectorAll(selector: string) {
      return selector === "button"
        ? [openPastedTextButton, removeFileButton, sendButton]
        : [openPastedTextButton, removeFileButton, sendButton];
    },
  };
  const composer = {
    innerText: "",
    textContent: "",
    parentElement: null,
    closest() { return form; },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector() { return composer; } },
  });
  const tab = {
    playwright: {
      async evaluate<Result, Argument>(pageFunction: (argument: Argument) => Result | Promise<Result>, argument: Argument): Promise<Result> {
        return pageFunction(argument);
      },
    },
  } as unknown as IabTab;
  try {
    assert.equal(openPastedTextButton.parentElement, removeFileButton.parentElement);
    assert.equal(openPastedTextButton.parentElement.textContent, "");
    assert.equal(removeFileButton.parentElement.textContent, "");
    const state = await readPageComposerState(tab, "controller prompt", ["Send prompt"]);
    assert.equal(state.state, "attachment_ready");
    assert.equal(state.attachmentCount, 1);
    assert.equal(state.pastedTextAttachmentPresent, true);
  } finally {
    if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
    else delete (globalThis as { document?: unknown }).document;
  }
});

test("composer probe recognizes the current Show in text field file-tile control", async () => {
  const attachmentTile = { className: "group/file-tile" };
  const showInTextFieldButton = {
    innerText: "Show in text field",
    textContent: "Show in text field",
    getAttribute(name: string) {
      if (name === "aria-label") return "Show in text field";
      return null;
    },
    closest(selector: string) {
      return selector.includes('[class*="file-tile"]') ? attachmentTile : null;
    },
  };
  const removeFileButton = {
    innerText: "",
    textContent: "",
    getAttribute(name: string) {
      if (name === "aria-label") return "Remove file";
      return null;
    },
    closest() { return attachmentTile; },
  };
  const sendButton = {
    disabled: false,
    hidden: false,
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      if (name === "aria-disabled") return "false";
      return null;
    },
    closest() { return null; },
    getBoundingClientRect() { return { width: 20, height: 20 }; },
    getClientRects() { return [{}]; },
  };
  const buttons = [showInTextFieldButton, removeFileButton, sendButton];
  const form = { querySelectorAll() { return buttons; } };
  const composer = {
    innerText: "",
    textContent: "",
    parentElement: null,
    closest() { return form; },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector() { return composer; } },
  });
  const tab = {
    playwright: {
      async evaluate<Result, Argument>(pageFunction: (argument: Argument) => Result | Promise<Result>, argument: Argument): Promise<Result> {
        return pageFunction(argument);
      },
    },
  } as unknown as IabTab;
  try {
    const state = await readPageComposerState(tab, "controller prompt", ["Send prompt"]);
    assert.equal(state.state, "attachment_ready");
    assert.equal(state.attachmentCount, 1);
    assert.equal(state.pastedTextAttachmentPresent, true);
  } finally {
    if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
    else delete (globalThis as { document?: unknown }).document;
  }
});

test("composer probe does not classify an ordinary file attachment as pasted text", async () => {
  const attachmentTile = { className: "group/file-tile" };
  const removeFileButton = {
    innerText: "",
    textContent: "",
    getAttribute(name: string) {
      if (name === "aria-label") return "Remove file";
      return null;
    },
    closest() { return attachmentTile; },
  };
  const unrelatedShowButton = {
    innerText: "Show in text field",
    textContent: "Show in text field",
    getAttribute(name: string) {
      if (name === "aria-label") return "Show in text field";
      return null;
    },
    closest() { return null; },
  };
  const sendButton = {
    disabled: false,
    hidden: false,
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      if (name === "aria-disabled") return "false";
      return null;
    },
    closest() { return null; },
    getBoundingClientRect() { return { width: 20, height: 20 }; },
    getClientRects() { return [{}]; },
  };
  const buttons = [removeFileButton, unrelatedShowButton, sendButton];
  const form = { querySelectorAll() { return buttons; } };
  const composer = {
    innerText: "",
    textContent: "",
    parentElement: null,
    closest() { return form; },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector() { return composer; } },
  });
  const tab = {
    playwright: {
      async evaluate<Result, Argument>(pageFunction: (argument: Argument) => Result | Promise<Result>, argument: Argument): Promise<Result> {
        return pageFunction(argument);
      },
    },
  } as unknown as IabTab;
  try {
    const state = await readPageComposerState(tab, "controller prompt", ["Send prompt"]);
    assert.equal(state.state, "attachment_ready");
    assert.equal(state.attachmentCount, 1);
    assert.equal(state.pastedTextAttachmentPresent, false);
  } finally {
    if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
    else delete (globalThis as { document?: unknown }).document;
  }
});

test("composer readiness ignores every non-actionable residual Send button", async () => {
  type VisibilityCase =
    | "hidden"
    | "aria_hidden"
    | "ancestor_hidden"
    | "check_visibility"
    | "display"
    | "visibility"
    | "opacity"
    | "pointer_events"
    | "geometry"
    | "client_rects"
    | "visible";
  let visibilityCase: VisibilityCase = "visible";
  const sendButton = {
    disabled: false,
    get hidden() {
      return visibilityCase === "hidden";
    },
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      if (name === "aria-disabled") return "false";
      if (name === "aria-hidden") return visibilityCase === "aria_hidden" ? "true" : null;
      return null;
    },
    closest() {
      return visibilityCase === "ancestor_hidden" ? this : null;
    },
    checkVisibility() {
      return visibilityCase !== "check_visibility";
    },
    getBoundingClientRect() {
      return visibilityCase === "geometry"
        ? { width: 0, height: 0 }
        : { width: 40, height: 40 };
    },
    getClientRects() {
      return visibilityCase === "client_rects" ? [] : [{}];
    },
  };
  const form = {
    querySelectorAll(selector: string) {
      return selector === "button" ? [sendButton] : [];
    },
  };
  const composer = {
    innerText: "controller prompt",
    textContent: "controller prompt",
    parentElement: null,
    closest() {
      return form;
    },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const styleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { querySelector: () => composer },
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: (element: unknown) => ({
      display:
        element === sendButton && visibilityCase === "display" ? "none" : "block",
      visibility:
        element === sendButton && visibilityCase === "visibility"
          ? "hidden"
          : "visible",
      opacity:
        element === sendButton && visibilityCase === "opacity" ? "0" : "1",
      pointerEvents:
        element === sendButton && visibilityCase === "pointer_events"
          ? "none"
          : "auto",
    }),
  });
  const tab = {
    playwright: {
      async evaluate<Result, Argument>(
        pageFunction: (argument: Argument) => Result | Promise<Result>,
        argument: Argument,
      ): Promise<Result> {
        return pageFunction(argument);
      },
    },
  } as unknown as IabTab;

  try {
    for (const candidate of [
      "hidden",
      "aria_hidden",
      "ancestor_hidden",
      "check_visibility",
      "display",
      "visibility",
      "opacity",
      "pointer_events",
      "geometry",
      "client_rects",
    ] as const) {
      visibilityCase = candidate;
      const state = await readPageComposerState(tab, "controller prompt", ["Send prompt"]);
      assert.equal(state.state, "inline_ready");
      assert.equal(state.sendButtonEnabled, false, candidate);
    }
    visibilityCase = "visible";
    assert.equal(
      (await readPageComposerState(tab, "controller prompt", ["Send prompt"]))
        .sendButtonEnabled,
      true,
    );
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["getComputedStyle", styleDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

test("ignores a hidden residual Stop answering button after the Pro response completed", async () => {
  const stopButton = {
    disabled: false,
    hidden: false,
    textContent: "Stop answering",
    getAttribute(name: string) {
      if (name === "aria-label") return "Stop answering";
      if (name === "aria-hidden") return "true";
      return null;
    },
    closest(selector: string) {
      return selector.includes("aria-hidden") ? this : null;
    },
    getBoundingClientRect() {
      return { width: 0, height: 0 };
    },
    getClientRects() {
      return [];
    },
  };
  const assistant = {
    innerText: "<CueLineControl>{\"action\":\"inspect\"}</CueLineControl>",
    textContent: "<CueLineControl>{\"action\":\"inspect\"}</CueLineControl>",
    getAttribute(name: string) {
      if (name === "data-message-author-role") return "assistant";
      if (name === "data-message-model-slug") return "gpt-5-6-pro";
      return null;
    },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const styleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelectorAll(selector: string) {
        if (selector === "button") return [stopButton];
        if (selector === "[data-message-author-role]") return [assistant];
        return [];
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { href: "https://chatgpt.com/c/completed-pro-response" } },
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: () => ({
      display: "none",
      visibility: "hidden",
      opacity: "0",
      pointerEvents: "none",
    }),
  });
  const tab = {
    playwright: {
      async evaluate<Result>(pageFunction: () => Result | Promise<Result>): Promise<Result> {
        return pageFunction();
      },
    },
  } as unknown as IabTab;

  try {
    const state = await readPageChatState(tab);
    assert.equal(state.isAnswering, false);
    assert.equal(state.assistantText, assistant.innerText);
    assert.equal(state.lastMessageRole, "assistant");
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["window", windowDescriptor],
      ["getComputedStyle", styleDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

test("page chat state recognizes delivery timeout only with one visible Retry in the last assistant turn", async () => {
  const retryButton = {
    disabled: false,
    hidden: false,
    textContent: "Retry",
    getAttribute(name: string) {
      if (name === "aria-label") return "Retry";
      return null;
    },
    closest(selector: string) {
      return selector.includes("hidden") || selector.includes("inert")
        ? null
        : this;
    },
    checkVisibility() { return true; },
    getBoundingClientRect() { return { width: 64, height: 40 }; },
    getClientRects() { return [{}]; },
  };
  let scopedButtons = [retryButton];
  const article = {
    querySelectorAll(selector: string) {
      return selector === "button" ? scopedButtons : [];
    },
  };
  const message = (role: "user" | "assistant", text: string) => ({
    innerText: text,
    textContent: text,
    getAttribute(name: string) {
      if (name === "data-message-author-role") return role;
      if (name === "data-message-model-slug" && role === "assistant") {
        return "gpt-5-6-pro";
      }
      return null;
    },
    closest(selector: string) {
      return selector === "article" ? article : null;
    },
  });
  const expectedIdentity = {
    runId: "run_delivery_timeout_old_envelope",
    round: 34,
    requestId: "msg_delivery_timeout_old_envelope",
  };
  const messages = [
    message(
      "assistant",
      `<CueLineControl>${JSON.stringify({
        protocol: "cueline/0.1",
        run_id: expectedIdentity.runId,
        round: expectedIdentity.round,
        request_id: expectedIdentity.requestId,
        action: "wait",
      })}</CueLineControl>`,
    ),
    message("user", "Pasted text(326).txt Document"),
    message(
      "assistant",
      "Message delivery timed out. Please try again. Retry",
    ),
  ];
  const conversationTurns = [{
    innerText: "Message delivery timed out. Please try again.\nRetry",
    textContent: "Message delivery timed out. Please try again. Retry",
  }];
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const styleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelectorAll(selector: string) {
        if (selector === "button") return scopedButtons;
        if (selector === "[data-message-author-role]") return messages;
        if (selector === "[data-message-model-slug]") {
          return [messages[0], messages[2]];
        }
        if (selector === 'section[data-testid^="conversation-turn-"]') {
          return conversationTurns;
        }
        return [];
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { href: "https://chatgpt.com/c/delivery-timeout-dom" } },
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
      pointerEvents: "auto",
    }),
  });
  const tab = {
    playwright: {
      async evaluate<Result>(pageFunction: () => Result | Promise<Result>): Promise<Result> {
        return pageFunction();
      },
    },
  } as unknown as IabTab;

  try {
    const state = await readPageChatState(tab, expectedIdentity);
    assert.deepEqual(state.deliveryFailure, {
      code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT",
      message: "Message delivery timed out. Please try again.",
      retryActionAvailable: true,
    });
    assert.equal(state.deliveryFailureFoundBy, "conversation_turn");

    scopedButtons = [retryButton, { ...retryButton }];
    const ambiguous = await readPageChatState(tab, expectedIdentity);
    assert.equal(ambiguous.deliveryFailure?.retryActionAvailable, false);
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["window", windowDescriptor],
      ["getComputedStyle", styleDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

test("delivery Retry guard revalidates then clicks once through the IAB coordinate surface", async () => {
  let nativeClickCount = 0;
  let coordinateClickCount = 0;
  let elementAtPoint: unknown;
  const rect = {
    x: 480,
    y: 280,
    width: 64,
    height: 40,
    top: 280,
    right: 544,
    bottom: 320,
    left: 480,
  };
  const retryButton = {
    disabled: false,
    hidden: false,
    isConnected: true,
    innerText: "Retry",
    textContent: "Retry",
    getAttribute(name: string) {
      if (name === "aria-label") return "Retry";
      return null;
    },
    closest(selector: string) {
      return selector === "button" ? this : null;
    },
    checkVisibility() { return true; },
    getBoundingClientRect() { return rect; },
    getClientRects() { return [{}]; },
    click() { nativeClickCount += 1; },
  };
  elementAtPoint = retryButton;
  const sendButton = {
    ...retryButton,
    disabled: true,
    innerText: "Send prompt",
    textContent: "Send prompt",
    getAttribute(name: string) {
      if (name === "aria-label") return "Send prompt";
      return null;
    },
    click() { throw new Error("disabled Send must never be clicked"); },
  };
  const form = {
    querySelectorAll(selector: string) {
      if (selector === "button" || selector === "button[aria-label]") {
        return [sendButton];
      }
      if (selector.includes("button[aria-label]")) return [sendButton];
      return [];
    },
  };
  const composer = {
    innerText: "",
    textContent: "",
    closest(selector: string) {
      return selector === "form" ? form : null;
    },
    parentElement: null,
  };
  const article = {
    querySelectorAll(selector: string) {
      return selector === "button" ? [retryButton] : [];
    },
  };
  const userMessage = {
    textContent: "Pasted text(326).txt Document",
    getAttribute(name: string) {
      return name === "data-message-author-role" ? "user" : null;
    },
  };
  const assistantMessage = {
    innerText: "Message delivery timed out. Please try again.\nRetry",
    textContent: "Message delivery timed out. Please try again. Retry",
    getAttribute(name: string) {
      return name === "data-message-author-role" ? "assistant" : null;
    },
    closest(selector: string) {
      return selector === "article" ? article : null;
    },
  };
  const messages = [userMessage, assistantMessage];
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const styleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      visibilityState: "visible",
      hasFocus() { return true; },
      querySelector(selector: string) {
        return selector === '#prompt-textarea[contenteditable="true"]'
          ? composer
          : null;
      },
      querySelectorAll(selector: string) {
        if (selector === "button") return [retryButton, sendButton];
        if (selector === "[data-message-author-role]") return messages;
        return [];
      },
      elementFromPoint() { return elementAtPoint; },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { href: "https://chatgpt.com/c/atomic-retry" },
      innerWidth: 1440,
      innerHeight: 900,
      devicePixelRatio: 2,
    },
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
      pointerEvents: "auto",
    }),
  });
  const tab = {
    id: "atomic-retry-tab",
    playwright: {
      async evaluate<Result, Argument>(
        pageFunction: (argument: Argument) => Result | Promise<Result>,
        argument: Argument,
      ): Promise<Result> {
        return pageFunction(argument);
      },
    },
    cua: {
      async click(coordinate: { x: number; y: number }) {
        assert.deepEqual(coordinate, { x: 512, y: 300 });
        coordinateClickCount += 1;
      },
    },
  } as unknown as IabTab;
  const targetEvidence = {
    tabId: "atomic-retry-tab",
    targetKind: "coordinate" as const,
    coordinate: { x: 512, y: 300 },
    buttonRect: rect,
    viewport: { width: 1440, height: 900 },
    devicePixelRatio: 2,
    elementFromPoint: null,
    elementFromPointButtonAncestor: null,
    elementFromPointMatchesButton: true,
    documentHasFocus: true,
    documentVisibilityState: "visible",
  };

  try {
    const clicked = await commitDeliveryTimeoutRetry(tab, {
      expectedPageUrl: "https://chatgpt.com/c/atomic-retry",
      expectedAssistantText: assistantMessage.innerText,
      expectedUserMessageCount: 1,
      expectedAssistantMessageCount: 1,
      expectedTarget: targetEvidence,
      sendButtonNames: ["Send prompt"],
    });
    assert.deepEqual(clicked, { status: "clicked" });
    assert.equal(nativeClickCount, 0);
    assert.equal(coordinateClickCount, 1);

    assistantMessage.innerText = "A valid response appeared first";
    const skipped = await commitDeliveryTimeoutRetry(tab, {
      expectedPageUrl: "https://chatgpt.com/c/atomic-retry",
      expectedAssistantText: "Message delivery timed out. Please try again.\nRetry",
      expectedUserMessageCount: 1,
      expectedAssistantMessageCount: 1,
      expectedTarget: targetEvidence,
      sendButtonNames: ["Send prompt"],
    });
    assert.deepEqual(skipped, {
      status: "not_clicked",
      reason: "assistant_changed",
    });
    assert.equal(nativeClickCount, 0);
    assert.equal(coordinateClickCount, 1);

    assistantMessage.innerText = "Message delivery timed out. Please try again.\nRetry";
    elementAtPoint = { closest() { return null; } };
    const targetChanged = await commitDeliveryTimeoutRetry(tab, {
      expectedPageUrl: "https://chatgpt.com/c/atomic-retry",
      expectedAssistantText: assistantMessage.innerText,
      expectedUserMessageCount: 1,
      expectedAssistantMessageCount: 1,
      expectedTarget: targetEvidence,
      sendButtonNames: ["Send prompt"],
    });
    assert.deepEqual(targetChanged, {
      status: "not_clicked",
      reason: "target_changed",
    });
    assert.equal(nativeClickCount, 0);
    assert.equal(coordinateClickCount, 1);
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["window", windowDescriptor],
      ["getComputedStyle", styleDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

test("page chat state finds request and response identities outside the last visible messages", async () => {
  const runId = "run_identity_scan";
  const requestId = "msg_identity_scan";
  const prompt = `controller request ${requestId}`;
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 96,
    request_id: requestId,
    action: "wait",
  })}</CueLineControl>`;
  const message = (
    role: "user" | "assistant",
    text: string,
    modelSlug: string | null = null,
  ) => ({
    innerText: text,
    textContent: text,
    getAttribute(name: string) {
      if (name === "data-message-author-role") return role;
      if (name === "data-message-model-slug") return modelSlug;
      return null;
    },
  });
  const messages = [
    message("user", prompt),
    message("assistant", response, "gpt-5-6-pro"),
    message("user", "virtualized unrelated last user"),
    message("assistant", "virtualized unrelated last assistant", "gpt-5-6-pro"),
  ];
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelectorAll(selector: string) {
        if (selector === "button") return [];
        if (selector === "[data-message-author-role]") return messages;
        if (selector === "[data-message-model-slug]") {
          return messages.filter((entry) => entry.getAttribute("data-message-model-slug"));
        }
        return [];
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { href: "https://chatgpt.com/c/identity-scan" } },
  });
  const tab = {
    playwright: {
      async evaluate<Result, Argument>(
        pageFunction: (argument: Argument) => Result | Promise<Result>,
        argument: Argument,
      ): Promise<Result> {
        return pageFunction(argument);
      },
      async domSnapshot() {
        return "";
      },
    },
  } as unknown as IabTab;

  try {
    const state = await readPageChatState(
      tab,
      { runId, round: 96, requestId },
      prompt,
    );
    assert.equal(state.requestMessageFound, true);
    assert.equal(state.requestMessageFoundBy, "request_id_scan");
    assert.equal(state.assistantText, response);
    assert.equal(state.assistantTextFoundBy, "exact_envelope_scan");
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["window", windowDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

test("recognizes localized visible stop-answering controls without matching unrelated stops", async () => {
  let ariaLabel = "Stop answering";
  let buttonText = "Stop answering";
  const stopButton = {
    disabled: false,
    hidden: false,
    get textContent() {
      return buttonText;
    },
    getAttribute(name: string) {
      if (name === "aria-label") return ariaLabel;
      return null;
    },
    closest() {
      return null;
    },
    getBoundingClientRect() {
      return { width: 40, height: 40 };
    },
    getClientRects() {
      return [{}];
    },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const styleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelectorAll(selector: string) {
        if (selector === "button") return [stopButton];
        return [];
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { href: "https://chatgpt.com/c/active-pro-response" } },
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
      pointerEvents: "auto",
    }),
  });
  const tab = {
    playwright: {
      async evaluate<Result>(pageFunction: () => Result | Promise<Result>): Promise<Result> {
        return pageFunction();
      },
    },
  } as unknown as IabTab;

  try {
    for (const label of [
      "Stop answering",
      "Stop generating",
      "Stop response",
      "停止產生",
      "停止回答",
      "停止回覆",
      "停止作答",
      "停止生成",
      "回答の生成を停止",
      "生成を停止する",
      "応答を停止",
      "생성 중지",
      "답변 중지",
      "응답 중지",
    ]) {
      ariaLabel = label;
      buttonText = label;
      assert.equal((await readPageChatState(tab)).isAnswering, true, label);
    }
    for (const label of ["Stop sharing", "停止錄音", "共有を停止", "녹음 중지"]) {
      ariaLabel = label;
      buttonText = label;
      assert.equal((await readPageChatState(tab)).isAnswering, false, label);
    }
    ariaLabel = "Stop sharing";
    buttonText = "Generating preview";
    assert.equal((await readPageChatState(tab)).isAnswering, false, "cross-field tokens");
    ariaLabel = "   ";
    buttonText = "Stop answering";
    assert.equal((await readPageChatState(tab)).isAnswering, true, "visible-text fallback");
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["window", windowDescriptor],
      ["getComputedStyle", styleDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

test("ignores a dimensioned Stop button hidden by ancestor visibility", async () => {
  const stopButton = {
    disabled: false,
    hidden: false,
    textContent: "Stop answering",
    getAttribute(name: string) {
      if (name === "aria-label") return "Stop answering";
      return null;
    },
    closest() {
      return null;
    },
    checkVisibility() {
      return false;
    },
    getBoundingClientRect() {
      return { width: 40, height: 40 };
    },
    getClientRects() {
      return [{}];
    },
  };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const styleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelectorAll(selector: string) {
        if (selector === "button") return [stopButton];
        return [];
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { href: "https://chatgpt.com/c/hidden-ancestor-response" } },
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: () => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
      pointerEvents: "auto",
    }),
  });
  const tab = {
    playwright: {
      async evaluate<Result>(pageFunction: () => Result | Promise<Result>): Promise<Result> {
        return pageFunction();
      },
    },
  } as unknown as IabTab;

  try {
    assert.equal((await readPageChatState(tab)).isAnswering, false);
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["window", windowDescriptor],
      ["getComputedStyle", styleDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
});

test("prefers the active injected Browser binding over a stale legacy iab binding", async () => {
  const active = fakeBrowser({
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  }).browser;
  const stale = fakeBrowser({
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  }).browser;
  const globals = globalThis as BrowserGlobals;
  const browserDescriptor = Object.getOwnPropertyDescriptor(globalThis, "browser");
  const iabDescriptor = Object.getOwnPropertyDescriptor(globalThis, "iab");
  globals.browser = active;
  globals.iab = stale;

  try {
    assert.equal(await resolveIabBrowser(), active);
  } finally {
    if (browserDescriptor) Object.defineProperty(globalThis, "browser", browserDescriptor);
    else delete globals.browser;
    if (iabDescriptor) Object.defineProperty(globalThis, "iab", iabDescriptor);
    else delete globals.iab;
  }
});

test("fills the ChatGPT composer and returns the completed assistant control text", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      {
        isAnswering: false,
        assistantText: "done\n<CueLineControl>{\"action\":\"complete\"}</CueLineControl>",
        assistantMessageCount: 1,
      },
    ],
    submittedUrl: "https://chatgpt.com/c/controller-1",
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_1",
    round: 1,
    requestId: "msg_1",
    prompt: "Controller prompt",
  });

  assert.deepEqual(fixture.composer.fills, ["Controller prompt"]);
  assert.match(turn.text, /<CueLineControl>/);
  assert.equal(turn.conversationUrl, "https://chatgpt.com/c/controller-1");
  assert.ok(
    fixture.requestedRoles.some(
      (request) => request.role === "textbox" && request.name === "Message ChatGPT",
    ),
  );
});

test("submitTurn returns after one durable submission without waiting for Pro", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
    ],
    urlReadSequence: [
      "https://chatgpt.com/",
      "https://chatgpt.com/c/detached-controller-wait",
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const checkpoints: string[] = [];

  await adapter.submitTurn!(
    {
      runId: "run_detached_controller_wait",
      round: 1,
      requestId: "msg_detached_controller_wait",
      prompt: "Let Pro think beyond the outer waiter",
    },
    {
      async onCheckpoint(checkpoint) {
        checkpoints.push(checkpoint.submissionState);
      },
    },
  );

  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(checkpoints, ["submitting", "submitted"]);
});

test("submission checkpoints include prompt identity, user baseline, click phase, and DOM evidence", async () => {
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/c/checkpoint-evidence",
    documentHasFocus: null,
    states: [
      { isAnswering: false, assistantText: "previous", assistantMessageCount: 1 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: "https://chatgpt.com/c/checkpoint-evidence",
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const checkpoints: Array<Record<string, unknown>> = [];
  const prompt = "Persist exact click evidence";

  await adapter.submitTurn!(
    {
      runId: "run_checkpoint_evidence",
      round: 1,
      requestId: "msg_checkpoint_evidence",
      prompt,
    },
    {
      async onCheckpoint(checkpoint) {
        checkpoints.push(checkpoint as unknown as Record<string, unknown>);
      },
    },
  );

  assert.equal(checkpoints.length, 2);
  assert.deepEqual(
    checkpoints.map((checkpoint) => checkpoint.clickAttemptState),
    ["attempting", "accepted"],
  );
  assert.equal(checkpoints[0]?.runId, "run_checkpoint_evidence");
  assert.equal(checkpoints[0]?.round, 1);
  assert.equal(checkpoints[0]?.requestId, "msg_checkpoint_evidence");
  assert.equal(checkpoints[0]?.promptHash, commandHash(prompt));
  assert.equal(checkpoints[0]?.modelEvidenceSource, "composer");
  assert.equal(checkpoints[0]?.baselineUserMessageCount, 0);
  assert.equal(checkpoints[0]?.baselineAssistantMessageCount, 1);
  assert.deepEqual(checkpoints[0]?.composerEvidence, {
    state: "inline_ready",
    inlineTextLength: prompt.length,
    attachmentCount: 0,
    pastedTextAttachmentPresent: false,
    sendButtonEnabled: true,
  });
  assert.deepEqual(checkpoints[0]?.sendTargetEvidence, {
    tabId: "fake-chatgpt-tab",
    targetKind: "locator",
    coordinate: { x: 1024, y: 398 },
    buttonRect: {
      x: 1000,
      y: 374,
      width: 48,
      height: 48,
      top: 374,
      right: 1048,
      bottom: 422,
      left: 1000,
    },
    viewport: { width: 1440, height: 900 },
    devicePixelRatio: 2,
    elementFromPoint: {
      tagName: "button",
      role: null,
      ariaLabel: "Send prompt",
      testId: "send-button",
      id: null,
      className: "composer-submit",
    },
    elementFromPointButtonAncestor: {
      tagName: "button",
      role: null,
      ariaLabel: "Send prompt",
      testId: "send-button",
      id: null,
      className: "composer-submit",
    },
    elementFromPointMatchesButton: true,
    documentHasFocus: null,
    documentVisibilityState: "visible",
  });
  assert.deepEqual(checkpoints[1]?.domEvidence, {
    pageUrl: "https://chatgpt.com/c/checkpoint-evidence",
    userMessageCount: 0,
    assistantMessageCount: 1,
    lastMessageRole: "assistant",
    lastUserMessageHash: null,
    isAnswering: true,
  });
});

test("a resolved click with an unchanged staged attachment is definitely not sent", async () => {
  const conversationUrl = "https://chatgpt.com/c/post-click-noop";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    hydratedComposer: true,
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "round 86 response",
        userMessageCount: 149,
        assistantMessageCount: 3,
        lastUserText: "round 86 request",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });
  const checkpoints: string[] = [];

  await assert.rejects(
    adapter.submitTurn!(
      {
        runId: "run_post_click_noop",
        round: 87,
        requestId: "msg_post_click_noop",
        prompt: "x".repeat(44_679),
      },
      {
        async onCheckpoint(checkpoint) {
          checkpoints.push(checkpoint.submissionState);
        },
      },
    ),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_PROMPT_NOT_SENT" &&
      (error.details as Record<string, unknown>).submission_state ===
        "definitely_not_sent",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(checkpoints, ["staged", "submitting"]);
});

test("a not-sent attachment retry uses the semantic send locator before coordinate fallback", async () => {
  const conversationUrl = "https://chatgpt.com/c/not-sent-locator-retry";
  const requestId = "msg_not_sent_locator_retry";
  const prompt = "Retry the exact staged controller prompt";
  const attachmentReady = {
    state: "attachment_ready" as const,
    inlineTextLength: 0,
    attachmentCount: 1,
    sendButtonEnabled: true,
  };
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    cuaAvailable: true,
    hydratedComposer: true,
    composerStates: [
      attachmentReady,
      attachmentReady,
      attachmentReady,
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "previous",
        userMessageCount: 1,
        assistantMessageCount: 1,
        lastUserText: "previous prompt",
        lastMessageRole: "assistant",
      },
      {
        pageUrl: conversationUrl,
        isAnswering: true,
        assistantText: "",
        userMessageCount: 2,
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "user",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const checkpoints: Array<Record<string, unknown>> = [];

  await adapter.submitTurn!(
    {
      runId: "run_not_sent_locator_retry",
      round: 2,
      requestId,
      prompt,
      attachmentPromptExpected: true,
      notSentRecovery: {
        abandonedRequestId: requestId,
        promptHash: commandHash(prompt),
        conversationUrl,
        baselineUserMessageCount: 1,
      },
    },
    {
      async onCheckpoint(checkpoint) {
        checkpoints.push(checkpoint as unknown as Record<string, unknown>);
      },
    },
  );

  assert.equal(fixture.coordinateClicks(), 0);
  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.equal(
    (checkpoints[1]?.sendTargetEvidence as Record<string, unknown>)?.targetKind,
    "locator",
  );
});

test("a known historical conversation with a degraded 0/0 baseline fails closed before one send action", async () => {
  const conversationUrl = "https://chatgpt.com/c/history-not-ready";
  const requestId = "msg_history_not_ready";
  const prompt = `Controller request ${requestId}`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    hydratedComposer: true,
    cuaAvailable: true,
    composerStates: [
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
        lastUserText: null,
        lastMessageRole: null,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });

  await assert.rejects(
    adapter.submitTurn!({
      runId: "run_history_not_ready",
      round: 134,
      requestId,
      prompt,
      attachmentPromptExpected: true,
      postFixRetryReauthorized: true,
      notSentRecovery: {
        abandonedRequestId: requestId,
        promptHash: commandHash(prompt),
        conversationUrl,
        baselineUserMessageCount: 0,
      },
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_PAGE_HISTORY_NOT_READY" &&
      (error.details as Record<string, unknown>).submission_state ===
        "definitely_not_sent",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("post-click acknowledgement emits submitted once when the exact user request appears", async () => {
  const conversationUrl = "https://chatgpt.com/c/post-click-exact-request";
  const prompt = "Exact request acknowledgement";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
      },
      {
        pageUrl: conversationUrl,
        isAnswering: false,
        assistantText: "",
        userMessageCount: 1,
        assistantMessageCount: 0,
        lastUserText: prompt,
        lastMessageRole: "user",
      },
    ],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "inline_ready", inlineTextLength: prompt.length, attachmentCount: 0, sendButtonEnabled: true },
      { state: "inline_ready", inlineTextLength: prompt.length, attachmentCount: 0, sendButtonEnabled: true },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });
  const checkpoints: string[] = [];

  await adapter.submitTurn!(
    { runId: "run_post_click_exact", round: 1, requestId: "msg_exact", prompt },
    { async onCheckpoint(checkpoint) { checkpoints.push(checkpoint.submissionState); } },
  );

  assert.deepEqual(checkpoints, ["submitting", "submitted"]);
});

test("post-click acknowledgement accepts a removed attachment only when submission also started", async () => {
  const conversationUrl = "https://chatgpt.com/c/post-click-attachment-accepted";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    hydratedComposer: true,
    states: [
      { pageUrl: conversationUrl, isAnswering: false, assistantText: "", userMessageCount: 3, assistantMessageCount: 1 },
      { pageUrl: conversationUrl, isAnswering: true, assistantText: "", userMessageCount: 3, assistantMessageCount: 1 },
    ],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });
  const checkpoints: string[] = [];

  await adapter.submitTurn!(
    { runId: "run_attachment_ack", round: 1, requestId: "msg_attachment_ack", prompt: "x".repeat(44_679) },
    { async onCheckpoint(checkpoint) { checkpoints.push(checkpoint.submissionState); } },
  );

  assert.deepEqual(checkpoints, ["staged", "submitting", "submitted"]);
});

test("a removed attachment without request or answering evidence stays possibly sent", async () => {
  const conversationUrl = "https://chatgpt.com/c/post-click-attachment-ambiguous";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    hydratedComposer: true,
    states: [
      { pageUrl: conversationUrl, isAnswering: false, assistantText: "", userMessageCount: 3, assistantMessageCount: 1 },
    ],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });
  const checkpoints: string[] = [];

  await assert.rejects(
    adapter.submitTurn!(
      { runId: "run_attachment_ambiguous", round: 1, requestId: "msg_attachment_ambiguous", prompt: "x".repeat(44_679) },
      { async onCheckpoint(checkpoint) { checkpoints.push(checkpoint.submissionState); } },
    ),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS" &&
      (error.details as Record<string, unknown>).submission_state === "possibly_sent",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.deepEqual(checkpoints, ["staged", "submitting", "possibly_sent"]);
});

test("operator-confirmed not-sent retry fails closed when the abandoned user message appears before retry click", async () => {
  const conversationUrl = "https://chatgpt.com/c/not-sent-conflict";
  const prompt = "Original controller prompt";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        isAnswering: false,
        assistantText: "previous",
        assistantMessageCount: 1,
        userMessageCount: 2,
        lastUserText: prompt,
        lastMessageRole: "user",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const input = {
    runId: "run_not_sent_conflict",
    round: 2,
    requestId: "msg_retry",
    prompt: prompt.replace("Original", "Retry"),
    notSentRecovery: {
      abandonedRequestId: "msg_original",
      promptHash: commandHash(prompt),
      conversationUrl,
      baselineUserMessageCount: 1,
    },
  } as BrowserTurnInput & {
    notSentRecovery: {
      abandonedRequestId: string;
      promptHash: string;
      conversationUrl: string;
      baselineUserMessageCount: number;
    };
  };

  await assert.rejects(
    adapter.sendTurn(input),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_NOT_SENT_CONFIRMATION_CONFLICT",
  );
  assert.equal(fixture.composer.fills.length, 0);
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
});

test("operator-confirmed not-sent retry freezes when the abandoned user message appears after the retry click", async () => {
  const conversationUrl = "https://chatgpt.com/c/not-sent-late-conflict";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        isAnswering: false,
        assistantText: "previous",
        assistantMessageCount: 1,
        userMessageCount: 1,
        lastUserText: "previous prompt",
        lastMessageRole: "assistant",
      },
      {
        isAnswering: true,
        assistantText: "",
        assistantMessageCount: 1,
        userMessageCount: 3,
        lastUserText: "abandoned prompt appeared late",
        lastMessageRole: "user",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_not_sent_late_conflict",
      round: 2,
      requestId: "msg_retry",
      prompt: "retry prompt",
      notSentRecovery: {
        abandonedRequestId: "msg_original",
        promptHash: commandHash("abandoned prompt appeared late"),
        conversationUrl,
        baselineUserMessageCount: 1,
      },
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_NOT_SENT_CONFIRMATION_CONFLICT",
  );
  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendSubmissions(), 1);
});

test("submitTurn waits for a delayed exact conversation URL after clicking only once", async () => {
  const conversationUrl = "https://chatgpt.com/c/delayed-conversation-url";
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/",
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
    ],
    urlReadSequence: [
      "https://chatgpt.com/",
      "https://chatgpt.com/",
      conversationUrl,
      "https://chatgpt.com/c/unrelated-later-navigation",
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const checkpoints: Array<{ state: string; url?: string }> = [];

  await adapter.submitTurn!(
    {
      runId: "run_delayed_conversation_url",
      round: 1,
      requestId: "msg_delayed_conversation_url",
      prompt: "Capture the exact URL without a second click",
    },
    {
      async onCheckpoint(checkpoint) {
        checkpoints.push({
          state: checkpoint.submissionState,
          ...(checkpoint.conversationUrl === undefined
            ? {}
            : { url: checkpoint.conversationUrl }),
        });
      },
    },
  );

  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(checkpoints, [
    { state: "submitting" },
    { state: "submitted", url: conversationUrl },
  ]);
});

test("submitTurn accepts an equivalent trailing-slash conversation URL", async () => {
  const conversationUrl = "https://chatgpt.com/c/existing-canonical-conversation";
  const equivalentUrl = `${conversationUrl}/?utm_source=cueline#latest`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      { isAnswering: false, assistantText: "previous", assistantMessageCount: 1, userMessageCount: 1 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 1, userMessageCount: 2 },
    ],
    urlReadSequence: [conversationUrl, equivalentUrl],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const checkpoints: Array<{ state: string; url?: string }> = [];

  await adapter.submitTurn!(
    {
      runId: "run_existing_canonical_conversation",
      round: 2,
      requestId: "msg_existing_canonical_conversation",
      prompt: "Keep the same canonical conversation",
    },
    {
      async onCheckpoint(checkpoint) {
        checkpoints.push({
          state: checkpoint.submissionState,
          ...(checkpoint.conversationUrl === undefined
            ? {}
            : { url: checkpoint.conversationUrl }),
        });
      },
    },
  );

  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(checkpoints, [
    { state: "submitting", url: conversationUrl },
    { state: "submitted", url: conversationUrl },
  ]);
});

test("submitTurn refuses a post-click navigation away from an existing conversation", async () => {
  const conversationUrl = "https://chatgpt.com/c/existing-conversation-a";
  const navigatedUrl = "https://chatgpt.com/c/unrelated-conversation-b";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [{ isAnswering: false, assistantText: "previous", assistantMessageCount: 1, userMessageCount: 1 }],
    urlReadSequence: [conversationUrl, navigatedUrl],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const checkpoints: Array<{ state: string; url?: string }> = [];

  await assert.rejects(
    adapter.submitTurn!(
      {
        runId: "run_existing_conversation_navigation",
        round: 2,
        requestId: "msg_existing_conversation_navigation",
        prompt: "Never bind a post-click navigation to the persisted run",
      },
      {
        async onCheckpoint(checkpoint) {
          checkpoints.push({
            state: checkpoint.submissionState,
            ...(checkpoint.conversationUrl === undefined
              ? {}
              : { url: checkpoint.conversationUrl }),
          });
        },
      },
    ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH" &&
      "details" in error &&
      (error.details as { submission_state?: unknown }).submission_state === "possibly_sent",
  );

  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(checkpoints, [
    { state: "submitting", url: conversationUrl },
  ]);
});

test("submitTurn reports possibly sent when a new conversation never exposes an exact URL", async () => {
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/",
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
    urlReadSequence: ["https://chatgpt.com/"],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 5,
  });

  await assert.rejects(
    adapter.submitTurn!({
      runId: "run_missing_conversation_url",
      round: 1,
      requestId: "msg_missing_conversation_url",
      prompt: "Never click twice when the URL is late",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_CONVERSATION_URL_UNAVAILABLE" &&
      "details" in error &&
      (error.details as { submission_state?: unknown }).submission_state === "possibly_sent",
  );
  assert.equal(fixture.sendSubmissions(), 1);
});

test("submitTurn never binds a nested path that only starts like a conversation URL", async () => {
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/",
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
    urlReadSequence: [
      "https://chatgpt.com/",
      "https://chatgpt.com/",
      "https://chatgpt.com/c/real-conversation/not-the-conversation",
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 5,
  });

  await assert.rejects(
    adapter.submitTurn!({
      runId: "run_nested_conversation_path",
      round: 1,
      requestId: "msg_nested_conversation_path",
      prompt: "Never bind a URL prefix",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_CONVERSATION_URL_UNAVAILABLE",
  );
  assert.equal(fixture.sendSubmissions(), 1);
});

test("observeTurn checks once without resending and later returns the exact completed Pro turn", async () => {
  const conversationUrl = "https://chatgpt.com/c/observed-controller-turn";
  const prompt = "Let Pro finish after the outer caller returns";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    submittedUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "",
        assistantMessageCount: 0,
      },
      {
        isAnswering: true,
        assistantText: "still thinking",
        assistantMessageCount: 0,
        lastUserText: prompt,
        lastMessageRole: "user",
      },
      {
        isAnswering: true,
        assistantText: "still thinking",
        assistantMessageCount: 0,
        lastUserText: prompt,
        lastMessageRole: "user",
      },
      {
        isAnswering: false,
        assistantText: "completed controller response",
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: "completed controller response",
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 1,
    timeoutMs: 1_000,
  });

  await adapter.submitTurn!({
    runId: "run_observed_controller_turn",
    round: 1,
    requestId: "msg_observed_controller_turn",
    prompt,
  });
  const unfinished = await adapter.observeTurn!({
    runId: "run_observed_controller_turn",
    round: 1,
    requestId: "msg_observed_controller_turn",
    prompt,
  });
  const completed = await adapter.observeTurn!({
    runId: "run_observed_controller_turn",
    round: 1,
    requestId: "msg_observed_controller_turn",
    prompt,
  });

  assert.equal(unfinished, undefined);
  assert.equal(completed?.text, "completed controller response");
  assert.equal(completed?.conversationUrl, conversationUrl);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(fixture.composer.fills, [prompt]);
  assert.equal(
    fixture.requestedRoles.some((request) =>
      /answer now|respond now|立即回答/i.test(request.name),
    ),
    false,
  );
});

test("submitted-turn observation stays pending after an initial 0/0 count regression", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-turn-hydration";
  const prompt = "Round 34 prompt absent after restart";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
      },
      {
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
      },
      {
        isAnswering: false,
        assistantText: "round 33 response",
        userMessageCount: 50,
        assistantMessageCount: 49,
        lastUserText: "round 33 prompt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 50,
    pollIntervalMs: 1,
    stableMs: 0,
  }) as BrowserAdapter & {
    observeSubmittedTurn(input: BrowserTurnInput): Promise<{
      status: string;
      evidence?: { hydrated: boolean; observedUserMessageCount: number | null };
    }>;
  };

  assert.equal(typeof adapter.observeSubmittedTurn, "function");
  const observation = await adapter.observeSubmittedTurn({
    runId: "run_submitted_turn_hydration",
    round: 34,
    requestId: "msg_submitted_turn_hydration",
    prompt,
    baselineUserMessageCount: 50,
    baselineAssistantMessageCount: 49,
  } as BrowserTurnInput & { baselineUserMessageCount: number });

  assert.equal(observation.status, "pending");
  assert.equal(observation.evidence?.hydrated, true);
  assert.equal(observation.evidence?.observedUserMessageCount, 50);
  assert.equal(observation.evidence?.countRegressionDetected, true);
});

test("submitted-turn observation refuses an unhydrated zero-count page", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-turn-unhydrated";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
  }) as BrowserAdapter & {
    observeSubmittedTurn(input: BrowserTurnInput): Promise<{
      status: string;
      evidence?: { hydrated: boolean; observedUserMessageCount: number | null };
    }>;
  };

  assert.equal(typeof adapter.observeSubmittedTurn, "function");
  const observation = await adapter.observeSubmittedTurn({
    runId: "run_submitted_turn_unhydrated",
    round: 34,
    requestId: "msg_submitted_turn_unhydrated",
    prompt: "Never classify the first empty read",
    baselineUserMessageCount: 50,
    baselineAssistantMessageCount: 49,
  } as BrowserTurnInput & { baselineUserMessageCount: number });

  assert.equal(observation.status, "pending");
  assert.equal(observation.evidence?.hydrated, false);
  assert.equal(observation.evidence?.observedUserMessageCount, 0);
});

test("submitted-turn recovery accepts only an exact round 94 envelope from the accessibility snapshot when message counts regress to zero", async () => {
  const conversationUrl = "https://chatgpt.com/c/round-94-virtualized-recovery";
  const runId = "run_round_94_virtualized_recovery";
  const requestId = "msg_round_94_virtualized_recovery";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 94,
    request_id: requestId,
    action: "dispatch",
    jobs: [
      {
        job_key: "round_94_follow_up",
        lane: "default",
        mode: "advise",
        task: "Continue only after the recovered response is durable",
      },
    ],
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
        assistantModelSlug: "gpt-5-6-pro",
        lastUserText: null,
        lastMessageRole: null,
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
    accessibilitySnapshots: [
      `- main:\n  - article:\n    - heading "ChatGPT said:"\n    - paragraph: ${JSON.stringify(response)}`,
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 94,
    requestId,
    prompt: "round 94 prompt hidden by ChatGPT virtualization",
    baselineUserMessageCount: 111,
    baselineAssistantMessageCount: 94,
  });

  assert.equal(observation.status, "response");
  assert.equal(observation.status === "response" ? observation.turn.text : null, response);
  assert.equal(
    observation.status === "response" ? observation.responseSource : null,
    "count_degraded_accessibility_exact_envelope",
  );
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.accessibilitySnapshotReads(), 1);
});

test("submitted-turn recovery accepts an exact message DOM envelope when counts regress", async () => {
  const conversationUrl = "https://chatgpt.com/c/message-dom-count-regression";
  const runId = "run_message_dom_count_regression";
  const requestId = "msg_message_dom_count_regression";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 95,
    request_id: requestId,
    action: "wait",
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: response,
        assistantTextSource: "message_dom",
        userMessageCount: 9,
        assistantMessageCount: 9,
        assistantModelSlug: "gpt-5-6-pro",
        lastUserText: "virtualized stale request",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 95,
    requestId,
    prompt: "round 95 prompt hidden by DOM virtualization",
    baselineUserMessageCount: 10,
    baselineAssistantMessageCount: 10,
  });

  assert.equal(observation.status, "response");
  assert.equal(observation.status === "response" ? observation.turn.text : null, response);
  assert.equal(
    observation.status === "response" ? observation.responseSource : null,
    "count_degraded_message_dom_exact_envelope",
  );
  assert.equal(
    observation.status === "response"
      ? observation.evidence?.countRegressionDetected
      : null,
    true,
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted-turn message DOM recovery rejects a wrong request identity", async () => {
  const conversationUrl = "https://chatgpt.com/c/message-dom-wrong-request";
  const runId = "run_message_dom_wrong_request";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: `<CueLineControl>${JSON.stringify({
          protocol: "cueline/0.1",
          run_id: runId,
          round: 95,
          request_id: "msg_other_request",
          action: "wait",
        })}</CueLineControl>`,
        assistantTextSource: "message_dom",
        userMessageCount: 9,
        assistantMessageCount: 9,
        assistantModelSlug: "gpt-5-6-pro",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
    pendingDiagnosticMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 95,
    requestId: "msg_expected_request",
    prompt: "expected request",
    baselineUserMessageCount: 10,
    baselineAssistantMessageCount: 10,
  });

  assert.equal(observation.status, "pending");
  assert.equal(
    observation.status === "pending"
      ? observation.evidence?.countRegressionDetected
      : null,
    true,
  );
  assert.equal(
    observation.status === "pending"
      ? observation.evidence?.observationBaselineUserMessageCount
      : null,
    9,
  );
  assert.match(
    observation.status === "pending"
      ? observation.evidence?.pendingDiagnostic?.failedCondition ?? ""
      : "",
    /observed 9 < baseline 10/,
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted-turn message DOM recovery stays pending when answering restarts at checkpoint", async () => {
  const conversationUrl = "https://chatgpt.com/c/message-dom-checkpoint-answering";
  const runId = "run_message_dom_checkpoint_answering";
  const requestId = "msg_message_dom_checkpoint_answering";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 95,
    request_id: requestId,
    action: "wait",
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: response,
        assistantTextSource: "message_dom",
        userMessageCount: 9,
        assistantMessageCount: 9,
        assistantModelSlug: "gpt-5-6-pro",
        lastMessageRole: "assistant",
      },
      {
        isAnswering: true,
        assistantText: response,
        assistantTextSource: "message_dom",
        userMessageCount: 9,
        assistantMessageCount: 9,
        assistantModelSlug: "gpt-5-6-pro",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 95,
    requestId,
    prompt: "round 95 prompt",
    baselineUserMessageCount: 10,
    baselineAssistantMessageCount: 10,
  });

  assert.equal(observation.status, "pending");
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted-turn recovery does not treat unrelated accessibility text as the current response", async () => {
  const conversationUrl = "https://chatgpt.com/c/round-94-accessibility-negative";
  const runId = "run_round_94_accessibility_negative";
  const requestId = "msg_round_94_accessibility_negative";
  const userPromptEnvelope = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 94,
    request_id: requestId,
    action: "dispatch",
    jobs: [],
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
        assistantModelSlug: "gpt-5-6-pro",
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
    accessibilitySnapshots: [
      `- main:\n  - article "You said":\n    - paragraph: ChatGPT, inspect this exact prompt only\n    - paragraph: ${JSON.stringify(userPromptEnvelope)}`,
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 94,
    requestId,
    prompt: "never import unrelated accessibility text",
    baselineUserMessageCount: 111,
    baselineAssistantMessageCount: 94,
  });

  assert.equal(observation.status, "pending");
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted attachment observation requires the residual staged attachment", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-attachment-no-residual";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "round 84 response",
        userMessageCount: 101,
        assistantMessageCount: 16,
        lastUserText: "round 84 attachment",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId: "run_submitted_attachment_no_residual",
    round: 85,
    requestId: "msg_submitted_attachment_no_residual",
    prompt: "round 85 attachment prompt",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 101,
    baselineAssistantMessageCount: 16,
  });

  assert.equal(observation.status, "pending");
  assert.equal(observation.evidence?.composerPromptState, "empty");
  assert.equal(observation.evidence?.composerAttachmentCount, 0);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted attachment observation proves not sent from residual composer evidence", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-attachment-residual";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "round 84 response",
        userMessageCount: 101,
        assistantMessageCount: 16,
        lastUserText: "round 84 attachment",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId: "run_submitted_attachment_residual",
    round: 85,
    requestId: "msg_submitted_attachment_residual",
    prompt: "round 85 attachment prompt",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 101,
    baselineAssistantMessageCount: 16,
  });

  assert.equal(observation.status, "definitely_not_sent");
  assert.equal(observation.evidence.composerPromptState, "attachment_ready");
  assert.equal(observation.evidence.composerAttachmentCount, 1);
  assert.equal(observation.evidence.composerSendButtonEnabled, true);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted attachment observation stays pending when accessibility still contains the request id", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-attachment-accessibility-request";
  const requestId = "msg_accessibility_request_still_visible";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "prior response",
        userMessageCount: 101,
        assistantMessageCount: 100,
        lastUserText: "prior request",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    accessibilitySnapshots: [`- article "You said": ${requestId}`],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId: "run_accessibility_request_still_visible",
    round: 85,
    requestId,
    prompt: "round 85 attachment prompt",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 101,
    baselineAssistantMessageCount: 100,
  });

  assert.equal(observation.status, "pending");
  assert.equal(observation.evidence?.accessibilityRequestIdFound, true);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("count regression forbids definitely not sent even when the prompt remains staged", async () => {
  const conversationUrl = "https://chatgpt.com/c/regressed-staged-composer";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "prior response",
        userMessageCount: 9,
        assistantMessageCount: 9,
        lastUserText: "virtualized different request",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "inline_ready",
        inlineTextLength: 20,
        attachmentCount: 0,
        sendButtonEnabled: true,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId: "run_regressed_staged_composer",
    round: 85,
    requestId: "msg_regressed_staged_composer",
    prompt: "regressed staged prompt",
    baselineUserMessageCount: 10,
    baselineAssistantMessageCount: 10,
  });

  assert.equal(observation.status, "pending");
  assert.equal(observation.evidence?.countRegressionDetected, true);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted attachment observation treats hydrated history uplift as not sent before stale response parsing", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-attachment-hydration-uplift";
  const runId = "run_submitted_attachment_hydration_uplift";
  const requestId = "msg_round_87_hydration_uplift";
  const staleResponse = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 86,
    request_id: "msg_round_86_stale",
    action: "dispatch",
    jobs: [],
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: staleResponse,
        userMessageCount: 103,
        assistantMessageCount: 102,
        assistantModelSlug: "gpt-5-6-pro",
        lastUserText: "round 86 request",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 87,
    requestId,
    prompt: "round 87 attachment prompt",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 0,
    baselineAssistantMessageCount: 0,
  });

  assert.equal(observation.status, "definitely_not_sent");
  assert.equal(observation.evidence.baselineUserMessageCount, 0);
  assert.equal(observation.evidence.observedUserMessageCount, 103);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("submitted-turn recovery classifies ChatGPT delivery timeout without clicking Retry", async () => {
  const conversationUrl = "https://chatgpt.com/c/delivery-timeout-observation";
  const runId = "run_delivery_timeout_observation";
  const requestId = "msg_delivery_timeout_observation";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    cuaAvailable: true,
    states: [{
      isAnswering: false,
      assistantText: `<CueLineControl>${JSON.stringify({
        protocol: "cueline/0.1",
        run_id: runId,
        round: 197,
        request_id: "msg_delivery_timeout_older_envelope",
        action: "wait",
      })}</CueLineControl>`,
      assistantMessageCount: 4,
      userMessageCount: 212,
      lastUserText: "Pasted text(326).txt Document",
      lastMessageRole: "assistant",
      requestMessageFound: false,
      requestMessageFoundBy: "request_id_scan",
      requestMessageScanComplete: true,
      deliveryFailure: {
        code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT",
        message: "Message delivery timed out. Please try again.",
        retryActionAvailable: true,
      },
      deliveryFailureFoundBy: "conversation_turn",
    }],
    composerStates: [{
      state: "empty",
      inlineTextLength: 0,
      attachmentCount: 0,
      pastedTextAttachmentPresent: false,
      sendButtonEnabled: false,
    }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 198,
    requestId,
    prompt: "round 198 attachment prompt",
    attachmentPromptExpected: true,
    durableSubmittedCheckpoint: true,
    manualSendConfirmed: true,
    baselineUserMessageCount: 211,
    baselineAssistantMessageCount: 3,
  });

  assert.equal(observation.status, "delivery_failed");
  assert.equal(observation.evidence.deliveryFailure?.code, "CHATGPT_MESSAGE_DELIVERY_TIMEOUT");
  assert.equal(observation.evidence.deliveryFailure?.retryActionAvailable, true);
  assert.equal(observation.evidence.observedUserMessageCount, 212);
  assert.equal(observation.evidence.assistantMessageCount, 4);
  assert.equal(observation.evidence.lastMessageRole, "assistant");
  assert.equal(fixture.deliveryRetryClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("submitted-turn recovery correlates exact delivery timeout when assistant count stays at baseline", async () => {
  const conversationUrl = "https://chatgpt.com/c/delivery-timeout-stable-assistant-count";
  const runId = "run_delivery_timeout_stable_assistant_count";
  const requestId = "msg_delivery_timeout_stable_assistant_count";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    cuaAvailable: true,
    states: [{
      isAnswering: false,
      assistantText: "Message delivery timed out. Please try again.\nRetry",
      assistantMessageCount: 3,
      userMessageCount: 54,
      lastUserText: "Pasted text(327).txt Document",
      lastMessageRole: "assistant",
      requestMessageFound: false,
      requestMessageFoundBy: null,
      requestMessageScanComplete: true,
      deliveryFailure: {
        code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT",
        message: "Message delivery timed out. Please try again.",
        retryActionAvailable: true,
      },
      deliveryFailureFoundBy: "conversation_turn",
    }],
    composerStates: [{
      state: "empty",
      inlineTextLength: 0,
      attachmentCount: 0,
      pastedTextAttachmentPresent: false,
      sendButtonEnabled: false,
    }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 56,
    requestId,
    prompt: "round 56 attachment prompt",
    attachmentPromptExpected: true,
    durableSubmittedCheckpoint: true,
    manualSendConfirmed: false,
    baselineUserMessageCount: 53,
    baselineAssistantMessageCount: 3,
  });

  assert.equal(observation.status, "delivery_failed");
  assert.equal(observation.evidence.requestMessageFound, false);
  assert.equal(observation.evidence.observedUserMessageCount, 54);
  assert.equal(observation.evidence.assistantMessageCount, 3);
  assert.equal(observation.evidence.deliveryFailure?.retryActionAvailable, true);
  assert.equal(fixture.deliveryRetryClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("delivery-timeout text without one scoped Retry action is not adopted as a controller response", async () => {
  const conversationUrl = "https://chatgpt.com/c/delivery-timeout-no-action";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [{
      isAnswering: false,
      assistantText: "Message delivery timed out. Please try again.",
      assistantMessageCount: 4,
      userMessageCount: 212,
      lastUserText: "Pasted text(326).txt Document",
      lastMessageRole: "assistant",
      requestMessageFound: false,
      requestMessageScanComplete: true,
      deliveryFailure: {
        code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT",
        message: "Message delivery timed out. Please try again.",
        retryActionAvailable: false,
      },
    }],
    composerStates: [{
      state: "empty",
      inlineTextLength: 0,
      attachmentCount: 0,
      sendButtonEnabled: false,
    }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId: "run_delivery_timeout_no_action",
    round: 198,
    requestId: "msg_delivery_timeout_no_action",
    prompt: "round 198 attachment prompt",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 211,
    baselineAssistantMessageCount: 3,
  });

  assert.equal(observation.status, "delivery_failed");
  assert.equal(observation.evidence.deliveryFailure?.retryActionAvailable, false);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("operator-authorized delivery retry consumes its checkpoint before one existing Retry click", async () => {
  const conversationUrl = "https://chatgpt.com/c/delivery-timeout-retry";
  const runId = "run_delivery_timeout_retry";
  const requestId = "msg_delivery_timeout_retry";
  const timeoutState = {
    isAnswering: false,
    assistantText: "Message delivery timed out. Please try again.\nRetry",
    assistantMessageCount: 4,
    userMessageCount: 212,
    lastUserText: "Pasted text(326).txt Document",
    lastMessageRole: "assistant" as const,
    requestMessageFound: false,
    requestMessageFoundBy: "request_id_scan" as const,
    requestMessageScanComplete: true,
    deliveryFailure: {
      code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT" as const,
      message: "Message delivery timed out. Please try again." as const,
      retryActionAvailable: true,
    },
  };
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    cuaAvailable: true,
    states: [
      timeoutState,
      timeoutState,
      {
        ...timeoutState,
        isAnswering: true,
        deliveryFailure: null,
      },
    ],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });
  const input = {
    runId,
    round: 198,
    requestId,
    prompt: "round 198 attachment prompt",
    attachmentPromptExpected: true,
    durableSubmittedCheckpoint: true,
    baselineUserMessageCount: 211,
    baselineAssistantMessageCount: 3,
  };
  const observed = await adapter.observeSubmittedTurn!(input);
  assert.equal(observed.status, "delivery_failed");
  const evidenceHash = deliveryTimeoutEvidenceHash(observed.evidence);
  const checkpoints: string[] = [];

  const result = await adapter.retryDeliveryTimeout!(
    {
      ...input,
      expectedConversationUrl: conversationUrl,
      deliveryFailureEvidenceHash: evidenceHash,
    },
    {
      async onBeforeRetryClick(checkpoint) {
        assert.equal(fixture.deliveryRetryClicks(), 0);
        checkpoints.push(checkpoint.evidenceHash);
      },
    },
  );

  assert.equal(result.status, "submitted");
  assert.deepEqual(checkpoints, [evidenceHash]);
  assert.equal(fixture.deliveryRetryTargetInspections(), 1);
  assert.equal(fixture.deliveryRetryCommitAttempts(), 1);
  assert.equal(fixture.deliveryRetryClicks(), 1);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("a valid response appearing during the durable Retry checkpoint wins without a click", async () => {
  const conversationUrl = "https://chatgpt.com/c/delivery-timeout-checkpoint-race";
  const runId = "run_delivery_timeout_checkpoint_race";
  const requestId = "msg_delivery_timeout_checkpoint_race";
  const prompt = "round 198 attachment prompt";
  const timeoutState = {
    isAnswering: false,
    assistantText: "Message delivery timed out. Please try again.\nRetry",
    assistantMessageCount: 4,
    userMessageCount: 212,
    lastUserText: "Pasted text(326).txt Document",
    lastMessageRole: "assistant" as const,
    requestMessageFound: false,
    requestMessageFoundBy: "request_id_scan" as const,
    requestMessageScanComplete: true,
    deliveryFailure: {
      code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT" as const,
      message: "Message delivery timed out. Please try again." as const,
      retryActionAvailable: true,
    },
  };
  const responseText = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 198,
    request_id: requestId,
    action: "inspect",
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    cuaAvailable: true,
    deliveryRetryCommitResults: [{
      status: "not_clicked",
      reason: "response_started",
    }],
    states: [
      timeoutState,
      timeoutState,
      {
        ...timeoutState,
        assistantText: responseText,
        assistantMessageCount: 5,
        deliveryFailure: null,
      },
    ],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });
  const input = {
    runId,
    round: 198,
    requestId,
    prompt,
    attachmentPromptExpected: true,
    durableSubmittedCheckpoint: true,
    baselineUserMessageCount: 211,
    baselineAssistantMessageCount: 3,
  };
  const observed = await adapter.observeSubmittedTurn!(input);
  assert.equal(observed.status, "delivery_failed");
  const evidenceHash = deliveryTimeoutEvidenceHash(observed.evidence);
  let checkpoints = 0;

  const result = await adapter.retryDeliveryTimeout!(
    {
      ...input,
      expectedConversationUrl: conversationUrl,
      deliveryFailureEvidenceHash: evidenceHash,
    },
    {
      async onBeforeRetryClick() {
        checkpoints += 1;
        assert.equal(fixture.deliveryRetryClicks(), 0);
      },
    },
  );

  assert.equal(result.status, "response");
  assert.equal(result.authorizationConsumed, true);
  assert.equal(result.turn.text, responseText);
  assert.equal(checkpoints, 1);
  assert.equal(fixture.deliveryRetryTargetInspections(), 1);
  assert.equal(fixture.deliveryRetryCommitAttempts(), 1);
  assert.equal(fixture.deliveryRetryClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("an atomic Retry target change after checkpoint is recorded as not clicked", async () => {
  const conversationUrl = "https://chatgpt.com/c/delivery-timeout-target-race";
  const runId = "run_delivery_timeout_target_race";
  const requestId = "msg_delivery_timeout_target_race";
  const timeoutState = {
    isAnswering: false,
    assistantText: "Message delivery timed out. Please try again.\nRetry",
    assistantMessageCount: 4,
    userMessageCount: 212,
    lastUserText: "Pasted text(326).txt Document",
    lastMessageRole: "assistant" as const,
    requestMessageFound: false,
    requestMessageFoundBy: "request_id_scan" as const,
    requestMessageScanComplete: true,
    deliveryFailure: {
      code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT" as const,
      message: "Message delivery timed out. Please try again." as const,
      retryActionAvailable: true,
    },
  };
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    cuaAvailable: true,
    deliveryRetryCommitResults: [{
      status: "not_clicked",
      reason: "target_changed",
    }],
    states: [timeoutState, timeoutState, timeoutState],
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });
  const input = {
    runId,
    round: 198,
    requestId,
    prompt: "round 198 attachment prompt",
    attachmentPromptExpected: true,
    durableSubmittedCheckpoint: true,
    baselineUserMessageCount: 211,
    baselineAssistantMessageCount: 3,
  };
  const observed = await adapter.observeSubmittedTurn!(input);
  assert.equal(observed.status, "delivery_failed");
  const evidenceHash = deliveryTimeoutEvidenceHash(observed.evidence);
  let checkpoints = 0;

  const result = await adapter.retryDeliveryTimeout!(
    {
      ...input,
      expectedConversationUrl: conversationUrl,
      deliveryFailureEvidenceHash: evidenceHash,
    },
    {
      async onBeforeRetryClick() {
        checkpoints += 1;
      },
    },
  );

  assert.equal(result.status, "not_clicked");
  assert.equal(result.reason, "target_changed");
  assert.equal(result.authorizationConsumed, true);
  assert.equal(checkpoints, 1);
  assert.equal(fixture.deliveryRetryTargetInspections(), 1);
  assert.equal(fixture.deliveryRetryCommitAttempts(), 1);
  assert.equal(fixture.deliveryRetryClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("delivery retry rejects an evidence-hash mismatch before any click", async () => {
  const conversationUrl = "https://chatgpt.com/c/delivery-timeout-hash-mismatch";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    cuaAvailable: true,
    states: [{
      isAnswering: false,
      assistantText: "Message delivery timed out. Please try again.\nRetry",
      assistantMessageCount: 4,
      userMessageCount: 212,
      lastMessageRole: "assistant",
      requestMessageFound: false,
      requestMessageScanComplete: true,
      deliveryFailure: {
        code: "CHATGPT_MESSAGE_DELIVERY_TIMEOUT",
        message: "Message delivery timed out. Please try again.",
        retryActionAvailable: true,
      },
    }],
    composerStates: [{
      state: "empty",
      inlineTextLength: 0,
      attachmentCount: 0,
      sendButtonEnabled: false,
    }],
  });
  const adapter = createCodexIabAdapter({ browser: fixture.browser, conversationUrl });

  await assert.rejects(
    adapter.retryDeliveryTimeout!(
      {
        runId: "run_delivery_timeout_hash_mismatch",
        round: 198,
        requestId: "msg_delivery_timeout_hash_mismatch",
        prompt: "round 198 attachment prompt",
        attachmentPromptExpected: true,
        durableSubmittedCheckpoint: true,
        baselineUserMessageCount: 211,
        baselineAssistantMessageCount: 3,
        expectedConversationUrl: conversationUrl,
        deliveryFailureEvidenceHash: "0".repeat(64),
      },
      { async onBeforeRetryClick() {} },
    ),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_DELIVERY_TIMEOUT_EVIDENCE_MISMATCH",
  );
  assert.equal(fixture.deliveryRetryClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("post-fix retry fails closed without a coordinate and never falls back to locator click", async () => {
  const conversationUrl = "https://chatgpt.com/c/post-fix-coordinate-required";
  const requestId = "msg_71c4a00e01b7a719f831b92ef2f61411";
  const prompt = `Controller request ${requestId}`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    cuaAvailable: false,
    composerStates: [
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
    ],
    states: [{ isAnswering: false, assistantText: "previous", assistantMessageCount: 4, userMessageCount: 150, lastUserText: "round 133", lastMessageRole: "assistant" }],
  });
  const adapter = createCodexIabAdapter({ browser: fixture.browser, conversationUrl, pollIntervalMs: 1, stableMs: 0, timeoutMs: 100 });

  await assert.rejects(
    adapter.submitTurn!({
      runId: "run_2707dc7332cd6d6f9c5c3d5cf21a33fd",
      round: 134,
      requestId,
      prompt,
      attachmentPromptExpected: true,
      postFixRetryReauthorized: true,
      notSentRecovery: { abandonedRequestId: requestId, promptHash: commandHash(prompt), conversationUrl, baselineUserMessageCount: 0 },
    }),
    (error: unknown) => error instanceof CueLineError && error.code === "CONTROLLER_POST_FIX_RETRY_COORDINATE_REQUIRED",
  );
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("post-fix retry accepts only a new user turn or answering start as submitted proof", async () => {
  const conversationUrl = "https://chatgpt.com/c/post-fix-proof-gate";
  const requestId = "msg_71c4a00e01b7a719f831b92ef2f61411";
  const prompt = `Controller request ${requestId}`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    cuaAvailable: true,
    composerStates: [
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
      { state: "attachment_ready", inlineTextLength: 0, attachmentCount: 1, sendButtonEnabled: true },
    ],
    states: [
      { isAnswering: false, assistantText: "previous", assistantMessageCount: 4, userMessageCount: 150, lastUserText: "round 133", lastMessageRole: "assistant" },
      { isAnswering: false, assistantText: "previous", assistantMessageCount: 4, userMessageCount: 150, lastUserText: prompt, lastMessageRole: "user" },
    ],
  });
  const adapter = createCodexIabAdapter({ browser: fixture.browser, conversationUrl, pollIntervalMs: 1, stableMs: 0, timeoutMs: 100 });

  await assert.rejects(
    adapter.submitTurn!({
      runId: "run_2707dc7332cd6d6f9c5c3d5cf21a33fd",
      round: 134,
      requestId,
      prompt,
      attachmentPromptExpected: true,
      postFixRetryReauthorized: true,
      notSentRecovery: { abandonedRequestId: requestId, promptHash: commandHash(prompt), conversationUrl, baselineUserMessageCount: 0 },
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      (error.code === "CONTROLLER_PROMPT_NOT_SENT" ||
        error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS"),
  );
  assert.equal(fixture.coordinateClicks(), 1);
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("submitted inline observation treats hydrated history uplift as not sent while the exact prompt stays staged", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-inline-hydration-uplift";
  const prompt = "round 87 inline prompt still staged";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "round 86 response",
        userMessageCount: 103,
        assistantMessageCount: 102,
        lastUserText: "round 86 request",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "inline_ready",
        inlineTextLength: prompt.length,
        attachmentCount: 0,
        sendButtonEnabled: true,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId: "run_submitted_inline_hydration_uplift",
    round: 87,
    requestId: "msg_submitted_inline_hydration_uplift",
    prompt,
    baselineUserMessageCount: 1,
    baselineAssistantMessageCount: 1,
  });

  assert.equal(observation.status, "definitely_not_sent");
  assert.equal(observation.evidence.observedUserMessageCount, 103);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted attachment observation ignores a stale assistant when no current request is correlated", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-attachment-stale-assistant";
  const runId = "run_submitted_attachment_stale_assistant";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: `<CueLineControl>${JSON.stringify({
          protocol: "cueline/0.1",
          run_id: runId,
          round: 86,
          request_id: "msg_stale_round_86",
          action: "wait",
        })}</CueLineControl>`,
        userMessageCount: 103,
        assistantMessageCount: 102,
        assistantModelSlug: "gpt-5-6-pro",
        lastUserText: "Pasted text(95).txt\nDocument",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 87,
    requestId: "msg_current_round_87",
    prompt: "current round 87 attachment prompt",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 0,
    baselineAssistantMessageCount: 0,
  });

  assert.equal(observation.status, "pending");
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted observation accepts a hydrated response after the exact current user request is correlated", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-current-request-correlated";
  const runId = "run_submitted_current_request_correlated";
  const requestId = "msg_submitted_current_request_correlated";
  const prompt = "exact current round 87 inline prompt";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 87,
    request_id: requestId,
    action: "wait",
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: response,
        userMessageCount: 103,
        assistantMessageCount: 102,
        assistantModelSlug: "gpt-5-6-pro",
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 87,
    requestId,
    prompt,
    baselineUserMessageCount: 1,
    baselineAssistantMessageCount: 1,
  });

  assert.equal(observation.status, "response");
  assert.equal(observation.status === "response" ? observation.turn.text : null, response);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted attachment observation still exposes a malformed current response after reliable user-turn correlation", async () => {
  const conversationUrl = "https://chatgpt.com/c/submitted-attachment-current-malformed";
  const runId = "run_submitted_attachment_current_malformed";
  const malformedResponse = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 87,
    action: "inspect",
    job_ids: ["job_existing"],
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: malformedResponse,
        userMessageCount: 52,
        assistantMessageCount: 5,
        assistantModelSlug: "gpt-5-6-pro",
        lastUserText: "Pasted text(96).txt\nDocument",
        lastMessageRole: "assistant",
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 87,
    requestId: "msg_current_round_87",
    prompt: "current round 87 attachment prompt",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 51,
    baselineAssistantMessageCount: 4,
  });

  assert.equal(observation.status, "response");
  assert.equal(observation.status === "response" ? observation.turn.text : null, malformedResponse);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("legacy pre-submission observation derives an idle baseline without sending", async () => {
  const conversationUrl = "https://chatgpt.com/c/legacy-pre-submission-observation";
  const prompt = "Round 68 request envelope that was never submitted";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: "round 67 response",
        userMessageCount: 67,
        assistantMessageCount: 67,
        lastUserText: "round 67 request",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId: "run_legacy_pre_submission_observation",
    round: 68,
    requestId: "msg_legacy_pre_submission_observation",
    prompt,
    legacyPreSubmissionRecovery: true,
  });

  assert.equal(observation.status, "definitely_not_sent");
  assert.equal(observation.status === "definitely_not_sent" && observation.evidence.hydrated, true);
  assert.equal(
    observation.status === "definitely_not_sent" &&
      observation.evidence.baselineUserMessageCount,
    67,
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted attachment recovery accepts an exact idle Pro envelope after assistant DOM count regresses", async () => {
  const conversationUrl = "https://chatgpt.com/c/rebooted-attachment-recovery";
  const runId = "run_rebooted_attachment_recovery";
  const requestId = "msg_rebooted_attachment_recovery";
  const response = `<CueLineControl> ${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 35,
    request_id: requestId,
    action: "inspect",
    job_ids: ["job_existing"],
  })} </CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: response,
        userMessageCount: 52,
        assistantMessageCount: 3,
        assistantModelSlug: "gpt-5-6-pro",
        lastUserText: "Pasted text(96).txt\nDocument",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 35,
    requestId,
    prompt: "full prompt is represented by the attachment card after restart",
    attachmentPromptExpected: true,
    baselineUserMessageCount: 51,
    baselineAssistantMessageCount: 4,
  });

  assert.equal(observation.status, "response");
  assert.equal(observation.status === "response" ? observation.turn.text : null, response);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

for (const scenario of [
  { name: "assistant is still answering", isAnswering: true },
  { name: "request identity differs", requestId: "msg_other" },
  { name: "round identity differs", round: 34 },
  { name: "assistant response has no matching envelope", omitEnvelope: true },
] as const) {
  test(`submitted attachment recovery stays pending when ${scenario.name}`, async () => {
    const conversationUrl = `https://chatgpt.com/c/rebooted-attachment-negative-${scenario.name.replaceAll(" ", "-")}`;
    const runId = "run_rebooted_attachment_negative";
    const requestId = "msg_rebooted_attachment_negative";
    const response = scenario.omitEnvelope
      ? "unrelated completed assistant response"
      : `<CueLineControl>${JSON.stringify({
          protocol: "cueline/0.1",
          run_id: runId,
          round: scenario.round ?? 35,
          request_id: scenario.requestId ?? requestId,
          action: "inspect",
          job_ids: ["job_existing"],
        })}</CueLineControl>`;
    const fixture = fakeBrowser({
      initialUrl: conversationUrl,
      initialModel: "Pro",
      hydratedComposer: true,
      states: [
        {
          isAnswering: scenario.isAnswering ?? false,
          assistantText: response,
          userMessageCount: 52,
          assistantMessageCount: 3,
          assistantModelSlug: "gpt-5-6-pro",
          lastUserText: "Pasted text(96).txt\nDocument",
          lastMessageRole: "assistant",
        },
      ],
    });
    const adapter = createCodexIabAdapter({
      browser: fixture.browser,
      conversationUrl,
      timeoutMs: 20,
      pollIntervalMs: 1,
      stableMs: 0,
    });

    const observation = await adapter.observeSubmittedTurn!({
      runId,
      round: 35,
      requestId,
      prompt: "full prompt is represented by the attachment card after restart",
      attachmentPromptExpected: true,
      baselineUserMessageCount: 51,
      baselineAssistantMessageCount: 4,
    });

    assert.equal(observation.status, "pending");
    assert.equal(fixture.sendSubmissions(), 0);
  });
}

test("submitted attachment recovery rejects an exact envelope from a non-Pro response", async () => {
  const conversationUrl = "https://chatgpt.com/c/rebooted-attachment-non-pro";
  const runId = "run_rebooted_attachment_non_pro";
  const requestId = "msg_rebooted_attachment_non_pro";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: `<CueLineControl>${JSON.stringify({
          protocol: "cueline/0.1",
          run_id: runId,
          round: 35,
          request_id: requestId,
          action: "inspect",
          job_ids: ["job_existing"],
        })}</CueLineControl>`,
        userMessageCount: 52,
        assistantMessageCount: 3,
        assistantModelSlug: "gpt-5-6-thinking",
        lastUserText: "Pasted text(96).txt\nDocument",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
  });

  await assert.rejects(
    adapter.observeSubmittedTurn!({
      runId,
      round: 35,
      requestId,
      prompt: "full prompt is represented by the attachment card after restart",
      attachmentPromptExpected: true,
      baselineUserMessageCount: 51,
      baselineAssistantMessageCount: 4,
    }),
    (error: unknown) =>
      error instanceof Error && "code" in error && error.code === "PRO_MODEL_MISMATCH",
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("returns the conversation URL captured with the completed response DOM", async () => {
  const responseUrl = "https://chatgpt.com/c/response-conversation";
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      {
        pageUrl: responseUrl,
        isAnswering: false,
        assistantText: "response from A",
        assistantMessageCount: 1,
      },
    ],
    // Simulate a navigation that a later tab.url() call would observe.
    submittedUrl: "https://chatgpt.com/c/later-conversation",
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_same_dom_url",
    round: 1,
    requestId: "msg_same_dom_url",
    prompt: "Controller prompt",
  });

  assert.equal(turn.text, "response from A");
  assert.equal(turn.conversationUrl, responseUrl);
});

test("honors a lane-specific composer-ready timeout before any send", async () => {
  const fixture = fakeBrowser({
    composerProbeDelayMs: 250,
    composerStates: [
      { state: "inline_ready", inlineTextLength: 17, attachmentCount: 0, sendButtonEnabled: true },
    ],
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    composerReadyTimeoutMs: 20,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 100,
  });

  const startedAt = Date.now();
  await assert.rejects(
    adapter.sendTurn({
      runId: "run_composer_ready_timeout",
      round: 1,
      requestId: "msg_composer_ready_timeout",
      prompt: "Controller prompt",
    }),
    (error: unknown) =>
      error instanceof CueLineError && error.code === "CONTROLLER_PROMPT_NOT_READY",
  );
  assert.ok(Date.now() - startedAt < 200);
  assert.equal(fixture.sendSubmissions(), 0);
});

test(
  "composer-ready deadline bounds a hanging fill before any send",
  { timeout: 1_000 },
  async () => {
    const fixture = fakeBrowser({
      composerStates: [
        { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      ],
      states: [
        { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      ],
    });
    fixture.composer.hangFill = true;
    const adapter = createCodexIabAdapter({
      browser: fixture.browser,
      composerReadyTimeoutMs: 20,
      pollIntervalMs: 1,
      stableMs: 0,
      timeoutMs: 1_000,
    });

    const startedAt = Date.now();
    await assert.rejects(
      adapter.sendTurn({
        runId: "run_composer_fill_timeout",
        round: 1,
        requestId: "msg_composer_fill_timeout",
        prompt: "Controller prompt",
      }),
      (error: unknown) =>
        error instanceof CueLineError &&
        error.code === "CONTROLLER_COMPOSER_MUTATION_OUTCOME_UNKNOWN" &&
        (error.details as { submission_state?: unknown } | undefined)?.submission_state ===
          "possibly_sent" &&
        (error.details as { composer_mutation_outcome?: unknown } | undefined)
          ?.composer_mutation_outcome === "unknown",
    );
    assert.ok(Date.now() - startedAt < 200);
    assert.equal(fixture.sendSubmissions(), 0);
  },
);

test("honors a lane-specific browser-operation timeout before any send", async () => {
  const fixture = fakeBrowser({
    sendTargetDelayMs: 10,
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    browserOperationTimeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 100,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_browser_operation_timeout",
      round: 1,
      requestId: "msg_browser_operation_timeout",
      prompt: "Controller prompt",
    }),
    (error: unknown) =>
      error instanceof CueLineError && error.code === "CONTROLLER_SUBMISSION_PRECLICK_TIMEOUT",
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("recognizes a long prompt converted to an attachment and clicks send exactly once", async () => {
  const fixture = fakeBrowser({
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });
  const checkpoints: string[] = [];

  const turn = await adapter.sendTurn(
    {
      runId: "run_attachment_ready",
      round: 1,
      requestId: "msg_attachment_ready",
      prompt: "x".repeat(44_679),
    },
    {
      async onCheckpoint(checkpoint) {
        checkpoints.push(`${checkpoint.submissionState}:${checkpoint.composerPromptState}`);
      },
    },
  );

  assert.equal(turn.text, "complete");
  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(checkpoints, [
    "staged:attachment_ready",
    "submitting:attachment_ready",
    "submitted:attachment_ready",
  ]);
});

test("an unsettled composer with an observed converted attachment still records the staged state", async () => {
  const fixture = fakeBrowser({
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: false,
      },
    ],
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });
  const checkpoints: string[] = [];

  await assert.rejects(
    adapter.sendTurn(
      {
        runId: "run_staged_unsettled",
        round: 1,
        requestId: "msg_staged_unsettled",
        prompt: "x".repeat(44_679),
      },
      {
        async onCheckpoint(checkpoint) {
          checkpoints.push(`${checkpoint.submissionState}:${checkpoint.composerPromptState}`);
        },
      },
    ),
    (error: unknown) =>
      error instanceof CueLineError && error.code === "CONTROLLER_PROMPT_NOT_READY",
  );

  // The send button never enabled, so no click was possible — but the durable
  // staged record must survive so a retry can prove the attachment identity.
  assert.deepEqual(checkpoints, ["staged:attachment_ready"]);
  assert.equal(fixture.sendButtons[0]?.clicks ?? 0, 0);
});

test("refuses an empty composer even when the send button is enabled", async () => {
  const fixture = fakeBrowser({
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: true },
    ],
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_empty_enabled",
      round: 1,
      requestId: "msg_empty_enabled",
      prompt: "must exist before send",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_PROMPT_NOT_READY" &&
      "details" in error &&
      typeof error.details === "object" &&
      error.details !== null &&
      (error.details as Record<string, unknown>).submission_state === "definitely_not_sent",
  );
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("refuses a pre-existing attachment even if the current fill would add another", async () => {
  const fixture = fakeBrowser({
    composerStates: [
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 2,
        sendButtonEnabled: true,
      },
    ],
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "must not be accepted", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_preexisting_attachment",
      round: 1,
      requestId: "msg_preexisting_attachment",
      prompt: "new prompt must create new evidence",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_PROMPT_NOT_READY" &&
      "details" in error &&
      typeof error.details === "object" &&
      error.details !== null &&
      (error.details as Record<string, unknown>).submission_state === "definitely_not_sent",
  );
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("reuses CueLine's own leftover attachment on an operator-confirmed not-sent retry without re-filling", async () => {
  const conversationUrl = "https://chatgpt.com/c/reuse-not-sent-attachment";
  const abandonedRequestId = "msg_abandoned";
  const requestId = "msg_retry";
  const prompt = `Controller envelope requestId=${requestId} :: ${"x".repeat(44_679)}`;
  const abandonedPrompt = prompt.split(requestId).join(abandonedRequestId);
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    cuaAvailable: true,
    composerStates: [
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    states: [
      {
        isAnswering: false,
        assistantText: "",
        assistantMessageCount: 0,
        userMessageCount: 1,
        lastUserText: "controller-observation.txt",
        lastMessageRole: "assistant",
      },
      {
        isAnswering: true,
        assistantText: "working",
        assistantMessageCount: 0,
        userMessageCount: 2,
      },
      {
        isAnswering: false,
        assistantText: "reused attachment response",
        assistantMessageCount: 1,
        userMessageCount: 2,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_reuse_not_sent_attachment",
    round: 2,
    requestId,
    prompt,
    attachmentPromptExpected: true,
    postFixRetryReauthorized: true,
    notSentRecovery: {
      abandonedRequestId,
      promptHash: commandHash(abandonedPrompt),
      conversationUrl,
      baselineUserMessageCount: 1,
    },
  } as BrowserTurnInput);

  assert.equal(turn.text, "reused attachment response");
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 1);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(fixture.composer.fills, []);
});

test("branch-local not-sent retry accepts unchanged aggregate and assistant counts before one send", async () => {
  const conversationUrl = "https://chatgpt.com/c/branch-local-retry";
  const requestId = "msg_fc053647e94f54b2a5de96a3a00b11fd";
  const prompt = `Controller envelope requestId=${requestId} :: ${"x".repeat(44_679)}`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    cuaAvailable: true,
    composerStates: [
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    states: [
      {
        isAnswering: false,
        assistantText: "",
        assistantMessageCount: 3,
        userMessageCount: 450,
        lastUserText: null,
        lastMessageRole: "assistant",
        requestMessageFound: false,
        requestMessageFoundBy: null,
        requestMessageScanComplete: true,
      },
      {
        isAnswering: true,
        assistantText: "working",
        assistantMessageCount: 3,
        userMessageCount: 451,
      },
      {
        isAnswering: false,
        assistantText: "branch-local retry response",
        assistantMessageCount: 4,
        userMessageCount: 451,
      },
    ],
    accessibilitySnapshots: ["- main"],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_branch_local_retry",
    round: 5,
    requestId,
    prompt,
    attachmentPromptExpected: true,
    notSentRecovery: {
      abandonedRequestId: requestId,
      promptHash: commandHash(prompt),
      conversationUrl,
      baselineUserMessageCount: 448,
      branchLocalUserMessageCount: 448,
      aggregateUserMessageCount: 450,
      branchLocalAssistantMessageCount: 3,
    },
  } as BrowserTurnInput);

  assert.equal(turn.text, "branch-local retry response");
  assert.equal(fixture.sendSubmissions(), 1);
});

test("waits through disabled attachment conversion until inline composer hydration is stable", async () => {
  const prompt =
    "run_id=run_inline_hydration request_id=msg_inline_hydration " +
    "x".repeat(31_000);
  const fixture = fakeBrowser({
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: false,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: false,
      },
      {
        state: "inline_ready",
        inlineTextLength: prompt.length,
        attachmentCount: 0,
        sendButtonEnabled: true,
      },
    ],
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 2,
    timeoutMs: 1_000,
  });

  await adapter.sendTurn({
    runId: "run_inline_hydration",
    round: 42,
    requestId: "msg_inline_hydration",
    prompt,
  });

  assert.deepEqual(fixture.composer.fills, [prompt]);
  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendSubmissions(), 1);
});

test("does not classify an empty composer as unsent while an attachment is still settling", async () => {
  const fixture = fakeBrowser({
    composerStates: [
      { state: "empty", inlineTextLength: 0, attachmentCount: 0, sendButtonEnabled: false },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await adapter.sendTurn({
    runId: "run_attachment_settling",
    round: 1,
    requestId: "msg_attachment_settling",
    prompt: "long prompt",
  });

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendSubmissions(), 1);
});

test("allows operator-confirmed attachment recovery without matching visible user text", async () => {
  const conversationUrl = "https://chatgpt.com/c/manual-attachment-recovery";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "previous unrelated response",
        assistantMessageCount: 1,
        lastUserText: "previous-user-message",
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: "existing complete response",
        assistantMessageCount: 2,
        lastUserText: "controller-observation.txt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_manual_attachment",
    round: 2,
    requestId: "msg_manual_attachment",
    prompt: "x".repeat(44_679),
    manualSendConfirmed: true,
    baselineAssistantMessageCount: 1,
  });

  assert.equal(turn.text, "existing complete response");
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("treats the new user message as the confirmed retry during manual recovery", async () => {
  const conversationUrl = "https://chatgpt.com/c/manual-confirmed-retry";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: "run_manual_confirmed_retry",
    round: 2,
    request_id: "msg_retry",
    action: "complete",
    final_delivery_text: "RETRY_CONFIRMED",
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: response,
        assistantMessageCount: 2,
        userMessageCount: 3,
        lastUserText: "Pasted text(35).txt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_manual_confirmed_retry",
    round: 2,
    requestId: "msg_retry",
    prompt: "retry prompt",
    manualSendConfirmed: true,
    notSentRecovery: {
      abandonedRequestId: "msg_original",
      promptHash: commandHash("original prompt"),
      conversationUrl,
      baselineUserMessageCount: 1,
    },
  });

  assert.equal(turn.text, response);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("observeTurn prioritizes an exact submitted response over a stale not-sent baseline", async () => {
  const conversationUrl = "https://chatgpt.com/c/post-fix-submitted-recovery";
  const runId = "run_post_fix_submitted_recovery";
  const requestId = "msg_post_fix_submitted_recovery";
  const prompt = "round 134 attachment prompt";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 134,
    request_id: requestId,
    action: "inspect",
    job_ids: ["job_existing"],
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: response,
        assistantTextSource: "message_dom",
        assistantModelSlug: "gpt-5-6-pro",
        assistantMessageCount: 3,
        userMessageCount: 150,
        lastUserText: "Pasted text(44).txt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.observeTurn!({
    runId,
    round: 134,
    requestId,
    prompt,
    attachmentPromptExpected: true,
    postFixRetryReauthorized: true,
    durableSubmittedCheckpoint: true,
    baselineUserMessageCount: 150,
    baselineAssistantMessageCount: 3,
    notSentRecovery: {
      abandonedRequestId: requestId,
      promptHash: commandHash(prompt),
      conversationUrl,
      baselineUserMessageCount: 0,
    },
  });

  assert.ok(turn);
  assert.equal(turn.text, response);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("observeTurn keeps the not-sent conflict without permanent submitted proof", async () => {
  const conversationUrl = "https://chatgpt.com/c/no-submitted-proof";
  const runId = "run_no_submitted_proof";
  const requestId = "msg_no_submitted_proof";
  const prompt = "unproven retry prompt";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 134,
    request_id: requestId,
    action: "inspect",
    job_ids: ["job_existing"],
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: response,
        assistantTextSource: "message_dom",
        assistantMessageCount: 3,
        userMessageCount: 150,
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.observeTurn!({
      runId,
      round: 134,
      requestId,
      prompt,
      postFixRetryReauthorized: true,
      baselineUserMessageCount: 150,
      baselineAssistantMessageCount: 3,
      notSentRecovery: {
        abandonedRequestId: requestId,
        promptHash: commandHash(prompt),
        conversationUrl,
        baselineUserMessageCount: 0,
      },
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_NOT_SENT_CONFIRMATION_CONFLICT",
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("accepts an exact manually confirmed envelope when the assistant count already reached baseline", async () => {
  const conversationUrl = "https://chatgpt.com/c/manual-fast-response";
  const response = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: "run_manual_fast_response",
    round: 3,
    request_id: "msg_fast_response",
    action: "inspect",
    job_ids: ["job_evidence"],
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: response,
        assistantMessageCount: 3,
        userMessageCount: 3,
        lastUserText: "Pasted text(36).txt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_manual_fast_response",
    round: 3,
    requestId: "msg_fast_response",
    prompt: "inspect evidence window",
    manualSendConfirmed: true,
    baselineAssistantMessageCount: 3,
  });

  assert.equal(turn.text, response);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("allows a legacy operator-confirmed attachment recovery without a stored baseline", async () => {
  const conversationUrl = "https://chatgpt.com/c/manual-legacy-attachment-recovery";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: `<CueLineControl>${JSON.stringify({
          protocol: "cueline/0.1",
          run_id: "run_manual_legacy_attachment",
          round: 2,
          request_id: "msg_manual_legacy_attachment",
          action: "complete",
          final_delivery_text: "legacy exact-envelope response",
        })}</CueLineControl>`,
        assistantMessageCount: 3,
        lastUserText: null,
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_manual_legacy_attachment",
    round: 2,
    requestId: "msg_manual_legacy_attachment",
    prompt: "x".repeat(44_679),
    manualSendConfirmed: true,
  });

  assert.match(turn.text, /legacy exact-envelope response/);
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.deepEqual(fixture.composer.fills, []);
});

test("legacy manual recovery ignores an old assistant response until the exact envelope appears", async () => {
  const conversationUrl = "https://chatgpt.com/c/manual-legacy-race";
  const exactResponse = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: "run_manual_legacy_race",
    round: 2,
    request_id: "msg_manual_legacy_race",
    action: "complete",
    final_delivery_text: "NEW_EXACT_RESPONSE",
  })}</CueLineControl>`;
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: `<CueLineControl>${JSON.stringify({
          protocol: "cueline/0.1",
          run_id: "run_manual_legacy_race",
          round: 1,
          request_id: "msg_previous",
          action: "complete",
          final_delivery_text: "OLD_RESPONSE",
        })}</CueLineControl>`,
        assistantMessageCount: 1,
        lastUserText: "previous attachment",
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: exactResponse,
        assistantMessageCount: 2,
        lastUserText: "controller-observation.txt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_manual_legacy_race",
    round: 2,
    requestId: "msg_manual_legacy_race",
    prompt: "x".repeat(44_679),
    manualSendConfirmed: true,
  });

  assert.equal(turn.text, exactResponse);
  assert.doesNotMatch(turn.text, /OLD_RESPONSE/);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("recovers a CueLine-submitted attachment without requiring visible prompt equality", async () => {
  const conversationUrl = "https://chatgpt.com/c/automatic-attachment-recovery";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "existing attachment response",
        assistantMessageCount: 1,
        lastUserText: "controller-observation.txt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_automatic_attachment",
    round: 2,
    requestId: "msg_automatic_attachment",
    prompt: "x".repeat(44_679),
    attachmentPromptExpected: true,
    baselineAssistantMessageCount: 0,
  });

  assert.equal(turn.text, "existing attachment response");
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
});

test("refuses attachment recovery without the pre-submit assistant baseline", async () => {
  const conversationUrl = "https://chatgpt.com/c/attachment-recovery-without-baseline";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "must not import without a baseline",
        assistantMessageCount: 1,
        lastUserText: "controller-observation.txt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.recoverTurn!({
      runId: "run_attachment_without_baseline",
      round: 2,
      requestId: "msg_attachment_without_baseline",
      prompt: "x".repeat(44_679),
      attachmentPromptExpected: true,
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_RECONCILIATION_BASELINE_REQUIRED",
  );
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
});

test("fills the hydrated contenteditable composer instead of the pre-hydration textbox", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
    hydratedComposer: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_hydrated",
    round: 1,
    requestId: "msg_hydrated",
    prompt: "Use the visible editor",
  });

  assert.deepEqual(fixture.hydratedComposer.fills, ["Use the visible editor"]);
  assert.deepEqual(fixture.composer.fills, []);
  assert.deepEqual(fixture.requestedSelectors, ['#prompt-textarea[contenteditable="true"]']);
  assert.equal(turn.text, "complete");
});

test("refuses to reacquire a send button after an unverified click failure", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
    failFirstClick: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_1",
      round: 1,
      requestId: "msg_1",
      prompt: "Retry safely",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS" &&
      "details" in error &&
      typeof error.details === "object" &&
      error.details !== null &&
      (error.details as Record<string, unknown>).submission_state === "possibly_sent",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
});

test("a failed post-click submitted checkpoint never triggers another click", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 100,
  });

  await assert.rejects(
    adapter.sendTurn(
      {
        runId: "run_submitted_checkpoint_failure",
        round: 1,
        requestId: "msg_submitted_checkpoint_failure",
        prompt: "Click only once",
      },
      {
        async onCheckpoint(checkpoint) {
          if (checkpoint.submissionState === "submitted") {
            throw new Error("submitted checkpoint persistence failed");
          }
        },
      },
    ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "IAB_READ_FAILED_AFTER_SUBMIT" &&
      "details" in error &&
      typeof error.details === "object" &&
      error.details !== null &&
      (error.details as Record<string, unknown>).submission_state === "submitted",
  );
  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.equal(fixture.coordinateClicks(), 0);
});

test("uses the visible send coordinate only when no locator click was attempted", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
    sendButtonAvailable: false,
    cuaAvailable: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_coordinate_fallback",
    round: 1,
    requestId: "msg_coordinate_fallback",
    prompt: "Submit through the visible button",
  });

  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 1);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.equal(turn.text, "complete");
});

test("prefers one visible send coordinate for an attachment-backed prompt", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
    cuaAvailable: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_attachment_coordinate",
    round: 134,
    requestId: "msg_attachment_coordinate",
    prompt: "Reuse the staged attachment and submit once",
  });

  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 1);
  assert.equal(fixture.sendSubmissions(), 1);
  assert.equal(turn.text, "complete");
});

test("a stalled pre-click browser read fails early as definitely not sent", async () => {
  const prompt = "Attachment-backed round must fail before click";
  const fixture = fakeBrowser({
    states: [
      {
        isAnswering: false,
        assistantText: "prior response",
        userMessageCount: 84,
        assistantMessageCount: 16,
        lastUserText: "round 84",
        lastMessageRole: "assistant",
      },
    ],
    hydratedComposer: true,
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
      {
        state: "attachment_ready",
        inlineTextLength: 0,
        attachmentCount: 1,
        sendButtonEnabled: true,
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });
  const checkpoints: string[] = [];
  let guardTimer: NodeJS.Timeout | undefined;
  const guardedSubmission = Promise.race([
    adapter.submitTurn!(
      {
        runId: "run_preclick_stall",
        round: 85,
        requestId: "msg_preclick_stall",
        prompt,
      },
      {
        async onCheckpoint(checkpoint) {
          checkpoints.push(checkpoint.submissionState);
          if (checkpoint.submissionState === "submitting") {
            fixture.hangFutureUrlReads();
          }
        },
      },
    ),
    new Promise<never>((_resolve, reject) => {
      guardTimer = setTimeout(
        () => reject(new Error("TEST_OUTER_TIMEOUT_BEFORE_INNER_TIMEOUT")),
        200,
      );
    }),
  ]);

  try {
    await assert.rejects(
      guardedSubmission,
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "CONTROLLER_SUBMISSION_PRECLICK_TIMEOUT" &&
        "details" in error &&
        typeof error.details === "object" &&
        error.details !== null &&
        (error.details as Record<string, unknown>).submission_state ===
          "definitely_not_sent",
    );
  } finally {
    clearTimeout(guardTimer);
  }

  assert.deepEqual(checkpoints, ["staged", "submitting"]);
  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("a stalled send click fails early as ambiguous without a second click", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
    ],
    hangSendClick: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 20,
  });
  const checkpoints: string[] = [];
  let guardTimer: NodeJS.Timeout | undefined;
  const guardedSubmission = Promise.race([
    adapter.submitTurn!(
      {
        runId: "run_click_stall",
        round: 1,
        requestId: "msg_click_stall",
        prompt: "Never retry an uncertain click",
      },
      {
        async onCheckpoint(checkpoint) {
          checkpoints.push(checkpoint.submissionState);
        },
      },
    ),
    new Promise<never>((_resolve, reject) => {
      guardTimer = setTimeout(
        () => reject(new Error("TEST_OUTER_TIMEOUT_BEFORE_INNER_TIMEOUT")),
        200,
      );
    }),
  ]);

  try {
    await assert.rejects(
      guardedSubmission,
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS" &&
        "details" in error &&
        typeof error.details === "object" &&
        error.details !== null &&
        (error.details as Record<string, unknown>).submission_state ===
          "possibly_sent",
    );
  } finally {
    clearTimeout(guardTimer);
  }

  assert.deepEqual(checkpoints, ["submitting", "possibly_sent"]);
  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("classifies a missing send target as definitely not sent when no click was attempted", async () => {
  const fixture = fakeBrowser({
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
    sendButtonAvailable: false,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_missing_send_target",
      round: 1,
      requestId: "msg_missing_send_target",
      prompt: "No click means definitely not sent",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "SEND_BUTTON_MISSING" &&
      "details" in error &&
      typeof error.details === "object" &&
      error.details !== null &&
      (error.details as Record<string, unknown>).submission_state === "definitely_not_sent",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("classifies an unverified coordinate click as ambiguous without retrying", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
    ],
    sendButtonAvailable: false,
    cuaAvailable: true,
    coordinateClickError: "Timed out clicking the visible coordinate",
    coordinateClickSubmitsBeforeThrow: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_coordinate_ambiguous",
      round: 1,
      requestId: "msg_coordinate_ambiguous",
      prompt: "Never repeat a coordinate click",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS",
  );

  assert.equal(fixture.coordinateClicks(), 1);
  assert.equal(fixture.sendSubmissions(), 1);
});

test("does not retry a timed-out click when answering already started", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "started", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "finished", assistantMessageCount: 1 },
    ],
    failFirstClick: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_1",
    round: 1,
    requestId: "msg_1",
    prompt: "Avoid duplicate send",
  });

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(turn.text, "finished");
});

test("a completed response proves a timed-out click submitted on an existing conversation", async () => {
  const conversationUrl = "https://chatgpt.com/c/fast-click-completion";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      {
        isAnswering: false,
        assistantText: "previous",
        assistantMessageCount: 1,
      },
      {
        isAnswering: false,
        assistantText: "fast complete",
        assistantMessageCount: 2,
      },
    ],
    failFirstClick: true,
    firstSendClickSubmitsBeforeThrow: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_fast_click_completion",
    round: 2,
    requestId: "msg_fast_click_completion",
    prompt: "Accept the one completed response",
  });

  assert.equal(turn.text, "fast complete");
  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 1);
});

test("a response count from another conversation cannot prove a timed-out click submitted", async () => {
  const originalUrl = "https://chatgpt.com/c/click-proof-original";
  const fixture = fakeBrowser({
    initialUrl: originalUrl,
    states: [
      {
        pageUrl: originalUrl,
        isAnswering: false,
        assistantText: "previous",
        assistantMessageCount: 1,
      },
      {
        pageUrl: "https://chatgpt.com/c/click-proof-unrelated",
        isAnswering: false,
        assistantText: "unrelated complete",
        assistantMessageCount: 2,
      },
    ],
    failFirstClick: true,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: originalUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_click_proof_unrelated",
      round: 2,
      requestId: "msg_click_proof_unrelated",
      prompt: "Do not import another conversation",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
});

test("does not send twice when an ambiguous locator failure hides a successful click", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
    failFirstClick: true,
    firstSendClickSubmitsBeforeThrow: true,
    cuaAvailable: true,
    firstClickError: "Timed out running CDP command Runtime.evaluate",
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_ambiguous_click",
      round: 1,
      requestId: "msg_ambiguous_click",
      prompt: "Never duplicate this prompt",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
  assert.equal(fixture.sendSubmissions(), 1);
});

test("treats an unreadable post-click state as ambiguous without another click", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "started", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "finished", assistantMessageCount: 1 },
    ],
    failFirstClick: true,
    failStateReadAt: 1,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_transient",
      round: 1,
      requestId: "msg_transient",
      prompt: "Recover without duplicate send",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_SUBMISSION_AMBIGUOUS",
  );

  assert.equal(fixture.sendButtons[0]?.clicks, 1);
  assert.equal(fixture.sendButtons[1]?.clicks, 0);
  assert.equal(fixture.coordinateClicks(), 0);
});

test("does not mistake the previous stable assistant message for the new response", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "previous", assistantMessageCount: 1 },
      { isAnswering: false, assistantText: "previous", assistantMessageCount: 1 },
      { isAnswering: true, assistantText: "new partial", assistantMessageCount: 1 },
      { isAnswering: false, assistantText: "new complete", assistantMessageCount: 2 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 1,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_stale",
    round: 2,
    requestId: "msg_stale",
    prompt: "Wait for the next message",
  });

  assert.equal(turn.text, "new complete");
});

test("switches the composer to Pro before sending and reports verified model evidence", async () => {
  const fixture = fakeBrowser({
    initialModel: "Instant",
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_pro",
    round: 1,
    requestId: "msg_pro",
    prompt: "Use Pro",
  });

  assert.equal(fixture.modelPicker.clicks, 1);
  assert.equal(fixture.proOption.clicks, 1);
  assert.deepEqual(
    (turn as unknown as { model?: unknown }).model,
    {
      provider: "chatgpt",
      selectedLabel: "Pro",
      responseModelSlug: "gpt-5-6-pro",
      source: "composer_and_response",
    },
  );
});

test("refuses to send when the Pro model option is unavailable", async () => {
  const fixture = fakeBrowser({
    initialModel: "Instant",
    proOptionAvailable: false,
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_no_pro",
      round: 1,
      requestId: "msg_no_pro",
      prompt: "Do not downgrade",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "PRO_MODEL_UNAVAILABLE",
  );
  assert.deepEqual(fixture.composer.fills, []);
});

test("refuses to send below Pro on the reasoning-effort slider without touching the picker", async () => {
  const fixture = fakeBrowser({
    initialModel: "中",
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_effort_medium",
      round: 1,
      requestId: "msg_effort_medium",
      prompt: "Require Pro",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "PRO_MODEL_UNAVAILABLE" &&
      error.message.includes("'中'") &&
      error.message.includes("far right"),
  );
  assert.equal(fixture.modelPicker.clicks, 0);
  assert.equal(fixture.proOption.clicks, 0);
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendSubmissions(), 0);
  assert.equal(fixture.coordinateClicks(), 0);
  assert.ok(fixture.sendButtons.every((button) => button.clicks === 0));
});

test("on the reasoning-effort slider only a value of exactly Pro is Pro", async () => {
  for (const value of ["Pro Standard", "Pro Extended", "pro", "Medium"]) {
    const fixture = fakeBrowser({
      initialModel: value,
      effortModel: true,
      states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
    });
    const adapter = createCodexIabAdapter({
      browser: fixture.browser,
      pollIntervalMs: 1,
      stableMs: 0,
      timeoutMs: 1_000,
    });
    await assert.rejects(
      adapter.sendTurn({
        runId: "run_effort_exact",
        round: 1,
        requestId: "msg_effort_exact",
        prompt: "Require exact Pro",
      }),
      (error: unknown) =>
        error instanceof Error &&
        "code" in error &&
        error.code === "PRO_MODEL_UNAVAILABLE" &&
        error.message.includes(`'${value}'`),
      value,
    );
    assert.equal(fixture.modelPicker.clicks, 0, value);
    assert.deepEqual(fixture.composer.fills, [], value);
    assert.equal(fixture.sendSubmissions(), 0, value);
    assert.equal(fixture.coordinateClicks(), 0, value);
  }
});

test("looks up the send button by whole name only", async () => {
  const fixture = fakeBrowser({
    initialModel: "Pro",
    effortModel: true,
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await adapter.sendTurn({
    runId: "run_send_exact",
    round: 1,
    requestId: "msg_send_exact",
    prompt: "Exact send",
  });

  const sendLookups = fixture.requestedRoles.filter((request) => request.role === "button");
  assert.ok(sendLookups.length > 0);
  assert.ok(sendLookups.every((request) => request.exact === true));
  assert.equal(fixture.sendSubmissions(), 1);
});

test("refuses to send when the composer model selector cannot be identified", async () => {
  const fixture = fakeBrowser({
    initialModel: null,
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_missing_model_selector",
      round: 1,
      requestId: "msg_missing_model_selector",
      prompt: "Require visible Pro evidence",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "MODEL_SELECTOR_MISSING" &&
      "details" in error &&
      (error.details as { submission_state?: unknown; request_id?: unknown })
        .submission_state === "definitely_not_sent" &&
      (error.details as { submission_state?: unknown; request_id?: unknown }).request_id ===
        "msg_missing_model_selector",
  );
  assert.deepEqual(fixture.composer.fills, []);
});

test("refuses to send when selecting Pro does not change the composer model", async () => {
  const fixture = fakeBrowser({
    initialModel: "Instant",
    proSelectionSucceeds: false,
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_pro_selection_failed",
      round: 1,
      requestId: "msg_pro_selection_failed",
      prompt: "Require Pro",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "PRO_MODEL_SELECTION_FAILED",
  );
  assert.equal(fixture.proOption.clicks, 1);
  assert.deepEqual(fixture.composer.fills, []);
});

test("rejects a response whose actual model slug is not Pro", async () => {
  const fixture = fakeBrowser({
    initialModel: "Pro",
    responseModelSlug: "not-pro-model",
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_fallback",
      round: 1,
      requestId: "msg_fallback",
      prompt: "Require actual Pro",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "PRO_MODEL_MISMATCH",
  );
});

test("waits for the Pro composer label to hydrate before sending", async () => {
  const fixture = fakeBrowser({
    initialModel: "Pro",
    modelReadSequence: [null, "Pro"],
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_hydrating_pro_before_send",
    round: 1,
    requestId: "msg_hydrating_pro_before_send",
    prompt: "Wait for the actual Pro composer before sending",
  });

  assert.equal(turn.text, "complete");
  assert.equal(fixture.sendSubmissions(), 1);
  assert.deepEqual(fixture.composer.fills, ["Wait for the actual Pro composer before sending"]);
});

test("tab discovery refuses multiple matching session tabs instead of choosing the first", async () => {
  const fixture = fakeBrowser({
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  let getCalls = 0;
  let newCalls = 0;
  const browser: IabBrowser = {
    tabs: {
      async selected() {
        return undefined;
      },
      async list() {
        return [
          { id: "chat-one", url: "https://chatgpt.com/c/chat-one" },
          { id: "chat-two", url: "https://chatgpt.com/c/chat-two" },
        ];
      },
      async get() {
        getCalls += 1;
        return fixture.tab;
      },
      async new() {
        newCalls += 1;
        return fixture.tab;
      },
    },
  };

  await assert.rejects(
    acquireChatGptTab(browser),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "IAB_CHATGPT_TAB_AMBIGUOUS",
  );
  assert.equal(getCalls, 0);
  assert.equal(newCalls, 0);
});

test("tab discovery refuses multiple claimable copies of one exact conversation", async () => {
  const conversationUrl = "https://chatgpt.com/c/exact-duplicate";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  let claimCalls = 0;
  let newCalls = 0;
  const browser: IabBrowser = {
    tabs: {
      async selected() {
        return undefined;
      },
      async list() {
        return [];
      },
      async new() {
        newCalls += 1;
        return fixture.tab;
      },
    },
    user: {
      async openTabs() {
        return [
          { id: "copy-one", url: conversationUrl },
          { id: "copy-two", url: conversationUrl },
        ];
      },
      async claimTab() {
        claimCalls += 1;
        return fixture.tab;
      },
    },
  };

  await assert.rejects(
    acquireChatGptTab(browser, conversationUrl),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "IAB_CHATGPT_TAB_AMBIGUOUS",
  );
  assert.equal(claimCalls, 0);
  assert.equal(newCalls, 0);
});

test("tab discovery deduplicates repeated listings of one physical tab", async () => {
  const conversationUrl = "https://chatgpt.com/c/repeated-listing";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  let getCalls = 0;
  const browser: IabBrowser = {
    tabs: {
      async selected() {
        return undefined;
      },
      async list() {
        return [
          { id: "same-tab", url: conversationUrl },
          { id: "same-tab", url: conversationUrl },
        ];
      },
      async get() {
        getCalls += 1;
        return fixture.tab;
      },
      async new() {
        throw new Error("UNEXPECTED_NEW_TAB");
      },
    },
  };

  const tab = await acquireChatGptTab(browser, conversationUrl);
  assert.equal(tab, fixture.tab);
  assert.equal(getCalls, 1);
});

test("tab discovery reopens the exact conversation when the controlled tab list is empty", async () => {
  const conversationUrl = "https://chatgpt.com/c/reopen-exact-conversation";
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/",
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  let newCalls = 0;
  const browser: IabBrowser = {
    tabs: {
      async selected() {
        return undefined;
      },
      async list() {
        return [];
      },
      async new() {
        newCalls += 1;
        return fixture.tab;
      },
    },
  };

  const tab = await acquireChatGptTab(browser, conversationUrl);

  assert.equal(newCalls, 1);
  assert.equal(await tab.url(), conversationUrl);
});

test("tab discovery filters the exact target before deduplicating stale tab listings", async () => {
  const conversationUrl = "https://chatgpt.com/c/current-target";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  let getCalls = 0;
  const browser: IabBrowser = {
    tabs: {
      async selected() {
        return undefined;
      },
      async list() {
        return [
          { id: "reused-tab", url: "https://chatgpt.com/c/stale-target" },
          { id: "reused-tab", url: conversationUrl },
        ];
      },
      async get() {
        getCalls += 1;
        return fixture.tab;
      },
      async new() {
        throw new Error("UNEXPECTED_NEW_TAB");
      },
    },
  };

  const tab = await acquireChatGptTab(browser, conversationUrl);
  assert.equal(tab, fixture.tab);
  assert.equal(getCalls, 1);
});

test("tab discovery reports ambiguity even when selected-tab attachment is unavailable", async () => {
  const fixture = fakeBrowser({
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  let selectedCalls = 0;
  let newCalls = 0;
  const browser: IabBrowser = {
    tabs: {
      async selected() {
        selectedCalls += 1;
        throw new Error("Browser webview attach timeout");
      },
      async list() {
        return [
          { id: "chat-one", url: "https://chatgpt.com/c/chat-one" },
          { id: "chat-two", url: "https://chatgpt.com/c/chat-two" },
        ];
      },
      async get() {
        return fixture.tab;
      },
      async new() {
        newCalls += 1;
        return fixture.tab;
      },
    },
  };

  await assert.rejects(
    acquireChatGptTab(browser),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "IAB_CHATGPT_TAB_AMBIGUOUS",
  );
  assert.equal(selectedCalls, 2);
  assert.equal(newCalls, 0);
});

test("reacquires the exact conversation once when the cached tab is gone", async () => {
  const conversationUrl = "https://chatgpt.com/c/controller-recovery";
  const healthy = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      { isAnswering: false, assistantText: "previous", assistantMessageCount: 1, userMessageCount: 1 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 1, userMessageCount: 2 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 2, userMessageCount: 2 },
    ],
  });
  const staleTab: IabTab = {
    async goto() {},
    async url() {
      return conversationUrl;
    },
    playwright: {
      getByRole() {
        return new FakeLocator();
      },
      async evaluate() {
        throw new Error("Tab not found: 1. Existing tabs: none");
      },
      async domSnapshot() {
        throw new Error("Tab not found: 1. Existing tabs: none");
      },
      async waitForTimeout() {},
    },
  };
  let selectedCalls = 0;
  let getCalls = 0;
  const browser: IabBrowser = {
    async documentation() {},
    tabs: {
      async new() {
        return healthy.tab;
      },
      async selected() {
        selectedCalls += 1;
        return selectedCalls === 1 ? staleTab : undefined;
      },
      async list() {
        return [{ id: "healthy", url: conversationUrl }];
      },
      async get() {
        getCalls += 1;
        return healthy.tab;
      },
    },
  };
  const adapter = createCodexIabAdapter({
    browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_recover",
    round: 2,
    requestId: "msg_recover",
    prompt: "Continue the same run",
  });

  assert.equal(getCalls, 1);
  assert.equal(turn.conversationUrl, conversationUrl);
  assert.equal(turn.text, "complete");
});

test("reattaches and waits without resending when the tab disappears during submission", async () => {
  const conversationUrl = "https://chatgpt.com/c/controller-submission-recovery";
  const submitting = fakeBrowser({
    initialUrl: conversationUrl,
    failFirstClick: true,
    firstClickError: "Tab not found: 1. Existing tabs: none",
    failStateReadAt: 1,
    states: [{ isAnswering: false, assistantText: "previous", assistantMessageCount: 1, userMessageCount: 1 }],
  });
  const recovered = fakeBrowser({
    initialUrl: conversationUrl,
    states: [
      { isAnswering: true, assistantText: "working", assistantMessageCount: 1, userMessageCount: 2 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 2, userMessageCount: 2 },
    ],
  });
  let selectedCalls = 0;
  let getCalls = 0;
  const browser: IabBrowser = {
    async documentation() {},
    tabs: {
      async new() {
        return recovered.tab;
      },
      async selected() {
        selectedCalls += 1;
        return selectedCalls === 1 ? submitting.tab : undefined;
      },
      async list() {
        return [{ id: "recovered", url: conversationUrl }];
      },
      async get() {
        getCalls += 1;
        return recovered.tab;
      },
    },
  };
  const adapter = createCodexIabAdapter({
    browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_submission_recover",
    round: 2,
    requestId: "msg_submission_recover",
    prompt: "Do not send twice",
  });

  assert.equal(getCalls, 1);
  assert.deepEqual(submitting.composer.fills, ["Do not send twice"]);
  assert.deepEqual(recovered.composer.fills, []);
  assert.equal(turn.text, "complete");
});

test("refuses recovery when the tab disappears before an exact conversation URL is known", async () => {
  const fixture = fakeBrowser({
    failFirstClick: true,
    firstClickError: "Tab not found: 1. Existing tabs: none",
    failStateReadAt: 1,
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_unknown_conversation_recovery",
      round: 1,
      requestId: "msg_unknown_conversation_recovery",
      prompt: "Never duplicate this prompt",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "TAB_RECOVERY_UNSAFE",
  );
  assert.deepEqual(fixture.composer.fills, ["Never duplicate this prompt"]);
  assert.equal(fixture.sendButtons[0]!.clicks, 1);
  assert.equal(fixture.sendButtons[1]!.clicks, 0);
});

test("refuses recovery when submission cannot be proven after reattaching", async () => {
  const conversationUrl = "https://chatgpt.com/c/controller-unsafe-recovery";
  const submitting = fakeBrowser({
    initialUrl: conversationUrl,
    failFirstClick: true,
    firstClickError: "Tab not found: 1. Existing tabs: none",
    failStateReadAt: 1,
    states: [{ isAnswering: false, assistantText: "previous", assistantMessageCount: 1, userMessageCount: 1 }],
  });
  const recovered = fakeBrowser({
    initialUrl: conversationUrl,
    states: [{ isAnswering: false, assistantText: "previous", assistantMessageCount: 1, userMessageCount: 1 }],
  });
  let selectedCalls = 0;
  let getCalls = 0;
  const browser: IabBrowser = {
    async documentation() {},
    tabs: {
      async new() {
        return recovered.tab;
      },
      async selected() {
        selectedCalls += 1;
        return selectedCalls === 1 ? submitting.tab : undefined;
      },
      async list() {
        return [{ id: "recovered", url: conversationUrl }];
      },
      async get() {
        getCalls += 1;
        return recovered.tab;
      },
    },
  };
  const adapter = createCodexIabAdapter({
    browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_unproven_submission",
      round: 2,
      requestId: "msg_unproven_submission",
      prompt: "Never resend after an ambiguous click",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "TAB_RECOVERY_UNSAFE",
  );
  assert.equal(getCalls, 1);
  assert.deepEqual(submitting.composer.fills, ["Never resend after an ambiguous click"]);
  assert.deepEqual(recovered.composer.fills, []);
});

test("retries a transient selected-tab attach failure before creating a tab", async () => {
  const fixture = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  let selectedCalls = 0;
  let newCalls = 0;
  const browser: IabBrowser = {
    async documentation() {},
    tabs: {
      async selected() {
        selectedCalls += 1;
        if (selectedCalls === 1) throw new Error("Browser webview attach timeout");
        return fixture.tab;
      },
      async new() {
        newCalls += 1;
        throw new Error("UNEXPECTED_NEW_TAB");
      },
    },
  };
  const adapter = createCodexIabAdapter({
    browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_attach_retry",
    round: 1,
    requestId: "msg_attach_retry",
    prompt: "Retry discovery only",
  });

  assert.equal(turn.text, "complete");
  assert.equal(selectedCalls, 2);
  assert.equal(newCalls, 0);
});

test("does not reinterpret a persistent tab-list attach failure as an empty list", async () => {
  let listCalls = 0;
  let newCalls = 0;
  const browser: IabBrowser = {
    async documentation() {},
    tabs: {
      async selected() {
        return undefined;
      },
      async list() {
        listCalls += 1;
        throw new Error("Browser webview attach timeout");
      },
      async new() {
        newCalls += 1;
        throw new Error("UNEXPECTED_NEW_TAB");
      },
    },
  };
  const adapter = createCodexIabAdapter({ browser, timeoutMs: 1_000 });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_attach_failure",
      round: 1,
      requestId: "msg_attach_failure",
      prompt: "Do not create from an unknown discovery failure",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "IAB_ATTACH_FAILED",
  );
  assert.equal(listCalls, 2);
  assert.equal(newCalls, 0);
});

test("retries a new tab that disappears before load and caches only the healthy tab", async () => {
  const healthy = fakeBrowser({
    states: [
      { isAnswering: false, assistantText: "", assistantMessageCount: 0 },
      { isAnswering: true, assistantText: "working", assistantMessageCount: 0 },
      { isAnswering: false, assistantText: "complete", assistantMessageCount: 1 },
    ],
  });
  const vanished: IabTab = {
    async goto() {},
    async url() {
      return "https://chatgpt.com/";
    },
    playwright: {
      getByRole() {
        return new FakeLocator();
      },
      async evaluate<Result>() {
        return null as Result;
      },
      async domSnapshot() {
        return {};
      },
      async waitForTimeout() {},
      async waitForLoadState() {
        throw new Error("Target closed while attaching webview");
      },
    },
  };
  let newCalls = 0;
  const browser: IabBrowser = {
    async documentation() {},
    tabs: {
      async new() {
        newCalls += 1;
        return newCalls === 1 ? vanished : healthy.tab;
      },
    },
  };
  const adapter = createCodexIabAdapter({
    browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.sendTurn({
    runId: "run_new_tab_retry",
    round: 1,
    requestId: "msg_new_tab_retry",
    prompt: "Retry before submit",
  });

  assert.equal(turn.text, "complete");
  assert.equal(newCalls, 2);
  assert.deepEqual(healthy.composer.fills, ["Retry before submit"]);
});

test("recovers an existing completed response from the exact conversation without sending", async () => {
  const conversationUrl = "https://chatgpt.com/c/existing-response";
  const prompt = "Existing controller prompt";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "existing complete response",
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_existing_response",
    round: 1,
    requestId: "msg_existing_response",
    prompt,
  });

  assert.equal(turn?.text, "existing complete response");
  assert.equal(turn?.conversationUrl, conversationUrl);
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

for (const scenario of [
  { name: "stale", lastUserText: "older virtualized user message" },
  { name: "null", lastUserText: null },
] as const) {
  test(`recovery accepts an exact accessibility envelope when lastUserText is ${scenario.name}`, async () => {
    const conversationUrl = `https://chatgpt.com/c/exact-envelope-${scenario.name}-user`;
    const runId = `run_exact_envelope_${scenario.name}_user`;
    const requestId = `msg_exact_envelope_${scenario.name}_user`;
    const response = `<CueLineControl>${JSON.stringify({
      protocol: "cueline/0.1",
      run_id: runId,
      round: 94,
      request_id: requestId,
      action: "wait",
    })}</CueLineControl>`;
    const fixture = fakeBrowser({
      initialUrl: conversationUrl,
      initialModel: "Pro",
      states: [
        {
          isAnswering: false,
          assistantText: "",
          userMessageCount: 0,
          assistantMessageCount: 0,
          assistantModelSlug: "gpt-5-6-pro",
          lastUserText: scenario.lastUserText,
          lastMessageRole: null,
        },
      ],
      accessibilitySnapshots: [
        `- main:\n  - article:\n    - heading "ChatGPT said:"\n    - paragraph: ${JSON.stringify(response)}`,
      ],
    });
    const adapter = createCodexIabAdapter({
      browser: fixture.browser,
      conversationUrl,
      pollIntervalMs: 1,
      stableMs: 0,
      timeoutMs: 20,
    });

    const turn = await adapter.recoverTurn!({
      runId,
      round: 94,
      requestId,
      prompt: "current round 94 prompt hidden by virtualization",
    });

    assert.equal(turn.text, response);
    assert.equal(turn.conversationUrl, conversationUrl);
    assert.equal(
      (turn as ControllerTurn & {
        responseSource?: "count_degraded_accessibility_exact_envelope";
      }).responseSource,
      "count_degraded_accessibility_exact_envelope",
    );
    assert.equal(fixture.accessibilitySnapshotReads(), 1);
    assert.equal(fixture.sendSubmissions(), 0);
    assert.deepEqual(fixture.composer.fills, []);
  });
}

test("recovery treats contenteditable block newlines as the same user prompt", async () => {
  const conversationUrl = "https://chatgpt.com/c/recovery-block-newlines";
  const prompt = "First instruction\nSecond instruction\nThird instruction";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "completed multiline response",
        assistantMessageCount: 1,
        lastUserText: "First instruction\n\nSecond instruction\r\n \nThird instruction",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_recovery_block_newlines",
    round: 1,
    requestId: "msg_recovery_block_newlines",
    prompt,
  });

  assert.equal(turn.text, "completed multiline response");
  assert.equal(turn.conversationUrl, conversationUrl);
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("recovery newline normalization preserves meaningful indentation", async () => {
  const conversationUrl = "https://chatgpt.com/c/recovery-indentation";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "reply to a differently indented prompt",
        assistantMessageCount: 1,
        lastUserText: "Run exactly:\nnpm test",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.recoverTurn!({
      runId: "run_recovery_indentation",
      round: 1,
      requestId: "msg_recovery_indentation",
      prompt: "Run exactly:\n  npm test",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_RECONCILIATION_MISMATCH",
  );
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("recovery ignores a stale selected webview and claims the exact user conversation", async () => {
  const conversationUrl = "https://chatgpt.com/c/claimed-existing-response";
  const prompt = "Claim the exact completed controller conversation";
  const healthy = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "claimed complete response",
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
    ],
  });
  const staleSelected: IabTab = {
    async goto() {},
    async url() {
      throw new Error("Timed out waiting for the Browser webview to attach");
    },
    playwright: healthy.tab.playwright,
  };
  let claimCalls = 0;
  let newCalls = 0;
  const browser: IabBrowser = {
    async documentation() {},
    tabs: {
      async selected() {
        return staleSelected;
      },
      async list() {
        return [];
      },
      async new() {
        newCalls += 1;
        throw new Error("UNEXPECTED_NEW_TAB");
      },
    },
    user: {
      async openTabs() {
        return [{ id: "user-conversation", url: conversationUrl }];
      },
      async claimTab() {
        claimCalls += 1;
        return healthy.tab;
      },
    },
  };
  const adapter = createCodexIabAdapter({
    browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_claimed_existing_response",
    round: 1,
    requestId: "msg_claimed_existing_response",
    prompt,
  });

  assert.equal(turn.text, "claimed complete response");
  assert.equal(turn.conversationUrl, conversationUrl);
  assert.equal(claimCalls, 1);
  assert.equal(newCalls, 0);
  assert.deepEqual(healthy.composer.fills, []);
});

test("refuses recovery when response evidence and URL come from different DOM snapshots", async () => {
  const conversationUrl = "https://chatgpt.com/c/exact-conversation";
  const prompt = "Existing controller prompt";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        pageUrl: "https://chatgpt.com/c/different-conversation",
        isAnswering: false,
        assistantText: "must not import",
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.recoverTurn!({
      runId: "run_cross_dom_response",
      round: 1,
      requestId: "msg_cross_dom_response",
      prompt,
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
  );
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("waits for the Pro model button to hydrate before reconciling", async () => {
  const conversationUrl = "https://chatgpt.com/c/hydrating-pro-button";
  const prompt = "Existing controller prompt";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    modelReadSequence: [null, "Pro"],
    states: [
      {
        isAnswering: false,
        assistantText: "existing complete response",
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_hydrating_pro_button",
    round: 1,
    requestId: "msg_hydrating_pro_button",
    prompt,
  });

  assert.equal(turn.text, "existing complete response");
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("waits for the existing user prompt to hydrate before reconciling", async () => {
  const conversationUrl = "https://chatgpt.com/c/hydrating-user-prompt";
  const prompt = "Existing controller prompt";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "",
        assistantMessageCount: 0,
        lastUserText: null,
        lastMessageRole: null,
      },
      {
        isAnswering: false,
        assistantText: "existing complete response",
        assistantMessageCount: 1,
        lastUserText: prompt,
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  const turn = await adapter.recoverTurn!({
    runId: "run_hydrating_user_prompt",
    round: 1,
    requestId: "msg_hydrating_user_prompt",
    prompt,
  });

  assert.equal(turn.text, "existing complete response");
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("still refuses recovery when neither model picker nor Pro button is visible", async () => {
  const conversationUrl = "https://chatgpt.com/c/unverified-model";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    legacyModelPickerPresent: false,
    states: [
      {
        isAnswering: false,
        assistantText: "must not import",
        assistantMessageCount: 1,
        lastUserText: "Expected prompt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.recoverTurn!({
      runId: "run_unverified_model",
      round: 1,
      requestId: "msg_unverified_model",
      prompt: "Expected prompt",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_RECONCILIATION_MODEL_UNVERIFIED",
  );
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("refuses to reconcile a response when the last user prompt does not match", async () => {
  const conversationUrl = "https://chatgpt.com/c/wrong-response";
  const fixture = fakeBrowser({
    initialUrl: conversationUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "reply to another prompt",
        assistantMessageCount: 1,
        lastUserText: "Different prompt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.recoverTurn!({
      runId: "run_wrong_response",
      round: 1,
      requestId: "msg_wrong_response",
      prompt: "Expected prompt",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "CONTROLLER_RECONCILIATION_MISMATCH",
  );
  assert.deepEqual(fixture.composer.fills, []);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("classifies an unexpected browser read failure after submission", async () => {
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/c/read-failure",
    initialModel: "Pro",
    failStateReadAt: 1,
    stateReadError: "Unexpected IAB bridge failure",
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: "https://chatgpt.com/c/read-failure",
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_read_failure",
      round: 1,
      requestId: "msg_read_failure",
      prompt: "Classify the browser failure",
    }),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "IAB_READ_FAILED_AFTER_SUBMIT" &&
      "details" in error &&
      (error.details as { submission_state?: unknown }).submission_state ===
        "possibly_sent",
  );
});

test("classifies a failed write-ahead checkpoint as definitely not sent", async () => {
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/c/checkpoint-failure",
    initialModel: "Pro",
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: "https://chatgpt.com/c/checkpoint-failure",
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn(
      {
        runId: "run_checkpoint_failure",
        round: 1,
        requestId: "msg_checkpoint_failure",
        prompt: "Do not click without a durable checkpoint",
      },
      {
        async onCheckpoint() {
          throw new Error("event log fsync failed");
        },
      },
    ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "IAB_ATTACH_FAILED" &&
      "details" in error &&
      (error.details as { submission_state?: unknown }).submission_state ===
        "definitely_not_sent",
  );
  assert.deepEqual(fixture.composer.fills, ["Do not click without a durable checkpoint"]);
  assert.equal(fixture.sendButtons[0]!.clicks, 0);
});

test("refuses pre-click submission when expected conversation differs from selected tab", async () => {
  const fixture = fakeBrowser({
    initialUrl: "https://chatgpt.com/c/wrong-target",
    initialModel: "Pro",
    states: [{ isAnswering: false, assistantText: "", assistantMessageCount: 0 }],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    pollIntervalMs: 1,
    stableMs: 0,
    timeoutMs: 1_000,
  });

  await assert.rejects(
    adapter.sendTurn({
      runId: "run_preclick_wrong_target",
      round: 1,
      requestId: "msg_preclick_wrong_target",
      prompt: "Controller prompt",
      expectedConversationUrl: "https://chatgpt.com/c/bound-target",
    }),
    (error: unknown) =>
      error instanceof CueLineError &&
      error.code === "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH" &&
      (error.details as Record<string, unknown>).stage === "pre_submit",
  );
  assert.equal(fixture.sendSubmissions(), 0);
  assert.deepEqual(fixture.composer.fills, []);
});

function controllerEnvelope(
  runId: string,
  round: number,
  requestId: string,
): string {
  return `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round,
    request_id: requestId,
    action: "complete",
    final_delivery_text: "ok",
  })}</CueLineControl>`;
}

test("misdirected observation confirms after zero-count hydration becomes stable", async () => {
  const runId = "run_misdirected_hydration_race";
  const requestId = "msg_misdirected_hydration_race";
  const boundUrl = "https://chatgpt.com/c/bound-hydration-race";
  const orphanUrl = "https://chatgpt.com/c/orphan-hydration-race";
  const currentEnvelope = controllerEnvelope(runId, 95, requestId);
  const priorEnvelope = controllerEnvelope(runId, 94, "msg_prior_hydration_race");
  const fixture = fakeBrowser({
    initialUrl: orphanUrl,
    initialModel: "Pro",
    states: [
      {
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
      },
      {
        isAnswering: false,
        assistantText: currentEnvelope,
        userMessageCount: 1,
        assistantMessageCount: 1,
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: priorEnvelope,
        userMessageCount: 94,
        assistantMessageCount: 94,
        lastUserText: "round 94 prompt",
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: currentEnvelope,
        userMessageCount: 1,
        assistantMessageCount: 1,
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: currentEnvelope,
        userMessageCount: 1,
        assistantMessageCount: 1,
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: priorEnvelope,
        userMessageCount: 94,
        assistantMessageCount: 94,
        lastUserText: "round 94 prompt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: boundUrl,
    pollIntervalMs: 1,
    // This case needs six sequential polls plus a stability window to reach
    // `confirmed`, so a tight wall-clock ceiling makes it report the timeout
    // `pending` under a loaded full-suite run. The ceiling is deliberately
    // generous; confirmation still returns as soon as stability is proven.
    stableMs: 0,
    timeoutMs: 20_000,
  });

  const observation = await adapter.observeMisdirectedTurn!({
    runId,
    round: 95,
    requestId,
    prompt: "round 95 prompt",
    expectedConversationUrl: boundUrl,
    misdirectedConversationUrl: orphanUrl,
    expectedPriorRound: 94,
    expectedPriorRequestId: "msg_prior_hydration_race",
  });

  assert.equal(observation.status, "confirmed");
  assert.equal(observation.evidence.misdirected.assistantMessageCount, 1);
  assert.equal(observation.evidence.misdirected.exactEnvelopeFound, true);
});

test("misdirected observation stays pending when orphan page never hydrates", async () => {
  const runId = "run_misdirected_never_hydrates";
  const requestId = "msg_misdirected_never_hydrates";
  const boundUrl = "https://chatgpt.com/c/bound-never-hydrates";
  const orphanUrl = "https://chatgpt.com/c/orphan-never-hydrates";
  const priorEnvelope = controllerEnvelope(runId, 94, "msg_prior_never_hydrates");
  const fixture = fakeBrowser({
    initialUrl: orphanUrl,
    initialModel: "Pro",
    states: [
      ...Array.from({ length: 50 }, () => ({
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
      })),
      {
        isAnswering: false,
        assistantText: priorEnvelope,
        userMessageCount: 94,
        assistantMessageCount: 94,
        lastUserText: "round 94 prompt",
        lastMessageRole: "assistant",
      },
      {
        isAnswering: false,
        assistantText: priorEnvelope,
        userMessageCount: 94,
        assistantMessageCount: 94,
        lastUserText: "round 94 prompt",
        lastMessageRole: "assistant",
      },
    ],
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl: boundUrl,
    pollIntervalMs: 1,
    stableMs: 1,
    timeoutMs: 5,
  });

  const observation = await adapter.observeMisdirectedTurn!({
    runId,
    round: 95,
    requestId,
    prompt: "round 95 prompt",
    expectedConversationUrl: boundUrl,
    misdirectedConversationUrl: orphanUrl,
    expectedPriorRound: 94,
    expectedPriorRequestId: "msg_prior_never_hydrates",
  });

  assert.equal(observation.status, "pending");
  assert.equal(observation.evidence.misdirected.assistantMessageCount, 0);
  assert.equal(observation.evidence.misdirected.exactEnvelopeFound, false);
});

test("misdirected observation confirmed requires every identity and idle gate", async () => {
  const cases = [
    { name: "missing orphan envelope", exactEnvelope: false },
    { name: "orphan still answering", orphanAnswering: true },
    { name: "bound request found", boundRequestFound: true },
    { name: "missing prior envelope", priorEnvelope: false },
    { name: "bound still answering", boundAnswering: true },
  ];
  for (const scenario of cases) {
    const runId = `run_misdirected_gate_${scenario.name.replaceAll(" ", "_")}`;
    const requestId = `msg_misdirected_gate_${scenario.name.replaceAll(" ", "_")}`;
    const boundUrl = `https://chatgpt.com/c/bound-${scenario.name.replaceAll(" ", "-")}`;
    const orphanUrl = `https://chatgpt.com/c/orphan-${scenario.name.replaceAll(" ", "-")}`;
    const currentEnvelope = controllerEnvelope(runId, 95, requestId);
    const priorRequestId = `msg_prior_${scenario.name.replaceAll(" ", "_")}`;
    const priorEnvelope = controllerEnvelope(runId, 94, priorRequestId);
    const fixture = fakeBrowser({
      initialUrl: orphanUrl,
      initialModel: "Pro",
      states: [
        {
          isAnswering: scenario.orphanAnswering === true,
          assistantText:
            scenario.exactEnvelope === false ? "unrelated response" : currentEnvelope,
          userMessageCount: 1,
          assistantMessageCount: 1,
          lastMessageRole: "assistant",
        },
        {
          isAnswering: scenario.orphanAnswering === true,
          assistantText:
            scenario.exactEnvelope === false ? "unrelated response" : currentEnvelope,
          userMessageCount: 1,
          assistantMessageCount: 1,
          lastMessageRole: "assistant",
        },
        {
          isAnswering: scenario.boundAnswering === true,
          assistantText:
            scenario.priorEnvelope === false ? "previous response" : priorEnvelope,
          userMessageCount: 94,
          assistantMessageCount: 94,
          lastUserText:
            scenario.boundRequestFound === true
              ? `round 95 prompt ${requestId}`
              : "round 94 prompt",
          lastMessageRole: "assistant",
        },
      ],
    });
    const adapter = createCodexIabAdapter({
      browser: fixture.browser,
      conversationUrl: boundUrl,
      pollIntervalMs: 1,
      stableMs: 1,
      timeoutMs: 20,
    });

    const observation = await adapter.observeMisdirectedTurn!({
      runId,
      round: 95,
      requestId,
      prompt: "round 95 prompt",
      expectedConversationUrl: boundUrl,
      misdirectedConversationUrl: orphanUrl,
      expectedPriorRound: 94,
      expectedPriorRequestId: priorRequestId,
    });

    assert.equal(observation.status, "pending", scenario.name);
  }
});

async function withBrowserRuntimeGlobals<T>(
  setup: (globals: BrowserGlobals) => void,
  run: () => Promise<T>,
): Promise<T> {
  const globals = globalThis as BrowserGlobals;
  const descriptors = new Map(
    ["browser", "iab", "agent", "nodeRepl"].map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  );
  delete globals.browser;
  delete globals.iab;
  delete globals.agent;
  delete globals.nodeRepl;
  setup(globals);

  try {
    return await run();
  } finally {
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globals as Record<string, unknown>)[name];
    }
  }
}

test("reports missing session metadata when agent iab backend is unavailable", async () => {
  await withBrowserRuntimeGlobals(
    (globals) => {
      globals.agent = {
        browsers: {
          async get() {
            throw new Error("No browser is available");
          },
        },
      };
      globals.nodeRepl = { requestMeta: {} };
    },
    async () => {
      await assert.rejects(
        resolveIabBrowser(),
        (error: unknown) =>
          error instanceof CueLineError &&
          error.code === "IAB_BACKEND_NOT_REGISTERED" &&
          (error.details as Record<string, unknown>).turn_metadata_present ===
            false &&
          (error.details as Record<string, unknown>).probable_reason ===
            "missing-session-metadata" &&
          (error.details as Record<string, unknown>).recovery ===
            "從目前 Codex session 重開 IAB 面板後重試 continue;不得重送 prompt、不得開新對話",
      );
    },
  );
});

test("reports session mismatch when agent iab backend is unavailable with turn metadata", async () => {
  await withBrowserRuntimeGlobals(
    (globals) => {
      globals.agent = {
        browsers: {
          async get() {
            throw new Error("No browser is available");
          },
        },
      };
      globals.nodeRepl = {
        requestMeta: {
          "x-codex-turn-metadata": {
            session_id: "codex-session-123",
          },
        },
      };
    },
    async () => {
      await assert.rejects(
        resolveIabBrowser(),
        (error: unknown) =>
          error instanceof CueLineError &&
          error.code === "IAB_BACKEND_NOT_REGISTERED" &&
          (error.details as Record<string, unknown>).turn_metadata_present ===
            true &&
          (error.details as Record<string, unknown>).probable_reason ===
            "no-session-match",
      );
    },
  );
});

function branchLeafMismatchFixture(options: {
  runId: string;
  conversationUrl: string;
  staleEnvelope: string;
  accessibilitySnapshot: string;
  userMessageCount?: number;
  assistantMessageCount?: number;
  lastMessageRole?: "assistant" | "user";
}) {
  return fakeBrowser({
    initialUrl: options.conversationUrl,
    initialModel: "Pro",
    hydratedComposer: true,
    states: [
      {
        isAnswering: false,
        assistantText: options.staleEnvelope,
        assistantTextSource: "message_dom",
        assistantTextFoundBy: "last_message",
        userMessageCount: options.userMessageCount ?? 449,
        assistantMessageCount: options.assistantMessageCount ?? 449,
        assistantModelSlug: "gpt-5-6-pro",
        lastMessageRole: options.lastMessageRole ?? "assistant",
        requestMessageFound: false,
        requestMessageFoundBy: null,
        requestMessageScanComplete: true,
      },
    ],
    composerStates: [
      {
        state: "empty",
        inlineTextLength: 0,
        attachmentCount: 0,
        sendButtonEnabled: false,
      },
    ],
    accessibilitySnapshots: [options.accessibilitySnapshot],
  });
}

function staleRoundTwoEnvelope(runId: string): string {
  return `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 2,
    request_id: "msg_6dc195a75a31b938436cfa1b58317531",
    action: "wait",
  })}</CueLineControl>`;
}

function assistantArticleSnapshot(envelope: string): string {
  return `- main:\n  - article:\n    - heading "ChatGPT said:"\n    - paragraph: ${JSON.stringify(envelope)}`;
}

test("submitted-turn observation names branch_leaf_mismatch when baseline+1 correlates but the leaf holds an older round", async () => {
  const conversationUrl = "https://chatgpt.com/c/branch-leaf-mismatch-frozen";
  const runId = "run_branch_leaf_mismatch_frozen";
  const staleEnvelope = staleRoundTwoEnvelope(runId);
  const fixture = branchLeafMismatchFixture({
    runId,
    conversationUrl,
    staleEnvelope,
    accessibilitySnapshot: assistantArticleSnapshot(staleEnvelope),
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
    pendingDiagnosticMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 5,
    requestId: "msg_fc053647e94f54b2a5de96a3a00b11fd",
    prompt: "round five prompt",
    baselineUserMessageCount: 448,
    baselineAssistantMessageCount: 448,
  });

  assert.equal(observation.status, "pending");
  const mismatch =
    observation.status === "pending"
      ? observation.evidence?.branchLeafMismatch
      : undefined;
  assert.equal(mismatch?.code, "CONTROLLER_OBSERVATION_BRANCH_LEAF_MISMATCH");
  assert.equal(mismatch?.expectedRound, 5);
  assert.equal(
    mismatch?.expectedRequestId,
    "msg_fc053647e94f54b2a5de96a3a00b11fd",
  );
  assert.equal(mismatch?.observedRunId, runId);
  assert.equal(mismatch?.observedRound, 2);
  assert.equal(
    mismatch?.observedRequestId,
    "msg_6dc195a75a31b938436cfa1b58317531",
  );
  assert.equal(mismatch?.branchSearchPerformed, true);
  assert.equal(mismatch?.branchSearchSource, "accessibility_snapshot");
  assert.equal(mismatch?.branchSearchFoundExactEnvelope, false);
  assert.equal(mismatch?.branchLocalUserMessageCount, 448);
  assert.match(
    observation.status === "pending"
      ? observation.evidence?.pendingDiagnostic?.failedCondition ?? ""
      : "",
    /branch_leaf_mismatch/,
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted-turn not-sent recovery uses branch-local count when sibling branches inflate the aggregate", async () => {
  const conversationUrl = "https://chatgpt.com/c/branch-local-not-sent";
  const runId = "run_branch_local_not_sent";
  const fixture = branchLeafMismatchFixture({
    runId,
    conversationUrl,
    staleEnvelope: staleRoundTwoEnvelope(runId),
    accessibilitySnapshot: assistantArticleSnapshot(
      staleRoundTwoEnvelope(runId),
    ),
    userMessageCount: 452,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
    pendingDiagnosticMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 5,
    requestId: "msg_fc053647e94f54b2a5de96a3a00b11fd",
    prompt: "round five prompt",
    baselineUserMessageCount: 448,
    baselineAssistantMessageCount: 448,
    attachmentPromptExpected: true,
    emptyComposerNotSentRecovery: true,
  });

  assert.equal(observation.status, "definitely_not_sent");
  const evidence =
    observation.status === "definitely_not_sent"
      ? observation.evidence
      : undefined;
  assert.equal(evidence?.observedUserMessageCount, 452);
  assert.equal(evidence?.branchLeafMismatch?.branchLocalUserMessageCount, 448);
  assert.equal(
    evidence?.branchLeafMismatch?.branchSearchFoundExactEnvelope,
    false,
  );
  assert.equal(evidence?.requestMessageScanComplete, true);
  assert.equal(evidence?.accessibilityRequestIdFound, false);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted-turn not-sent recovery accepts stable assistant leaf when its envelope is virtualized", async () => {
  const conversationUrl = "https://chatgpt.com/c/virtualized-current-leaf";
  const runId = "run_virtualized_current_leaf";
  const fixture = branchLeafMismatchFixture({
    runId,
    conversationUrl,
    staleEnvelope: "",
    accessibilitySnapshot: "- main:\n  - article:\n    - heading \"ChatGPT said:\"",
    userMessageCount: 450,
    assistantMessageCount: 3,
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
    pendingDiagnosticMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 5,
    requestId: "msg_fc053647e94f54b2a5de96a3a00b11fd",
    prompt: "round five prompt",
    baselineUserMessageCount: 448,
    baselineAssistantMessageCount: 3,
    attachmentPromptExpected: true,
    emptyComposerNotSentRecovery: true,
  });

  assert.equal(observation.status, "definitely_not_sent");
  const mismatch =
    observation.status === "definitely_not_sent"
      ? observation.evidence.branchLeafMismatch
      : undefined;
  assert.equal(mismatch?.observedRunId, null);
  assert.equal(mismatch?.observedRound, null);
  assert.equal(mismatch?.observedRequestId, null);
  assert.equal(mismatch?.branchLocalUserMessageCount, 448);
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted-turn recovery keeps a real current-branch post-baseline user turn pending", async () => {
  const conversationUrl = "https://chatgpt.com/c/current-branch-user-turn";
  const runId = "run_current_branch_user_turn";
  const staleEnvelope = staleRoundTwoEnvelope(runId);
  const fixture = branchLeafMismatchFixture({
    runId,
    conversationUrl,
    staleEnvelope,
    accessibilitySnapshot: assistantArticleSnapshot(staleEnvelope),
    lastMessageRole: "user",
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
    pendingDiagnosticMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 5,
    requestId: "msg_fc053647e94f54b2a5de96a3a00b11fd",
    prompt: "round five prompt",
    baselineUserMessageCount: 448,
    baselineAssistantMessageCount: 448,
    attachmentPromptExpected: true,
    emptyComposerNotSentRecovery: true,
  });

  assert.equal(observation.status, "pending");
  assert.equal(
    observation.status === "pending"
      ? observation.evidence?.branchLeafMismatch
      : undefined,
    undefined,
  );
  assert.equal(fixture.sendSubmissions(), 0);
});

test("submitted-turn observation rejects a round-exact envelope outside the current leaf", async () => {
  const conversationUrl = "https://chatgpt.com/c/branch-leaf-mismatch-adopted";
  const runId = "run_branch_leaf_mismatch_adopted";
  const requestId = "msg_fc053647e94f54b2a5de96a3a00b11fd";
  const currentEnvelope = `<CueLineControl>${JSON.stringify({
    protocol: "cueline/0.1",
    run_id: runId,
    round: 5,
    request_id: requestId,
    action: "wait",
  })}</CueLineControl>`;
  const fixture = branchLeafMismatchFixture({
    runId,
    conversationUrl,
    staleEnvelope: staleRoundTwoEnvelope(runId),
    accessibilitySnapshot: assistantArticleSnapshot(currentEnvelope),
  });
  const adapter = createCodexIabAdapter({
    browser: fixture.browser,
    conversationUrl,
    timeoutMs: 5,
    pollIntervalMs: 1,
    stableMs: 0,
    pendingDiagnosticMs: 0,
  });

  const observation = await adapter.observeSubmittedTurn!({
    runId,
    round: 5,
    requestId,
    prompt: "round five prompt",
    baselineUserMessageCount: 448,
    baselineAssistantMessageCount: 448,
  });

  assert.equal(observation.status, "pending");
  assert.equal(
    observation.status === "pending"
      ? observation.evidence?.branchLeafMismatch?.branchSearchFoundExactEnvelope
      : null,
    true,
  );
  assert.equal(fixture.sendSubmissions(), 0);
});
