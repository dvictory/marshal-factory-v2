"use client";

import { addSpendLine, computeUsd, formatRate, knownSpendUsd, NO_SPEND_LINE, type SpendLine, totalTokens } from "@factory/core";
import { motion, useReducedMotion } from "motion/react";
import { type ReactNode, useState } from "react";
import { ReceiptIcon } from "lucide-react";
import { EmptyPane } from "@/components/empty-pane";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { computePrice, formatTokens, formatUsd, missingLabel, missingOf, spendText, unpricedText } from "@/live/format";
import { cn } from "@/lib/utils";
import { Roll } from "./roll";

export interface SpendSplitGroup {
  id: string;
  label: string;
  line: SpendLine;
}

export interface SpendGrouping {
  id: string;
  label: string;
  groups: SpendSplitGroup[];
}

/** Neutral steps, so a group never borrows the chart's Model spend or Compute estimate color. */
const COLORS = [88, 64, 44, 28, 16].map((alpha) => `color-mix(in srgb, var(--color-foreground) ${alpha}%, transparent)`);
const GAP_PX = 3;
const MAX_ROWS = 5;
const OTHER = "__other";

interface Part {
  id: string;
  label: string;
  line: SpendLine;
  value: number;
}

const addLines = (lines: readonly SpendLine[]): SpendLine => lines.reduce(addSpendLine, NO_SPEND_LINE);

