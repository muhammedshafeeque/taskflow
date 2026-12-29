/**
 * Keyboard shortcut labels for the user's platform (AUT-279): ⌘ on macOS, iPadOS and iOS, Ctrl everywhere else
 * (Linux, Windows, ChromeOS). The shortcuts themselves accept either key, so only the label changes.
 */
type NavigatorLike = { platform?: string; userAgent?: string; userAgentData?: { platform?: string } };

export function isApplePlatform(nav: NavigatorLike | undefined = typeof navigator === 'undefined' ? undefined : (navigator as NavigatorLike)): boolean {
  if (!nav) return false;
  const platform = nav.userAgentData?.platform || nav.platform || '';
  if (platform) return /mac|iphone|ipad|ipod/i.test(platform);
  return /Macintosh|Mac OS X|iPhone|iPad|iPod/i.test(nav.userAgent ?? '');
}

/** The name of the modifier key: "⌘" or "Ctrl". */
export function modKeyName(nav?: NavigatorLike): string {
  return isApplePlatform(nav) ? '⌘' : 'Ctrl';
}

/**
 * A shortcut with the modifier key, e.g. "⌘K" or "Ctrl K" for a key cap, and "⌘K" or "Ctrl+K" in running text such
 * as a tooltip.
 */
export function shortcutLabel(key: string, style: 'key' | 'text' = 'key', nav?: NavigatorLike): string {
  const k = key.length === 1 ? key.toUpperCase() : key;
  if (isApplePlatform(nav)) return `⌘${k}`;
  return style === 'key' ? `Ctrl ${k}` : `Ctrl+${k}`;
}
