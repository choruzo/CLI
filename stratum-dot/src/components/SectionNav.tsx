import { SECTIONS, type Section } from '../app/sections';
import { Icon, Layers } from './icons';

/**
 * Las cinco secciones, siempre visibles: una barra abajo en estrecho y un
 * carril a la izquierda en ancho (lo decide el CSS; el DOM es el mismo).
 */
export function SectionNav({
  current,
  waiting,
  onSelect,
}: {
  current: Section | null;
  /** Lo que el asistente espera de la persona: se avisa en *Chat* aunque no se vea. */
  waiting: number;
  onSelect(section: Section): void;
}) {
  return (
    <nav className="sections" aria-label="Sections">
      <span className="sections-mark">
        <Layers width={34} />
      </span>
      {SECTIONS.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          className="section"
          data-section={id}
          aria-current={current === id ? 'page' : undefined}
          onClick={() => onSelect(id)}
        >
          <Icon name={id} size={22} />
          <span>{label}</span>
          {id === 'chat' && waiting > 0 && current !== 'chat' ? (
            <span className="section-count" aria-label={`${waiting} waiting for you`}>
              {waiting}
            </span>
          ) : null}
        </button>
      ))}
    </nav>
  );
}
