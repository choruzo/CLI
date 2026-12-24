/**
 * La agenda de *Today*: lo que viene y lo que ya pasó hoy, juntando las rutinas
 * y los recordatorios que contestó el daemon. **Puro**: no pide nada, no guarda
 * nada y no calcula horarios (el próximo vencimiento lo da el daemon).
 */
import type { ProtocolReminder, ProtocolRoutine } from './index';

export interface AgendaItem {
  key: string;
  kind: 'reminder' | 'routine';
  title: string;
  at: number;
  /** Solo en lo pasado: una rutina que no terminó bien. */
  failed?: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');

function dayOffset(ms: number, now: number): number {
  const day = (t: number) => {
    const date = new Date(t);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  };
  return Math.round((day(ms) - day(now)) / 86_400_000);
}

/** `21:30` hoy, `tomorrow 9:00`, `yesterday 21:30` o la fecha: hora local, de 24 h. */
export function agendaWhen(ms: number, now: number): string {
  const date = new Date(ms);
  const time = `${date.getHours()}:${pad(date.getMinutes())}`;
  switch (dayOffset(ms, now)) {
    case 0:
      return time;
    case 1:
      return `tomorrow ${time}`;
    case -1:
      return `yesterday ${time}`;
    default:
      return `${pad(date.getDate())}/${pad(date.getMonth() + 1)} ${time}`;
  }
}

/** Lo pendiente, por hora. Una rutina ya vencida no se enseña: su próxima hora la dirá el daemon. */
export function upcoming(
  routines: readonly ProtocolRoutine[] | null,
  reminders: readonly ProtocolReminder[] | null,
  now: number,
): AgendaItem[] {
  const items: AgendaItem[] = [];
  for (const r of reminders ?? []) {
    if (r.status === 'pending') items.push({ key: r.id, kind: 'reminder', title: r.text, at: r.dueAt });
  }
  for (const r of routines ?? []) {
    if (r.enabled && r.nextFireAt !== null && r.nextFireAt > now) {
      items.push({ key: r.id, kind: 'routine', title: r.name, at: r.nextFireAt });
    }
  }
  return items.sort((a, b) => a.at - b.at);
}

/** Lo de hoy que ya pasó: recordatorios entregados y rutinas terminadas, lo último primero. */
export function doneToday(
  routines: readonly ProtocolRoutine[] | null,
  reminders: readonly ProtocolReminder[] | null,
  now: number,
): AgendaItem[] {
  const items: AgendaItem[] = [];
  for (const r of reminders ?? []) {
    if (r.status === 'delivered' && r.endedAt !== undefined && dayOffset(r.endedAt, now) === 0) {
      items.push({ key: r.id, kind: 'reminder', title: r.text, at: r.endedAt });
    }
  }
  for (const r of routines ?? []) {
    const result = r.lastResult;
    if (result?.endedAt && dayOffset(result.endedAt, now) === 0) {
      items.push({
        key: r.id,
        kind: 'routine',
        title: r.name,
        at: result.endedAt,
        failed: result.status !== 'completed',
      });
    }
  }
  return items.sort((a, b) => b.at - a.at);
}
