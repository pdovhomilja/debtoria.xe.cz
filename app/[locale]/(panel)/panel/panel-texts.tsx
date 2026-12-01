"use client";

import { createContext, useContext, type ReactNode } from "react";

// The panel's not-found and error pages are client components without params (Next's rule): the
// layout hands them their strings in the visitor's language (U07).
export type PanelTexts = {
  home: string;
  notFound: { title: string; body: string; back: string };
  error: { title: string; body: string; retry: string; back: string };
};

const Texts = createContext<PanelTexts | null>(null);

export function PanelTextsProvider({ value, children }: { value: PanelTexts; children: ReactNode }) {
  return <Texts.Provider value={value}>{children}</Texts.Provider>;
}

export function usePanelTexts(): PanelTexts {
  const value = useContext(Texts);
  if (!value) throw new Error("usePanelTexts outside the panel layout");
  return value;
}
