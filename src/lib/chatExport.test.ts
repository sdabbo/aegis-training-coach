import { describe, expect, it } from 'vitest';
import { chatAsText } from './chatExport';
import { ChatMessage } from '../types';

const at = (h: number, m: number) => new Date(2026, 9, 14, h, m).toISOString();

describe('chatAsText', () => {
  it('lists each message with its time, author and the changes the coach made', () => {
    const messages: ChatMessage[] = [
      { id: '1', role: 'user', text: 'Move my long run to Sunday ', timestamp: at(9, 5) },
      {
        id: '2',
        role: 'assistant',
        text: 'Done.',
        timestamp: at(9, 6),
        actions: ['Moved Long run to Sun, Oct 19', { text: 'Rest day on Sat', link: { tab: 'plan' } }],
        undone: true,
      },
    ];
    expect(chatAsText(messages, new Date(2026, 9, 21, 18, 30))).toBe(
      [
        'Aegis coach conversation, exported 2026-10-21 18:30',
        '',
        '--- 2026-10-14 09:05 You ---',
        'Move my long run to Sunday',
        '',
        '--- 2026-10-14 09:06 Coach ---',
        'Done.',
        '',
        'Changes (undone):',
        '- Moved Long run to Sun, Oct 19',
        '- Rest day on Sat',
        '',
      ].join('\n')
    );
  });
});
