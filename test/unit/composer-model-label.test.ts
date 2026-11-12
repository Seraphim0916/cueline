import assert from "node:assert/strict";
import test from "node:test";

import {
  findNodesByRole,
  parseAccessibilityTree,
} from "../../src/browser/claude-desktop/a11y-tree.js";
import {
  MODEL_PICKER_SELECTOR,
  composerModelLabelText,
  findSendButtonLocator,
  readComposerModelLabelInPage,
  type ComposerModelReading,
} from "../../src/browser/codex-iab/chatgpt-client.js";
import { SEND_BUTTON_NAMES } from "../../src/browser/codex-iab/selectors.js";

interface FakeButton {
  hidden?: boolean;
  innerText: string;
  ariaLabel: string | null;
}

/** zh-TW evidence from chatgpt-a11y-zhTW-pro.txt (2026-11-12): name says what it does, text carries the value. */
const EFFORT_BUTTON_LABEL = "選取 ChatGPT 模型";

function labelOn(buttons: FakeButton[]): string | null {
  return readingOn(buttons)?.label ?? null;
}

function readingOn(buttons: FakeButton[]): ComposerModelReading | null {
  const elements = buttons.map((button) => ({
    hidden: button.hidden === true,
    innerText: button.innerText,
    textContent: button.innerText,
    getAttribute(name: string) {
      return name === "aria-label" ? button.ariaLabel : null;
    },
    getClientRects() {
      return button.hidden === true ? [] : [{}];
    },
  }));
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const seen: string[] = [];
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      querySelectorAll(selector: string) {
        seen.push(selector);
        return elements;
      },
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      getComputedStyle: (element: { hidden: boolean }) =>
        element.hidden
          ? { display: "none", visibility: "hidden" }
          : { display: "block", visibility: "visible" },
    },
  });
  try {
    const label = readComposerModelLabelInPage({ modelPickerSelector: MODEL_PICKER_SELECTOR });
    assert.deepEqual(seen, [MODEL_PICKER_SELECTOR]);
    return label;
  } finally {
    for (const [name, descriptor] of [
      ["document", documentDescriptor],
      ["window", windowDescriptor],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

test("the picker selector keeps the legacy pill and adds the evidenced effort button", () => {
  assert.ok(MODEL_PICKER_SELECTOR.includes("button.__composer-pill"));
  assert.ok(MODEL_PICKER_SELECTOR.includes(`[aria-label="${EFFORT_BUTTON_LABEL}"]`));
  assert.ok(MODEL_PICKER_SELECTOR.includes('[aria-haspopup="menu"]'));
});

test("the effort button reads Pro from its visible value, not its accessible name", () => {
  assert.equal(labelOn([{ innerText: "推理強度\nPro", ariaLabel: EFFORT_BUTTON_LABEL }]), "Pro");
  assert.equal(labelOn([{ innerText: "推理強度 | Pro", ariaLabel: EFFORT_BUTTON_LABEL }]), "Pro");
});

test("readings say whether the value came from the effort button", () => {
  assert.deepEqual(readingOn([{ innerText: "推理強度\nPro", ariaLabel: EFFORT_BUTTON_LABEL }]), {
    label: "Pro",
    effort: true,
  });
  assert.deepEqual(readingOn([{ innerText: "Pro", ariaLabel: "Pro" }]), { label: "Pro", effort: false });
});

test("only an effort value of exactly Pro keeps the bare Pro text", () => {
  assert.equal(composerModelLabelText({ label: "Pro", effort: true }), "Pro");
  assert.equal(composerModelLabelText({ label: "Pro Standard", effort: true }), "推理強度 Pro Standard");
  assert.equal(composerModelLabelText({ label: "pro", effort: true }), "推理強度 pro");
  assert.equal(composerModelLabelText({ label: "中", effort: true }), "推理強度 中");
  // The legacy picker keeps its accepted names unchanged.
  assert.equal(composerModelLabelText({ label: "Pro Standard", effort: false }), "Pro Standard");
  assert.equal(composerModelLabelText(null), null);
});

test("a lower effort step is reported by name and is never Pro", () => {
  assert.equal(labelOn([{ innerText: "推理強度\n中", ariaLabel: EFFORT_BUTTON_LABEL }]), "中");
});

test("an effort button without a value gives no label", () => {
  assert.equal(labelOn([{ innerText: "推理強度", ariaLabel: EFFORT_BUTTON_LABEL }]), null);
  assert.equal(labelOn([{ innerText: "推理強度\nPro\n額外", ariaLabel: EFFORT_BUTTON_LABEL }]), null);
});

test("a hidden duplicate picker is ignored, two visible pickers are not one", () => {
  assert.equal(
    labelOn([
      { innerText: "推理強度\nPro", ariaLabel: EFFORT_BUTTON_LABEL },
      { hidden: true, innerText: "選取推理強度GPT-6 Astra高", ariaLabel: EFFORT_BUTTON_LABEL },
    ]),
    "Pro",
  );
  assert.equal(
    labelOn([
      { innerText: "推理強度\nPro", ariaLabel: EFFORT_BUTTON_LABEL },
      { innerText: "推理強度\nPro", ariaLabel: EFFORT_BUTTON_LABEL },
    ]),
    null,
  );
});

test("the legacy pill still reads its model from the accessible name", () => {
  assert.equal(labelOn([{ innerText: "Pro", ariaLabel: "Pro" }]), "Pro");
  assert.equal(labelOn([{ innerText: "Instant", ariaLabel: "Instant" }]), "Instant");
  assert.equal(labelOn([{ innerText: "GPT-6", ariaLabel: EFFORT_BUTTON_LABEL }]), null);
});

/** zh-TW send button reported from a live ChatGPT page on 2026-11-12 (chatgpt-a11y-zhTW-pro.txt). */
const SEND_TREE = `button "新增檔案和更多內容" [ref_1] type="button"
button "選取 ChatGPT 模型" [ref_2] type="button"
button "聽寫" [ref_3] type="button"
button "傳送" [ref_4] type="submit"`;

function sendMatches(tree: string): number[] {
  const nodes = parseAccessibilityTree(tree);
  return SEND_BUTTON_NAMES.map((name) => findNodesByRole(nodes, "button", name).length);
}

test("the zh-TW send button 傳送 resolves exactly once", () => {
  const counts = sendMatches(SEND_TREE);
  assert.equal(counts.filter((count) => count === 1).length, 1);
  assert.equal(counts[SEND_BUTTON_NAMES.indexOf("傳送")], 1);
});

test("two 傳送 buttons are never a unique send button", () => {
  const counts = sendMatches(`button "傳送" [ref_1] type="submit"\nbutton "傳送" [ref_2] type="submit"`);
  assert.ok(counts.every((count) => count !== 1));
});

test("a button that only contains 傳送 is not taken as the send button", () => {
  const counts = sendMatches(`button "傳送檔案" [ref_1]\nbutton "已傳送" [ref_2]`);
  assert.ok(counts.every((count) => count === 0));
});

test("the longer localized send names are tried before 傳送", () => {
  assert.equal(SEND_BUTTON_NAMES.at(-1), "傳送");
});

/**
 * Codex's native getByRole: substring match unless exact (browser-client.mjs / browser-service.mjs,
 * 26.1106.51428, reviewed 2026-11-12). One fake locator per query, counted over the visible buttons.
 */
function codexTab(buttonNames: string[]) {
  const queries: Array<{ name: string; exact: boolean }> = [];
  const playwright = {
    getByRole(role: string, query: { name: string; exact?: boolean }) {
      const exact = query.exact === true;
      queries.push({ name: query.name, exact });
      const hits = role === "button"
        ? buttonNames.filter((name) => (exact ? name === query.name : name.toLowerCase().includes(query.name.toLowerCase())))
        : [];
      return { hits, count: async () => hits.length };
    },
  };
  return { tab: { playwright } as never, queries };
}

test("the Codex send lookup never takes a button that only contains a send name", async () => {
  for (const other of ["已傳送訊息", "傳送檔案"]) {
    const { tab, queries } = codexTab(["傳送", other]);
    const locator = (await findSendButtonLocator(tab)) as unknown as { hits: string[] } | undefined;
    assert.deepEqual(locator?.hits, ["傳送"], other);
    assert.ok(queries.every((query) => query.exact), other);
  }
});

test("without exact names the same page would pick the wrong button", async () => {
  const { tab } = codexTab(["傳送", "已傳送訊息"]);
  const loose = tab as unknown as { playwright: { getByRole: (r: string, q: { name: string }) => { hits: string[]; count(): Promise<number> } } };
  const chosen: string[][] = [];
  for (const name of SEND_BUTTON_NAMES) {
    const locator = loose.playwright.getByRole("button", { name });
    if ((await locator.count()) === 1) {
      chosen.push(locator.hits);
      break;
    }
  }
  assert.deepEqual(chosen, [["已傳送訊息"]]);
});
