import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as actions from "../../jobs/actions";
import type { ActionState } from "../../jobs/actions";
import { useLayoutEffect } from "react";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class SilentEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((message: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  close() {}
}
(globalThis as { EventSource?: unknown }).EventSource = SilentEventSource;
// happy-dom's Animation rejects `finished` when motion cancels it, and motion leaves that unhandled. Without WAAPI motion animates in JS.
delete (Element.prototype as { animate?: unknown }).animate;
// happy-dom's requestSubmit throws on a form whose submit button React rendered, so dispatch what a browser would.
HTMLFormElement.prototype.requestSubmit = function (this: HTMLFormElement) {
  this.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }));
};

// Held submits stay pending until released; other test files keep the real action.
let held: { calls: number; release: () => void; result?: ActionState } | null = null;
let submittedTasks: string[] = [];
mock.module("../../jobs/actions", () => ({
  ...actions,
  createJob: (previous: ActionState, form: FormData) => {
    if (!held) return actions.createJob(previous, form);
    held.calls++;
    submittedTasks.push(String(form.get("task")));
    const { promise, resolve } = Promise.withResolvers<ActionState>();
    const result = held.result ?? { error: null };
    held.release = () => resolve(result);
    return promise;
  },
}));

// An SSR test file earlier in the same run can load Base UI without a document, which fixes its layout effect to a no-op and keeps the picker's popup unmounted.
mock.module("@base-ui/utils/useIsoLayoutEffect", () => ({ useIsoLayoutEffect: useLayoutEffect }));
const { act, cleanup, render, waitFor } = await import("@testing-library/react");
const { NewJobForm } = await import("./new-job-form");
const { BoardProvider } = await import("../../live/board-provider");

beforeEach(() => {
  held = null;
  submittedTasks = [];
});
// React entangles every pending async action, so a submit a test leaves held would stall the next test's action state.
afterEach(async () => {
  await act(async () => held?.release());
  cleanup();
});
afterAll(() => GlobalRegistrator.unregister());

function Composer() {
  return (
    <BoardProvider initial={[]} readAt={0}>
      <button type="button">Elsewhere</button>
      <div role="menu">
        <button type="button" role="menuitem">
          Sign out
        </button>
      </div>
      <div role="dialog">
        <button type="button">Close</button>
      </div>
      <NewJobForm submissionId={crypto.randomUUID()} login="octocat" repos={[{ fullName: "acme/web", preset: { harness: "claude", model: null } }]} connected={["claude", "codex"]} preset={{ harness: "claude", model: null }} />
    </BoardProvider>
  );
}

const press = (key: string, target: EventTarget, init: KeyboardEventInit = {}) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
const task = () => document.querySelector<HTMLTextAreaElement>("#task")!;
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!;

test("c and / focus the composer from the page", async () => {
  render(<Composer />);
  for (const key of ["c", "/"]) {
    button("Elsewhere").focus();
    await press(key, button("Elsewhere"));
    expect(document.activeElement, `${key} focuses Task`).toBe(task());
  }
});

test("c and / do nothing inside an open menu or dialog, while composing, or on a held key", async () => {
  render(<Composer />);
  const cases: [string, HTMLElement, KeyboardEventInit][] = [
    ["menu", button("Sign out"), {}],
    ["dialog", button("Close"), {}],
    ["composing", button("Elsewhere"), { isComposing: true }],
    ["repeat", button("Elsewhere"), { repeat: true }],
  ];
  for (const [why, target, init] of cases) {
    for (const key of ["c", "/"]) {
      target.focus();
      await press(key, target, init);
      expect(document.activeElement, `${key} in the ${why} case leaves focus where it was`).toBe(target);
    }
  }
});

test("Enter while a submit is pending does not submit again", async () => {
  held = { calls: 0, release: () => {} };
  render(<Composer />);
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setValue.call(task(), "Add a health route");
    task().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Enter", task());
  expect(held.calls).toBe(1);
  await press("Enter", task());
  await press("Enter", task());
  await act(async () => held?.release());
  await act(async () => {});
  expect(held.calls, "the presses during the pending submit queued nothing").toBe(1);
});

test("Enter while a starting point is still typing submits the whole template", async () => {
  held = { calls: 0, release: () => {} };
  render(<Composer />);
  const { STARTERS } = await import("@/components/home/home-model");
  const starter = STARTERS[0]!;
  await act(async () => button(starter.label).click());
  await act(() => new Promise((resolve) => setTimeout(resolve, 40)));
  expect(task().value.length, "the animation is mid-way when Enter lands").toBeGreaterThan(0);
  expect(task().value.length).toBeLessThan(starter.text.length);
  await press("Enter", task());
  expect(submittedTasks).toEqual([starter.text]);
  expect(task().value).toBe(starter.text);
});

