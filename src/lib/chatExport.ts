// The conversation with the coach as plain text, to save or send to someone
import { ChatMessage } from '../types';
import { toYMD } from './format';

const pad = (n: number) => String(n).padStart(2, '0');
const localTime = (d: Date) => `${toYMD(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function chatAsText(messages: ChatMessage[], exportedAt = new Date()): string {
  const lines = [`Aegis coach conversation, exported ${localTime(exportedAt)}`, ''];
  for (const message of messages) {
    const sent = new Date(message.timestamp);
    const when = Number.isNaN(sent.getTime()) ? '' : `${localTime(sent)} `;
    lines.push(`--- ${when}${message.role === 'user' ? 'You' : 'Coach'} ---`, message.text.trim());
    // Messages saved before actions had links store them as plain strings
    const actions = (message.actions ?? []).map(a => (typeof a === 'string' ? a : a.text));
    if (actions.length > 0) lines.push('', message.undone ? 'Changes (undone):' : 'Changes:', ...actions.map(a => `- ${a}`));
    lines.push('');
  }
  return lines.join('\n');
}
