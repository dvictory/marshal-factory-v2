import { AttemptNumber, type BoardCard, cleanText, INBOX_ACTIONS, type InboxAction, type InboxItem, type ItemKey } from "@factory/core";
import type { Intent } from "@factory/db";
import { clip } from "@factory/events";
import { uuidOf } from "../ids";
import type { SlackBlock, SlackElement } from "./blocks";

const PREFIX = "inbox:";
const OPTION_BUTTONS_MAX = 5;
const OPTION_TEXT_MAX = 75;
const INPUT_MAX = 3000;

const INBOX_ACTION_SET: ReadonlySet<string> = new Set(Object.values(INBOX_ACTIONS).flat());
export const isInboxAction = (value: string): value is InboxAction => INBOX_ACTION_SET.has(value);

export const pressRequestId = (triggerId: string) => uuidOf("slack", "press", triggerId);

export const inboxActionId = (action: InboxAction, option?: number) => `${PREFIX}${action}${option === undefined ? "" : `:${option}`}`;

export function parseInboxActionId(id: string): { action: InboxAction; option: number | null } | null {
  if (!id.startsWith(PREFIX)) return null;
  const [action = "", option] = id.slice(PREFIX.length).split(":");
  if (!isInboxAction(action)) return null;
  if (option === undefined) return { action, option: null };
  return /^\d{1,2}$/.test(option) ? { action, option: Number(option) } : null;
}

const plain = (text: string) => ({ type: "plain_text" as const, text });

const textInput = (rowId: string, action: InboxAction, label: string, placeholder: string): SlackBlock => ({
  type: "input",
  block_id: `${rowId}:${action}`,
  dispatch_action: true,
  label: plain(label),
  element: { type: "plain_text_input", action_id: inboxActionId(action), max_length: INPUT_MAX, placeholder: plain(placeholder), dispatch_action_config: { trigger_actions_on: ["on_enter_pressed"] } },
});

const pressButton = (action: InboxAction, text: string, extra: Partial<Extract<SlackElement, { type: "button" }>> = {}): SlackElement => ({ type: "button", text: plain(text), action_id: inboxActionId(action), value: action, ...extra });

export function inboxControls(item: InboxItem, rowId: string): { inputs: SlackBlock[]; buttons: SlackElement[] } {
  const inputs: SlackBlock[] = [];
  const buttons: SlackElement[] = [];
  const attention = item.card.attention;
  for (const action of INBOX_ACTIONS[item.kind]) {
    switch (action) {
      case "answer":
        if (attention?.kind !== "question") break;
        attention.options.slice(0, OPTION_BUTTONS_MAX).forEach((option, i) => buttons.push({ type: "button", text: plain(clip(`${i + 1}. ${cleanText(option).replace(/\s+/g, " ").trim()}`, OPTION_TEXT_MAX)), action_id: inboxActionId("answer", i), value: String(i) }));
        inputs.push(textInput(rowId, "answer", attention.options.length > 0 ? "Or write an answer" : "Answer", "Type and press Enter"));
        break;
      case "approve_merge":
        buttons.push(
          pressButton("approve_merge", "Approve and merge", {
            style: "primary",
            confirm: { title: plain("Approve and merge?"), text: { type: "mrkdwn", text: "The factory merges the pull request the way it merges on its own, then watches its checks." }, confirm: plain("Approve and merge"), deny: plain("Cancel") },
          }),
        );
        break;
      case "request_changes":
        inputs.push(textInput(rowId, "request_changes", "Request changes", "Tell the agent what to change, then press Enter"));
        break;
      case "retry_job":
        buttons.push(pressButton("retry_job", "Retry", { style: "primary" }));
        break;
      case "retry_revert":
        buttons.push(pressButton("retry_revert", "Retry revert", { style: "primary" }));
        break;
      case "dismiss":
        buttons.push(pressButton("dismiss", "Dismiss"));
        break;
      case "steer":
      case "stop":
      case "hand_back":
        break;
    }
  }
  return { inputs, buttons };
}

export interface SlackPress {
  action: InboxAction;
  option: number | null;
  text: string | null;
}

export type SlackIntent = { kind: "intent"; intent: Intent } | { kind: "refused"; message: string };

export function slackIntent(press: SlackPress, card: BoardCard, itemKey: ItemKey, requestId: string): SlackIntent {
  const attention = card.attention;
  const text = press.text?.trim() ?? "";
  switch (press.action) {
    case "answer":
      if (attention?.kind !== "question") return { kind: "refused", message: "This job has no open question any more." };
      if (press.option === null && !text) return { kind: "refused", message: "Write an answer, then press Enter." };
      return { kind: "intent", intent: { kind: "answer", questionId: attention.id, option: press.option, text, requestId } };
    case "approve_merge":
      if (attention?.kind !== "would_merge" && attention?.kind !== "handover") return { kind: "refused", message: "Merge is not offered now." };
      return { kind: "intent", intent: { kind: "approve_merge", headSha: attention.headSha, requestId } };
    case "request_changes":
      if (!text) return { kind: "refused", message: "Write what to change, then press Enter." };
      return { kind: "intent", intent: { kind: "steer", text, requestId } };
    case "retry_job":
      return { kind: "intent", intent: { kind: "retry_job", from: AttemptNumber.parse(card.attempt), note: null, requestId, reason: "owner" } };
    case "retry_revert":
      return { kind: "intent", intent: { kind: "retry_revert", requestId } };
    case "dismiss":
      return { kind: "intent", intent: { kind: "dismiss", itemKey, requestId } };
    case "steer":
    case "stop":
    case "hand_back":
      return { kind: "refused", message: "Slack does not offer that action. Open the dashboard." };
  }
}

export function pendingText(press: SlackPress, login: string): string {
  switch (press.action) {
    case "answer":
      return `✅ Answered by @${login}`;
    case "approve_merge":
      return `⏳ Merging, approved by @${login}`;
    case "request_changes":
      return `↩️ Changes requested by @${login}`;
    case "retry_job":
      return `🔁 Retried by @${login}`;
    case "retry_revert":
      return `🔁 Revert retried by @${login}`;
    default:
      return `Dismissed by @${login}`;
  }
}
