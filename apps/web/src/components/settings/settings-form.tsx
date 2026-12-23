"use client";

import { type ConnectionMethod, HARNESS_IDS, HARNESSES, type HarnessId, MAX_RUNNING_LIMIT, type ProviderId, turnCredentialSource, type WorkspaceSettings } from "@factory/core";
import { useRouter } from "next/navigation";
import { startTransition, useActionState, useRef, useState } from "react";
import { HarnessLogo } from "@/components/brand/harness-logo";
import { STAGE_META } from "@/components/board/stage-meta";
import { SettingsRow, SettingsRows, SettingsSection, settingsHelpId } from "@/components/kit/settings";
import { refusalProps, useFocusRefused } from "@/components/kit/field-refusal";
import { kindError, reachable, useHydrated } from "@/components/kit/use-form-action";
import { useLeaveGuard } from "@/components/kit/use-leave-guard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { saveSettings, type SettingsState } from "../../app/(dashboard)/settings/actions";

const STATUS: Partial<Record<SettingsState["kind"], string>> = { saved: "Saved.", unchanged: "Nothing changed." };
const STALE = "Not saved: settings changed in another tab. Reload to see them; your edits stay.";
const STATUS_ID = "settings-status";

type Values = { defaultHarness: HarnessId; defaultModel: string; maxRunning: string; computeUsdPerHour: string };
const FIELDS: readonly (keyof Values)[] = ["defaultHarness", "defaultModel", "maxRunning", "computeUsdPerHour"];
/** Only the fields the owner edited, so a reload under them shows what another tab saved in the rest. `revision` counts edits, so a result can tell whether the form changed after it was submitted. */
type Draft = { edits: Partial<Values>; revision: number };
/** `basedOn` is the settings revision the save was sent from: a stale refusal clears once the page has reloaded past it. */
type Outcome = { result: SettingsState; revision: number; basedOn: number };

const savedValues = (settings: WorkspaceSettings): Values => ({
  defaultHarness: settings.defaultHarness,
  defaultModel: settings.defaultModel ?? "",
  maxRunning: String(settings.maxRunning),
  computeUsdPerHour: String(settings.computeUsdPerHour),
});

