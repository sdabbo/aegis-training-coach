// The splash in index.html is on screen from the first paint. It goes once the app has what it shows first,
// but not before the ridge has drawn itself, so a fast start doesn't cut the animation off mid-line.
const MIN_VISIBLE_MS = 1000;
// Never longer than this: the app shows its own loading states after it
export const MAX_VISIBLE_MS = 8000;

let hiding = false;

export function hideSplash() {
  const splash = document.getElementById('splash');
  if (!splash || hiding) return;
  hiding = true;
  setTimeout(() => {
    splash.classList.add('splash-out');
    // Removed after the fade; the timer covers browsers that skip the transition (reduced motion, background tabs)
    splash.addEventListener('transitionend', () => splash.remove(), { once: true });
    setTimeout(() => splash.remove(), 600);
  }, Math.max(0, MIN_VISIBLE_MS - performance.now()));
}