test("the Enter that ends a composition does not submit, and a plain Enter after it does, whatever its keyCode", async () => {
  held = { calls: 0, release: () => {} };
  render(<Composer />);
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setValue.call(task(), "日本語のタスク");
    task().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => {
    task().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    task().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  await press("Enter", task(), { keyCode: 229 });
  expect(held.calls, "the confirming Enter right after compositionend is ignored").toBe(0);
  await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
  await press("Enter", task(), { keyCode: 229 });
  expect(held.calls, "a later Enter submits even when the soft keyboard reports keyCode 229").toBe(1);
});

test("leaving the box mid-composition does not block Enter afterwards", async () => {
  held = { calls: 0, release: () => {} };
  render(<Composer />);
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setValue.call(task(), "Add a health route");
    task().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(() => {
    task().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    task().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await press("Enter", task());
  expect(held.calls).toBe(1);
});

test("the Enter that confirms a composition inserts no newline", async () => {
  render(<Composer />);
  await act(() => {
    task().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    task().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
  const confirm = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  await act(() => {
    task().dispatchEvent(confirm);
  });
  expect(confirm.defaultPrevented).toBe(true);
});

async function openPicker() {
  await act(async () => document.querySelector<HTMLElement>('[aria-label="Harness and model"]')!.click());
  await waitFor(() => expect(document.querySelector('[role="listbox"]')).not.toBeNull());
}
const harnessGroup = (label: string) => [...document.querySelectorAll<HTMLElement>('[role="group"]')].find((g) => g.textContent?.startsWith(label))!;

test("a refused submit shows the reason and keeps the chosen harness and task", async () => {
  held = { calls: 0, release: () => {}, result: { error: "Pick a repository." } };
  render(<Composer />);
  const postedHarness = () => document.querySelector<HTMLInputElement>('input[name="harness"]')!.value;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setValue.call(task(), "Add a health route");
    task().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await openPicker();
  await act(async () => harnessGroup("Codex").querySelector<HTMLElement>('[role="option"]')!.click());
  expect(postedHarness()).toBe("codex");
  await press("Enter", task());
  expect(held.calls, "Enter submits").toBe(1);
  await act(async () => held?.release());
  await act(async () => {});
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Pick a repository.");
  expect(postedHarness()).toBe("codex");
  expect(task().value).toBe("Add a health route");
});

const type = (text: string) =>
  act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setValue.call(task(), text);
    task().dispatchEvent(new Event("input", { bubbles: true }));
  });

test("the task box is read-only while a start is pending, and editable again after a refusal", async () => {
  held = { calls: 0, release: () => {}, result: { error: "Pick a repository." } };
  render(<Composer />);
  await type("Add a health route");
  expect(task().readOnly).toBe(false);
  await press("Enter", task());
  expect(task().readOnly, "typing during the pending start would be dropped").toBe(true);
  await act(async () => held?.release());
  await act(async () => {});
  expect(task().readOnly).toBe(false);
});

test("typing hides the starting points without removing them, so the centered composer keeps its place", async () => {
  render(<Composer />);
  const starters = () => document.querySelector<HTMLElement>('[role="group"][aria-label="Starting points"]');
  expect(starters()?.inert).toBe(false);
  await type("A");
  expect(starters(), "the group keeps its space").not.toBeNull();
  expect(starters()!.inert, "hidden starters leave the tab order").toBe(true);
  await type("");
  expect(starters()!.inert).toBe(false);
});

test("an owner gets a Connect link naming the harnesses that are not connected; everyone sees them marked and without models", async () => {
  const props = { submissionId: crypto.randomUUID(), login: "octocat", repos: [{ fullName: "acme/web", preset: { harness: "claude" as const, model: null } }], connected: ["claude" as const], preset: { harness: "claude" as const, model: null } };
  const { rerender } = render(
    <BoardProvider initial={[]} readAt={0}>
      <NewJobForm {...props} configure />
    </BoardProvider>,
  );
  expect(document.querySelector('a[href="/settings/harnesses"]')?.getAttribute("aria-label"), "the link sits outside the picker, so Tab reaches it").toMatch(/^Connect Codex, .+ and .+$/);
  await openPicker();
  expect(document.querySelector('[role="listbox"] a'), "the listbox holds only options").toBeNull();
  expect(harnessGroup("Codex").textContent).toContain("not connected");
  expect(harnessGroup("Codex").querySelector('[role="option"]'), "an unconnected harness offers no model").toBeNull();
  rerender(
    <BoardProvider initial={[]} readAt={0}>
      <NewJobForm {...props} />
    </BoardProvider>,
  );
  expect(document.querySelector('a[href="/settings/harnesses"]'), "a member cannot connect one").toBeNull();
});

test("an empty or blank task shows the inline reason without a request, and blank text keeps the starting points", async () => {
  held = { calls: 0, release: () => {} };
  render(<Composer />);
  const reason = () => document.querySelector('[role="alert"]')?.textContent ?? null;
  const starters = () => document.querySelector<HTMLElement>('[role="group"][aria-label="Starting points"]')!;
  expect(task().hasAttribute("required"), "no native bubble").toBe(false);
  await press("Enter", task());
  expect(reason()).toBe("Describe the task first.");
  expect(task().getAttribute("aria-invalid")).toBe("true");
  await type("   ");
  expect(reason(), "typing clears the reason").toBeNull();
  expect(starters().inert, "blank text is no task, so the starters stay").toBe(false);
  await press("Enter", task());
  expect(reason()).toBe("Describe the task first.");
  expect(held.calls, "nothing was sent").toBe(0);
});
