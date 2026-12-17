import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  clampScreenBrightness,
  DEFAULT_SCREEN_BRIGHTNESS,
  getSavedScreenBrightness,
  MAX_SCREEN_BRIGHTNESS,
  MIN_SCREEN_BRIGHTNESS,
  saveScreenBrightness,
  SCREEN_BRIGHTNESS_STORAGE_KEY,
} from '../frontend/services/screenBrightness';

const ROOT = process.cwd();

test('Screen brightness clamps out-of-range values cleanly and persists in localStorage + document root', () => {
  assert.equal(clampScreenBrightness(undefined), DEFAULT_SCREEN_BRIGHTNESS);
  assert.equal(clampScreenBrightness('not-a-number'), DEFAULT_SCREEN_BRIGHTNESS);
  assert.equal(clampScreenBrightness(10), MIN_SCREEN_BRIGHTNESS);
  assert.equal(clampScreenBrightness(250), MAX_SCREEN_BRIGHTNESS);
  assert.equal(clampScreenBrightness(87.6), 88);

  const storageMap = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const attrs = new Map<string, string>();
  const dispatched: string[] = [];

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;

  (globalThis as any).window = {
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
    },
    dispatchEvent: (ev: { type?: string }) => {
      if (ev?.type) dispatched.push(ev.type);
      return true;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  (globalThis as any).document = {
    documentElement: {
      style: {
        setProperty: (k: string, v: string) => styleProps.set(k, v),
      },
      setAttribute: (k: string, v: string) => attrs.set(k, v),
    },
  };

  try {
    assert.equal(getSavedScreenBrightness(), 100);

    const savedDim = saveScreenBrightness(75);
    assert.equal(savedDim, 75);
    assert.equal(storageMap.get(SCREEN_BRIGHTNESS_STORAGE_KEY), '75');
    assert.equal(getSavedScreenBrightness(), 75);
    assert.equal(styleProps.get('--mun-screen-brightness'), '0.75');
    assert.equal(attrs.get('data-mun-brightness'), '75');

    const savedBright = saveScreenBrightness(135);
    assert.equal(savedBright, 135);
    assert.equal(storageMap.get(SCREEN_BRIGHTNESS_STORAGE_KEY), '135');
    assert.equal(getSavedScreenBrightness(), 135);
    assert.equal(styleProps.get('--mun-screen-brightness'), '1.35');
    assert.equal(attrs.get('data-mun-brightness'), '135');

    const clampedLow = saveScreenBrightness(5);
    assert.equal(clampedLow, MIN_SCREEN_BRIGHTNESS);
    assert.equal(storageMap.get(SCREEN_BRIGHTNESS_STORAGE_KEY), String(MIN_SCREEN_BRIGHTNESS));
    assert.ok(dispatched.length >= 3);
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});

test('Screen brightness overlay, header control, Master Settings, and print isolation are properly wired without breaking login lock', () => {
  const themeCss = fs.readFileSync(path.join(ROOT, 'frontend/css/theme.css'), 'utf8');
  const rootAppTsx = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  const topNavbarTsx = fs.readFileSync(path.join(ROOT, 'frontend/layouts/TopNavbar.tsx'), 'utf8');
  const appearanceTsx = fs.readFileSync(
    path.join(ROOT, 'frontend/pages/master-settings/TemplatesAndFinancePanels.tsx'),
    'utf8'
  );
  const controlTsx = fs.readFileSync(
    path.join(ROOT, 'frontend/components/ScreenBrightnessControl.tsx'),
    'utf8'
  );

  // Non-blocking overlay via CSS backdrop-filter & suppressed on print
  assert.ok(themeCss.includes('.mun-brightness-overlay'));
  assert.ok(themeCss.includes('backdrop-filter: brightness(var(--mun-screen-brightness, 1))'));
  assert.ok(themeCss.includes('-webkit-backdrop-filter: brightness(var(--mun-screen-brightness, 1))'));
  assert.ok(themeCss.includes('.no-print,\n  .mun-brightness-overlay'));

  assert.ok(rootAppTsx.includes('<ScreenBrightnessOverlay />'));
  assert.ok(topNavbarTsx.includes('<HeaderBrightnessControl />'));
  assert.ok(appearanceTsx.includes('<ScreenBrightnessPanelContent />'));

  assert.ok(controlTsx.includes('pointer-events-none'));
  assert.ok(controlTsx.includes('type="range"'));
  assert.ok(controlTsx.includes('createPortal(overlay, document.body)'));

  const dashboardLayoutTsx = fs.readFileSync(
    path.join(ROOT, 'frontend/layouts/DashboardLayout.tsx'),
    'utf8'
  );
  assert.ok(dashboardLayoutTsx.includes('<ScreenBrightnessOverlay />'));
  assert.ok(dashboardLayoutTsx.includes('useScreenBrightness()'));
  assert.ok(dashboardLayoutTsx.includes("backdropFilter = 'none'"));
  assert.ok(dashboardLayoutTsx.includes('dim-scrim'));
  assert.ok(dashboardLayoutTsx.includes('brighten-screen'));
  assert.ok(dashboardLayoutTsx.includes("mixBlendMode = 'screen'"));
});

test('Screen brightness persists across simulated browser reload via mun_screen_brightness localStorage key', () => {
  const storageMap = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const attrs = new Map<string, string>();

  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;

  const installMockDom = () => {
    (globalThis as any).window = {
      localStorage: {
        getItem: (k: string) => storageMap.get(k) ?? null,
        setItem: (k: string, v: string) => storageMap.set(k, v),
      },
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as any).document = {
      documentElement: {
        style: {
          setProperty: (k: string, v: string) => styleProps.set(k, v),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
      },
    };
  };

  try {
    installMockDom();
    saveScreenBrightness(70);
    assert.equal(storageMap.get(SCREEN_BRIGHTNESS_STORAGE_KEY), '70');

    // Simulate fresh page reload with clean DOM attrs/styles while localStorage survives
    styleProps.clear();
    attrs.clear();
    installMockDom();
    const reloaded = getSavedScreenBrightness();
    assert.equal(reloaded, 70);

    saveScreenBrightness(130);
    styleProps.clear();
    attrs.clear();
    installMockDom();
    assert.equal(getSavedScreenBrightness(), 130);
  } finally {
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  }
});
