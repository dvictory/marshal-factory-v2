"use client";

import { type ReactNode, useId, useRef, useState } from "react";
import { FieldMessage, refusalProps, useFocusRefused } from "@/components/kit/field-refusal";
import { kindError, useFormAction } from "@/components/kit/use-form-action";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { rowError, SaveRow } from "@/components/setup/save-row";
import { changeSlackDestination, type DestinationState, saveSlack, type SlackFormState } from "../../app/(dashboard)/setup/slack/actions";

type Notify = { kind: "owner_dm" } | { kind: "channel"; id: string };

const SAVED: Partial<Record<SlackFormState["kind"], string>> = {
  checking: "Saved. Checking the token with Slack.",
  not_started: "Saved, but the check could not reach the task queue. Save again in a minute.",
  repeated: "That form was already saved, so nothing changed.",
};

/** The four credentials and, on a first save, the destination. A refusal keeps every pasted value and points at the field it is about. */
export function SlackCredentialsForm({ connected, clientId, notify }: { connected: boolean; clientId: string; notify: Notify | null }) {
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const { state, pending, form } = useFormAction(
    async (previous: SlackFormState, data: FormData) => {
      try {
        return await saveSlack(previous, data);
      } finally {
        setRequestId(crypto.randomUUID());
      }
    },
    { kind: "idle" },
    kindError,
  );
  useFocusRefused(formRef, state);
  const errorId = `${id}-error`;
  const invalid = (field: string) => refusalProps(state, field, errorId);
  const message = (field: string) => <FieldMessage state={state} field={field} messageId={errorId} />;
  return (
    <form ref={formRef} {...form} aria-label="Slack credentials" className="flex flex-col">
      <input type="hidden" name="requestId" value={requestId} />
      <div className="flex flex-col gap-5 p-4">
        <Secret name="botToken" label="Bot User OAuth Token" placeholder="xoxb-…" invalid={invalid("botToken")} message={message("botToken")} />
        <Secret name="signingSecret" label="Signing Secret" invalid={invalid("signingSecret")} message={message("signingSecret")} />
        <Field>
          <FieldLabel htmlFor="clientId">Client ID</FieldLabel>
          <Input id="clientId" name="clientId" required autoComplete="off" placeholder="1234567890.1234567890" defaultValue={clientId} {...invalid("clientId")} />
          {message("clientId")}
        </Field>
        <Secret name="clientSecret" label="Client Secret" invalid={invalid("clientSecret")} message={message("clientSecret")} />
        {notify ? (
          <>
            <input type="hidden" name="notify" value={notify.kind} />
            <input type="hidden" name="channel" value={notify.kind === "channel" ? notify.id : ""} />
          </>
        ) : (
          <DestinationFields notify={{ kind: "owner_dm" }} invalid={invalid} message={message} />
        )}
      </div>
      <SaveRow pending={pending} errorId={errorId} error={rowError(state)} status={SAVED[state.kind] ?? null} label={connected ? "Save and check again" : "Connect Slack"} />
    </form>
  );
}

export function SlackDestinationForm({ notify }: { notify: Notify }) {
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const { state, pending, form } = useFormAction(changeSlackDestination, { kind: "idle" } as DestinationState, kindError);
  useFocusRefused(formRef, state);
  const errorId = `${id}-error`;
  return (
    <form ref={formRef} {...form} aria-label="Slack notifications" className="flex flex-col">
      <div className="flex flex-col gap-5 p-4">
        <DestinationFields notify={notify} invalid={(field) => refusalProps(state, field, errorId)} message={(field) => <FieldMessage state={state} field={field} messageId={errorId} />} />
      </div>
      <SaveRow
        pending={pending}
        errorId={errorId}
        error={rowError(state)}
        status={state.kind === "saved" ? "Saved. Notifications go there from the next one on." : null}
        label="Save destination"
        quiet
      />
    </form>
  );
}

function Secret({ name, label, placeholder, invalid, message }: { name: string; label: string; placeholder?: string; invalid: ReturnType<typeof refusalProps>; message: ReactNode }) {
  return (
    <Field>
      <FieldLabel htmlFor={name}>{label}</FieldLabel>
      <Input id={name} name={name} type="password" required autoComplete="off" spellCheck={false} placeholder={placeholder} {...invalid} />
      {message}
    </Field>
  );
}

function DestinationFields({ notify, invalid, message }: { notify: Notify; invalid: (field: string) => ReturnType<typeof refusalProps>; message: (field: string) => ReactNode }) {
  const [kind, setKind] = useState(notify.kind);
  return (
    <>
      <Field>
        <FieldLabel htmlFor="notify">Send notifications to</FieldLabel>
        <NativeSelect id="notify" name="notify" value={kind} onChange={(event) => setKind(event.target.value as Notify["kind"])} {...invalid("notify")}>
          <NativeSelectOption value="owner_dm">The owner&apos;s direct messages</NativeSelectOption>
          <NativeSelectOption value="channel">A channel</NativeSelectOption>
        </NativeSelect>
        <FieldDescription>{kind === "owner_dm" ? "Needs the owner's Slack account linked." : "A private channel needs the app invited to it."}</FieldDescription>
      </Field>
      {kind === "channel" ? (
        <Field>
          <FieldLabel htmlFor="channel">Channel ID</FieldLabel>
          <Input id="channel" name="channel" required autoComplete="off" spellCheck={false} placeholder="C0123ABCDEF" defaultValue={notify.kind === "channel" ? notify.id : ""} className="font-mono" {...invalid("channel")} />
          {message("channel")}
        </Field>
      ) : (
        <input type="hidden" name="channel" value="" />
      )}
    </>
  );
}
