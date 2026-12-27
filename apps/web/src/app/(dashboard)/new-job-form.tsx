"use client";

import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { HARNESS_IDS, HARNESSES, type HarnessId, type JobHarness } from "@factory/core";
import { TASK_MAX } from "@factory/events";
import { ArrowUpIcon, ChevronRightIcon, BugIcon, CheckIcon, FlaskConicalIcon, GitBranchIcon, type LucideIcon, PackageIcon, PlusIcon, SquarePlusIcon } from "lucide-react";
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from "motion/react";
import Link from "next/link";
import { flushSync } from "react-dom";
import { type FormEvent, type KeyboardEvent, type ReactNode, startTransition, useActionState, useEffect, useLayoutEffect, useRef, useState } from "react";
import { HarnessLogo } from "@/components/brand/harness-logo";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@/components/ui/tooltip";
import { FormError } from "@/components/form-error";
import { Greeting } from "@/components/home/greeting";
import { placeholderRange, STARTERS, type StarterIcon } from "@/components/home/home-model";
import { fieldError, reachable, useHydrated } from "@/components/kit/use-form-action";
import { insideLayer, isTyping } from "@/components/kit/use-list-keys";
import { Button } from "@/components/ui/button";
import { Select, SelectGroup, SelectGroupLabel, SelectItem, SelectPopup, SelectTrigger } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { type ActionState, createJob } from "../../jobs/actions";

// Ids this tab has submitted. A soft Back remounts the form with the server's old id, so it must not reuse one.
const spent = new Set<string>();

const FOCUS_KEYS = new Set(["/", "c"]);

const easeOut = [0.23, 1, 0.32, 1] as const;
const spring = { type: "spring", duration: 0.3, bounce: 0 } as const;
const softSpring = { type: "spring", duration: 0.4, bounce: 0 } as const;
const fade = { duration: 0.2, ease: easeOut } as const;

/** The server's own refusal for a blank task, in `start-job.ts`. */
const BLANK_TASK = "Describe the task first.";

const PLACEHOLDERS = [
  "Describe a change, and an agent turns it into a PR…",
  "Add a /health route that returns the build's commit sha",
  "Fix the flaky test in the signup flow",
  "Bump the dependencies and fix what breaks",
];

export type RepoOption = { fullName: string; preset: JobHarness };

