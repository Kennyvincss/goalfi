import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";

const TONES = {
  violet: "bg-violet-100 text-violet-600 dark:bg-violet-500/15 dark:text-violet-300",
  amber: "bg-amber-100 text-amber-600 dark:bg-amber-500/15 dark:text-amber-300",
  emerald: "bg-emerald-100 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300",
  rose: "bg-rose-100 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300",
  sky: "bg-sky-100 text-sky-600 dark:bg-sky-500/15 dark:text-sky-300",
} as const;

/** A headline number: icon, label and note, the value, an optional pill, and a "See details" link. */
export function KpiCard({ icon: Icon, tone = "violet", label, note, value, pill, pillTone = "up", href }: {
  icon: LucideIcon;
  tone?: keyof typeof TONES;
  label: string;
  note?: string;
  value: string | number;
  pill?: string;
  pillTone?: "up" | "down" | "neutral";
  href?: string;
}) {
  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-center gap-3">
        <span className={cn("grid size-10 place-items-center rounded-xl", TONES[tone])}><Icon className="size-5" /></span>
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold">{label}</div>
          {note && <div className="truncate text-xs text-muted-foreground">{note}</div>}
        </div>
      </div>
      <div className="mt-4 flex items-end justify-between gap-2">
        <div className="text-3xl font-bold tracking-tight tabular">{value}</div>
        {pill && (
          <span className={cn("rounded-full px-2 py-0.5 text-xs font-semibold tabular",
            pillTone === "up" ? "bg-yes-soft text-yes" : pillTone === "down" ? "bg-no-soft text-no" : "bg-muted text-muted-foreground")}>
            {pill}
          </span>
        )}
      </div>
      {href && <Link href={href} className="mt-4 border-t pt-3 text-xs font-medium text-muted-foreground hover:text-primary">See details</Link>}
    </Card>
  );
}
