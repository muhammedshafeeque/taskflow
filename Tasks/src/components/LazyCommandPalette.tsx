import { Suspense, useEffect, useState } from 'react';
import { lazyPage, retryImport } from '../lib/lazyPage';

const load = () => import('./CommandPalette');
const CommandPalette = lazyPage(load);

/**
 * Ctrl+K search (AUT-418): this small listener stays in the main bundle, and the palette itself loads the first time
 * someone opens it, or once the browser is idle, so it opens at once when asked for.
 */
export default function LazyCommandPalette() {
  const [wanted, setWanted] = useState(false);
  useEffect(() => {
    if (wanted) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setWanted(true);
      }
    };
    const onOpen = () => setWanted(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('atrium:open-command-palette', onOpen);
    const idle = window.setTimeout(() => void retryImport(load).catch(() => undefined), 4000);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('atrium:open-command-palette', onOpen);
      window.clearTimeout(idle);
    };
  }, [wanted]);
  if (!wanted) return null;
  return (
    <Suspense fallback={null}>
      <CommandPalette startOpen />
    </Suspense>
  );
}
