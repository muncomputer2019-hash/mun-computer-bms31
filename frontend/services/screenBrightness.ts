import { useCallback, useEffect, useState } from 'react';

export const SCREEN_BRIGHTNESS_STORAGE_KEY = 'mun_screen_brightness';
export const SCREEN_BRIGHTNESS_EVENT = 'mun:screen-brightness-changed';
export const MIN_SCREEN_BRIGHTNESS = 50;
export const MAX_SCREEN_BRIGHTNESS = 150;
export const DEFAULT_SCREEN_BRIGHTNESS = 100;
export const SCREEN_BRIGHTNESS_PRESETS = [
  { value: 70, label: '70%' },
  { value: 85, label: '85%' },
  { value: 100, label: '100%' },
  { value: 125, label: '125%' },
] as const;

type BrightnessListener = (level: number) => void;
const brightnessListeners = new Set<BrightnessListener>();

export function clampScreenBrightness(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return DEFAULT_SCREEN_BRIGHTNESS;
  const rounded = Math.round(num);
  if (rounded < MIN_SCREEN_BRIGHTNESS) return MIN_SCREEN_BRIGHTNESS;
  if (rounded > MAX_SCREEN_BRIGHTNESS) return MAX_SCREEN_BRIGHTNESS;
  return rounded;
}

export function getSavedScreenBrightness(): number {
  if (typeof window === 'undefined') return DEFAULT_SCREEN_BRIGHTNESS;
  try {
    const raw = window.localStorage.getItem(SCREEN_BRIGHTNESS_STORAGE_KEY);
    if (raw === null || raw.trim() === '') return DEFAULT_SCREEN_BRIGHTNESS;
    return clampScreenBrightness(raw);
  } catch {
    return DEFAULT_SCREEN_BRIGHTNESS;
  }
}

export function applyScreenBrightnessToDocument(level: number): number {
  const clamped = clampScreenBrightness(level);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.style.setProperty('--mun-screen-brightness', (clamped / 100).toFixed(2));
    root.setAttribute('data-mun-brightness', String(clamped));
  }
  return clamped;
}

export function saveScreenBrightness(level: number): number {
  const clamped = applyScreenBrightnessToDocument(level);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(SCREEN_BRIGHTNESS_STORAGE_KEY, String(clamped));
    } catch {
      // Ignore storage quota or private browsing errors
    }
    try {
      window.dispatchEvent(
        new CustomEvent(SCREEN_BRIGHTNESS_EVENT, { detail: { brightness: clamped } })
      );
    } catch {
      // Ignore environments without CustomEvent support
    }
  }
  brightnessListeners.forEach((listener) => {
    try {
      listener(clamped);
    } catch {
      // Isolate listener errors
    }
  });
  return clamped;
}

// Synchronize root CSS variable immediately before first React paint
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  applyScreenBrightnessToDocument(getSavedScreenBrightness());
}

export function useScreenBrightness() {
  const [brightness, setBrightnessState] = useState<number>(() => getSavedScreenBrightness());

  useEffect(() => {
    const initial = applyScreenBrightnessToDocument(getSavedScreenBrightness());
    setBrightnessState(initial);

    const handleInternalUpdate: BrightnessListener = (next) => {
      setBrightnessState(next);
    };
    brightnessListeners.add(handleInternalUpdate);

    const handleStorage = (event: StorageEvent) => {
      if (event.key === SCREEN_BRIGHTNESS_STORAGE_KEY) {
        const next = applyScreenBrightnessToDocument(getSavedScreenBrightness());
        setBrightnessState(next);
      }
    };

    const handleCustomEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ brightness?: number }>).detail;
      if (detail && typeof detail.brightness === 'number') {
        const clamped = applyScreenBrightnessToDocument(detail.brightness);
        setBrightnessState(clamped);
      }
    };

    window.addEventListener('storage', handleStorage);
    window.addEventListener(SCREEN_BRIGHTNESS_EVENT, handleCustomEvent);

    return () => {
      brightnessListeners.delete(handleInternalUpdate);
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener(SCREEN_BRIGHTNESS_EVENT, handleCustomEvent);
    };
  }, []);

  const setBrightness = useCallback((next: number) => {
    const saved = saveScreenBrightness(next);
    setBrightnessState(saved);
  }, []);

  const stepBrightness = useCallback((delta: number) => {
    const current = getSavedScreenBrightness();
    const saved = saveScreenBrightness(current + delta);
    setBrightnessState(saved);
  }, []);

  const resetBrightness = useCallback(() => {
    const saved = saveScreenBrightness(DEFAULT_SCREEN_BRIGHTNESS);
    setBrightnessState(saved);
  }, []);

  return {
    brightness,
    setBrightness,
    stepBrightness,
    resetBrightness,
  };
}
