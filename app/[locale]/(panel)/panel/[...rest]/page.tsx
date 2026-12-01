import { notFound } from "next/navigation";

// Any panel URL no route matches: the panel's own (localised) not-found page, not Next's default (U07).
export default function UnknownPanelPage() {
  notFound();
}
