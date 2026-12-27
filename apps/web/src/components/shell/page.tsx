import { ChevronRightIcon } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { LiveStatus } from "./live-status";
import { CONTENT_ID } from "./nav";
import { NavButton } from "./nav-button";

const WIDTH = { "2xl": "max-w-2xl", "3xl": "max-w-3xl", "5xl": "max-w-5xl", "6xl": "max-w-6xl", full: "" } as const;

/**
 * Every page names itself once, in the band. `title` makes that name the page's h1, and the content opens with a plain
 * muted lede, never a second large title. `crumb` is for a page whose h1 is something the content names (a job's
 * title, a settings section); that h1 is a `PageHeading`, the one size an in-content page title takes.
 */
type Heading = { title: string; crumb?: never } | { crumb: string; title?: never };

type PageProps = Heading & {
  parent?: { href: string; label: string };
  actions?: ReactNode;
  /** A muted crumb after the title, such as the scope a page's filters narrow it to. */
  trail?: ReactNode;
  summary?: ReactNode;
  width?: keyof typeof WIDTH;
  center?: boolean;
  /** The children own the content area's padding and width, and may use sticky positioning against the window. */
  bleed?: boolean;
  children: ReactNode;
};

/** A page's h1 when the band carries a `crumb`, with an optional lede under it. */
/** `className` shapes the h1 where it shares a row, as the job header's title does beside its repo chip; `title` is its hover text. */
export function PageHeading({ children, lede, className, title }: { children: ReactNode; lede?: ReactNode; className?: string; title?: string }) {
  return (
    <div className="min-w-0">
      <h1 className={cn("text-balance font-medium text-base", className)} title={title}>
        {children}
      </h1>
      {lede ? <p className="mt-1 text-pretty text-muted-foreground text-sm">{lede}</p> : null}
    </div>
  );
}

/** The bands pin only on a viewport tall enough to keep most of it for content, so 200% zoom on a laptop still shows the page. */
export function Page({ title, crumb, parent, actions, trail, summary, width = "3xl", center = false, bleed = false, children }: PageProps) {
  // The band belongs to the page, so `main` (the skip link's target) holds it: the h1 sits in the main landmark, and
  // "Skip to content" lands before the band's actions, not past them.
  return (
    <>
      <main id={CONTENT_ID} tabIndex={-1} className="flex min-w-0 flex-1 flex-col outline-none">
        <div data-page-band className="top-0 z-10 flex h-11 [@media(min-height:32rem)]:sticky shrink-0 items-center gap-2 border-b bg-background px-2 md:px-4">
          <NavButton />
          <div className="flex min-w-0 flex-1 items-center gap-1.5 ps-1 text-sm md:ps-0">
            {parent ? (
              <>
                <Link href={parent.href} className="-my-1 inline-flex min-h-7 shrink-0 items-center text-muted-foreground transition-colors hover:text-foreground">
                  {parent.label}
                </Link>
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground/60" />
              </>
            ) : null}
            {title === undefined ? <span className="min-w-0 truncate font-medium">{crumb}</span> : <h1 className={cn("min-w-0 truncate font-medium", trail && "shrink-0")}>{title}</h1>}
            {trail ? (
              <>
                <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground/60" />
                <span className="min-w-0 truncate text-muted-foreground">{trail}</span>
              </>
            ) : null}
          </div>
          {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
        </div>
        {bleed ? (
          <div className="flex w-full min-w-0 flex-1 flex-col overflow-x-clip">{children}</div>
        ) : (
          <div className={cn("min-w-0 flex-1 overflow-x-auto", center && "flex flex-col")}>
            <div className={cn("mx-auto flex w-full min-w-0 flex-col gap-6 px-4 py-8", center && "flex-1 justify-center pb-16 sm:px-8", WIDTH[width])}>{children}</div>
          </div>
        )}
      </main>
      <footer className="bottom-0 z-10 flex h-10 [@media(min-height:32rem)]:sticky shrink-0 items-center gap-3 border-t bg-background px-4 text-xs text-muted-foreground">
        {summary ? <span className="min-w-0 truncate tabular-nums">{summary}</span> : null}
        <span className="ms-auto flex items-center gap-4">
          <LiveStatus />
          <span className="hidden items-center gap-1 md:flex">
            <Kbd>[</Kbd>
            sidebar
          </span>
        </span>
      </footer>
    </>
  );
}
