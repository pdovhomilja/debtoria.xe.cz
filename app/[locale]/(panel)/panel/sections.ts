import type { PanelModule } from "@/lib/config";

// URL slug → Config.modules key. PRODAT has two views of the same section.
export const SECTIONS: { slug: string; module: PanelModule }[] = [
  { slug: "spravovat", module: "manage" },
  { slug: "vymahat", module: "collect" },
  { slug: "prodat", module: "sell" },
];

export const SELL_VIEWS = [
  { slug: "nabizim", key: "offer" },
  { slug: "kupuji", key: "buy" },
] as const;