/** devl's split card: the period's known spend, a bar split by group, and the groups ranked under it. When nothing has a price the split falls back to turns, and the rows say so. */
export function SpendSplitCard({ total, groupings, usdPerHour }: { total: SpendLine; groupings: SpendGrouping[]; usdPerHour: number }) {
  const reduce = useReducedMotion();
  const [groupingId, setGroupingId] = useState(groupings[0]?.id ?? "");
  const [hovered, setHovered] = useState<string | null>(null);
  const grouping = groupings.find((g) => g.id === groupingId) ?? groupings[0];
  const groups = grouping?.groups ?? [];

  const byUsd = groups.some((g) => knownSpendUsd(g.line, usdPerHour) > 0);
  const valueOf = (line: SpendLine) => (byUsd ? knownSpendUsd(line, usdPerHour) : line.turns);
  const format = (part: Part) => (byUsd ? spendText(part.line, usdPerHour) : `${part.value} ${part.value === 1 ? "turn" : "turns"}`);

  const parts: Part[] = groups.map((g) => ({ ...g, value: valueOf(g.line) }));
  const colorIndex = new Map(parts.map((p, i) => [p.id, i]));
  const colorOf = (id: string) => (id === OTHER ? "color-mix(in srgb, var(--color-foreground) 10%, transparent)" : COLORS[(colorIndex.get(id) ?? 0) % COLORS.length]);

  const sum = parts.reduce((s, p) => s + p.value, 0);
  const ranked = [...parts].sort((a, b) => b.value - a.value);
  const folded = ranked.slice(MAX_ROWS - 1);
  const rows: Part[] =
    ranked.length > MAX_ROWS
      ? [...ranked.slice(0, MAX_ROWS - 1), { id: OTHER, label: `${folded.length} more`, line: addLines(folded.map((p) => p.line)), value: folded.reduce((s, p) => s + p.value, 0) }]
      : ranked;

  const glide = reduce ? { duration: 0 } : ({ type: "spring", duration: 0.45, bounce: 0 } as const);

  let acc = 0;
  const segments = parts
    .filter((p) => p.value > 0)
    .map((part, i, shown) => {
      const start = sum ? (acc / sum) * 100 : 0;
      acc += part.value;
      const end = sum ? (acc / sum) * 100 : 0;
      return { part, start, end, first: i === 0, last: i === shown.length - 1 };
    });

  const missing = unpricedText(total.model);
  const estimated = computeUsd(total.computeSeconds, usdPerHour) > 0;

  return (
    <section aria-label="Totals" className="@container flex w-full flex-col gap-4 rounded-xl border bg-card p-4 text-card-foreground shadow-xs/5 sm:p-5">
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="whitespace-nowrap font-medium text-sm">Total spend</h2>
        {/* With nothing run there is nothing to split, so the switch waits for the first turn. */}
        {groupings.length > 1 && rows.length > 0 ? (
          <Tabs onValueChange={(v) => setGroupingId(String(v))} value={grouping?.id}>
            <TabsList aria-label="Split by" size="sm">
              {groupings.map((g) => (
                <TabsTab className="px-2 text-muted-foreground text-xs sm:text-xs" key={g.id} value={g.id}>
                  {g.label}
                </TabsTab>
              ))}
            </TabsList>
          </Tabs>
        ) : null}
      </header>

      <div className="flex flex-col gap-1">
        <div className="flex items-end justify-between gap-3">
          <Roll className="font-semibold text-3xl tracking-tight" text={spendText(total, usdPerHour)} />
          {estimated ? (
            <span className="mb-0.5 inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 font-medium text-muted-foreground text-xs" title="Includes the compute estimate">
              Estimate
            </span>
          ) : null}
        </div>
        <p className="text-muted-foreground text-xs">{missing ? `Model spend plus sandbox compute. Leaves out ${missing}.` : "Model spend plus the sandbox compute estimate."}</p>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-y py-3 @min-[30rem]:grid-cols-4">
        <TotalStat label="Model spend" title="What the harnesses priced. Codex and Cursor report no price, so their turns are unpriced and count in Tokens.">
          {total.model.usd === null ? (missingLabel(missingOf(total.model)) ?? formatUsd(0)) : formatUsd(total.model.usd)}
        </TotalStat>
        <TotalStat label="Compute estimate" title={`Up to ${formatRate(usdPerHour)} while a sandbox is awake, the compute rate on the Settings page. The factory records no suspend, so each piece of work counts until 15 minutes after it ends.`}>
          {computePrice(total.computeSeconds, usdPerHour)}
        </TotalStat>
        <TotalStat label="Turns" title="Turns that ran and ended in the period. Not metered turns reported neither a price nor tokens." hint={total.model.unmeteredTurns > 0 ? `${total.model.unmeteredTurns} not metered` : undefined}>
          {total.turns}
        </TotalStat>
        <TotalStat label="Tokens">{total.model.tokens === null ? "0" : formatTokens(totalTokens(total.model.tokens))}</TotalStat>
      </dl>

      {rows.length === 0 ? (
        <EmptyPane size="inline" icon={ReceiptIcon} title="Nothing ran in this period" body="Spend shows up once a turn ends in the period." />
      ) : (
        <>
          <div aria-hidden className="relative h-2.5">
            {segments.map(({ part, start, end, first, last }) => {
              const inOther = !rows.some((r) => r.id === part.id);
              const lit = !hovered || hovered === part.id || (hovered === OTHER && inOther);
              const l = first ? 0 : GAP_PX / 2;
              const r = last ? 0 : GAP_PX / 2;
              return (
                <motion.div
                  animate={{
                    clipPath: `inset(0px calc(${(100 - end).toFixed(3)}% + ${r}px) 0px calc(${start.toFixed(3)}% + ${l}px) round 999px)`,
                    opacity: lit ? 1 : 0.25,
                  }}
                  className="absolute inset-0"
                  initial={false}
                  key={part.id}
                  style={{ backgroundColor: inOther ? colorOf(OTHER) : colorOf(part.id) }}
                  transition={glide}
                />
              );
            })}
          </div>

          <div className="-mx-1.5 flex">
            <ol aria-hidden className="flex w-5 shrink-0 flex-col ps-1.5 text-muted-foreground text-xs tabular-nums">
              {rows.map((row, i) => (
                <li className="flex h-8 items-center" key={row.id}>
                  {i + 1}
                </li>
              ))}
            </ol>
            <ol aria-label={`Spend by ${grouping?.label.toLowerCase() ?? "group"}`} className="flex min-w-0 flex-1 flex-col">
              {rows.map((row) => {
                const share = sum ? row.value / sum : 0;
                const left = unpricedText(row.line.model);
                return (
                  <motion.li
                    className="flex h-8 cursor-default items-center gap-2.5 rounded-lg px-1.5 text-sm transition-colors hover:bg-accent"
                    key={row.id}
                    layout={reduce ? false : "position"}
                    onPointerEnter={() => setHovered(row.id)}
                    onPointerLeave={() => setHovered(null)}
                    title={left ? `Leaves out ${left}` : undefined}
                    transition={glide}
                  >
                    <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: colorOf(row.id) }} />
                    <span className="min-w-0 flex-1 truncate">{row.label}</span>
                    <Roll className={cn("font-medium", row.value === 0 && "text-muted-foreground")} text={format(row)} />
                    <span className="w-9 text-right text-muted-foreground text-xs tabular-nums">{Math.round(share * 100)}%</span>
                  </motion.li>
                );
              })}
            </ol>
          </div>
          {!byUsd ? <p className="-mt-2 text-muted-foreground text-xs">Split by turns, since no turn in this period is priced.</p> : null}
        </>
      )}
    </section>
  );
}

function TotalStat({ label, title, hint, children }: { label: string; title?: string; hint?: string | undefined; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-muted-foreground text-xs">{label}</dt>
      <dd className="truncate font-medium text-sm tabular-nums">
        <span title={title}>{children}</span>
      </dd>
      {hint ? <dd className="truncate text-faint-foreground text-[11px] tabular-nums">{hint}</dd> : null}
    </div>
  );
}
