"use client";

import Link from "next/link";
import { usePanelTexts } from "./panel-texts";

export default function PanelNotFound() {
  const { home, notFound } = usePanelTexts();
  return (
    <div className="flex flex-col items-start gap-6">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{notFound.title}.</h1>
      <p className="max-w-xl text-sm text-ink/70">{notFound.body}</p>
      <Link href={home} className="rounded-[32px] border border-ink px-5 py-2 text-[13px] hover:bg-ink hover:text-paper">
        {notFound.back}
      </Link>
    </div>
  );
}