export function SettingsForm({ settings, revision: loadedRevision, connected }: { settings: WorkspaceSettings; revision: number; connected: Partial<Record<ProviderId, ConnectionMethod>> }) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [draft, setDraft] = useState<Draft>({ edits: {}, revision: 0 });
  const revision = useRef(0);
  // A submit before hydration would fall back to a plain GET with the fields in the URL, so submitting waits for it.
  const hydrated = useHydrated();
  const [outcome, action, pending] = useActionState(
    async (previous: Outcome, form: FormData): Promise<Outcome> => {
      const submitted = revision.current;
      const result = await reachable(saveSettings, kindError)(previous.result, form);
      setRequestId(crypto.randomUUID());
      if (result.kind === "saved" || result.kind === "unchanged") setDraft((current) => (current.revision === submitted ? { edits: {}, revision: submitted } : current));
      return { result, revision: submitted, basedOn: Number(form.get("revision")) };
    },
    { result: { kind: "idle" }, revision: 0, basedOn: loadedRevision },
  );
  const saved = savedValues(settings);
  const shown: Values = { ...saved, ...draft.edits };
  const dirty = FIELDS.some((field) => shown[field] !== saved[field]);
  useLeaveGuard(dirty && !pending);
  const editedSinceResult = outcome.revision !== draft.revision;
  const result: SettingsState = editedSinceResult ? { kind: "idle" } : outcome.result.kind === "stale" && outcome.basedOn !== loadedRevision ? { kind: "idle" } : outcome.result;
  useFocusRefused(formRef, result);
  const edit = (change: Partial<Values>) => {
    revision.current += 1;
    setDraft((current) => ({ edits: { ...current.edits, ...change }, revision: revision.current }));
  };
  const discard = () => {
    revision.current += 1;
    setDraft({ edits: {}, revision: revision.current });
  };
  const usable = (id: HarnessId) => turnCredentialSource(id, connected[id] ?? null, null) !== null;
  const status = pending
    ? { text: "Saving…", tone: "text-muted-foreground" }
    : result.kind === "error"
      ? { text: result.message, tone: "text-destructive-foreground" }
      : result.kind === "stale"
        ? { text: STALE, tone: "text-destructive-foreground" }
        : dirty
          ? { text: "Unsaved changes", tone: "font-medium" }
          : { text: STATUS[result.kind] ?? "No unsaved changes", tone: "text-muted-foreground" };
  const invalid = (field: keyof Values, help?: string) => refusalProps(result, field, STATUS_ID, help);
  return (
    <form
      ref={formRef}
      method="post"
      aria-label="Settings"
      className="flex flex-col gap-10"
      onSubmit={(event) => {
        // Not `action={action}`: React resets a form after its action, and a controlled select then shows its first-mount option.
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        startTransition(() => action(form));
      }}
    >
      <input type="hidden" name="requestId" value={requestId} />
      <input type="hidden" name="revision" value={loadedRevision} />
      <SettingsSection title="Defaults" description="A job filed from an issue runs on the default harness and model. The New job form starts on them.">
        <SettingsRows>
          <SettingsRow
            label="Default harness"
            htmlFor="defaultHarness"
            wide
            help={
              usable(saved.defaultHarness) ? undefined : (
                <span className="text-destructive-foreground" data-default-unconnected>
                  {HARNESSES[saved.defaultHarness].label} is not connected, so jobs from issues fail. Connect it under Harnesses, or pick another.
                </span>
              )
            }
          >
            <div className="relative w-full">
            <HarnessLogo harness={shown.defaultHarness} className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-4 -translate-y-1/2" />
            <NativeSelect
              id="defaultHarness"
              name="defaultHarness"
              className="w-full [&_select]:pl-8"
              value={shown.defaultHarness}
              {...invalid("defaultHarness", usable(saved.defaultHarness) ? undefined : settingsHelpId("defaultHarness"))}
              onChange={(event) => {
                const next = event.target.value as HarnessId;
                edit({ defaultHarness: next, defaultModel: next === saved.defaultHarness ? saved.defaultModel : "" });
              }}
            >
              {HARNESS_IDS.map((id) => (
                <NativeSelectOption key={id} value={id} disabled={!usable(id) && id !== saved.defaultHarness}>
                  {usable(id) ? HARNESSES[id].label : `${HARNESSES[id].label} (not connected)`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            </div>
          </SettingsRow>
          <SettingsRow label="Default model" htmlFor="defaultModel" wide>
            <NativeSelect id="defaultModel" name="defaultModel" className="w-full" value={shown.defaultModel} {...invalid("defaultModel")} onChange={(event) => edit({ defaultModel: event.target.value })}>
              <NativeSelectOption value="">Harness default</NativeSelectOption>
              {HARNESSES[shown.defaultHarness].models.map((model) => (
                <NativeSelectOption key={model.id} value={model.id}>
                  {model.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </SettingsRow>
        </SettingsRows>
      </SettingsSection>
      <SettingsSection title="Capacity and cost">
        <SettingsRows>
          <SettingsRow label="Max running jobs" htmlFor="maxRunning" help={`Jobs past this many wait in ${STAGE_META.queued.label} until a running one ends. Lowering it stops no running job.`}>
            <Input id="maxRunning" {...invalid("maxRunning", settingsHelpId("maxRunning"))} name="maxRunning" type="number" inputMode="numeric" min={1} max={MAX_RUNNING_LIMIT} step={1} required value={shown.maxRunning} onChange={(event) => edit({ maxRunning: event.target.value })} className="w-28 tabular-nums" />
          </SettingsRow>
          <SettingsRow
            label="Compute rate (USD an hour)"
            htmlFor="computeUsdPerHour"
            help="What one sandbox costs per hour awake. Every compute estimate uses it, past jobs included. The default is a cloud list price for a small sandbox, so set what your host costs to own and run."
          >
            {/* Text, not a number input: a number input shows the browser's decimal comma, while every price here reads with a point. */}
            <div className="flex items-center gap-1.5">
              <span aria-hidden className="text-muted-foreground text-sm">
                $
              </span>
              <Input
                id="computeUsdPerHour"
                {...invalid("computeUsdPerHour", settingsHelpId("computeUsdPerHour"))}
                name="computeUsdPerHour"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                required
                value={shown.computeUsdPerHour}
                onChange={(event) => edit({ computeUsdPerHour: event.target.value })}
                className="w-28 font-mono tabular-nums"
              />
            </div>
          </SettingsRow>
        </SettingsRows>
      </SettingsSection>
      {/* On a short viewport, as at 200% zoom, a pinned bar would cover the field being edited, so it stays in the flow. */}
      <div data-save-bar={pending ? "saving" : dirty ? "dirty" : "clean"} className="bottom-12 z-10 flex min-h-12 [@media(min-height:40rem)]:sticky items-center gap-2 rounded-xl border bg-popover py-2 ps-4 pe-2 shadow-lg/5">
        <p id={STATUS_ID} role="status" className={cn("min-w-0 flex-1 text-pretty text-sm", status.tone)}>
          {status.text}
        </p>
        {result.kind === "stale" && !pending ? (
          <Button type="button" variant="outline" className="press" onClick={() => router.refresh()}>
            Reload
          </Button>
        ) : null}
        {dirty ? (
          <Button type="button" variant="ghost" className="press" disabled={pending} onClick={discard}>
            Discard
          </Button>
        ) : null}
        <Button type="submit" variant={dirty ? "default" : "outline"} className="press min-w-16" disabled={pending || !hydrated}>
          {pending ? <Spinner /> : null}
          Save
        </Button>
      </div>
    </form>
  );
}
