export type MonitorOptions = {
  /** The server, e.g. https://work.example.com */
  url: string;
  /** The key of a mobile app from Monitor Setup (mntr_...) */
  key: string;
  /** Defaults to the app's own version */
  release?: string;
  /** Defaults to the app's own build number */
  build?: string;
  /** AsyncStorage, or any object with getItem, setItem and removeItem, so reports survive the app dying */
  storage?: { getItem(key: string): Promise<string | null> | string | null; setItem(key: string, value: string): Promise<void> | void; removeItem(key: string): Promise<void> | void };
  userId?: string;
  /** For Expo Go, where the native part is missing: values from expo-device and expo-application */
  deviceInfo?: { model?: string; manufacturer?: string; osVersion?: string; appVersion?: string; build?: string; totalMemoryMb?: number };
  /** Report the JS thread blocked longer than this many ms (default 5000; 0 turns it off) */
  jsBlockedMs?: number;
  /** Report unhandled promise rejections (Hermes); default true */
  promiseRejections?: boolean;
};
export function init(options: MonitorOptions): Promise<void>;
export function setUser(userId: string | null): void;
export function addBreadcrumb(message: string, category?: string): void;
export function trackScreen(name: string): void;
export function captureException(error: unknown, opts?: { fatal?: boolean }): Promise<unknown>;
export function flush(): Promise<void>;
export function testNativeCrash(): void;
export function stop(): void;
export function hasNative(): boolean;
