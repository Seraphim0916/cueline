import type {
  BrowserAdapter,
  BrowserConversationArchiveEvidence,
  BrowserConversationArchiveHooks,
  BrowserConversationArchiveInput,
  BrowserConversationPinEvidence,
  BrowserConversationPinInput,
  BrowserNewConversationEvidence,
  BrowserNewConversationInput,
  BrowserDeliveryRetryHooks,
  BrowserDeliveryRetryInput,
  BrowserDeliveryRetryResult,
  BrowserMisdirectedTurnObservation,
  BrowserMisdirectedTurnObservationInput,
  BrowserSubmissionComposerEvidence,
  BrowserSubmissionTargetEvidence,
  BrowserSubmittedTurnEvidence,
  BrowserSubmittedTurnObservation,
  BrowserTurnHooks,
  BrowserTurnInput,
  ComposerPromptState,
  ControllerModelEvidence,
  ControllerTurn,
  PendingObservationDiagnostic,
} from "../browser-adapter.js";
import {
  CHATGPT_DELIVERY_TIMEOUT_CODE,
  CHATGPT_DELIVERY_TIMEOUT_MESSAGE,
  deliveryTimeoutEvidenceHash,
} from "../delivery-timeout.js";
import {
  CHATGPT_THINKING_FAILED_CODE,
  CHATGPT_THINKING_FAILED_MESSAGE,
} from "../controller-response-failure.js";
import {
  isExactChatGptConversationUrl as isConversationUrl,
  sameChatGptConversationUrl,
} from "../../core/conversation-url.js";
import { CueLineError } from "../../core/errors.js";
import { commandHash } from "../../core/ids.js";
import {
  readAccessibilityExactEnvelope,
  readAccessibilityRequestIdPresence,
  readPageChatState,
  readPageComposerState,
  resolveIabBrowser,
  type IabBrowser,
  type IabLocator,
  type IabTab,
  type PageChatState,
  type PageComposerState,
} from "./bootstrap.js";
import {
  ARCHIVE_MENUITEM_NAMES,
  CHATGPT_URL,
  COMPOSER_TEXTBOX_NAMES,
  PIN_MENUITEM_NAMES,
  SEND_BUTTON_NAMES,
  UNPIN_MENUITEM_NAMES,
} from "./selectors.js";
import {
  hasExactControllerEnvelopeIdentity,
  isProLabel,
  isProModelSlug,
  latestControllerEnvelopeIdentity,
  normalizedMessageText,
} from "./recovery-evidence.js";
import { captureConversationUrlAfterSubmit } from "./submission-url.js";
import { inspectVisibleSendButton } from "./send-button.js";
import {
  commitDeliveryTimeoutRetry,
  inspectDeliveryTimeoutRetryButton,
} from "./delivery-timeout.js";
import { acquireChatGptTab, isTabUnavailableError } from "./tab-discovery.js";
import { validatedTimingOption } from "./timing-options.js";
import type { ExpectedControllerIdentity } from "../../protocol/types.js";

export interface CodexIabAdapterOptions {
  browser?: IabBrowser;
  conversationUrl?: string;
  /** Positive integer no greater than Node's maximum timer delay. */
  timeoutMs?: number;
  /** Positive composer-ready window; defaults to 30 seconds. */
  composerReadyTimeoutMs?: number;
  /** Positive timeout for one Browser host operation; defaults to 10 seconds. */
  browserOperationTimeoutMs?: number;
  /** Positive integer no greater than Node's maximum timer delay. */
  pollIntervalMs?: number;
  /** Non-negative integer no greater than Node's maximum timer delay. */
  stableMs?: number;
  /** Stable pending duration before structured diagnostics are emitted. */
  pendingDiagnosticMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_STABLE_MS = 1_500;
const DEFAULT_PENDING_DIAGNOSTIC_MS = 10 * 60 * 1_000;
const COMPOSER_HYDRATION_TIMEOUT_MS = 5_000;
const SUBMITTED_RECOVERY_HYDRATION_TIMEOUT_MS = 10_000;
const CONTENTEDITABLE_COMPOSER_SELECTOR = '#prompt-textarea[contenteditable="true"]';
// The legacy pill, or the reasoning-effort button whose accessible name only
// says what it does (zh-TW evidence, 2026-11-12); its visible text carries the value.
export const MODEL_PICKER_SELECTOR =
  'button.__composer-pill, button[aria-haspopup="menu"][aria-label="選取 ChatGPT 模型"]';
const REQUIRED_MODEL_LABEL = "Pro";
const LEGACY_MODEL_LABEL =
  /^(?:Instant(?:\s+\d+(?:\.\d+)*)?|Medium|High|Extra High|Thinking|Auto|Pro(?:\s+(?:Standard|Extended))?)$/i;
const MODEL_LABEL_READ_ATTEMPTS = 50;
const MODEL_LABEL_RETRY_INTERVAL_MS = 100;
const COMPOSER_READY_TIMEOUT_MS = 30_000;
const COMPOSER_READY_STABLE_MS = 250;
const SUBMISSION_ACTION_TIMEOUT_MS = 10_000;
const POST_CLICK_ACKNOWLEDGEMENT_TIMEOUT_MS = 10_000;
const CONVERSATION_OPTIONS_SELECTOR = '[data-testid="conversation-options-button"]';
const ARCHIVE_PROOF_TIMEOUT_MS = 10_000;
const PIN_PROOF_TIMEOUT_MS = 10_000;
type TurnStage = "pre_submit" | "submitting" | "submitted";

interface TurnAttemptContext {
  stage: TurnStage;
  baseline?: PageChatState;
  selectedModelLabel?: string;
  composerPromptState?: ComposerPromptState;
  composerEvidence?: BrowserSubmissionComposerEvidence;
  sendTargetEvidence?: BrowserSubmissionTargetEvidence;
}

type SendTarget =
  | {
      kind: "locator";
      locator: IabLocator;
      evidence: BrowserSubmissionTargetEvidence;
    }
  | {
      kind: "coordinate";
      x: number;
      y: number;
      evidence: BrowserSubmissionTargetEvidence;
    };

type PostClickAcknowledgement =
  | { status: "submitted"; state: PageChatState }
  | { status: "definitely_not_sent"; state: PageChatState }
  | { status: "possibly_sent"; state: PageChatState };

function submissionComposerEvidence(
  state: PageComposerState,
): BrowserSubmissionComposerEvidence {
  return {
    state: state.state,
    inlineTextLength: state.inlineTextLength,
    attachmentCount: state.attachmentCount,
    pastedTextAttachmentPresent: state.pastedTextAttachmentPresent === true,
    sendButtonEnabled: state.sendButtonEnabled,
  };
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  if (signal.reason instanceof CueLineError) throw signal.reason;
  throw new CueLineError("RUN_CANCELLED", "CueLine run cancellation was requested.", {
    cause: signal.reason,
  });
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    throwIfCancelled(signal);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      try {
        throwIfCancelled(signal);
      } catch (error) {
        reject(error);
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function withBrowserOperationTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  timeoutError: () => CueLineError,
): Promise<T> {
  throwIfCancelled(signal);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const settle = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = (): void => {
      settle(() => {
        try {
          throwIfCancelled(signal);
        } catch (error) {
          reject(error);
        }
      });
    };
    const timer = setTimeout(() => {
      settle(() => reject(timeoutError()));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(operation)
      .then(
        (value) => settle(() => resolve(value)),
        (error: unknown) => settle(() => reject(error)),
      );
  });
}

function composerReadyTimeoutError(state?: PageComposerState): CueLineError {
  const message =
    "ChatGPT exposed neither an exact inline prompt nor an attachment with an enabled send button before the composer-ready deadline.";
  return state === undefined
    ? new CueLineError("CONTROLLER_PROMPT_NOT_READY", message)
    : new CueLineError("CONTROLLER_PROMPT_NOT_READY", message, {
        details: {
          composer_state: state.state,
          attachment_count: state.attachmentCount,
        },
      });
}

function composerMutationOutcomeUnknownError(
  timeoutMs: number,
  state?: PageComposerState,
): CueLineError {
  return new CueLineError(
    "CONTROLLER_COMPOSER_MUTATION_OUTCOME_UNKNOWN",
    `ChatGPT composer fill did not finish within ${timeoutMs} ms; the claimed browser action may still complete. Reconcile the composer before retrying.`,
    {
      details: {
        submission_state: "possibly_sent",
        composer_mutation_outcome: "unknown",
        ...(state === undefined
          ? {}
          : {
              composer_state: state.state,
              attachment_count: state.attachmentCount,
            }),
      },
    },
  );
}

function remainingTimeoutMs(
  deadline: number,
  timeoutError: () => CueLineError,
): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw timeoutError();
  return remaining;
}

async function findUniqueLocator(
  tab: IabTab,
  role: string,
  names: readonly string[],
  exact = false,
): Promise<IabLocator | undefined> {
  for (const name of names) {
    const locator = tab.playwright.getByRole(role, exact ? { name, exact } : { name });
    if ((await locator.count()) === 1) {
      return locator;
    }
  }
  return undefined;
}

/**
 * Codex's native getByRole matches names by substring unless `exact` is set,
 * so a short alias such as 傳送 would also hit 已傳送訊息. Send needs whole names.
 */
export async function findSendButtonLocator(tab: IabTab): Promise<IabLocator | undefined> {
  return findUniqueLocator(tab, "button", SEND_BUTTON_NAMES, true);
}

async function isActionableLocator(locator: IabLocator): Promise<boolean> {
  if ((await locator.count()) !== 1) return false;
  if (locator.isVisible && !(await locator.isVisible())) return false;
  if (locator.isEnabled && !(await locator.isEnabled())) return false;
  return true;
}

async function findHydratedComposer(tab: IabTab): Promise<IabLocator | undefined> {
  if (!tab.playwright.locator) return undefined;
  const composer = tab.playwright.locator(CONTENTEDITABLE_COMPOSER_SELECTOR);
  try {
    await composer.waitFor?.({ state: "visible", timeoutMs: COMPOSER_HYDRATION_TIMEOUT_MS });
    return (await composer.count()) === 1 ? composer : undefined;
  } catch {
    return undefined;
  }
}

function ambiguousSubmissionError(error: unknown): CueLineError {
  return new CueLineError(
    "CONTROLLER_SUBMISSION_AMBIGUOUS",
    "The send-button click failed without proving whether ChatGPT accepted the prompt. Refusing a second click; reconcile the exact conversation instead.",
    { cause: error },
  );
}

function submissionStateForStage(
  stage: TurnStage,
): "definitely_not_sent" | "possibly_sent" | "submitted" {
  if (stage === "pre_submit") return "definitely_not_sent";
  return stage === "submitting" ? "possibly_sent" : "submitted";
}

/** Which control a label came from: the effort slider's Pro step must read exactly "Pro". */
export interface ComposerModelReading {
  label: string;
  effort: boolean;
}

/** Self-contained page function: it is shipped as source text to the page. */
export const readComposerModelLabelInPage = ({
  modelPickerSelector,
}: {
  modelPickerSelector: string;
}): ComposerModelReading | null => {
  const knownModel = /^(?:Instant(?:\s+\d+(?:\.\d+)*)?|Medium|High|Extra High|Thinking|Auto|Pro(?:\s+(?:Standard|Extended))?)$/i;
  const effortHeadings = ["推理強度"];
  const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
  const labels = Array.from(document.querySelectorAll(modelPickerSelector))
    .filter((element) => {
      if ((element as HTMLElement).hidden) return false;
      if (element.getAttribute("aria-hidden") === "true") return false;
      const style = window.getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
    })
    .map((element) => {
      const text = String((element as HTMLElement).innerText ?? element.textContent ?? "");
      // Effort button: exactly "<heading>" + one value line. Its value is the
      // label even when it is not a model name, so callers can name it.
      const parts = text.split(/\n|\|/).map(normalize).filter((part) => part !== "");
      if (parts.length === 2 && effortHeadings.includes(parts[0]!)) {
        return { label: parts[1]!, effort: true };
      }
      const label = normalize(String(element.getAttribute("aria-label") ?? text));
      return knownModel.test(label) ? { label, effort: false } : null;
    })
    .filter((reading): reading is ComposerModelReading => reading !== null);
  return labels.length === 1 ? labels[0]! : null;
};

function isConfirmedPro(reading: ComposerModelReading | null): boolean {
  if (reading === null) return false;
  return reading.effort ? reading.label === REQUIRED_MODEL_LABEL : isProLabel(reading.label);
}

/**
 * Text form for evidence and Pro checks that only see a string: an effort value
 * other than exactly "Pro" keeps its heading, so "Pro Standard" cannot pass as Pro.
 */
export function composerModelLabelText(reading: ComposerModelReading | null): string | null {
  if (reading === null) return null;
  if (!reading.effort || reading.label === REQUIRED_MODEL_LABEL) return reading.label;
  return `推理強度 ${reading.label}`;
}

async function readComposerModelReading(tab: IabTab): Promise<ComposerModelReading | null> {
  return tab.playwright.evaluate(readComposerModelLabelInPage, {
    modelPickerSelector: MODEL_PICKER_SELECTOR,
  });
}

async function readComposerModelReadingWhenReady(
  tab: IabTab,
  signal?: AbortSignal,
): Promise<ComposerModelReading | null> {
  for (let attempt = 0; attempt < MODEL_LABEL_READ_ATTEMPTS; attempt += 1) {
    throwIfCancelled(signal);
    const reading = await readComposerModelReading(tab);
    if (reading !== null) return reading;
    if (attempt < MODEL_LABEL_READ_ATTEMPTS - 1) {
      await tab.playwright.waitForTimeout(MODEL_LABEL_RETRY_INTERVAL_MS);
    }
  }
  return null;
}

async function readComposerModelLabelWhenReady(
  tab: IabTab,
  signal?: AbortSignal,
): Promise<string | null> {
  return composerModelLabelText(await readComposerModelReadingWhenReady(tab, signal));
}

class CodexIabAdapter implements BrowserAdapter {
  readonly submissionCheckpointContract = "write_ahead_v1" as const;
  readonly #options: Required<
    Pick<
      CodexIabAdapterOptions,
      | "timeoutMs"
      | "composerReadyTimeoutMs"
      | "browserOperationTimeoutMs"
      | "pollIntervalMs"
      | "stableMs"
      | "pendingDiagnosticMs"
    >
  > &
    Pick<CodexIabAdapterOptions, "browser" | "conversationUrl">;
  #browser: IabBrowser | undefined;
  #tab: IabTab | undefined;
  #conversationUrl: string | undefined;
  readonly #pendingObservations = new Map<string, { signature: string; since: number }>();

