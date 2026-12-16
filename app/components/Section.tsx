/**
 * A titled region separated by a hairline, not a boxed card. Structure comes
 * from alignment and spacing; the title says what the data shows.
 */
export function Section({
  title, note, children, className = '',
}: { title: string; note?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={`border-t border-hair pt-5 pb-8 ${className}`}>
      <h2 className="text-[17px] font-semibold text-ink">{title}</h2>
      {note && <p className="mt-1 max-w-[70ch] text-[14px] leading-snug text-ink-2">{note}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}
