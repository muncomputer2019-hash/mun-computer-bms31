import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Minus, Plus, RotateCcw, SunMedium } from 'lucide-react';
import {
  DEFAULT_SCREEN_BRIGHTNESS,
  MAX_SCREEN_BRIGHTNESS,
  MIN_SCREEN_BRIGHTNESS,
  SCREEN_BRIGHTNESS_PRESETS,
  useScreenBrightness,
} from '../services/screenBrightness';
import { useLanguage } from '../i18n/translations';

/**
 * Full-viewport non-interactive brightness layer.
 * Mounted outside scrolling/sticky app containers via a body portal so sticky headers,
 * fixed sidebars, dropdowns, modals, forms, dark/light themes, and the locked login UI
 * remain geometrically untouched.
 */
export const ScreenBrightnessOverlay: React.FC = () => {
  const { brightness } = useScreenBrightness();

  if (brightness === DEFAULT_SCREEN_BRIGHTNESS) {
    return null;
  }

  const overlay = (
    <div
      aria-hidden="true"
      data-testid="mun-brightness-overlay"
      className="mun-brightness-overlay no-print fixed inset-0 z-[99999] pointer-events-none select-none transform-gpu"
    />
  );

  if (typeof document !== 'undefined') {
    return createPortal(overlay, document.body);
  }
  return overlay;
};

interface ScreenBrightnessPanelProps {
  compact?: boolean;
}

export const ScreenBrightnessPanelContent: React.FC<ScreenBrightnessPanelProps> = ({
  compact = false,
}) => {
  const { t } = useLanguage();
  const { brightness, setBrightness, stepBrightness, resetBrightness } = useScreenBrightness();
  const isDefault = brightness === DEFAULT_SCREEN_BRIGHTNESS;

  return (
    <div className={compact ? 'space-y-3' : 'space-y-3.5'}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <SunMedium className="h-4 w-4 text-neutral-600 dark:text-neutral-300 shrink-0" />
          <span className="text-xs font-semibold text-neutral-950 dark:text-white truncate">
            {t.screenBrightness}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="font-mono tabular-nums text-xs font-semibold text-neutral-900 dark:text-neutral-100">
            {brightness}%
          </span>
          <button
            type="button"
            onClick={resetBrightness}
            disabled={isDefault}
            aria-label={t.brightnessReset}
            title={t.brightnessReset}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium transition-colors ${
              isDefault
                ? 'text-neutral-400 dark:text-neutral-600 cursor-not-allowed'
                : 'text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 cursor-pointer'
            }`}
          >
            <RotateCcw className="h-3 w-3" />
            <span>{t.brightnessReset}</span>
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => stepBrightness(-5)}
          disabled={brightness <= MIN_SCREEN_BRIGHTNESS}
          aria-label={t.brightnessDecrease}
          title={t.brightnessDecrease}
          className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-50 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
        >
          <Minus className="h-3.5 w-3.5" />
        </button>

        <input
          type="range"
          min={MIN_SCREEN_BRIGHTNESS}
          max={MAX_SCREEN_BRIGHTNESS}
          step={1}
          value={brightness}
          onChange={(e) => setBrightness(Number(e.target.value))}
          aria-label={t.screenBrightness}
          aria-valuemin={MIN_SCREEN_BRIGHTNESS}
          aria-valuemax={MAX_SCREEN_BRIGHTNESS}
          aria-valuenow={brightness}
          aria-valuetext={`${brightness}%`}
          className="flex-1 h-1.5 rounded-lg bg-neutral-200 dark:bg-neutral-700 accent-neutral-950 dark:accent-white cursor-pointer"
        />

        <button
          type="button"
          onClick={() => stepBrightness(5)}
          disabled={brightness >= MAX_SCREEN_BRIGHTNESS}
          aria-label={t.brightnessIncrease}
          title={t.brightnessIncrease}
          className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-950 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-50 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer shrink-0"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="grid grid-cols-4 gap-1.5">
        {SCREEN_BRIGHTNESS_PRESETS.map((preset) => {
          const active = brightness === preset.value;
          return (
            <button
              key={preset.value}
              type="button"
              onClick={() => setBrightness(preset.value)}
              className={`h-7 px-2 rounded-md text-[11px] font-mono tabular-nums font-medium transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'bg-neutral-950 text-white dark:bg-white dark:text-neutral-950'
                  : 'bg-neutral-100 dark:bg-neutral-800 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-700'
              }`}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
        {t.brightnessSavedHint}
      </p>
    </div>
  );
};

export const HeaderBrightnessControl: React.FC = () => {
  const { t } = useLanguage();
  const { brightness } = useScreenBrightness();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  const isAdjusted = brightness !== DEFAULT_SCREEN_BRIGHTNESS;

  return (
    <div ref={containerRef} className="relative inline-block shrink-0">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${t.screenBrightness}: ${brightness}%`}
        title={`${t.screenBrightness}: ${brightness}%`}
        className={`h-9 px-2.5 inline-flex items-center gap-1.5 rounded-md border text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
          open || isAdjusted
            ? 'border-neutral-900 dark:border-neutral-300 bg-neutral-100 dark:bg-neutral-800 text-neutral-950 dark:text-white'
            : 'border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-50 dark:hover:bg-neutral-800'
        }`}
      >
        <SunMedium className="h-3.5 w-3.5 shrink-0" />
        <span className="hidden lg:inline">{t.brightness}</span>
        {isAdjusted && (
          <span className="hidden sm:inline font-mono tabular-nums text-[11px] opacity-85">
            {brightness}%
          </span>
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t.screenBrightness}
          className="absolute right-0 mt-2 w-72 bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg shadow-lg p-3.5 z-40"
        >
          <ScreenBrightnessPanelContent compact />
        </div>
      )}
    </div>
  );
};
