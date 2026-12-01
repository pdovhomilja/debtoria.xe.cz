// U11: what a signed-in person without the admin role sees on an admin-only page (403). Special files get
// no params, so it speaks both languages.
export default function AdminForbidden() {
  return (
    <div className="flex flex-col gap-4">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">Přístup odepřen.</h1>
      <p className="max-w-xl text-sm text-ink/70">Tuto stránku může otevřít jen administrátor. · Only an administrator can open this page.</p>
    </div>
  );
}
