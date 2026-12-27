const icons = {
  general: 'M3 6h5m4 0h9M3 18h9m4 0h5M8 4h4v4H8zM12 16h4v4h-4z',
  providers: 'M3 4h18v6H3zM3 14h18v6H3zM6 7h2m-2 10h2',
  updates: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  diagnostics: 'M2 12h5l3-9 4 18 3-9h5',
  cli: 'm4 6 6 6-6 6m8 0h8',
  group: 'M4 5h16M4 12h10M4 19h13',
};

export function SectionIcon({ name }: { name: keyof typeof icons }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" className="section-icon">
      <path d={icons[name]} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" fill="none" />
    </svg>
  );
}
