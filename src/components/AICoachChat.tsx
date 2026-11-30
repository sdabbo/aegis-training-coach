import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import { ArrowUp, ArrowRight, Check, Download, ExternalLink, Trash2, Undo2 } from 'lucide-react';
import { ChatMessage, CoachAction, StravaActivity } from '../types';
import { Button, IconButton, Modal, Spinner, cx } from './ui';
import { LogoMark } from './Navbar';
import { addDays, toYMD } from '../lib/format';

// ---------- Activity links ----------

// The coach links activities as [name](activity:ID); a Strava URL to one of the athlete's activities works too
const ACTIVITY_LINK = /^(?:activity:|https:\/\/www\.strava\.com\/activities\/)(\d+)$/;

const ActivityLinks = createContext<{
  findActivity: (id: number) => StravaActivity | undefined;
  onOpenActivity: (activity: StravaActivity) => void;
} | null>(null);

// Keeps activity: links, which react-markdown would otherwise drop as an unknown protocol
const urlTransform = (url: string) => (url.startsWith('activity:') ? url : defaultUrlTransform(url));

const linkClass = 'text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent';

// Opens the activity in the app, with a shortcut to Strava. Ids that are not the athlete's (a mistake by
// the model) render as plain text.
const ActivityLink: React.FC<{ id: number; children: React.ReactNode }> = ({ id, children }) => {
  const links = useContext(ActivityLinks);
  const activity = links?.findActivity(id);
  if (!links || !activity) return <>{children}</>;
  return (
    <span className="whitespace-nowrap">
      <button type="button" onClick={() => links.onOpenActivity(activity)} className={cx(linkClass, 'whitespace-normal text-left')}>
        {children}
      </button>
      <a
        href={`https://www.strava.com/activities/${id}`}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${activity.name} on Strava`}
        title="Open in Strava"
        className="inline-flex align-[-2px] ml-1 text-ink-3 hover:text-strava"
      >
        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
      </a>
    </span>
  );
};

// Coach replies use light Markdown (bold, lists, the odd link); map it onto the chat's type styles
const markdownComponents: Components = {
  p: ({ children }) => <p className="mb-3 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="list-disc pl-5 mb-3 last:mb-0 space-y-1 marker:text-ink-3">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5 mb-3 last:mb-0 space-y-1 marker:text-ink-3">{children}</ol>,
  li: ({ children }) => <li className="pl-1 [&>p]:mb-1 [&>ul]:my-1 [&>ol]:my-1">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold text-ink">{children}</strong>,
  h1: ({ children }) => <p className="font-semibold text-ink mt-4 first:mt-0 mb-1">{children}</p>,
  h2: ({ children }) => <p className="font-semibold text-ink mt-4 first:mt-0 mb-1">{children}</p>,
  h3: ({ children }) => <p className="font-semibold text-ink mt-4 first:mt-0 mb-1">{children}</p>,
  a: ({ href, children }) => {
    const activityId = href?.match(ACTIVITY_LINK)?.[1];
    if (activityId) return <ActivityLink id={Number(activityId)}>{children}</ActivityLink>;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={linkClass}>
        {children}
      </a>
    );
  },
  code: ({ children }) => (
    <code className="px-1 py-0.5 rounded bg-surface-2 border border-line font-mono text-[0.85em] text-ink">{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="mb-3 last:mb-0 p-3 rounded-lg bg-surface-2 border border-line overflow-x-auto text-[13px] leading-normal [&_code]:p-0 [&_code]:border-0 [&_code]:bg-transparent">
      {children}
    </pre>
  ),
  blockquote: ({ children }) => <blockquote className="mb-3 last:mb-0 border-l-2 border-line-strong pl-3 text-ink-2">{children}</blockquote>,
  hr: () => <hr className="my-4 border-line" />,
};

// After this long, tell the athlete that plan changes can take a while
const SLOW_REPLY_MS = 8000;

// The composer grows with its content up to this many lines, then scrolls
const COMPOSER_MAX_ROWS = 6;

const SUGGESTIONS = [
  'Add a goal: Berlin Marathon on 26 Sep 2027, target 3:30',
  'Build me a plan with 4 runs per week',
  "I'm tired, make tomorrow a rest day",
  "Move this week's long run to Saturday",
  'How did my last long run go?',
];

export interface StreamingReply {
  text: string;
  actions: CoachAction[];
}

interface AICoachChatProps {
  messages: ChatMessage[];
  // The coach's reply while it is being written; null when no reply is in progress
  streamingReply: StreamingReply | null;
  // A reply from an earlier message is still being written (the connection to it was lost)
  replying?: boolean;
  onSendMessage: (text: string) => Promise<void>;
  onClearChat: () => void;
  onExportChat: () => void;
  onUndo: (messageId: string) => Promise<void>;
  onOpenAction: (action: CoachAction) => void;
  findActivity: (id: number) => StravaActivity | undefined;
  onOpenActivity: (activity: StravaActivity) => void;
  initialPrompt?: string;
}

// Messages saved before actions had links store them as plain strings
const toAction = (action: string | CoachAction): CoachAction => (typeof action === 'string' ? { text: action } : action);

function parseTimestamp(iso: string): Date | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function dayLabel(d: Date): string {
  const today = new Date();
  const ymd = toYMD(d);
  if (ymd === toYMD(today)) return 'Today';
  if (ymd === toYMD(addDays(today, -1))) return 'Yesterday';
  return d.toLocaleDateString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}

// Quiet time stamp: shown on hover or focus with a mouse, always on touch screens
const MessageTime: React.FC<{ date: Date | null; className?: string }> = ({ date, className }) =>
  date ? (
    <time
      dateTime={date.toISOString()}
      className={cx(
        'text-xs text-ink-3 tabular-nums whitespace-nowrap opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100',
        className
      )}
    >
      {date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
    </time>
  ) : null;

const UserMessage: React.FC<{ message: ChatMessage; date: Date | null }> = ({ message, date }) => (
  <div className="group flex items-end justify-end gap-2">
    <MessageTime date={date} className="mb-2" />
    <div className="max-w-[80%] rounded-2xl bg-surface-3 px-4 py-2.5 text-sm leading-relaxed text-ink whitespace-pre-wrap break-words">
      <span className="sr-only">You: </span>
      {message.text}
    </div>
  </div>
);

const ActionList: React.FC<{
  actions: CoachAction[];
  undone?: boolean;
  onOpenAction: (action: CoachAction) => void;
  footer?: React.ReactNode;
}> = ({ actions, undone, onOpenAction, footer }) => (
  <div className="mt-3 rounded-lg border border-line bg-surface">
    <ul aria-label="Changes made" className="px-3 py-2.5 space-y-1.5">
      {actions.map((action, i) => {
        const content = (
          <>
            <Check className={cx('w-4 h-4 shrink-0', undone ? 'text-ink-3' : 'text-success')} aria-hidden="true" />
            <span className={cx('text-left', undone && 'line-through')}>{action.text}</span>
          </>
        );
        return (
          <li key={i} className="text-[13px] leading-snug text-ink-2">
            {action.link && !undone ? (
              <button
                onClick={() => onOpenAction(action)}
                className="group/action w-full flex items-start gap-2 rounded hover:text-ink"
                title={action.link.tab === 'plan' ? 'Show in plan' : 'Show goals'}
              >
                {content}
                <ArrowRight className="w-3.5 h-3.5 mt-0.5 ml-auto shrink-0 text-ink-3 opacity-0 group-hover/action:opacity-100 group-focus-visible/action:opacity-100 transition-opacity" aria-hidden="true" />
              </button>
            ) : (
              <div className="flex items-start gap-2">{content}</div>
            )}
          </li>
        );
      })}
    </ul>
    {footer && <div className="flex items-center justify-between gap-3 border-t border-line px-3 py-1.5">{footer}</div>}
  </div>
);

const CoachMessage: React.FC<{
  message: ChatMessage;
  date: Date | null;
  onUndo: (messageId: string) => Promise<void>;
  onOpenAction: (action: CoachAction) => void;
}> = ({ message, date, onUndo, onOpenAction }) => {
  const [undoing, setUndoing] = useState(false);
  const actions = (message.actions ?? []).map(toAction);

  const footer = message.undone ? (
    <span className="text-xs text-ink-3">These changes were undone.</span>
  ) : message.undoable ? (
    <>
      <span className="text-xs text-ink-3">Not what you wanted?</span>
      <Button
        variant="ghost"
        size="sm"
        icon={<Undo2 className="w-3.5 h-3.5" />}
        loading={undoing}
        className="-mr-2"
        onClick={async () => {
          setUndoing(true);
          try {
            await onUndo(message.id);
          } finally {
            setUndoing(false);
          }
        }}
      >
        Undo
      </Button>
    </>
  ) : null;

  return (
    <div className="group flex gap-3">
      <LogoMark className="w-6 h-6 shrink-0" />
      <div className="min-w-0 flex-1">
        <span className="sr-only">Coach: </span>
        <div className="text-sm leading-relaxed text-ink break-words">
          <ReactMarkdown components={markdownComponents} urlTransform={urlTransform}>{message.text}</ReactMarkdown>
        </div>

        {actions.length > 0 && (
          <ActionList actions={actions} undone={message.undone} onOpenAction={onOpenAction} footer={footer} />
        )}

        <MessageTime date={date} className="block mt-1.5" />
      </div>
    </div>
  );
};

export const AICoachChat: React.FC<AICoachChatProps> = ({
  messages,
  streamingReply,
  replying = false,
  onSendMessage,
  onClearChat,
  onExportChat,
  onUndo,
  onOpenAction,
  findActivity,
  onOpenActivity,
  initialPrompt,
}) => {
  const activityLinks = useMemo(() => ({ findActivity, onOpenActivity }), [findActivity, onOpenActivity]);
  const [inputText, setInputText] = useState(initialPrompt || '');
  const [isSending, setIsSending] = useState(false);
  const isLoading = isSending || replying;
  const [isSlowReply, setIsSlowReply] = useState(false);
  const [isScrolled, setIsScrolled] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hasAutoScrolled = useRef(false);
  const sendingRef = useRef(false);

  const closeConfirm = useCallback(() => setConfirmClear(false), []);

  const hasMessages = messages.length > 0;
  const canSend = inputText.trim().length > 0 && !isLoading;

  useEffect(() => {
    if (!isLoading) {
      setIsSlowReply(false);
      return;
    }
    const timer = setTimeout(() => setIsSlowReply(true), SLOW_REPLY_MS);
    return () => clearTimeout(timer);
  }, [isLoading]);

  // "Ask coach" from elsewhere in the app prefills the composer, ready to edit or send
  useEffect(() => {
    if (!initialPrompt) return;
    setInputText(initialPrompt);
    const frame = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [initialPrompt]);

  // Keep the newest message in view; jump there instantly on first render
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: el.scrollHeight, behavior: hasAutoScrolled.current && !reduceMotion ? 'smooth' : 'auto' });
    hasAutoScrolled.current = true;
  }, [messages, isLoading, isSlowReply, streamingReply]);

  // Grow the composer with its content, from one line up to COMPOSER_MAX_ROWS
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const style = window.getComputedStyle(el);
    const lineHeight = parseFloat(style.lineHeight) || 24;
    const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const maxHeight = lineHeight * COMPOSER_MAX_ROWS + padding;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }, [inputText]);

  const send = async (raw: string, fromComposer: boolean) => {
    const text = raw.trim();
    if (!text || sendingRef.current) return;
    sendingRef.current = true;
    if (fromComposer) setInputText('');
    setIsSending(true);
    try {
      await onSendMessage(text);
    } catch (err) {
      console.error('Chat error:', err);
    } finally {
      sendingRef.current = false;
      setIsSending(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    textareaRef.current?.focus();
    void send(inputText, true);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (canSend) void send(inputText, true);
    }
  };

  return (
    <ActivityLinks.Provider value={activityLinks}>
    <div className="flex flex-col h-[calc(100dvh-11rem-1px)] sm:h-[calc(100dvh-11.5rem-1px)] md:h-[calc(100dvh-8.5rem-1px)] min-h-[26rem]">
      {/* Header */}
      <div
        className={cx(
          'shrink-0 w-full max-w-3xl mx-auto flex items-start justify-between gap-4 pb-4 border-b transition-colors',
          isScrolled ? 'border-line' : 'border-transparent'
        )}
      >
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Coach</h1>
          <p className="text-sm text-ink-2 mt-1">Knows your goals, plan and Strava activities. Ask it to change things.</p>
        </div>
        {hasMessages && (
          <div className="shrink-0 flex items-center gap-1 -mr-2">
            <Button variant="ghost" size="sm" icon={<Download className="w-4 h-4" />} onClick={onExportChat} aria-label="Export chat">
              <span className="hidden sm:inline">Export</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon={<Trash2 className="w-4 h-4" />}
              onClick={() => setConfirmClear(true)}
              disabled={isLoading}
              aria-label="Clear chat"
            >
              <span className="hidden sm:inline">Clear chat</span>
            </Button>
          </div>
        )}
      </div>

      {/* Conversation */}
      <div
        ref={scrollRef}
        onScroll={e => setIsScrolled(e.currentTarget.scrollTop > 4)}
        className="relative flex-1 min-h-0 overflow-y-auto overscroll-contain"
      >
        {!hasMessages && !isLoading ? (
          <div className="min-h-full max-w-3xl mx-auto flex flex-col items-center justify-center text-center px-2 py-10">
            <LogoMark className="w-10 h-10" />
            <h2 className="mt-4 text-lg font-semibold tracking-tight text-ink">Ask your coach</h2>
            <p className="mt-1.5 text-sm text-ink-2 max-w-md text-balance">
              Set a goal, build or adjust your plan, or ask how a run went. Anything it changes is listed under its reply.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-2 max-w-xl">
              {SUGGESTIONS.map(prompt => (
                <Button
                  key={prompt}
                  size="sm"
                  variant="secondary"
                  onClick={() => void send(prompt, false)}
                  className="h-auto! min-h-8 py-1.5 whitespace-normal! text-left"
                >
                  {prompt}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          <div role="log" aria-label="Conversation with your coach" className="max-w-3xl mx-auto py-6 space-y-6">
            {messages.map((message, i) => {
              const date = parseTimestamp(message.timestamp);
              const prevDate = i > 0 ? parseTimestamp(messages[i - 1].timestamp) : null;
              const startsNewDay = date !== null && (prevDate === null || toYMD(prevDate) !== toYMD(date));
              return (
                <React.Fragment key={message.id}>
                  {startsNewDay && (
                    <div className="text-center text-xs text-ink-3" role="separator">
                      {dayLabel(date)}
                    </div>
                  )}
                  {message.role === 'user' ? (
                    <UserMessage message={message} date={date} />
                  ) : (
                    <CoachMessage message={message} date={date} onUndo={onUndo} onOpenAction={onOpenAction} />
                  )}
                </React.Fragment>
              );
            })}

            {isLoading && (
              <div className="flex gap-3">
                <LogoMark className="w-6 h-6 shrink-0" />
                <div className="min-w-0 flex-1">
                  {streamingReply?.text && (
                    <div className="text-sm leading-relaxed text-ink break-words" aria-live="polite">
                      <ReactMarkdown components={markdownComponents} urlTransform={urlTransform}>{streamingReply.text}</ReactMarkdown>
                    </div>
                  )}
                  {streamingReply && streamingReply.actions.length > 0 && (
                    <ActionList actions={streamingReply.actions} onOpenAction={onOpenAction} />
                  )}
                  {!streamingReply?.text && (
                    <div role="status" className="pt-0.5 text-sm text-ink-3">
                      <div className="flex items-center gap-2">
                        <Spinner />
                        <span>{streamingReply?.actions.length ? 'Making changes…' : 'Thinking…'}</span>
                      </div>
                      {isSlowReply && <p className="mt-1 text-xs">Still working on it…</p>}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="shrink-0 w-full max-w-3xl mx-auto pt-3">
        <div className="flex items-end gap-2 rounded-xl border border-line bg-surface pl-3.5 pr-1.5 py-1.5 transition-colors hover:border-line-strong focus-within:border-accent focus-within:hover:border-accent focus-within:ring-2 focus-within:ring-accent/20">
          <textarea
            ref={textareaRef}
            rows={1}
            value={inputText}
            onChange={e => setInputText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Message your coach…"
            maxLength={2000}
            aria-label="Message your coach"
            enterKeyHint="send"
            className="flex-1 min-w-0 resize-none bg-transparent py-1.5 text-base sm:text-sm leading-6 text-ink placeholder:text-ink-3 focus:outline-none focus-visible:outline-none"
          />
          <IconButton
            type="submit"
            label="Send"
            size="sm"
            disabled={!canSend}
            className={cx('shrink-0 mb-0.5', inputText.trim() && 'bg-primary! text-primary-fg! hover:bg-primary-hover!')}
          >
            <ArrowUp className="w-4 h-4" />
          </IconButton>
        </div>
      </form>

      <Modal
        open={confirmClear}
        onClose={closeConfirm}
        title="Clear this conversation?"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={closeConfirm} data-autofocus>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmClear(false);
                onClearChat();
              }}
            >
              Clear chat
            </Button>
          </>
        }
      >
        <p className="text-sm text-ink-2">
          The chat history is deleted. Changes the coach made to your goals and plan stay as they are.
        </p>
      </Modal>
    </div>
    </ActivityLinks.Provider>
  );
};