  constructor(options: CodexIabAdapterOptions) {
    if (
      options.conversationUrl !== undefined &&
      !isConversationUrl(options.conversationUrl)
    ) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_URL_REQUIRED",
        "CueLine requires an exact ChatGPT /c/<conversation-id> URL for an existing controller conversation.",
      );
    }
    this.#options = {
      timeoutMs: validatedTimingOption(
        "timeoutMs",
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        1,
        "IAB_TIMEOUT_INVALID",
      ),
      composerReadyTimeoutMs: validatedTimingOption(
        "composerReadyTimeoutMs",
        options.composerReadyTimeoutMs ?? COMPOSER_READY_TIMEOUT_MS,
        1,
        "IAB_COMPOSER_READY_TIMEOUT_INVALID",
      ),
      browserOperationTimeoutMs: validatedTimingOption(
        "browserOperationTimeoutMs",
        options.browserOperationTimeoutMs ?? SUBMISSION_ACTION_TIMEOUT_MS,
        1,
        "IAB_BROWSER_OPERATION_TIMEOUT_INVALID",
      ),
      pollIntervalMs: validatedTimingOption(
        "pollIntervalMs",
        options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        1,
        "IAB_POLL_INTERVAL_INVALID",
      ),
      stableMs: validatedTimingOption(
        "stableMs",
        options.stableMs ?? DEFAULT_STABLE_MS,
        0,
        "IAB_STABLE_WINDOW_INVALID",
      ),
      pendingDiagnosticMs: validatedTimingOption(
        "pendingDiagnosticMs",
        options.pendingDiagnosticMs ?? DEFAULT_PENDING_DIAGNOSTIC_MS,
        0,
        "IAB_PENDING_DIAGNOSTIC_WINDOW_INVALID",
      ),
      ...(options.browser === undefined ? {} : { browser: options.browser }),
      ...(options.conversationUrl === undefined ? {} : { conversationUrl: options.conversationUrl }),
    };
    this.#conversationUrl = options.conversationUrl;
  }

  #pendingObservation(
    input: BrowserTurnInput,
    evidence: BrowserSubmittedTurnEvidence,
    signature: string,
    failedCondition: string,
  ): BrowserSubmittedTurnObservation {
    const key = `${input.runId}:${input.round}:${input.requestId}`;
    const now = Date.now();
    const prior = this.#pendingObservations.get(key);
    const since = prior?.signature === signature ? prior.since : now;
    this.#pendingObservations.set(key, { signature, since });
    const stableForMs = Math.max(0, now - since);
    if (stableForMs >= this.#options.pendingDiagnosticMs) {
      const diagnostic: PendingObservationDiagnostic = {
        code: "CONTROLLER_OBSERVATION_PENDING_STABLE",
        failedCondition,
        stableForMs,
        thresholdMs: this.#options.pendingDiagnosticMs,
        observedUserMessageCount: evidence.observedUserMessageCount,
        baselineUserMessageCount: evidence.baselineUserMessageCount,
        requestMessageFound: evidence.requestMessageFound,
        requestMessageFoundBy: evidence.requestMessageFoundBy ?? null,
        assistantTextFoundBy: evidence.assistantTextFoundBy ?? null,
        composerPromptState: evidence.composerPromptState ?? null,
        sourcesConsulted: [
          "message_dom",
          ...(evidence.accessibilityRequestIdFound === null ||
          evidence.accessibilityRequestIdFound === undefined
            ? []
            : ["accessibility_snapshot"]),
        ],
      };
      evidence.pendingDiagnostic = diagnostic;
    }
    return { status: "pending", evidence };
  }

  #clearPendingObservation(input: BrowserTurnInput): void {
    this.#pendingObservations.delete(`${input.runId}:${input.round}:${input.requestId}`);
  }

  async #getBrowser(): Promise<IabBrowser> {
    this.#browser ??= await resolveIabBrowser(this.#options.browser);
    return this.#browser;
  }

  async #getTab(): Promise<IabTab> {
    if (this.#tab) {
      try {
        const cachedUrl = (await this.#tab.url()) ?? "";
        const expected = this.#conversationUrl;
        if (
          cachedUrl.startsWith(CHATGPT_URL) &&
          (expected === undefined ||
            sameChatGptConversationUrl(cachedUrl, expected))
        ) {
          return this.#tab;
        }
      } catch (error) {
        if (!isTabUnavailableError(error)) throw error;
      }
      this.#tab = undefined;
    }
    const browser = await this.#getBrowser();
    this.#tab = await acquireChatGptTab(browser, this.#conversationUrl);
    return this.#tab;
  }

  async #ensureProModel(tab: IabTab, signal?: AbortSignal): Promise<string> {
    const reading = await readComposerModelReadingWhenReady(tab, signal);
    if (reading !== null && isConfirmedPro(reading)) return reading.label;
    if (reading === null) {
      throw new CueLineError(
        "MODEL_SELECTOR_MISSING",
        "Could not identify ChatGPT's composer model selector. Refusing to send without Pro evidence.",
      );
    }
    const label = reading.label;
    if (reading.effort || !LEGACY_MODEL_LABEL.test(label)) {
      // Reasoning-effort slider: Pro is its last step. CueLine never drags it.
      throw new CueLineError(
        "PRO_MODEL_UNAVAILABLE",
        `ChatGPT reasoning effort is '${label}', not Pro. Open 推理強度 next to the composer, drag the slider to the far right until Pro is shown, then retry.`,
      );
    }
    if (!tab.playwright.locator) {
      throw new CueLineError(
        "PRO_MODEL_UNAVAILABLE",
        `ChatGPT is using '${label}', and the Pro model picker is unavailable.`,
      );
    }
    const picker = tab.playwright.locator(MODEL_PICKER_SELECTOR);
    if ((await picker.count()) !== 1) {
      throw new CueLineError(
        "PRO_MODEL_UNAVAILABLE",
        `ChatGPT is using '${label}', and CueLine could not uniquely locate the model picker.`,
      );
    }
    await picker.click({ timeoutMs: 10_000 });
    const proOption = await findUniqueLocator(tab, "menuitemradio", [REQUIRED_MODEL_LABEL]);
    if (!proOption) {
      throw new CueLineError(
        "PRO_MODEL_UNAVAILABLE",
        `ChatGPT is using '${label}', and the Pro model option is unavailable.`,
      );
    }
    await proOption.click({ timeoutMs: 10_000 });
    await tab.playwright.waitForTimeout(250);
    const switched = await readComposerModelReading(tab);
    if (switched === null || !isConfirmedPro(switched)) {
      throw new CueLineError(
        "PRO_MODEL_SELECTION_FAILED",
        `ChatGPT did not switch to Pro; current composer model is '${switched?.label ?? "unknown"}'.`,
      );
    }
    return switched.label;
  }

  async #submissionStarted(
    tab: IabTab,
    previousUrl: string,
    baseline: PageChatState,
    observedState?: PageChatState,
  ): Promise<boolean> {
    const currentUrl = (await tab.url().catch(() => previousUrl)) ?? previousUrl;
    if (!isConversationUrl(previousUrl) && isConversationUrl(currentUrl)) {
      return true;
    }
    const state =
      observedState ??
      (await readPageChatState(tab).catch(() => ({
        pageUrl: "",
        isAnswering: false,
        assistantText: "",
        userMessageCount: 0,
        assistantMessageCount: 0,
        assistantModelSlug: null,
        lastUserText: null,
        lastMessageRole: null,
      })));
    if (
      isConversationUrl(previousUrl) &&
      !sameChatGptConversationUrl(state.pageUrl, previousUrl)
    ) {
      return false;
    }
    return (
      state.isAnswering ||
      (state.userMessageCount ?? 0) > (baseline.userMessageCount ?? 0) ||
      state.assistantMessageCount > baseline.assistantMessageCount
    );
  }

  async #waitForHistoricalPageReady(
    tab: IabTab,
    input: BrowserTurnInput,
    baseline: PageChatState,
    expectedConversationUrl?: string,
  ): Promise<PageChatState> {
    const expectedIdentity: ExpectedControllerIdentity = {
      runId: input.runId,
      round: input.round,
      requestId: input.requestId,
    };
    const isKnownHistoricalConversation =
      input.round > 1 &&
      expectedConversationUrl !== undefined &&
      isConversationUrl(expectedConversationUrl);
    const historyCountsAreDegraded = (state: PageChatState): boolean =>
      (state.userMessageCount ?? 0) === 0 && state.assistantMessageCount === 0;
    if (!isKnownHistoricalConversation || !historyCountsAreDegraded(baseline)) {
      return baseline;
    }

    const deadline =
      Date.now() + Math.min(this.#options.timeoutMs, COMPOSER_HYDRATION_TIMEOUT_MS);
    const operationTimeoutMs = Math.min(
      this.#options.browserOperationTimeoutMs,
      this.#options.timeoutMs,
    );
    let state = baseline;
    for (;;) {
      throwIfCancelled(input.signal);
      if (!historyCountsAreDegraded(state)) return state;
      const now = Date.now();
      if (now >= deadline) {
        throw new CueLineError(
          "CONTROLLER_PAGE_HISTORY_NOT_READY",
          "The bound historical ChatGPT conversation still reported 0/0 messages; refusing any send action until the page state is readable.",
          {
            details: {
              stage: "pre_submit",
              submission_state: "definitely_not_sent",
              request_id: input.requestId,
              conversation_url: state.pageUrl,
              observed_user_message_count: state.userMessageCount ?? 0,
              observed_assistant_message_count: state.assistantMessageCount,
            },
          },
        );
      }
      await delay(
        Math.min(this.#options.pollIntervalMs, Math.max(1, deadline - now)),
        input.signal,
      );
      state = await withBrowserOperationTimeout(
        () => readPageChatState(tab, expectedIdentity, input.prompt),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_SUBMISSION_PRECLICK_READ_TIMEOUT",
            `ChatGPT's pre-click history readiness check did not finish within ${operationTimeoutMs} ms; no send action was attempted.`,
          ),
      );
      if (
        expectedConversationUrl !== undefined &&
        !sameChatGptConversationUrl(state.pageUrl, expectedConversationUrl)
      ) {
        throw new CueLineError(
          "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
          "The selected ChatGPT tab changed while waiting for pre-click history readiness; refusing submission.",
          {
            details: {
              stage: "pre_submit",
              submission_state: "definitely_not_sent",
              request_id: input.requestId,
              expected_conversation_url: expectedConversationUrl,
              observed_conversation_url: state.pageUrl,
            },
          },
        );
      }
    }
  }

  async #waitForPostClickAcknowledgement(
    tab: IabTab,
    input: BrowserTurnInput,
    context: TurnAttemptContext,
    capturedConversationUrl?: string,
  ): Promise<PostClickAcknowledgement> {
    const baseline = context.baseline!;
    const deadline =
      Date.now() +
      Math.min(this.#options.timeoutMs, POST_CLICK_ACKNOWLEDGEMENT_TIMEOUT_MS);
    const operationTimeoutMs = Math.min(
      this.#options.browserOperationTimeoutMs,
      this.#options.timeoutMs,
    );
    let stableSignature = "";
    let stableSince = 0;
    const normalizedPrompt = normalizedMessageText(input.prompt);

    for (;;) {
      throwIfCancelled(input.signal);
      const state = await withBrowserOperationTimeout(
        () => readPageChatState(tab),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_SUBMISSION_POSTCLICK_READ_TIMEOUT",
            `ChatGPT's post-click state check did not finish within ${operationTimeoutMs} ms.`,
          ),
      );
      const composerState = await withBrowserOperationTimeout(
        () => readPageComposerState(tab, input.prompt, SEND_BUTTON_NAMES),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_SUBMISSION_POSTCLICK_READ_TIMEOUT",
            `ChatGPT's post-click composer check did not finish within ${operationTimeoutMs} ms.`,
          ),
      );
      if (
        isConversationUrl(baseline.pageUrl) &&
        !sameChatGptConversationUrl(state.pageUrl, baseline.pageUrl)
      ) {
        throw new CueLineError(
          "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
          "ChatGPT navigated to a different conversation after the single send click. Refusing to bind either conversation or click again.",
        );
      }

      const observedUserMessageCount = state.userMessageCount ?? 0;
      const baselineUserMessageCount = baseline.userMessageCount ?? 0;
      const requestMessageFound =
        state.lastUserText !== null &&
        (normalizedMessageText(state.lastUserText) ===
          normalizedPrompt ||
          state.lastUserText.includes(input.requestId));
      const stagedPromptRemains =
        context.composerPromptState === "attachment_ready"
          ? composerState.state === "attachment_ready" &&
            composerState.attachmentCount > 0 &&
            composerState.sendButtonEnabled
          : composerState.state === "inline_ready" && composerState.sendButtonEnabled;
      const createdConversation =
        !isConversationUrl(baseline.pageUrl) &&
        capturedConversationUrl !== undefined &&
        isConversationUrl(capturedConversationUrl);
      const userTurnAdded = observedUserMessageCount > baselineUserMessageCount;
      const answeringStarted = !baseline.isAnswering && state.isAnswering;
      const assistantTurnAdded =
        state.assistantMessageCount > baseline.assistantMessageCount;

      const submittedProof =
        input.postFixRetryReauthorized === true
          ? userTurnAdded || answeringStarted
          : requestMessageFound ||
            createdConversation ||
            userTurnAdded ||
            answeringStarted ||
            assistantTurnAdded;
      if (submittedProof) {
        return { status: "submitted", state };
      }
      if (!stagedPromptRemains) {
        return { status: "possibly_sent", state };
      }

      const now = Date.now();
      const definitelyNotSentCandidate =
        observedUserMessageCount === baselineUserMessageCount &&
        state.assistantMessageCount === baseline.assistantMessageCount &&
        !requestMessageFound &&
        !state.isAnswering;
      if (definitelyNotSentCandidate) {
        const signature = `${observedUserMessageCount}:${state.assistantMessageCount}:${state.lastMessageRole}:${state.lastUserText ?? ""}:${composerState.state}:${composerState.attachmentCount}:${composerState.sendButtonEnabled}`;
        if (signature !== stableSignature) {
          stableSignature = signature;
          stableSince = now;
        }
        if (now - stableSince >= this.#options.stableMs) {
          return { status: "definitely_not_sent", state };
        }
      } else {
        stableSignature = "";
        stableSince = 0;
      }
      if (now >= deadline) return { status: "possibly_sent", state };
      await delay(
        Math.min(this.#options.pollIntervalMs, Math.max(1, deadline - now)),
        input.signal,
      );
    }
  }

  async #resolveSendTarget(
    tab: IabTab,
    preferCoordinate = false,
    requireCoordinate = false,
  ): Promise<SendTarget> {
    const inspected = await inspectVisibleSendButton(tab);
    if (inspected === undefined) {
      throw new CueLineError(
        "CONTROLLER_SEND_TARGET_EVIDENCE_UNAVAILABLE",
        "Could not capture the visible send button geometry and document state; refusing any send action.",
      );
    }
    const targetEvidence = (
      targetKind: BrowserSubmissionTargetEvidence["targetKind"],
    ): BrowserSubmissionTargetEvidence => ({
      ...inspected,
      targetKind,
    });
    const coordinateIsSafe =
      tab.cua?.click !== undefined && inspected.elementFromPointMatchesButton;
    if (preferCoordinate || requireCoordinate) {
      if (coordinateIsSafe) {
        return {
          kind: "coordinate",
          ...inspected.coordinate,
          evidence: targetEvidence("coordinate"),
        };
      }
    }
    if (requireCoordinate) {
      throw new CueLineError(
        "CONTROLLER_POST_FIX_RETRY_COORDINATE_REQUIRED",
        "The one-shot post-fix retry requires one coordinate click whose center resolves to the inspected send button; no safe coordinate was available.",
      );
    }
    const locator = await findSendButtonLocator(tab);
    if (locator) {
      return { kind: "locator", locator, evidence: targetEvidence("locator") };
    }
    if (coordinateIsSafe) {
      return {
        kind: "coordinate",
        ...inspected.coordinate,
        evidence: targetEvidence("coordinate"),
      };
    }
    throw new CueLineError(
      "SEND_BUTTON_MISSING",
      "Could not find ChatGPT's send button.",
    );
  }

  async #clickSend(
    tab: IabTab,
    target: SendTarget,
    baseline: PageChatState,
    input: BrowserTurnInput,
    context: TurnAttemptContext,
    hooks?: BrowserTurnHooks,
  ): Promise<void> {
    const operationTimeoutMs = Math.min(
      this.#options.browserOperationTimeoutMs,
      this.#options.timeoutMs,
    );
    const previousUrl =
      (await withBrowserOperationTimeout(
        () => tab.url(),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_SUBMISSION_PRECLICK_TIMEOUT",
            `ChatGPT's pre-click URL check did not finish within ${operationTimeoutMs} ms; no send click was attempted.`,
          ),
      )) ?? "";
    context.stage = "submitting";
    try {
      if (target.kind === "locator") {
        await withBrowserOperationTimeout(
          () => target.locator.click({ timeoutMs: operationTimeoutMs }),
          operationTimeoutMs,
          input.signal,
          () =>
            new CueLineError(
              "CONTROLLER_SUBMISSION_CLICK_TIMEOUT",
              `ChatGPT's send click did not finish within ${operationTimeoutMs} ms.`,
            ),
        );
      } else {
        await withBrowserOperationTimeout(
          () => tab.cua!.click({ x: target.x, y: target.y }),
          operationTimeoutMs,
          input.signal,
          () =>
            new CueLineError(
              "CONTROLLER_SUBMISSION_CLICK_TIMEOUT",
              `ChatGPT's coordinate send click did not finish within ${operationTimeoutMs} ms.`,
            ),
        );
        await tab.playwright.waitForTimeout(100);
      }
    } catch (error) {
      const observed = await withBrowserOperationTimeout(
        () => readPageChatState(tab),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_SUBMISSION_POSTCLICK_READ_TIMEOUT",
            `ChatGPT's post-click state check did not finish within ${operationTimeoutMs} ms.`,
          ),
      ).catch(() => undefined);
      await this.#emitCheckpoint(
        input,
        tab,
        context,
        hooks,
        "possibly_sent",
        "error",
        observed?.pageUrl,
        observed ?? null,
        error,
      );
      if (observed === undefined) {
        if (isTabUnavailableError(error)) throw error;
        throw ambiguousSubmissionError(error);
      }
      if (await this.#submissionStarted(tab, previousUrl, baseline, observed)) return;
      if (isTabUnavailableError(error)) throw error;
      throw ambiguousSubmissionError(error);
    }
  }

  async #waitForCompletion(
    tab: IabTab,
    baseline: PageChatState,
    notSentRecovery?: BrowserTurnInput["notSentRecovery"],
    signal?: AbortSignal,
  ): Promise<PageChatState> {
    const deadline = Date.now() + this.#options.timeoutMs;
    let stableText = "";
    let stableSince = 0;
    let responseStarted = false;
    while (Date.now() < deadline) {
      throwIfCancelled(signal);
      const state = await readPageChatState(tab);
      if (
        notSentRecovery !== undefined &&
        (state.userMessageCount ?? 0) > (baseline.userMessageCount ?? 0) + 1
      ) {
        throw new CueLineError(
          "CONTROLLER_NOT_SENT_CONFIRMATION_CONFLICT",
          "The abandoned controller message appeared after the operator-confirmed retry began; freezing the run.",
          {
            details: {
              stage: "observing_retry",
              submission_state: "possibly_sent",
              abandoned_request_id: notSentRecovery.abandonedRequestId,
              baseline_user_message_count:
                notSentRecovery.baselineUserMessageCount,
              observed_user_message_count: state.userMessageCount ?? 0,
            },
          },
        );
      }
      if (state.isAnswering || state.assistantMessageCount > baseline.assistantMessageCount) {
        responseStarted = true;
      }
      if (responseStarted && !state.isAnswering && state.assistantText !== "") {
        if (state.assistantText !== stableText) {
          stableText = state.assistantText;
          stableSince = Date.now();
        }
        if (Date.now() - stableSince >= this.#options.stableMs) {
          return state;
        }
      } else {
        stableText = state.assistantText;
        stableSince = Date.now();
      }
      await delay(this.#options.pollIntervalMs, signal);
    }
    throw new CueLineError("CHATGPT_RESPONSE_TIMEOUT", "ChatGPT did not finish before timeout.");
  }

  async #waitForRecoveredCompletion(
    tab: IabTab,
    expectedPrompt: string,
    allowVisiblePromptMismatch: boolean,
    manualSendConfirmed: boolean,
    baselineAssistantMessageCount: number | undefined,
    expectedConversationUrl: string,
    expectedIdentity: ExpectedControllerIdentity,
    signal?: AbortSignal,
  ): Promise<PageChatState> {
    const attachmentBaseline = allowVisiblePromptMismatch
      ? baselineAssistantMessageCount
      : undefined;
    if (
      allowVisiblePromptMismatch &&
      attachmentBaseline === undefined &&
      !manualSendConfirmed
    ) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_BASELINE_REQUIRED",
        "Attachment recovery requires the durable pre-submit assistant message count; refusing to import a possibly stale response.",
      );
    }
    const deadline = Date.now() + this.#options.timeoutMs;
    let stableText = "";
    let stableSince = 0;
    while (Date.now() < deadline) {
      throwIfCancelled(signal);
      const state = await this.#readRecoveredCandidate(
        tab,
        expectedPrompt,
        allowVisiblePromptMismatch,
        manualSendConfirmed,
        attachmentBaseline,
        expectedConversationUrl,
        expectedIdentity,
      );
      if (state !== undefined) {
        if (state.assistantText !== stableText) {
          stableText = state.assistantText;
          stableSince = Date.now();
        }
        if (Date.now() - stableSince >= this.#options.stableMs) return state;
      } else {
        stableText = "";
        stableSince = Date.now();
      }
      await delay(this.#options.pollIntervalMs, signal);
    }
    throw new CueLineError(
      "CONTROLLER_RECONCILIATION_TIMEOUT",
      "The existing ChatGPT response did not become readable before timeout; no prompt was sent.",
    );
  }

  async #readRecoveredCandidate(
    tab: IabTab,
    expectedPrompt: string,
    allowVisiblePromptMismatch: boolean,
    manualSendConfirmed: boolean,
    attachmentBaseline: number | undefined,
    expectedConversationUrl: string,
    expectedIdentity: ExpectedControllerIdentity,
  ): Promise<PageChatState | undefined> {
    const state = await readPageChatState(tab, expectedIdentity);
    if (!sameChatGptConversationUrl(state.pageUrl, expectedConversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
        "The response evidence was read from a different ChatGPT conversation DOM.",
      );
    }
    const hasExactEnvelope = hasExactControllerEnvelopeIdentity(
      state.assistantText,
      expectedIdentity,
    );
    if (
      attachmentBaseline !== undefined &&
      state.assistantMessageCount <= attachmentBaseline &&
      !hasExactEnvelope
    ) return undefined;
    if (
      manualSendConfirmed &&
      attachmentBaseline === undefined &&
      !hasExactEnvelope
    ) return undefined;
    if (!hasExactEnvelope) {
      if (state.lastUserText === null && !manualSendConfirmed) return undefined;
      if (
        !allowVisiblePromptMismatch &&
        normalizedMessageText(state.lastUserText) !== normalizedMessageText(expectedPrompt)
      ) {
        throw new CueLineError(
          "CONTROLLER_RECONCILIATION_MISMATCH",
          "The exact conversation's last user message does not match the pending CueLine prompt. Refusing to import an unrelated response.",
        );
      }
    }
    return !state.isAnswering &&
      state.lastMessageRole === "assistant" &&
      state.assistantText !== ""
      ? state
      : undefined;
  }

  async #observeRecoveredCompletion(
    tab: IabTab,
    expectedPrompt: string,
    allowVisiblePromptMismatch: boolean,
    manualSendConfirmed: boolean,
    baselineAssistantMessageCount: number | undefined,
    expectedConversationUrl: string,
    expectedIdentity: ExpectedControllerIdentity,
    signal?: AbortSignal,
  ): Promise<PageChatState | undefined> {
    if (
      allowVisiblePromptMismatch &&
      baselineAssistantMessageCount === undefined &&
      !manualSendConfirmed
    ) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_BASELINE_REQUIRED",
        "Attachment recovery requires the durable pre-submit assistant message count; refusing to import a possibly stale response.",
      );
    }
    throwIfCancelled(signal);
    const first = await this.#readRecoveredCandidate(
      tab,
      expectedPrompt,
      allowVisiblePromptMismatch,
      manualSendConfirmed,
      allowVisiblePromptMismatch ? baselineAssistantMessageCount : undefined,
      expectedConversationUrl,
      expectedIdentity,
    );
    if (first === undefined) return undefined;
    if (this.#options.stableMs > 0) await delay(this.#options.stableMs, signal);
    const second = await this.#readRecoveredCandidate(
      tab,
      expectedPrompt,
      allowVisiblePromptMismatch,
      manualSendConfirmed,
      allowVisiblePromptMismatch ? baselineAssistantMessageCount : undefined,
      expectedConversationUrl,
      expectedIdentity,
    );
    return second !== undefined &&
      second.assistantText === first.assistantText &&
      second.assistantMessageCount === first.assistantMessageCount &&
      second.assistantModelSlug === first.assistantModelSlug
      ? second
      : undefined;
  }

  async #waitForComposerReady(
    tab: IabTab,
    expectedPrompt: string,
    baselineAttachmentCount: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<PageComposerState> {
    const stableRequirement = Math.min(COMPOSER_READY_STABLE_MS, this.#options.stableMs);
    let stableSignature = "";
    let stableSince = 0;
    let lastState: PageComposerState | undefined;
    const readState = async (): Promise<PageComposerState> => {
      const timeoutError = (): CueLineError => composerReadyTimeoutError(lastState);
      const timeoutMs = remainingTimeoutMs(deadline, timeoutError);
      return withBrowserOperationTimeout(
        () => readPageComposerState(tab, expectedPrompt, SEND_BUTTON_NAMES),
        timeoutMs,
        signal,
        timeoutError,
      );
    };
    lastState = await readState();
    while (Date.now() < deadline) {
      throwIfCancelled(signal);
      const state = await readState();
      lastState = state;
      const ready =
        state.sendButtonEnabled &&
        (state.state === "inline_ready" ||
          (state.state === "attachment_ready" &&
            state.attachmentCount > baselineAttachmentCount));
      const signature = `${state.state}:${state.inlineTextLength}:${state.attachmentCount}:${state.sendButtonEnabled}`;
      if (ready) {
        if (signature !== stableSignature) {
          stableSignature = signature;
          stableSince = Date.now();
        }
        if (Date.now() - stableSince >= stableRequirement && ready) {
          return state;
        }
      } else {
        stableSignature = "";
        stableSince = 0;
      }
      await delay(
        Math.min(
          this.#options.pollIntervalMs,
          100,
          remainingTimeoutMs(deadline, () => composerReadyTimeoutError(lastState)),
        ),
        signal,
      );
    }
    throw composerReadyTimeoutError(lastState);
  }

  async #resultFromCompletedTurn(
    tab: IabTab,
    selectedModelLabel: string,
    completed: PageChatState,
  ): Promise<ControllerTurn> {
    if (!isProModelSlug(completed.assistantModelSlug)) {
      throw new CueLineError(
        "PRO_MODEL_MISMATCH",
        `ChatGPT returned model '${completed.assistantModelSlug ?? "unknown"}' after Pro was selected. Refusing the controller response.`,
        {
          details: {
            selected_model_label: selectedModelLabel,
            response_model_slug: completed.assistantModelSlug,
          },
        },
      );
    }
    // Bind response text and URL from one DOM evaluation. A later CDP URL
    // read can observe navigation to another conversation and must never be
    // paired with this completed assistant message.
    const conversationUrl = completed.pageUrl;
    if (isConversationUrl(conversationUrl)) this.#conversationUrl = conversationUrl;
    const title = await tab.title?.();
    const model: ControllerModelEvidence = {
      provider: "chatgpt",
      selectedLabel: selectedModelLabel,
      responseModelSlug: completed.assistantModelSlug,
      source: "composer_and_response",
    };
    return {
      text: completed.assistantText,
      model,
      ...(conversationUrl === "" ? {} : { conversationUrl }),
      ...(title === undefined || title === "" ? {} : { title }),
    };
  }

  async #submitTurnOnce(
    input: BrowserTurnInput,
    context: TurnAttemptContext,
    hooks?: BrowserTurnHooks,
    requireRecoverableCheckpoint = false,
  ): Promise<IabTab> {
    throwIfCancelled(input.signal);
    const tab = await this.#getTab();
    throwIfCancelled(input.signal);
    const composer =
      (await findHydratedComposer(tab)) ??
      (await findUniqueLocator(tab, "textbox", COMPOSER_TEXTBOX_NAMES));
    if (!composer) {
      throw new CueLineError("COMPOSER_MISSING", "Could not find ChatGPT's message composer.");
    }
    context.selectedModelLabel = await this.#ensureProModel(tab, input.signal);
    const expectedIdentity: ExpectedControllerIdentity = {
      runId: input.runId,
      round: input.round,
      requestId: input.requestId,
    };
    context.baseline = await readPageChatState(
      tab,
      expectedIdentity,
      input.prompt,
    );
    const expectedConversationUrl =
      input.expectedConversationUrl ?? this.#conversationUrl;
    if (
      expectedConversationUrl !== undefined &&
      !sameChatGptConversationUrl(context.baseline.pageUrl, expectedConversationUrl)
    ) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
        "The selected ChatGPT tab does not match the expected CueLine conversation; refusing pre-click submission.",
        {
          details: {
            stage: "pre_submit",
            submission_state: "definitely_not_sent",
            request_id: input.requestId,
            expected_conversation_url: expectedConversationUrl,
            observed_conversation_url: context.baseline.pageUrl,
          },
        },
      );
    }
    context.baseline = await this.#waitForHistoricalPageReady(
      tab,
      input,
      context.baseline,
      expectedConversationUrl,
    );
    if (input.notSentRecovery !== undefined) {
      const currentUrl = context.baseline.pageUrl;
      const userMessageCount = context.baseline.userMessageCount ?? 0;
      const reauthorizedRequestAbsent =
        input.postFixRetryReauthorized === true
          ? context.baseline.requestMessageScanComplete === true &&
            context.baseline.requestMessageFound !== true &&
            context.baseline.isAnswering === false &&
            (await readAccessibilityRequestIdPresence(tab, input.requestId)) === false
          : true;
      const hasBranchLocalRetryProof =
        input.notSentRecovery.branchLocalUserMessageCount ===
          input.notSentRecovery.baselineUserMessageCount &&
        Number.isSafeInteger(
          input.notSentRecovery.aggregateUserMessageCount,
        );
      const branchLocalRequestAbsent = hasBranchLocalRetryProof
        ? context.baseline.requestMessageScanComplete === true &&
          context.baseline.requestMessageFound !== true &&
          context.baseline.isAnswering === false &&
          (await readAccessibilityRequestIdPresence(tab, input.requestId)) ===
            false
        : true;
      const userCountConflicts =
        hasBranchLocalRetryProof
          ? userMessageCount !==
              input.notSentRecovery.aggregateUserMessageCount ||
            (Number.isSafeInteger(
              input.notSentRecovery.branchLocalAssistantMessageCount,
            ) &&
              context.baseline.assistantMessageCount !==
                input.notSentRecovery.branchLocalAssistantMessageCount)
          : input.postFixRetryReauthorized === true
          ? userMessageCount < input.notSentRecovery.baselineUserMessageCount
          : userMessageCount !== input.notSentRecovery.baselineUserMessageCount;
      if (
        !sameChatGptConversationUrl(currentUrl, input.notSentRecovery.conversationUrl) ||
        userCountConflicts ||
        !reauthorizedRequestAbsent ||
        !branchLocalRequestAbsent
      ) {
        throw new CueLineError(
          "CONTROLLER_NOT_SENT_CONFIRMATION_CONFLICT",
          "The exact conversation no longer matches the durable not-sent proof; refusing retry click.",
          {
            details: {
              stage: "pre_submit",
              submission_state: "definitely_not_sent",
              abandoned_request_id: input.notSentRecovery.abandonedRequestId,
              baseline_user_message_count:
                input.notSentRecovery.baselineUserMessageCount,
              observed_user_message_count: userMessageCount,
            },
          },
        );
      }
    }
    const composerReadyDeadline =
      Date.now() + Math.min(this.#options.composerReadyTimeoutMs, this.#options.timeoutMs);
    let latestComposerState: PageComposerState | undefined;
    const composerTimeoutError = (): CueLineError =>
      composerReadyTimeoutError(latestComposerState);
    const baselineTimeoutMs = remainingTimeoutMs(
      composerReadyDeadline,
      composerTimeoutError,
    );
    const composerBaseline = await withBrowserOperationTimeout(
      () => readPageComposerState(tab, input.prompt, SEND_BUTTON_NAMES),
      baselineTimeoutMs,
      input.signal,
      composerTimeoutError,
    );
    latestComposerState = composerBaseline;
    // A leftover attachment is provably CueLine's own converted prompt only on
    // an operator-confirmed not-sent retry whose abandoned attempt had reached
    // attachment_ready for this exact prompt. The retry rewrites the requestId
    // back to the abandoned one (controller-turn recovery), so undoing that
    // swap must reproduce the confirmed promptHash; the pre-submit guard above
    // already proved the same conversation and unchanged user-message count.
    // Reuse that single attachment instead of refusing; any other pre-existing
    // attachment stays refused so a user's own attachment is never mixed or cleared.
    const reusesConfirmedAttachmentPrompt =
      input.notSentRecovery !== undefined &&
      input.attachmentPromptExpected === true &&
      composerBaseline.attachmentCount === 1 &&
      commandHash(
        input.prompt
          .split(input.requestId)
          .join(input.notSentRecovery.abandonedRequestId),
      ) === input.notSentRecovery.promptHash;
    if (composerBaseline.attachmentCount > 0 && !reusesConfirmedAttachmentPrompt) {
      throw new CueLineError(
        "CONTROLLER_PROMPT_NOT_READY",
        "The ChatGPT composer already contains an attachment. Refusing to mix it with the current controller prompt.",
        {
          details: {
            composer_state: composerBaseline.state,
            attachment_count: composerBaseline.attachmentCount,
          },
        },
      );
    }
    const stagedAttachmentBaseline = reusesConfirmedAttachmentPrompt
      ? 0
      : composerBaseline.attachmentCount;
    try {
      if (!reusesConfirmedAttachmentPrompt) {
        const fillTimeoutMs = remainingTimeoutMs(
          composerReadyDeadline,
          composerTimeoutError,
        );
        const fillTimeoutError = (): CueLineError =>
          composerMutationOutcomeUnknownError(fillTimeoutMs, latestComposerState);
        await withBrowserOperationTimeout(
          () => composer.fill(input.prompt, { timeoutMs: fillTimeoutMs }),
          fillTimeoutMs,
          input.signal,
          fillTimeoutError,
        );
      }
      throwIfCancelled(input.signal);
      const readyComposer = await this.#waitForComposerReady(
        tab,
        input.prompt,
        stagedAttachmentBaseline,
        composerReadyDeadline,
        input.signal,
      );
      latestComposerState = readyComposer;
      context.composerPromptState =
        readyComposer.state === "inline_ready"
          ? "inline_ready"
          : "attachment_ready";
      context.composerEvidence = submissionComposerEvidence(readyComposer);
    } catch (error) {
      // The fill may already have converted the prompt into a composer
      // attachment even though the composer never settled. Without a durable
      // staged record that attachment is unprovable on retry and the
      // attachment-mixing guard above would refuse every future attempt.
      const details =
        error instanceof CueLineError &&
        error.code === "CONTROLLER_PROMPT_NOT_READY" &&
        typeof error.details === "object" &&
        error.details !== null
          ? (error.details as { composer_state?: unknown; attachment_count?: unknown })
          : undefined;
      if (
        details !== undefined &&
        details.composer_state === "attachment_ready" &&
        typeof details.attachment_count === "number" &&
        details.attachment_count > stagedAttachmentBaseline
      ) {
        context.composerPromptState = "attachment_ready";
        await this.#emitCheckpoint(
          input,
          tab,
          context,
          hooks,
          "staged",
          "attempting",
          context.baseline.pageUrl,
          context.baseline,
        );
      }
      throw error;
    }
    if (context.composerPromptState === "attachment_ready") {
      await this.#emitCheckpoint(
        input,
        tab,
        context,
        hooks,
        "staged",
        "attempting",
        context.baseline.pageUrl,
        context.baseline,
      );
    }
    const operationTimeoutMs = Math.min(
      this.#options.browserOperationTimeoutMs,
      this.#options.timeoutMs,
    );
    const sendTarget = await withBrowserOperationTimeout(
      () =>
        this.#resolveSendTarget(
          tab,
          context.composerPromptState === "attachment_ready" &&
            input.notSentRecovery === undefined,
          input.postFixRetryReauthorized === true,
        ),
      operationTimeoutMs,
      input.signal,
      () =>
        new CueLineError(
          "CONTROLLER_SUBMISSION_PRECLICK_TIMEOUT",
          `ChatGPT's send target did not resolve within ${operationTimeoutMs} ms; no send click was attempted.`,
        ),
    );
    context.sendTargetEvidence = sendTarget.evidence;
    await this.#emitCheckpoint(
      input,
      tab,
      context,
      hooks,
      "submitting",
      "attempting",
      context.baseline.pageUrl,
      context.baseline,
    );
    await this.#clickSend(tab, sendTarget, context.baseline, input, context, hooks);
    let capturedConversationUrl: string | undefined;
    if (requireRecoverableCheckpoint) {
      capturedConversationUrl = await captureConversationUrlAfterSubmit(
        tab,
        this.#conversationUrl,
        this.#options.timeoutMs,
        this.#options.pollIntervalMs,
        input.signal,
      );
      this.#conversationUrl = capturedConversationUrl;
    }
    const acknowledgement = await this.#waitForPostClickAcknowledgement(
      tab,
      input,
      context,
      capturedConversationUrl,
    );
    if (acknowledgement.status === "definitely_not_sent") {
      throw new CueLineError(
        "CONTROLLER_PROMPT_NOT_SENT",
        "The send click completed, but the exact staged prompt remained in the composer and ChatGPT did not start the controller turn.",
        { details: { submission_state: "definitely_not_sent" } },
      );
    }
    if (acknowledgement.status === "possibly_sent") {
      await this.#emitCheckpoint(
        input,
        tab,
        context,
        hooks,
        "possibly_sent",
        "accepted",
        capturedConversationUrl,
        acknowledgement.state,
      );
      throw new CueLineError(
        "CONTROLLER_SUBMISSION_AMBIGUOUS",
        "The staged prompt left the composer without enough evidence to prove submission. Refusing a second click; reconcile the exact conversation instead.",
        { details: { submission_state: "possibly_sent" } },
      );
    }
    context.stage = "submitted";
    await this.#emitCheckpoint(
      input,
      tab,
      context,
      hooks,
      "submitted",
      "accepted",
      capturedConversationUrl,
      acknowledgement.state,
    );
    return tab;
  }

  async #sendTurnOnce(
    input: BrowserTurnInput,
    context: TurnAttemptContext,
    hooks?: BrowserTurnHooks,
  ): Promise<ControllerTurn> {
    const tab = await this.#submitTurnOnce(input, context, hooks);
    const completed = await this.#waitForCompletion(
      tab,
      context.baseline!,
      input.notSentRecovery,
      input.signal,
    );
    return this.#resultFromCompletedTurn(tab, context.selectedModelLabel!, completed);
  }

  async #emitCheckpoint(
    input: BrowserTurnInput,
    tab: IabTab,
    context: TurnAttemptContext,
    hooks: BrowserTurnHooks | undefined,
    submissionState: "staged" | "submitting" | "possibly_sent" | "submitted",
    clickAttemptState: "attempting" | "accepted" | "error",
    capturedConversationUrl?: string,
    observedState?: PageChatState | null,
    clickError?: unknown,
  ): Promise<void> {
    if (!context.baseline || !context.selectedModelLabel || !context.composerPromptState) return;
    const currentUrl = capturedConversationUrl ?? context.baseline.pageUrl;
    const checkpointUrl = isConversationUrl(currentUrl) ? currentUrl : this.#conversationUrl;
    if (checkpointUrl !== undefined && isConversationUrl(checkpointUrl)) {
      this.#conversationUrl = checkpointUrl;
    }
    const domState = observedState === null ? undefined : observedState ?? context.baseline;
    const baselineLastUserMessageHash =
      context.baseline.lastUserText === null
        ? null
        : commandHash(normalizedMessageText(context.baseline.lastUserText));
    await hooks?.onCheckpoint?.({
      submissionState,
      composerPromptState: context.composerPromptState,
      ...(checkpointUrl !== undefined && isConversationUrl(checkpointUrl)
        ? { conversationUrl: checkpointUrl }
        : {}),
      selectedModelLabel: context.selectedModelLabel,
      runId: input.runId,
      round: input.round,
      requestId: input.requestId,
      promptHash: commandHash(input.prompt),
      modelEvidenceSource: "composer",
      baselineUserMessageCount: context.baseline.userMessageCount ?? 0,
      baselineAssistantMessageCount: context.baseline.assistantMessageCount,
      baselineLastUserMessageHash,
      // A staged checkpoint precedes any click attempt; recording a click state
      // there would fabricate submission evidence.
      ...(submissionState === "staged" ? {} : { clickAttemptState }),
      ...(context.composerEvidence === undefined
        ? {}
        : { composerEvidence: context.composerEvidence }),
      ...(context.sendTargetEvidence === undefined
        ? {}
        : { sendTargetEvidence: context.sendTargetEvidence }),
      ...(clickError instanceof Error
        ? {
            clickErrorName: clickError.name.slice(0, 128),
            clickErrorMessage: clickError.message.slice(0, 500),
          }
        : clickError === undefined
          ? {}
          : { clickErrorMessage: String(clickError).slice(0, 500) }),
      ...(domState === undefined
        ? {}
        : {
            domEvidence: {
              pageUrl: domState.pageUrl,
              userMessageCount: domState.userMessageCount ?? 0,
              assistantMessageCount: domState.assistantMessageCount,
              lastMessageRole: domState.lastMessageRole,
              lastUserMessageHash:
                domState.lastUserText === null
                  ? null
                  : commandHash(normalizedMessageText(domState.lastUserText)),
              isAnswering: domState.isAnswering,
            },
          }),
    });
  }

  #browserFailure(
    error: unknown,
    context: TurnAttemptContext,
    input: BrowserTurnInput,
  ): CueLineError {
    const message = error instanceof Error ? error.message : String(error);
    const submissionState = submissionStateForStage(context.stage);
    const existingDetails =
      error instanceof CueLineError &&
      typeof error.details === "object" &&
      error.details !== null &&
      !Array.isArray(error.details)
        ? (error.details as Record<string, unknown>)
        : {};
    return new CueLineError(
      error instanceof CueLineError
        ? error.code
        : context.stage === "pre_submit"
          ? "IAB_ATTACH_FAILED"
          : "IAB_READ_FAILED_AFTER_SUBMIT",
      message,
      {
        cause: error,
        details: {
          ...existingDetails,
          stage: context.stage,
          submission_state:
            existingDetails.submission_state === "definitely_not_sent" ||
            existingDetails.submission_state === "possibly_sent" ||
            existingDetails.submission_state === "submitted"
              ? existingDetails.submission_state
              : submissionState,
          request_id: input.requestId,
        },
      },
    );
  }

  async sendTurn(input: BrowserTurnInput, hooks?: BrowserTurnHooks): Promise<ControllerTurn> {
    const context: TurnAttemptContext = { stage: "pre_submit" };
    try {
      return await this.#sendTurnOnce(input, context, hooks);
    } catch (error) {
      if (!isTabUnavailableError(error)) throw this.#browserFailure(error, context, input);
      this.#tab = undefined;
      if (context.stage === "pre_submit") {
        const retryContext: TurnAttemptContext = { stage: "pre_submit" };
        return this.#sendTurnOnce(input, retryContext, hooks).catch((retryError) => {
          throw this.#browserFailure(retryError, retryContext, input);
        });
      }
      if (this.#conversationUrl === undefined) {
        throw new CueLineError(
          "TAB_RECOVERY_UNSAFE",
          "The ChatGPT tab disappeared before CueLine captured an exact conversation URL; refusing a potentially duplicate send.",
          {
            cause: error,
            details: {
              stage: context.stage,
              submission_state: submissionStateForStage(context.stage),
              request_id: input.requestId,
            },
          },
        );
      }
      if (!context.baseline || !context.selectedModelLabel) throw error;
      try {
        const recoveredTab = await this.#getTab();
        const recoveredState = await readPageChatState(recoveredTab);
        const responseStarted =
          recoveredState.isAnswering ||
          recoveredState.assistantMessageCount > context.baseline.assistantMessageCount;
        if (context.stage === "submitting" && !responseStarted) {
          throw new CueLineError(
            "TAB_RECOVERY_UNSAFE",
            "The ChatGPT tab disappeared while submitting, and CueLine cannot prove whether the prompt was sent. Refusing a duplicate send.",
            {
              cause: error,
              details: {
                stage: context.stage,
                submission_state: "possibly_sent",
                request_id: input.requestId,
              },
            },
          );
        }
        const completed = await this.#waitForCompletion(
          recoveredTab,
          context.baseline,
          input.notSentRecovery,
          input.signal,
        );
        return this.#resultFromCompletedTurn(
          recoveredTab,
          context.selectedModelLabel,
          completed,
        );
      } catch (recoveryError) {
        throw this.#browserFailure(recoveryError, context, input);
      }
    }
  }

  async submitTurn(input: BrowserTurnInput, hooks?: BrowserTurnHooks): Promise<void> {
    const context: TurnAttemptContext = { stage: "pre_submit" };
    try {
      await this.#submitTurnOnce(input, context, hooks, true);
    } catch (error) {
      if (!isTabUnavailableError(error) || context.stage !== "pre_submit") {
        throw this.#browserFailure(error, context, input);
      }
      this.#tab = undefined;
      const retryContext: TurnAttemptContext = { stage: "pre_submit" };
      await this.#submitTurnOnce(input, retryContext, hooks, true).catch((retryError) => {
        throw this.#browserFailure(retryError, retryContext, input);
      });
    }
  }

  async #observeSubmittedDelivery(
    tab: IabTab,
    input: BrowserTurnInput,
    selectedModelLabel: string,
  ): Promise<BrowserSubmittedTurnObservation> {
    const legacyPreSubmissionRecovery = input.legacyPreSubmissionRecovery === true;
    const baselineUserMessageCount = input.baselineUserMessageCount;
    const baselineAssistantMessageCount = input.baselineAssistantMessageCount;
    if (
      !legacyPreSubmissionRecovery &&
      (!Number.isSafeInteger(baselineUserMessageCount) ||
        (baselineUserMessageCount ?? -1) < 0)
    ) {
      return { status: "pending" };
    }
    const deadline =
      Date.now() +
      Math.min(this.#options.timeoutMs, SUBMITTED_RECOVERY_HYDRATION_TIMEOUT_MS);
    const operationTimeoutMs = Math.min(
      this.#options.browserOperationTimeoutMs,
      this.#options.timeoutMs,
    );
    let stableSignature = "";
    let stableSince = 0;
    let lastEvidence: BrowserSubmittedTurnEvidence | undefined;
    let observationBaselineUserMessageCount = Number.isSafeInteger(
      baselineUserMessageCount,
    )
      ? baselineUserMessageCount!
      : null;
    let countRegressionDetected = false;
    let branchSearchPerformed = false;
    let branchSearchEnvelope: string | null = null;
    const expectedIdentity: ExpectedControllerIdentity = {
      runId: input.runId,
      round: input.round,
      requestId: input.requestId,
    };

    for (;;) {
      throwIfCancelled(input.signal);
      const state = await withBrowserOperationTimeout(
        () => readPageChatState(tab, expectedIdentity, input.prompt),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
            `ChatGPT's submitted-turn state read did not finish within ${operationTimeoutMs} ms.`,
          ),
      );
      const composerState = await withBrowserOperationTimeout(
        () => readPageComposerState(tab, input.prompt, SEND_BUTTON_NAMES),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
            `ChatGPT's submitted-turn composer read did not finish within ${operationTimeoutMs} ms.`,
          ),
      );
      if (!sameChatGptConversationUrl(state.pageUrl, this.#conversationUrl!)) {
        throw new CueLineError(
          "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
          "Submitted-turn evidence was read from a different ChatGPT conversation DOM.",
        );
      }
      const observedUserMessageCount =
        Number.isSafeInteger(state.userMessageCount) &&
        (state.userMessageCount ?? -1) >= 0
          ? state.userMessageCount!
          : null;
      const baseline = Number.isSafeInteger(baselineUserMessageCount)
        ? baselineUserMessageCount!
        : observedUserMessageCount;
      if (
        observedUserMessageCount !== null &&
        observationBaselineUserMessageCount !== null &&
        observedUserMessageCount < observationBaselineUserMessageCount
      ) {
        countRegressionDetected = true;
        observationBaselineUserMessageCount = observedUserMessageCount;
      } else if (
        observationBaselineUserMessageCount === null &&
        observedUserMessageCount !== null
      ) {
        observationBaselineUserMessageCount = observedUserMessageCount;
      }
      const baselineLoaded =
        baseline !== null &&
        observedUserMessageCount !== null &&
        observedUserMessageCount >= baseline;
      const requestMessageFound =
        state.requestMessageFound ??
        (state.lastUserText !== null &&
          (normalizedMessageText(state.lastUserText) ===
            normalizedMessageText(input.prompt) ||
            state.lastUserText.includes(input.requestId)));
      const hasExactCurrentEnvelope = hasExactControllerEnvelopeIdentity(
        state.assistantText,
        expectedIdentity,
      );
      const now = Date.now();
      const hydrated =
        observationBaselineUserMessageCount !== null &&
        observedUserMessageCount !== null &&
        (observationBaselineUserMessageCount > 0 ||
          observedUserMessageCount > 0 ||
          (!countRegressionDetected && now >= deadline));
      const evidence: BrowserSubmittedTurnEvidence = {
        conversationUrl: state.pageUrl,
        selectedModelLabel,
        hydrated,
        baselineUserMessageCount: baseline ?? 0,
        observationBaselineUserMessageCount,
        observedUserMessageCount,
        countRegressionDetected,
        requestMessageFound,
        requestMessageFoundBy: state.requestMessageFoundBy ?? null,
        requestMessageScanComplete: state.requestMessageScanComplete === true,
        accessibilityRequestIdFound: null,
        ...(state.assistantTextFoundBy === undefined
          ? {}
          : { assistantTextFoundBy: state.assistantTextFoundBy }),
        isAnswering: state.isAnswering,
        composerPromptState: composerState.state,
        composerAttachmentCount: composerState.attachmentCount,
        composerPastedTextAttachmentPresent:
          composerState.pastedTextAttachmentPresent === true,
        composerSendButtonEnabled: composerState.sendButtonEnabled,
        assistantMessageCount: state.assistantMessageCount,
        lastMessageRole: state.lastMessageRole,
      ...(state.deliveryFailure === undefined || state.deliveryFailure === null
          ? {}
          : {
              deliveryFailure: {
                code: CHATGPT_DELIVERY_TIMEOUT_CODE,
                message: CHATGPT_DELIVERY_TIMEOUT_MESSAGE,
                assistantTextHash: commandHash(
                  normalizedMessageText(state.assistantText),
                ),
                retryActionAvailable:
                  state.deliveryFailure.retryActionAvailable === true,
            },
          }),
      ...(state.responseFailure === undefined || state.responseFailure === null
        ? {}
        : {
            responseFailure: {
              code: CHATGPT_THINKING_FAILED_CODE,
              message: CHATGPT_THINKING_FAILED_MESSAGE,
              assistantTextHash: commandHash(
                normalizedMessageText(state.assistantText),
              ),
              retryActionAvailable: false as const,
            },
          }),
      };
      const stagedPromptRemains = legacyPreSubmissionRecovery
        ? true
        : input.attachmentPromptExpected === true
          ? composerState.state === "attachment_ready" &&
            composerState.attachmentCount > 0 &&
            composerState.sendButtonEnabled
          : composerState.state === "inline_ready" &&
            composerState.sendButtonEnabled;
      const emptyComposerNotSentProof =
        input.emptyComposerNotSentRecovery === true &&
        composerState.state === "empty" &&
        composerState.inlineTextLength === 0 &&
        composerState.attachmentCount === 0 &&
        composerState.sendButtonEnabled === false;
      const composerProvesNoActiveSubmission =
        stagedPromptRemains || emptyComposerNotSentProof;
      const notSentPreconditions =
        !countRegressionDetected &&
        state.requestMessageScanComplete === true &&
        requestMessageFound === false &&
        state.isAnswering === false &&
        composerProvesNoActiveSubmission;
      if (notSentPreconditions) {
        evidence.accessibilityRequestIdFound = await withBrowserOperationTimeout(
          () => readAccessibilityRequestIdPresence(tab, input.requestId),
          operationTimeoutMs,
          input.signal,
          () =>
            new CueLineError(
              "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
              `ChatGPT's accessibility request scan did not finish within ${operationTimeoutMs} ms.`,
            ),
        );
      }
      lastEvidence = evidence;
      const notSentCandidate =
        notSentPreconditions && evidence.accessibilityRequestIdFound === false;
      const failedCondition = countRegressionDetected
        ? `observed ${observedUserMessageCount ?? "unknown"} < baseline ${baseline ?? "unknown"}`
        : state.isAnswering
          ? "controller is still answering"
          : composerProvesNoActiveSubmission
            ? "composer evidence remains without dual-source request absence proof"
            : hasExactCurrentEnvelope
              ? "exact controller envelope is not yet safe to adopt"
              : "exact controller envelope not found";
      const pendingSignature = [
        observedUserMessageCount,
        state.assistantMessageCount,
        state.assistantTextSource ?? "unknown",
        state.assistantTextFoundBy ?? "unknown",
        requestMessageFound,
        state.requestMessageFoundBy ?? "unknown",
        evidence.accessibilityRequestIdFound,
        state.isAnswering,
        composerState.state,
        composerState.attachmentCount,
        composerState.sendButtonEnabled,
      ].join(":");
      const pendingObservation = () =>
        this.#pendingObservation(input, evidence, pendingSignature, failedCondition);
      if (
        notSentCandidate &&
        (stagedPromptRemains || observedUserMessageCount === baseline)
      ) {
        const signature = `${observedUserMessageCount}:${state.assistantMessageCount}:${state.lastMessageRole}:${state.lastUserText ?? ""}:${composerState.state}:${composerState.attachmentCount}:${composerState.sendButtonEnabled}`;
        if (signature !== stableSignature) {
          stableSignature = signature;
          stableSince = now;
        }
        if (hydrated && now - stableSince >= this.#options.stableMs) {
          this.#clearPendingObservation(input);
          return { status: "definitely_not_sent", evidence };
        }
      } else {
        stableSignature = "";
        stableSince = 0;
      }

      // Exact staged composer evidence wins over historical DOM counts. A rebooted
      // 0 baseline may hydrate into the full conversation history; parsing the
      // last assistant message here would misclassify that stale response as the
      // pending turn and could authorize a repair send.
      const requiresBranchLocalNotSentAnalysis =
        input.emptyComposerNotSentRecovery === true &&
        notSentCandidate &&
        baseline !== null &&
        observedUserMessageCount !== null &&
        observedUserMessageCount > baseline;
      if (
        composerProvesNoActiveSubmission &&
        !requiresBranchLocalNotSentAnalysis
      ) {
        if (baselineLoaded && (requestMessageFound === true || state.isAnswering)) {
          return pendingObservation();
        }
        if (now >= deadline) return pendingObservation();
        await delay(
          Math.min(this.#options.pollIntervalMs, Math.max(1, deadline - now)),
          input.signal,
        );
        continue;
      }

      const hasReliablePostClickUserTurn =
        baseline !== null &&
        baseline > 0 &&
        observedUserMessageCount === baseline + 1;
      const hasAggregatePostBaselineUserCount =
        baseline !== null &&
        baseline > 0 &&
        observedUserMessageCount !== null &&
        observedUserMessageCount > baseline;

      // A user-count step of exactly one is the weakest of the three
      // correlations above: it also matches the case where our prompt landed on
      // a ChatGPT branch we cannot read, leaving an older round's envelope as
      // the visible leaf. Naming that case keeps it out of the generic pending
      // path, which would otherwise wait forever for a leaf that never updates.
      const currentEnvelopeIdentity = latestControllerEnvelopeIdentity(
        state.assistantText,
      );
      const hasOlderCueLineLeaf =
        currentEnvelopeIdentity !== null &&
        currentEnvelopeIdentity.runId === input.runId &&
        (currentEnvelopeIdentity.round !== input.round ||
          currentEnvelopeIdentity.requestId !== input.requestId);
      const hasStableAssistantLeaf =
        Number.isSafeInteger(baselineAssistantMessageCount) &&
        state.assistantMessageCount === baselineAssistantMessageCount &&
        state.lastMessageRole === "assistant";
      const branchLeafMismatchDetected =
        baselineLoaded &&
        !state.isAnswering &&
        requestMessageFound !== true &&
        !hasExactCurrentEnvelope &&
        hasAggregatePostBaselineUserCount &&
        state.lastMessageRole === "assistant" &&
        (hasOlderCueLineLeaf || hasStableAssistantLeaf);
    const currentRequestCorrelated =
      requestMessageFound === true ||
      hasExactCurrentEnvelope ||
      (hasReliablePostClickUserTurn &&
        state.responseFailureFoundBy === "conversation_turn") ||
      (hasReliablePostClickUserTurn && !branchLeafMismatchDetected);
      const exactDeliveryTimeoutRetrySurface =
        state.deliveryFailure?.code === CHATGPT_DELIVERY_TIMEOUT_CODE &&
        state.deliveryFailure.message === CHATGPT_DELIVERY_TIMEOUT_MESSAGE &&
        state.deliveryFailure.retryActionAvailable === true &&
        state.deliveryFailureFoundBy === "conversation_turn";
      const deliveryFailureRequestCorrelated =
        currentRequestCorrelated ||
        (hasReliablePostClickUserTurn && exactDeliveryTimeoutRetrySurface) ||
        (input.manualSendConfirmed === true && hasReliablePostClickUserTurn);

      const deliveryFailureCorrelated =
        baselineLoaded &&
        deliveryFailureRequestCorrelated &&
        state.deliveryFailure !== undefined &&
        state.deliveryFailure !== null &&
        state.isAnswering === false &&
        state.lastMessageRole === "assistant" &&
        composerState.state === "empty" &&
        composerState.inlineTextLength === 0 &&
        composerState.attachmentCount === 0 &&
        composerState.pastedTextAttachmentPresent !== true &&
        composerState.sendButtonEnabled === false;
      if (deliveryFailureCorrelated) {
        this.#clearPendingObservation(input);
        return { status: "delivery_failed", evidence };
      }
      const responseFailureCorrelated =
        baselineLoaded &&
        currentRequestCorrelated &&
        state.responseFailure?.code === CHATGPT_THINKING_FAILED_CODE &&
        state.responseFailure.message === CHATGPT_THINKING_FAILED_MESSAGE &&
        state.isAnswering === false &&
        state.lastMessageRole === "assistant" &&
        composerState.state === "empty" &&
        composerState.inlineTextLength === 0 &&
        composerState.attachmentCount === 0 &&
        composerState.pastedTextAttachmentPresent !== true &&
        composerState.sendButtonEnabled === false;
      if (responseFailureCorrelated) {
        this.#clearPendingObservation(input);
        return { status: "response_failed", evidence };
      }
      // The exact ChatGPT error text is not a controller response even when the
      // Retry action is unavailable or ambiguous. Keep observing, but never feed
      // the error string into the controller protocol repair path.
      if (state.deliveryFailure !== undefined && state.deliveryFailure !== null) {
        return pendingObservation();
      }
      if (state.responseFailure !== undefined && state.responseFailure !== null) {
        return pendingObservation();
      }

      const countDegradedExactEnvelope =
        !baselineLoaded &&
        (state.assistantTextSource === "accessibility_exact_envelope" ||
          (state.assistantTextSource === "message_dom" &&
            state.lastMessageRole === "assistant")) &&
        isProLabel(selectedModelLabel) &&
        hasExactCurrentEnvelope &&
        !state.isAnswering;
      if (countDegradedExactEnvelope) {
        const checkpointState = await withBrowserOperationTimeout(
          () => readPageChatState(tab),
          operationTimeoutMs,
          input.signal,
          () =>
            new CueLineError(
              "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
              `ChatGPT's submitted-turn checkpoint read did not finish within ${operationTimeoutMs} ms.`,
            ),
        );
        if (
          !sameChatGptConversationUrl(
            checkpointState.pageUrl,
            this.#conversationUrl!,
          )
        ) {
          throw new CueLineError(
            "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
            "The ChatGPT conversation changed after the exact controller response was read.",
          );
        }
        if (checkpointState.isAnswering) {
          return pendingObservation();
        }
        const completed: PageChatState = {
          ...state,
          pageUrl: checkpointState.pageUrl,
        };
        const turn = await this.#resultFromCompletedTurn(
          tab,
          selectedModelLabel,
          completed,
        );
        this.#clearPendingObservation(input);
        return {
          status: "response",
          turn,
          evidence,
          responseSource:
            state.assistantTextSource === "message_dom"
              ? "count_degraded_message_dom_exact_envelope"
              : "count_degraded_accessibility_exact_envelope",
        };
      }

      if (branchLeafMismatchDetected) {
        if (!branchSearchPerformed) {
          branchSearchPerformed = true;
          branchSearchEnvelope = await withBrowserOperationTimeout(
            () => readAccessibilityExactEnvelope(tab, expectedIdentity),
            operationTimeoutMs,
            input.signal,
            () =>
              new CueLineError(
                "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
                `ChatGPT's response-branch envelope scan did not finish within ${operationTimeoutMs} ms.`,
              ),
          );
        }
        evidence.branchLeafMismatch = {
          code: "CONTROLLER_OBSERVATION_BRANCH_LEAF_MISMATCH",
          expectedRound: input.round,
          expectedRequestId: input.requestId,
          observedRunId: currentEnvelopeIdentity?.runId ?? null,
          observedRound: currentEnvelopeIdentity?.round ?? null,
          observedRequestId: currentEnvelopeIdentity?.requestId ?? null,
          branchSearchPerformed,
          branchSearchSource: "accessibility_snapshot",
          branchSearchFoundExactEnvelope: branchSearchEnvelope !== null,
          branchLocalUserMessageCount: baseline,
        };
        if (branchSearchEnvelope === null) {
          if (input.emptyComposerNotSentRecovery === true && notSentCandidate) {
            this.#clearPendingObservation(input);
            return { status: "definitely_not_sent", evidence };
          }
          return this.#pendingObservation(
            input,
            evidence,
            pendingSignature,
            currentEnvelopeIdentity === null
              ? `branch_leaf_mismatch: assistant count remains baseline ${baselineAssistantMessageCount ?? "unknown"} while aggregate user count increased and round ${input.round} (${input.requestId}) is absent`
              : `branch_leaf_mismatch: assistant leaf holds round ${currentEnvelopeIdentity.round} (${currentEnvelopeIdentity.requestId}) while round ${input.round} (${input.requestId}) has no readable response branch`,
          );
        }
        return this.#pendingObservation(
          input,
          evidence,
          pendingSignature,
          `branch_leaf_mismatch: exact envelope for round ${input.round} (${input.requestId}) exists outside the current assistant leaf`,
        );
      }
      if (baselineLoaded && currentRequestCorrelated && !state.isAnswering) {
        const turn = await this.#readExistingTurn(input, false);
        if (turn === undefined) return pendingObservation();
        this.#clearPendingObservation(input);
        return { status: "response", turn, evidence };
      }
      if (baselineLoaded && (currentRequestCorrelated || state.isAnswering)) {
        return pendingObservation();
      }
      if (now >= deadline) {
        return lastEvidence === undefined
          ? { status: "pending" }
          : pendingObservation();
      }
      await delay(
        Math.min(this.#options.pollIntervalMs, Math.max(1, deadline - now)),
        input.signal,
      );
    }
  }

  async observeSubmittedTurn(
    input: BrowserTurnInput,
  ): Promise<BrowserSubmittedTurnObservation> {
    try {
      if (this.#conversationUrl === undefined) {
        throw new CueLineError(
          "CONTROLLER_RECONCILIATION_URL_REQUIRED",
          "CueLine needs the exact persisted ChatGPT conversation URL for submitted-turn recovery.",
        );
      }
      const tab = await this.#getTab();
      const reading = await readComposerModelReadingWhenReady(tab, input.signal);
      if (reading === null || !isConfirmedPro(reading)) {
        throw new CueLineError(
          "CONTROLLER_RECONCILIATION_MODEL_UNVERIFIED",
          "The existing conversation does not currently expose a Pro composer label; refusing submitted-turn recovery.",
        );
      }
      return await this.#observeSubmittedDelivery(tab, input, reading.label);
    } catch (error) {
      throw this.#reconciliationFailure(error, input);
    }
  }

  async retryDeliveryTimeout(
    input: BrowserDeliveryRetryInput,
    hooks: BrowserDeliveryRetryHooks = {},
  ): Promise<BrowserDeliveryRetryResult> {
    try {
      throwIfCancelled(input.signal);
      if (
        this.#conversationUrl === undefined ||
        !sameChatGptConversationUrl(
          this.#conversationUrl,
          input.expectedConversationUrl,
        )
      ) {
        throw new CueLineError(
          "CONTROLLER_DELIVERY_TIMEOUT_CONVERSATION_MISMATCH",
          "The one-shot Retry authorization does not match this adapter's exact ChatGPT conversation.",
        );
      }
      if (!/^[0-9a-f]{64}$/.test(input.deliveryFailureEvidenceHash)) {
        throw new CueLineError(
          "CONTROLLER_DELIVERY_TIMEOUT_EVIDENCE_MISMATCH",
          "The one-shot Retry authorization is missing a valid delivery-timeout evidence hash.",
        );
      }
      if (hooks.onBeforeRetryClick === undefined) {
        throw new CueLineError(
          "CONTROLLER_DELIVERY_TIMEOUT_CHECKPOINT_REQUIRED",
          "A durable one-shot consumption checkpoint is required before clicking Retry.",
        );
      }
      const baselineUserMessageCount = input.baselineUserMessageCount;
      if (
        !Number.isSafeInteger(baselineUserMessageCount) ||
        (baselineUserMessageCount ?? -1) < 0
      ) {
        throw new CueLineError(
          "CONTROLLER_DELIVERY_TIMEOUT_BASELINE_REQUIRED",
          "The one-shot Retry requires the original durable user-message baseline.",
        );
      }
      const tab = await this.#getTab();
      const selectedModelLabel = await readComposerModelLabelWhenReady(
        tab,
        input.signal,
      );
      const operationTimeoutMs = Math.min(
      this.#options.browserOperationTimeoutMs,
        this.#options.timeoutMs,
      );
      const expectedIdentity: ExpectedControllerIdentity = {
        runId: input.runId,
        round: input.round,
        requestId: input.requestId,
      };
      const readRetrySnapshot = async (
        stage: "preclick" | "post_checkpoint",
      ): Promise<{
        state: PageChatState;
        composerState: PageComposerState;
        observedUserMessageCount: number | null;
        requestMessageFound: boolean | null;
        evidence: BrowserSubmittedTurnEvidence;
      }> => {
        const readCode =
          stage === "preclick"
            ? "CONTROLLER_DELIVERY_TIMEOUT_PRECLICK_READ_TIMEOUT"
            : "CONTROLLER_DELIVERY_TIMEOUT_POSTCHECKPOINT_READ_TIMEOUT";
        const readLabel =
          stage === "preclick"
            ? "before Retry"
            : "after authorization consumption";
        const state = await withBrowserOperationTimeout(
          () => readPageChatState(tab, expectedIdentity, input.prompt),
          operationTimeoutMs,
          input.signal,
          () =>
            new CueLineError(
              readCode,
              `The delivery-timeout state could not be revalidated ${readLabel}; no click was attempted.`,
            ),
        );
        const composerState = await withBrowserOperationTimeout(
          () => readPageComposerState(tab, input.prompt, SEND_BUTTON_NAMES),
          operationTimeoutMs,
          input.signal,
          () =>
            new CueLineError(
              readCode,
              `The composer could not be revalidated ${readLabel}; no click was attempted.`,
            ),
        );
        const observedUserMessageCount = Number.isSafeInteger(state.userMessageCount)
          ? state.userMessageCount!
          : null;
        const requestMessageFound =
          state.requestMessageFound ??
          (state.lastUserText !== null &&
            (normalizedMessageText(state.lastUserText) ===
              normalizedMessageText(input.prompt) ||
              state.lastUserText.includes(input.requestId)));
        const evidence: BrowserSubmittedTurnEvidence = {
          conversationUrl: state.pageUrl,
          selectedModelLabel,
          hydrated:
            observedUserMessageCount !== null &&
            (baselineUserMessageCount! > 0 || observedUserMessageCount > 0),
          baselineUserMessageCount: baselineUserMessageCount!,
          observationBaselineUserMessageCount: baselineUserMessageCount!,
          observedUserMessageCount,
          countRegressionDetected:
            observedUserMessageCount !== null &&
            observedUserMessageCount < baselineUserMessageCount!,
          requestMessageFound,
          requestMessageFoundBy: state.requestMessageFoundBy ?? null,
          requestMessageScanComplete: state.requestMessageScanComplete === true,
          accessibilityRequestIdFound: null,
          ...(state.assistantTextFoundBy === undefined
            ? {}
            : { assistantTextFoundBy: state.assistantTextFoundBy }),
          isAnswering: state.isAnswering,
          composerPromptState: composerState.state,
          composerAttachmentCount: composerState.attachmentCount,
          composerPastedTextAttachmentPresent:
            composerState.pastedTextAttachmentPresent === true,
          composerSendButtonEnabled: composerState.sendButtonEnabled,
          assistantMessageCount: state.assistantMessageCount,
          lastMessageRole: state.lastMessageRole,
          ...(state.deliveryFailure === undefined || state.deliveryFailure === null
            ? {}
            : {
                deliveryFailure: {
                  code: CHATGPT_DELIVERY_TIMEOUT_CODE,
                  message: CHATGPT_DELIVERY_TIMEOUT_MESSAGE,
                  assistantTextHash: commandHash(
                    normalizedMessageText(state.assistantText),
                  ),
                  retryActionAvailable:
                    state.deliveryFailure.retryActionAvailable === true,
                },
              }),
        };
        return {
          state,
          composerState,
          observedUserMessageCount,
          requestMessageFound,
          evidence,
        };
      };
      const responseBeforeRetry = async (
        snapshot: Awaited<ReturnType<typeof readRetrySnapshot>>,
        authorizationConsumed: boolean,
      ): Promise<BrowserDeliveryRetryResult | undefined> => {
        if (
          !sameChatGptConversationUrl(
            snapshot.state.pageUrl,
            input.expectedConversationUrl,
          )
        ) return undefined;
        const exactResponseAvailable =
          hasExactControllerEnvelopeIdentity(
            snapshot.state.assistantText,
            expectedIdentity,
          ) && snapshot.state.lastMessageRole === "assistant";
        if (snapshot.state.isAnswering) {
          this.#clearPendingObservation(input);
          return {
            status: "response_started",
            evidence: snapshot.evidence,
            authorizationConsumed,
          };
        }
        if (!exactResponseAvailable) return undefined;
        if (!isProLabel(selectedModelLabel)) {
          throw new CueLineError(
            "PRO_MODEL_MISMATCH",
            "A controller response appeared before Retry, but the composer no longer proves Pro; no Retry click was attempted.",
          );
        }
        const turn = await this.#resultFromCompletedTurn(
          tab,
          selectedModelLabel,
          snapshot.state,
        );
        this.#clearPendingObservation(input);
        return {
          status: "response",
          evidence: snapshot.evidence,
          turn,
          authorizationConsumed,
        };
      };

      const preClick = await readRetrySnapshot("preclick");
      const responseAlreadyAvailable = await responseBeforeRetry(
        preClick,
        false,
      );
      if (responseAlreadyAvailable !== undefined) return responseAlreadyAvailable;
      const {
        state,
        composerState,
        observedUserMessageCount,
        requestMessageFound,
        evidence,
      } = preClick;
      const evidenceHash = deliveryTimeoutEvidenceHash(evidence);
      const exactSubmittedTurnStillFailed =
        sameChatGptConversationUrl(state.pageUrl, input.expectedConversationUrl) &&
        isProLabel(selectedModelLabel) &&
        evidence.hydrated &&
        evidence.countRegressionDetected !== true &&
        (requestMessageFound === true ||
          observedUserMessageCount === baselineUserMessageCount! + 1) &&
        state.isAnswering === false &&
        state.lastMessageRole === "assistant" &&
        evidence.deliveryFailure?.code === CHATGPT_DELIVERY_TIMEOUT_CODE &&
        evidence.deliveryFailure.retryActionAvailable === true &&
        composerState.state === "empty" &&
        composerState.inlineTextLength === 0 &&
        composerState.attachmentCount === 0 &&
        composerState.pastedTextAttachmentPresent !== true &&
        composerState.sendButtonEnabled === false;
      if (
        !exactSubmittedTurnStillFailed ||
        evidenceHash !== input.deliveryFailureEvidenceHash
      ) {
        throw new CueLineError(
          "CONTROLLER_DELIVERY_TIMEOUT_EVIDENCE_MISMATCH",
          "The current DOM no longer matches the exact authorized delivery-timeout evidence; no Retry click was attempted.",
          {
            details: {
              request_id: input.requestId,
              expected_evidence_hash: input.deliveryFailureEvidenceHash,
              observed_evidence_hash: evidenceHash,
            },
          },
        );
      }
      const targetEvidence = await withBrowserOperationTimeout(
        () => inspectDeliveryTimeoutRetryButton(tab),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_DELIVERY_TIMEOUT_RETRY_TARGET_TIMEOUT",
            "The Retry target could not be inspected before the one-shot click.",
          ),
      );
      if (
        targetEvidence === undefined ||
        targetEvidence.targetKind !== "coordinate" ||
        targetEvidence.elementFromPointMatchesButton !== true
      ) {
        throw new CueLineError(
          "CONTROLLER_DELIVERY_TIMEOUT_RETRY_TARGET_UNVERIFIED",
          "The last timed-out assistant turn does not expose exactly one verified Retry button; no click was attempted.",
        );
      }
      await hooks.onBeforeRetryClick({ evidence, evidenceHash, targetEvidence });
      const commitResult = await withBrowserOperationTimeout(
        () =>
          commitDeliveryTimeoutRetry(tab, {
            expectedPageUrl: state.pageUrl,
            expectedAssistantText: state.assistantText,
            expectedUserMessageCount: observedUserMessageCount!,
            expectedAssistantMessageCount: state.assistantMessageCount,
            expectedTarget: targetEvidence,
            sendButtonNames: SEND_BUTTON_NAMES,
          }),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_DELIVERY_TIMEOUT_RETRY_COMMIT_TIMEOUT",
            "The atomic Retry guard did not finish after authorization consumption; the click outcome is ambiguous and the grant remains consumed.",
          ),
      );
      if (commitResult.status === "not_clicked") {
        const afterSkip = await readRetrySnapshot("post_checkpoint");
        const responseWonRace = await responseBeforeRetry(afterSkip, true);
        if (responseWonRace !== undefined) return responseWonRace;
        this.#clearPendingObservation(input);
        return {
          status: "not_clicked",
          evidence: afterSkip.evidence,
          authorizationConsumed: true,
          reason: commitResult.reason,
        };
      }
      await tab.playwright.waitForTimeout(100);
      const postClick = await withBrowserOperationTimeout(
        () => readPageChatState(tab, expectedIdentity, input.prompt),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_DELIVERY_TIMEOUT_POSTCLICK_READ_TIMEOUT",
            "Retry was clicked once, but its result could not be read; CueLine will only observe on the next continuation.",
          ),
      ).catch(() => undefined);
      const submitted =
        postClick !== undefined &&
        sameChatGptConversationUrl(
          postClick.pageUrl,
          input.expectedConversationUrl,
        ) &&
        (postClick.isAnswering ||
          postClick.deliveryFailure === null ||
          postClick.deliveryFailure === undefined ||
          normalizedMessageText(postClick.assistantText) !==
            normalizedMessageText(state.assistantText));
      this.#clearPendingObservation(input);
      return {
        status: submitted ? "submitted" : "possibly_started",
        evidence,
      };
    } catch (error) {
      throw this.#reconciliationFailure(error, input);
    }
  }

  async #readStableControllerEnvelopeState(
    tab: IabTab,
    expectedConversationUrl: string,
    expectedIdentity: ExpectedControllerIdentity,
    operationTimeoutMs: number,
    readTimeoutMessage: string,
    signal?: AbortSignal,
  ): Promise<{ status: "stable"; state: PageChatState } | { status: "pending"; state: PageChatState }> {
    const deadline = Date.now() + this.#options.timeoutMs;
    let previousSignature: string | undefined;
    let previousEnvelope: boolean | undefined;
    let stableSince = 0;
    let lastState: PageChatState | undefined;
    const readState = (timeoutMs: number) =>
      withBrowserOperationTimeout(
        () => readPageChatState(tab, expectedIdentity),
        timeoutMs,
        signal,
        () =>
          new CueLineError(
            "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
            readTimeoutMessage,
          ),
      );

    for (;;) {
      throwIfCancelled(signal);
      const remainingMs = Math.max(1, deadline - Date.now());
      const state = await readState(Math.min(operationTimeoutMs, remainingMs));
      lastState = state;
      if (!sameChatGptConversationUrl(state.pageUrl, expectedConversationUrl)) {
        throw new CueLineError(
          "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
          "Misdirected recovery evidence was read from a different ChatGPT conversation DOM.",
        );
      }
      const exactEnvelopeFound = hasExactControllerEnvelopeIdentity(
        state.assistantText,
        expectedIdentity,
      );
      const signature = JSON.stringify({
        assistantText: state.assistantText,
        assistantMessageCount: state.assistantMessageCount,
        assistantModelSlug: state.assistantModelSlug,
        isAnswering: state.isAnswering,
        userMessageCount: state.userMessageCount ?? null,
        lastUserText: state.lastUserText,
        lastMessageRole: state.lastMessageRole,
      });
      if (
        state.assistantMessageCount > 0 &&
        signature === previousSignature &&
        exactEnvelopeFound === previousEnvelope &&
        Date.now() - stableSince >= this.#options.stableMs
      ) {
        return { status: "stable", state };
      }
      if (
        signature !== previousSignature ||
        exactEnvelopeFound !== previousEnvelope
      ) {
        previousSignature = signature;
        previousEnvelope = exactEnvelopeFound;
        stableSince = Date.now();
      }
      const now = Date.now();
      if (now >= deadline) return { status: "pending", state };
      await delay(
        Math.min(
          this.#options.pollIntervalMs,
          Math.max(1, deadline - now),
        ),
        signal,
      );
    }
  }

  async observeMisdirectedTurn(
    input: BrowserMisdirectedTurnObservationInput,
  ): Promise<BrowserMisdirectedTurnObservation> {
    try {
      const browser = await this.#getBrowser();
      const operationTimeoutMs = Math.min(
      this.#options.browserOperationTimeoutMs,
        this.#options.timeoutMs,
      );
      const currentIdentity: ExpectedControllerIdentity = {
        runId: input.runId,
        round: input.round,
        requestId: input.requestId,
      };
      const priorIdentity: ExpectedControllerIdentity = {
        runId: input.runId,
        round: input.expectedPriorRound,
        requestId: input.expectedPriorRequestId,
      };

      const misdirectedTab = await browser.tabs.new();
      await withBrowserOperationTimeout(
        () => misdirectedTab.goto(input.misdirectedConversationUrl),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
            `ChatGPT's misdirected conversation navigation did not finish within ${operationTimeoutMs} ms.`,
          ),
      );
      const misdirectedRead = await this.#readStableControllerEnvelopeState(
        misdirectedTab,
        input.misdirectedConversationUrl,
        currentIdentity,
        operationTimeoutMs,
        `ChatGPT's misdirected conversation read did not finish within ${operationTimeoutMs} ms.`,
        input.signal,
      );
      const misdirectedState = misdirectedRead.state;

      const boundTab = await browser.tabs.new();
      await withBrowserOperationTimeout(
        () => boundTab.goto(input.expectedConversationUrl),
        operationTimeoutMs,
        input.signal,
        () =>
          new CueLineError(
            "CONTROLLER_RECONCILIATION_READ_TIMEOUT",
            `ChatGPT's bound conversation navigation did not finish within ${operationTimeoutMs} ms.`,
          ),
      );
      const selectedModelLabel = await readComposerModelLabelWhenReady(
        boundTab,
        input.signal,
      );
      const boundRead = await this.#readStableControllerEnvelopeState(
        boundTab,
        input.expectedConversationUrl,
        priorIdentity,
        operationTimeoutMs,
        `ChatGPT's bound conversation read did not finish within ${operationTimeoutMs} ms.`,
        input.signal,
      );
      const boundState = boundRead.state;

      const exactEnvelopeFound = hasExactControllerEnvelopeIdentity(
        misdirectedState.assistantText,
        currentIdentity,
      );
      const priorEnvelopeFound = hasExactControllerEnvelopeIdentity(
        boundState.assistantText,
        priorIdentity,
      );
      const requestMessageFound =
        boundState.lastUserText !== null &&
        (normalizedMessageText(boundState.lastUserText) ===
          normalizedMessageText(input.prompt) ||
          boundState.lastUserText.includes(input.requestId));
      const evidence = {
        misdirectedConversationUrl: input.misdirectedConversationUrl,
        boundConversationUrl: input.expectedConversationUrl,
        selectedModelLabel,
        misdirected: {
          pageUrl: misdirectedState.pageUrl,
          isAnswering: misdirectedState.isAnswering,
          assistantMessageCount: misdirectedState.assistantMessageCount,
          exactEnvelopeFound,
        },
        bound: {
          pageUrl: boundState.pageUrl,
          isAnswering: boundState.isAnswering,
          userMessageCount: boundState.userMessageCount ?? null,
          assistantMessageCount: boundState.assistantMessageCount,
          requestMessageFound,
          priorEnvelopeFound,
        },
      };
      const confirmed =
        misdirectedRead.status === "stable" &&
        boundRead.status === "stable" &&
        exactEnvelopeFound &&
        !misdirectedState.isAnswering &&
        requestMessageFound === false &&
        priorEnvelopeFound &&
        !boundState.isAnswering;
      return {
        status: confirmed ? "confirmed" : "pending",
        evidence,
      };
    } catch (error) {
      throw this.#reconciliationFailure(error, input);
    }
  }

  async #readExistingTurn(
    input: BrowserTurnInput,
    waitForCompletion: boolean,
  ): Promise<ControllerTurn | undefined> {
    throwIfCancelled(input.signal);
    if (this.#conversationUrl === undefined) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_URL_REQUIRED",
        "CueLine needs the exact persisted ChatGPT conversation URL to recover without sending.",
        {
          details: {
            stage: "reconciling",
            submission_state: "possibly_sent",
            request_id: input.requestId,
          },
        },
      );
    }
    const tab = await this.#getTab();
    throwIfCancelled(input.signal);
    const selectedModelLabel = await readComposerModelLabelWhenReady(tab, input.signal);
    if (!isProLabel(selectedModelLabel)) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_MODEL_UNVERIFIED",
        "The existing conversation does not currently expose a Pro composer label; refusing to import the response without both model checks.",
      );
    }
    const allowVisiblePromptMismatch =
      input.manualSendConfirmed === true || input.attachmentPromptExpected === true;
    const baselineAssistantMessageCount =
      typeof input.baselineAssistantMessageCount === "number" &&
      Number.isSafeInteger(input.baselineAssistantMessageCount) &&
      input.baselineAssistantMessageCount >= 0
        ? input.baselineAssistantMessageCount
        : undefined;
    const expectedIdentity: ExpectedControllerIdentity = {
      runId: input.runId, round: input.round, requestId: input.requestId,
    };
    const completed = waitForCompletion
      ? await this.#waitForRecoveredCompletion(
          tab,
          input.prompt,
          allowVisiblePromptMismatch,
          input.manualSendConfirmed === true,
          baselineAssistantMessageCount,
          this.#conversationUrl,
          expectedIdentity,
          input.signal,
        )
      : await this.#observeRecoveredCompletion(
          tab,
          input.prompt,
          allowVisiblePromptMismatch,
          input.manualSendConfirmed === true,
          baselineAssistantMessageCount,
          this.#conversationUrl,
          expectedIdentity,
          input.signal,
        );
    if (completed === undefined) return undefined;
    const durableSubmittedExactResponse =
      input.durableSubmittedCheckpoint === true &&
      hasExactControllerEnvelopeIdentity(completed.assistantText, expectedIdentity);
    if (
      input.notSentRecovery !== undefined &&
      input.manualSendConfirmed !== true &&
      !durableSubmittedExactResponse &&
      (completed.userMessageCount ?? 0) >
        (input.notSentRecovery.aggregateUserMessageCount ??
          input.notSentRecovery.baselineUserMessageCount) +
          1
    ) {
      throw new CueLineError(
        "CONTROLLER_NOT_SENT_CONFIRMATION_CONFLICT",
        "The abandoned controller message appeared during retry recovery; freezing the run.",
        {
          details: {
            stage: "reconciling_retry",
            submission_state: "possibly_sent",
            abandoned_request_id: input.notSentRecovery.abandonedRequestId,
            baseline_user_message_count:
              input.notSentRecovery.baselineUserMessageCount,
            observed_user_message_count: completed.userMessageCount ?? 0,
          },
        },
      );
    }
    const recoveredUrl = (await tab.url()) ?? "";
    if (!sameChatGptConversationUrl(recoveredUrl, this.#conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_RECONCILIATION_CONVERSATION_MISMATCH",
        "The recovered response is no longer on the exact persisted ChatGPT conversation URL.",
      );
    }
    const turn = await this.#resultFromCompletedTurn(tab, selectedModelLabel, completed);
    return completed.assistantTextSource === "accessibility_exact_envelope" &&
      hasExactControllerEnvelopeIdentity(completed.assistantText, expectedIdentity)
      ? { ...turn, responseSource: "count_degraded_accessibility_exact_envelope" }
      : turn;
  }

  #reconciliationFailure(error: unknown, input: BrowserTurnInput): CueLineError {
    const message = error instanceof Error ? error.message : String(error);
    const existingDetails =
      error instanceof CueLineError &&
      typeof error.details === "object" &&
      error.details !== null &&
      !Array.isArray(error.details)
        ? (error.details as Record<string, unknown>)
        : {};
    return new CueLineError(
      error instanceof CueLineError ? error.code : "IAB_RECONCILIATION_FAILED",
      message,
      {
        cause: error,
        details: {
          ...existingDetails,
          stage: "reconciling",
          submission_state: "possibly_sent",
          request_id: input.requestId,
        },
      },
    );
  }

  async observeTurn(input: BrowserTurnInput): Promise<ControllerTurn | undefined> {
    try {
      return await this.#readExistingTurn(input, false);
    } catch (error) {
      throw this.#reconciliationFailure(error, input);
    }
  }

  async recoverTurn(input: BrowserTurnInput): Promise<ControllerTurn> {
    try {
      const turn = await this.#readExistingTurn(input, true);
      if (turn === undefined) throw new Error("IAB_RECOVERY_RETURNED_WITHOUT_RESPONSE");
      return turn;
    } catch (error) {
      throw this.#reconciliationFailure(error, input);
    }
  }

  async openNewConversation(
    input: BrowserNewConversationInput,
  ): Promise<BrowserNewConversationEvidence> {
    throwIfCancelled(input.signal);
    if (!isConversationUrl(input.predecessorConversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ROTATION_URL_REQUIRED",
        "CueLine rotation requires the exact predecessor ChatGPT /c/<conversation-id> URL.",
      );
    }
    if (
      this.#conversationUrl !== undefined &&
      !sameChatGptConversationUrl(
        this.#conversationUrl,
        input.predecessorConversationUrl,
      )
    ) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ROTATION_MISMATCH",
        "The browser adapter is not bound to the predecessor conversation requested for rotation.",
      );
    }
    const browser = await this.#getBrowser();
    const predecessorTab =
      this.#conversationUrl === undefined
        ? await acquireChatGptTab(browser, input.predecessorConversationUrl)
        : await this.#getTab();
    const predecessorUrl = (await predecessorTab.url()) ?? "";
    if (
      !sameChatGptConversationUrl(
        predecessorUrl,
        input.predecessorConversationUrl,
      )
    ) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ROTATION_MISMATCH",
        "The active browser tab no longer matches the predecessor conversation.",
      );
    }
    const predecessorState = await readPageChatState(predecessorTab);
    if (predecessorState.isAnswering) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ROTATION_PRO_ACTIVE",
        "ChatGPT Pro is still answering in the predecessor conversation.",
      );
    }
    throwIfCancelled(input.signal);
    const successorTab = await browser.tabs.new();
    await successorTab.goto(CHATGPT_URL);
    this.#tab = successorTab;
    this.#conversationUrl = undefined;
    return {
      predecessorConversationUrl: input.predecessorConversationUrl,
      openedUrl: CHATGPT_URL,
    };
  }

  async pinConversation(
    input: BrowserConversationPinInput,
  ): Promise<BrowserConversationPinEvidence> {
    throwIfCancelled(input.signal);
    if (!isConversationUrl(input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_PIN_URL_REQUIRED",
        "Pinning requires one exact ChatGPT /c/<conversation-id> URL.",
      );
    }
    if (
      this.#conversationUrl !== undefined &&
      !sameChatGptConversationUrl(this.#conversationUrl, input.conversationUrl)
    ) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_PIN_MISMATCH",
        "The pin request does not match the adapter's bound controller conversation.",
      );
    }
    this.#conversationUrl = input.conversationUrl;
    const tab = await this.#getTab();
    const pageUrl = (await tab.url()) ?? "";
    if (!sameChatGptConversationUrl(pageUrl, input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_PIN_MISMATCH",
        "The active ChatGPT tab is not the controller conversation to pin.",
      );
    }
    if (!tab.playwright.locator) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_PIN_UNAVAILABLE",
        "The browser cannot locate ChatGPT's conversation options button.",
      );
    }
    const optionsButton = tab.playwright.locator(CONVERSATION_OPTIONS_SELECTOR);
    if (!(await isActionableLocator(optionsButton))) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_PIN_UNAVAILABLE",
        "ChatGPT's conversation options button is missing, hidden, disabled, or ambiguous.",
      );
    }
    await optionsButton.click({ timeoutMs: 10_000 });
    const alreadyPinned = await findUniqueLocator(
      tab,
      "menuitem",
      UNPIN_MENUITEM_NAMES,
    );
    if (alreadyPinned && (await isActionableLocator(alreadyPinned))) {
      return {
        conversationUrl: input.conversationUrl,
        proof: "unpin_menuitem_observed",
        result: "already_pinned",
      };
    }
    const pinItem = await findUniqueLocator(tab, "menuitem", PIN_MENUITEM_NAMES);
    if (!pinItem || !(await isActionableLocator(pinItem))) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_PIN_UNAVAILABLE",
        "ChatGPT's Pin chat menu item is missing, hidden, disabled, or ambiguous.",
      );
    }
    const finalPageUrl = (await tab.url()) ?? "";
    if (!sameChatGptConversationUrl(finalPageUrl, input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_PIN_MISMATCH",
        "The ChatGPT page changed before Pin chat click.",
      );
    }
    throwIfCancelled(input.signal);
    let clickFailure: unknown;
    try {
      await pinItem.click({ timeoutMs: 10_000 });
    } catch (error) {
      clickFailure = error;
    }
    const deadline = Date.now() + Math.min(this.#options.timeoutMs, PIN_PROOF_TIMEOUT_MS);
    let proofMenuReopened = false;
    while (true) {
      throwIfCancelled(input.signal);
      const currentUrl = (await tab.url().catch(() => undefined)) ?? "";
      if (!sameChatGptConversationUrl(currentUrl, input.conversationUrl)) {
        throw new CueLineError(
          "CONTROLLER_CONVERSATION_PIN_MISMATCH",
          "The ChatGPT page changed while verifying Pin chat.",
          { cause: clickFailure },
        );
      }
      const unpinItem = await findUniqueLocator(
        tab,
        "menuitem",
        UNPIN_MENUITEM_NAMES,
      );
      if (unpinItem && (await isActionableLocator(unpinItem))) {
        return {
          conversationUrl: input.conversationUrl,
          proof: "unpin_menuitem_observed",
          result: "pinned",
        };
      }
      if (!proofMenuReopened && (await isActionableLocator(optionsButton))) {
        await optionsButton.click({ timeoutMs: 10_000 });
        proofMenuReopened = true;
        continue;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await tab.playwright.waitForTimeout(
        Math.min(this.#options.pollIntervalMs, remainingMs),
      );
    }
    throw new CueLineError(
      "CONTROLLER_CONVERSATION_PIN_UNVERIFIED",
      "ChatGPT did not expose proof the controller conversation is pinned.",
      { cause: clickFailure },
    );
  }

  async archiveConversation(
    input: BrowserConversationArchiveInput,
    hooks: BrowserConversationArchiveHooks = {},
  ): Promise<BrowserConversationArchiveEvidence> {
    throwIfCancelled(input.signal);
    if (!isConversationUrl(input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_URL_REQUIRED",
        "Archiving requires one exact ChatGPT /c/<conversation-id> URL.",
      );
    }
    if (
      this.#conversationUrl !== undefined &&
      !sameChatGptConversationUrl(this.#conversationUrl, input.conversationUrl)
    ) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_MISMATCH",
        "The archive request does not match the adapter's bound controller conversation.",
      );
    }
    this.#conversationUrl = input.conversationUrl;
    const tab = await this.#getTab();
    const pageUrl = (await tab.url()) ?? "";
    if (!sameChatGptConversationUrl(pageUrl, input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_MISMATCH",
        "The active ChatGPT tab is not the completed controller conversation.",
      );
    }
    const pageState = await readPageChatState(tab);
    if (!sameChatGptConversationUrl(pageState.pageUrl, input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_MISMATCH",
        "The ChatGPT page changed before archive controls could be opened.",
      );
    }
    if (pageState.isAnswering) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_PRO_ACTIVE",
        "ChatGPT Pro is still answering. Refusing to open or archive the conversation.",
      );
    }
    if (!tab.playwright.locator) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_UNAVAILABLE",
        "The browser cannot locate ChatGPT's conversation options button.",
      );
    }
    const optionsButton = tab.playwright.locator(CONVERSATION_OPTIONS_SELECTOR);
    if (!(await isActionableLocator(optionsButton))) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_UNAVAILABLE",
        "ChatGPT's conversation options button is missing, hidden, disabled, or ambiguous.",
      );
    }
    await optionsButton.click({ timeoutMs: 10_000 });
    const archiveItem = await findUniqueLocator(
      tab,
      "menuitem",
      ARCHIVE_MENUITEM_NAMES,
    );
    if (!archiveItem || !(await isActionableLocator(archiveItem))) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_UNAVAILABLE",
        "ChatGPT's Archive menu item is missing, hidden, disabled, or ambiguous.",
      );
    }
    const finalPageState = await readPageChatState(tab);
    if (!sameChatGptConversationUrl(finalPageState.pageUrl, input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_MISMATCH",
        "The ChatGPT page changed before the archive click. Refusing to archive another conversation.",
      );
    }
    if (finalPageState.isAnswering) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_PRO_ACTIVE",
        "ChatGPT Pro started answering before the archive click. Refusing to archive the conversation.",
      );
    }

    throwIfCancelled(input.signal);
    await hooks.onBeforeArchiveClick?.();
    throwIfCancelled(input.signal);
    const checkpointPageState = await readPageChatState(tab);
    if (!sameChatGptConversationUrl(checkpointPageState.pageUrl, input.conversationUrl)) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_MISMATCH",
        "The ChatGPT page changed during the archive checkpoint. Refusing to archive another conversation.",
      );
    }
    if (checkpointPageState.isAnswering) {
      throw new CueLineError(
        "CONTROLLER_CONVERSATION_ARCHIVE_PRO_ACTIVE",
        "ChatGPT Pro started answering during the archive checkpoint. Refusing to archive the conversation.",
      );
    }

    let clickFailure: unknown;
    try {
      await archiveItem.click({ timeoutMs: 10_000 });
    } catch (error) {
      clickFailure = error;
    }

    const deadline = Date.now() + Math.min(this.#options.timeoutMs, ARCHIVE_PROOF_TIMEOUT_MS);
    while (true) {
      throwIfCancelled(input.signal);
      const postActionUrl = (await tab.url().catch(() => undefined)) ?? "";
      if (
        postActionUrl.startsWith(CHATGPT_URL) &&
        !sameChatGptConversationUrl(postActionUrl, input.conversationUrl)
      ) {
        this.#tab = undefined;
        return {
          conversationUrl: input.conversationUrl,
          proof: "conversation_url_changed",
          postActionUrl,
        };
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await tab.playwright.waitForTimeout(
        Math.min(this.#options.pollIntervalMs, remainingMs),
      );
    }
    throw new CueLineError(
      "CONTROLLER_CONVERSATION_ARCHIVE_AMBIGUOUS",
      "ChatGPT did not expose durable proof that the controller conversation was archived. Refusing another archive click.",
      { cause: clickFailure },
    );
  }
}

export function createCodexIabAdapter(options: CodexIabAdapterOptions = {}): BrowserAdapter {
  return new CodexIabAdapter(options);
}
