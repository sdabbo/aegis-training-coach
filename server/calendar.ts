// The plan as an iCalendar file (.ics), so workouts show up in Google, Apple or Outlook calendars.
// Each workout is an all-day event; rest days are left out.
import { PlannedWorkout, TrainingPlan, WorkoutStep } from './types.js';

// Text values escape backslash, semicolon, comma and line breaks (RFC 5545, 3.3.11)
const escapeText = (text: string) => text.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

// Lines longer than 75 octets continue on the next line after a space (RFC 5545, 3.1)
function fold(line: string): string {
  const bytes = Buffer.from(line, 'utf-8');
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + (start === 0 ? 75 : 74), bytes.length);
    // Never split a multi-byte character
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(start, end).toString('utf-8'));
    start = end;
  }
  return parts.join('\r\n ');
}

const compactDate = (ymd: string) => ymd.replace(/-/g, '');

function nextDay(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function describeSteps(steps: WorkoutStep[]): string {
  return steps
    .map(step => {
      if (step.repeat && step.steps?.length) return `${step.repeat} x (${describeSteps(step.steps)})`;
      const amount = step.distanceKm ? `${step.distanceKm} km` : `${step.durationMin} min`;
      const target = step.targetPace ? ` @ ${step.targetPace}` : '';
      return `${amount} ${step.terrain === 'uphill' ? 'strong uphill' : step.terrain === 'downhill' ? 'jog down' : step.intensity}${target}`;
    })
    .join(', ');
}

function eventDescription(w: PlannedWorkout): string {
  const lines = [w.description];
  if (w.steps?.length) lines.push(`Session: ${describeSteps(w.steps)}`);
  if (w.targetPace && w.targetPace !== '-') lines.push(`Pace: ${w.targetPace}`);
  if (w.targetHrZone && w.targetHrZone !== 'Rest') lines.push(`Heart rate: ${w.targetHrZone}`);
  if (w.ifTired) lines.push(`If tired: ${w.ifTired}`);
  if (w.coachNotes) lines.push(`Coach: ${w.coachNotes}`);
  return lines.filter(Boolean).join('\n');
}

export function planToICalendar(plan: TrainingPlan, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Aegis//Training plan//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${escapeText(plan.title || plan.goalTitle)}`,
  ];
  for (const week of plan.weeks) {
    for (const w of week.workouts) {
      if (w.workoutType === 'rest' || w.sport === 'Rest') continue;
      const amount = w.targetDistanceKm ? ` · ${w.targetDistanceKm} km` : w.targetDurationMin ? ` · ${w.targetDurationMin} min` : '';
      lines.push(
        'BEGIN:VEVENT',
        // Stable per plan and workout, so re-importing updates instead of duplicating
        `UID:${plan.id}-${w.id}@aegis`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${compactDate(w.date)}`,
        `DTEND;VALUE=DATE:${compactDate(nextDay(w.date))}`,
        `SUMMARY:${escapeText(`${w.title}${amount}`)}`,
        `DESCRIPTION:${escapeText(eventDescription(w))}`,
        'TRANSP:TRANSPARENT',
        'END:VEVENT'
      );
    }
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
