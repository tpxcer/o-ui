// 本机视觉偏好（背景字符波与双像素宠物）与侧栏实时时钟格式化工具。
export type PrismVisualMode = 'full' | 'static' | 'off';

export const PRISM_VISUAL_STORAGE_KEY = 'independent-panel-prism-mode';
const PRISM_VISUAL_EVENT = 'o-ui-prism-visual-mode';

export function normalizePrismVisualMode(raw: string | null | undefined): PrismVisualMode {
  if (raw === 'static' || raw === 'off') return raw;
  return 'full';
}

let memoryMode: PrismVisualMode | null = null;

export function getPrismVisualMode(): PrismVisualMode {
  try {
    const raw = localStorage.getItem(PRISM_VISUAL_STORAGE_KEY);
    if (raw !== null) {
      const mode = normalizePrismVisualMode(raw);
      memoryMode = mode;
      return mode;
    }
  } catch { /* 存储不可用时回退内存缓存。 */ }
  return memoryMode ?? 'full';
}

export function setPrismVisualMode(mode: PrismVisualMode): void {
  const safe = normalizePrismVisualMode(mode);
  memoryMode = safe;
  try {
    localStorage.setItem(PRISM_VISUAL_STORAGE_KEY, safe);
  } catch { /* 浏览器禁用存储时仅在当前标签页内存生效。 */ }
  window.dispatchEvent(new CustomEvent<PrismVisualMode>(PRISM_VISUAL_EVENT, { detail: safe }));
}

export function subscribePrismVisualMode(listener: (mode: PrismVisualMode) => void): () => void {
  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    listener(normalizePrismVisualMode(detail ?? getPrismVisualMode()));
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== PRISM_VISUAL_STORAGE_KEY) return;
    listener(getPrismVisualMode());
  };
  window.addEventListener(PRISM_VISUAL_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PRISM_VISUAL_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

export function formatSidebarClock(now: Date, currentLocale: string): { time: string; date: string; iso: string } {
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const isZh = currentLocale.toLowerCase().startsWith('zh');
  const weekday = new Intl.DateTimeFormat(isZh ? 'zh-CN' : 'en-US', { weekday: 'short' }).format(now);
  if (isZh) {
    const date = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} · ${weekday}`;
    return { time, date, iso: now.toISOString() };
  }
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const date = `${months[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()} · ${weekday}`;
  return { time, date, iso: now.toISOString() };
}
