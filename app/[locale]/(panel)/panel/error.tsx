"use client";

import Link from "next/link";
import { usePanelTexts } from "./panel-texts";

export default function PanelError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const { home, error } = usePanelTexts();
  return (
    <div className="flex flex-col items-start gap-6">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{error.title}.</h1>
      <p className="max-w-xl text-sm text-ink/70">{error.body}</p>
      <div className="flex gap-3">
        <button type="button" onClick={reset} className="rounded-[32px] border border-ink bg-ink px-5 py-2 text-[13px] text-paper hover:bg-accent">
          {error.retry}
        </button>
        <Link href={home} className="rounded-[32px] border border-ink px-5 py-2 text-[13px] hover:bg-ink hover:text-paper">
          {error.back}
        </Link>
      </div>
    </div>
  );
}