const listed = (labels: readonly string[]) => (labels.length < 2 ? (labels[0] ?? "") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`);

const pill = "cursor-pointer outline-none transition-[background-color,border-color,color,scale] duration-150 ease-out focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]";

/** `preset` is the workspace default, and each repo's own preset already falls back to it. */
const IME_CONFIRM_MS = 100;

/** `configure` is whether this person may change settings, so the composer links to the repo and harness pages. `notice` sits under the greeting. */
export function NewJobForm({ submissionId: rendered, login, repos, connected, preset: workspace, configure = false, notice }: { submissionId: string; login: string; repos: readonly RepoOption[]; connected: readonly HarnessId[]; preset: JobHarness; configure?: boolean; notice?: ReactNode }) {
  const reduce = useReducedMotion();
  const [submissionId, setSubmissionId] = useState(() => (spent.has(rendered) ? crypto.randomUUID() : rendered));
  const presetOf = (fullName: string): JobHarness => {
    const chosen = repos.find((option) => option.fullName === fullName)?.preset ?? workspace;
    if (connected.includes(chosen.harness)) return chosen;
    return { harness: HARNESS_IDS.find((id) => connected.includes(id)) ?? chosen.harness, model: null };
  };
  const [repo, setRepo] = useState(repos.length === 1 ? (repos[0]?.fullName ?? "") : "");
  const preset = presetOf(repo);
  const [harness, setHarness] = useState<HarnessId>(preset.harness);
  const [task, setTask] = useState("");
  // An empty or blank task never leaves the browser: it says why in the same place a refused submit does.
  const [blank, setBlank] = useState(false);
  const typed = task.trim() !== "";
  const [model, setModel] = useState(preset.model ?? "");
  const [placeholder, setPlaceholder] = useState(0);
  // A submit before hydration would fall back to a plain GET with the fields in the URL, so submitting waits for it.
  const hydrated = useHydrated();
  const [state, action, pending] = useActionState(
    reachable((previous: ActionState, form: FormData) => {
      spent.add(String(form.get("submissionId")));
      return createJob(previous, form);
    }, fieldError),
    { error: null },
  );
  const error = blank ? BLANK_TASK : state.error;
  const form = useRef<HTMLFormElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const starter = useRef<{ timer: ReturnType<typeof setInterval>; text: string } | null>(null);
  const unconnected = HARNESS_IDS.filter((id) => !connected.includes(id)).map((id) => HARNESSES[id].label);

  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setSubmissionId(crypto.randomUUID());
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  useEffect(() => {
    const focusComposer = (event: globalThis.KeyboardEvent) => {
      if (!FOCUS_KEYS.has(event.key) || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.isComposing || event.repeat || isTyping(event.target) || insideLayer(event.target)) return;
      event.preventDefault();
      textarea.current?.focus();
    };
    window.addEventListener("keydown", focusComposer);
    return () => window.removeEventListener("keydown", focusComposer);
  }, []);

  useEffect(() => {
    if (reduce || task) return;
    const timer = setInterval(() => setPlaceholder((p) => (p + 1) % PLACEHOLDERS.length), 3200);
    return () => clearInterval(timer);
  }, [reduce, task]);

  // The column is centered, so a growing task would push the composer's top up. The hidden starters below give up the
  // height the task gains, so the box grows downward over their space and its top stays where the person is looking.
  const [growth, setGrowth] = useState(0);
  useLayoutEffect(() => {
    const el = textarea.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const base = el.offsetHeight;
    const observer = new ResizeObserver(() => setGrowth(Math.max(0, el.offsetHeight - base)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const stopStarter = () => {
    if (starter.current) clearInterval(starter.current.timer);
    starter.current = null;
  };
  useEffect(() => stopStarter, []);

  // Safari fires the Enter that confirms an IME composition just after compositionend, with isComposing false. An Enter
  // that close to the end of a composition is that confirmation. A clock, unlike a cleared-later flag, has no race with
  // the next event, and composition events, unlike keyCode 229, leave a soft keyboard's plain Enter alone.
  const composing = useRef(false);
  const compositionEndedAt = useRef(Number.NEGATIVE_INFINITY);
  const submitOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (composing.current || performance.now() - compositionEndedAt.current < IME_CONFIRM_MS) return;
    if (pending) return;
    finishStarter();
    form.current?.requestSubmit();
  };

  // Dispatching from onSubmit, not the form's action prop, keeps React from resetting the fields after a refused submit.
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    finishStarter();
    const data = new FormData(event.currentTarget);
    if (String(data.get("task") ?? "").trim() === "") {
      setBlank(true);
      textarea.current?.focus();
      return;
    }
    setBlank(false);
    startTransition(() => action(data));
  };

  const editTask = (value: string) => {
    stopStarter();
    setBlank(false);
    setTask(value);
  };

  const selectPlaceholder = (text: string) => {
    const range = placeholderRange(text);
    if (range) requestAnimationFrame(() => textarea.current?.setSelectionRange(range[0], range[1]));
  };
  // A submit mid-animation would post the partial text, so it lands the whole template in the DOM first.
  const finishStarter = () => {
    const running = starter.current;
    if (!running) return;
    stopStarter();
    flushSync(() => setTask(running.text));
    selectPlaceholder(running.text);
  };
  const reuse = (title: string) => {
    stopStarter();
    textarea.current?.focus();
    if (reduce) {
      setTask(title);
      selectPlaceholder(title);
      return;
    }
    let shown = 0;
    const timer = setInterval(() => {
      shown = Math.min(title.length, shown + 6);
      setTask(title.slice(0, shown));
      if (shown >= title.length) {
        stopStarter();
        selectPlaceholder(title);
      }
    }, 16);
    starter.current = { timer, text: title };
  };

  const chooseRepo = (fullName: string) => {
    const next = presetOf(fullName);
    setRepo(fullName);
    setHarness(next.harness);
    setModel(next.model ?? "");
  };

  return (
    <MotionConfig reducedMotion="user">
      <Greeting login={login} busy={pending} />
      {notice}
      <form ref={form} method="post" onSubmit={submit} className="flex flex-col">
        <input type="hidden" name="submissionId" value={submissionId} />
        <div className="@container relative z-10 rounded-2xl border bg-card shadow-xs/5 transition-[border-color,box-shadow] focus-within:border-ring/64 focus-within:ring-[3px] focus-within:ring-ring/16 has-aria-invalid:border-destructive/36">
          <div className="relative">
            <label htmlFor="task" className="sr-only">
              Task
            </label>
            <textarea
              ref={textarea}
              id="task"
              name="task"
              rows={1}
              maxLength={TASK_MAX}
              value={task}
              readOnly={pending}
              aria-busy={pending || undefined}
              onChange={(event) => editTask(event.target.value)}
              onKeyDown={submitOnEnter}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={() => {
                composing.current = false;
                compositionEndedAt.current = performance.now();
              }}
              onBlur={() => {
                composing.current = false;
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "task-error" : undefined}
              className="field-sizing-content block max-h-44 min-h-22 w-full resize-none bg-transparent px-4 pt-3.5 text-foreground text-sm/6 outline-none"
            />
            {task ? null : (
              <div aria-hidden className="pointer-events-none absolute inset-x-4 top-3.5 overflow-hidden text-muted-foreground/72 text-sm/6">
                <AnimatePresence initial={false} mode="wait">
                  <motion.span key={placeholder} className="line-clamp-3 block text-pretty" initial={{ opacity: 0, y: 6, filter: "blur(2px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={{ opacity: 0, y: -6, filter: "blur(2px)" }} transition={fade}>
                    {PLACEHOLDERS[placeholder]}
                  </motion.span>
                </AnimatePresence>
              </div>
            )}
          </div>
          <div className="flex items-center gap-1 p-2 ps-2.5">
            <input type="hidden" name="harness" value={harness} />
            <input type="hidden" name="model" value={model} />
            <Select
              value={choiceOf(harness, model)}
              readOnly={pending}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                const [next, nextModel] = parseChoice(value);
                setHarness(next);
                setModel(nextModel);
              }}
            >
              <SelectTrigger aria-label="Harness and model" size="sm" className="w-auto min-w-0 max-w-full shrink gap-1.5 border-transparent bg-transparent text-xs shadow-none sm:text-xs before:hidden hover:bg-accent dark:bg-transparent">
                <HarnessLogo harness={harness} className="size-3.5 shrink-0" />
                <span className="truncate">
                  <span className="font-medium">{HARNESSES[harness].label}</span>
                  <span className="text-muted-foreground"> · {modelLabel(harness, model)}</span>
                </span>
              </SelectTrigger>
              <SelectPopup align="start" alignItemWithTrigger={false}>
                {HARNESS_IDS.map((id) => {
                  const ready = connected.includes(id);
                  return (
                    <SelectGroup key={id}>
                      <SelectGroupLabel className="flex items-center gap-1.5 px-2 py-1.5 font-medium text-muted-foreground text-xs">
                        <HarnessLogo harness={id} className="size-3.5 shrink-0" />
                        {HARNESSES[id].label}
                        {ready ? null : <span className="font-normal">· not connected</span>}
                      </SelectGroupLabel>
                      {ready
                        ? modelOptions(id).map((option) => (
                            <SelectItem key={option.value} value={choiceOf(id, option.value)}>
                              {option.label}
                            </SelectItem>
                          ))
                        : null}
                    </SelectGroup>
                  );
                })}
              </SelectPopup>
            </Select>
            {unconnected.length > 0 && configure ? <ConnectHarnesses labels={unconnected} /> : null}
            <div className="ms-auto flex shrink-0 items-center gap-1">
              <Button type="submit" size="icon-sm" disabled={pending || !hydrated} aria-label="Start job" aria-busy={pending || undefined} className="shrink-0 rounded-full transition-[box-shadow,scale,opacity] duration-150 ease-out active:scale-[0.97] sm:size-8">
                <AnimatePresence initial={false} mode="popLayout">
                  <motion.span key={pending ? "pending" : "send"} className="flex" initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.95 }} transition={fade}>
                    {pending ? <Spinner /> : <ArrowUpIcon />}
                  </motion.span>
                </AnimatePresence>
              </Button>
            </div>
          </div>
        </div>
        <div className="-mt-3 rounded-b-2xl border border-t-0 bg-muted/48 px-3 pt-5.5 pb-2.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span id="repo-label" className="shrink-0 text-muted-foreground text-xs">
              Repository
            </span>
            <RadioGroup name="repo" value={repo} onValueChange={(value) => chooseRepo(String(value))} readOnly={pending} aria-labelledby="repo-label" className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              {repos.map((option) => (
                <Radio.Root
                  key={option.fullName}
                  value={option.fullName}
                  title={option.fullName}
                  className={cn(
                    pill,
                    "group/repo inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full border ps-1 pe-2.5 font-medium text-xs",
                    "data-checked:border-primary/32 data-checked:bg-primary/8 data-checked:text-primary dark:data-checked:text-foreground dark:data-checked:bg-primary/20 dark:data-checked:border-primary/40",
                    "data-unchecked:border-border data-unchecked:bg-background data-unchecked:text-foreground/80 data-unchecked:hover:border-input data-unchecked:hover:text-foreground",
                  )}
                >
                  <span className="relative flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground group-data-checked/repo:bg-primary group-data-checked/repo:text-primary-foreground">
                    <AnimatePresence initial={false} mode="popLayout">
                      {option.fullName === repo ? (
                        <motion.span key="on" className="flex" initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }} transition={spring}>
                          <CheckIcon className="size-3" strokeWidth={3} />
                        </motion.span>
                      ) : (
                        <motion.span key="icon" className="flex" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                          <GitBranchIcon className="size-3" />
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </span>
                  <span className="truncate">{option.fullName}</span>
                </Radio.Root>
              ))}
            </RadioGroup>
            {configure ? (
              <Link href="/repos" className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-muted-foreground text-xs outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                Manage
                <ChevronRightIcon aria-hidden className="size-3" />
              </Link>
            ) : null}
          </div>
        </div>
        {error ? (
          <FormError id="task-error" className="mt-3 px-1">
            {error}
          </FormError>
        ) : null}
        {/* The column is centered, so the starters keep their space while hidden or the composer would jump. */}
        <div role="group" aria-label="Starting points" inert={typed} style={typed ? { marginBottom: -growth } : undefined} className={cn("mt-6 flex flex-wrap justify-center gap-2 transition-[opacity,visibility] duration-150 ease-out", typed && "invisible opacity-0")}>
          {STARTERS.map((starter, i) => (
            <motion.button
              key={starter.label}
              type="button"
              onClick={() => reuse(starter.text)}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ ...softSpring, delay: 0.04 + 0.03 * Math.min(i, 6) }}
              whileTap={{ scale: 0.97 }}
              className="inline-flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-full border bg-background px-3 text-muted-foreground text-xs outline-none transition-[background-color,border-color,color] duration-150 ease-out hover:border-input hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:text-sm"
            >
              <StarterGlyph icon={starter.icon} />
              <span className="max-w-56 truncate">{starter.label}</span>
            </motion.button>
          ))}
        </div>
      </form>
    </MotionConfig>
  );
}

const STARTER_ICONS: Record<StarterIcon, LucideIcon> = { bug: BugIcon, test: FlaskConicalIcon, feature: SquarePlusIcon, upgrade: PackageIcon };

/** Sits beside the picker, not in its listbox, where arrow keys only reach options. */
function ConnectHarnesses({ labels }: { labels: readonly string[] }) {
  const reason = `Connect ${listed(labels)}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Link href="/settings/harnesses" aria-label={reason} />}
        className={cn(pill, "inline-flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-muted-foreground text-xs hover:bg-accent hover:text-foreground")}
      >
        <PlusIcon aria-hidden className="size-3.5" />
        <span>Connect</span>
      </TooltipTrigger>
      <TooltipPopup>{reason}</TooltipPopup>
    </Tooltip>
  );
}

const modelOptions = (harness: HarnessId) => [{ value: "", label: "Default model" }, ...HARNESSES[harness].models.map((option) => ({ value: option.id, label: option.label }))];

const modelLabel = (harness: HarnessId, model: string) => modelOptions(harness).find((option) => option.value === model)?.label ?? model;

/** One picker value holds both choices, since a model belongs to one harness. */
const choiceOf = (harness: HarnessId, model: string) => `${harness}:${model}`;

function parseChoice(value: string): [HarnessId, string] {
  const at = value.indexOf(":");
  return [value.slice(0, at) as HarnessId, value.slice(at + 1)];
}

function StarterGlyph({ icon }: { icon: StarterIcon }) {
  const Icon = STARTER_ICONS[icon];
  return <Icon aria-hidden className="size-3.5 shrink-0" />;
}
