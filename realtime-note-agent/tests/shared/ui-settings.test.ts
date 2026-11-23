import { describe, expect, it } from 'vitest';
import { DEFAULT_UI_SETTINGS, MODE_OPTIONS, normalizeUiSettings, validateUiSettings } from '../../src/shared/ui-settings';

describe('normalizeUiSettings', () => {
  it('沒有資料 → 預設值', () => {
    expect(normalizeUiSettings(undefined)).toEqual(DEFAULT_UI_SETTINGS);
    expect(normalizeUiSettings({})).toEqual(DEFAULT_UI_SETTINGS);
  });

  it('合法值原樣保留', () => {
    expect(normalizeUiSettings({ mode: 'record', sourceLang: 'ja', targetLang: 'en', subtitles: false })).toEqual({
      mode: 'record',
      sourceLang: 'ja',
      targetLang: 'en',
      subtitles: false,
    });
  });

  it('不認得的值逐欄退回預設（不整份丟掉）', () => {
    expect(normalizeUiSettings({ mode: 'turbo', sourceLang: 'ja', targetLang: 'fr' })).toEqual({
      mode: 'realtime',
      sourceLang: 'ja',
      targetLang: 'zh',
      subtitles: true,
    });
    expect(normalizeUiSettings({ sourceLang: 42, targetLang: null })).toEqual(DEFAULT_UI_SETTINGS);
  });

  it('subtitles 只接受布林；預設開啟', () => {
    expect(normalizeUiSettings({}).subtitles).toBe(true);
    expect(normalizeUiSettings({ subtitles: 'no' }).subtitles).toBe(true);
    expect(normalizeUiSettings({ subtitles: false }).subtitles).toBe(false);
  });

  it('翻譯語言不能是 auto', () => {
    expect(normalizeUiSettings({ targetLang: 'auto' }).targetLang).toBe('zh');
  });
});

describe('validateUiSettings', () => {
  it('預設值可以開始', () => {
    expect(validateUiSettings(DEFAULT_UI_SETTINGS)).toBeNull();
  });

  it('「先錄後處理」可以開始', () => {
    expect(validateUiSettings({ ...DEFAULT_UI_SETTINGS, mode: 'record' })).toBeNull();
  });

  it('「先錄後處理」的提示說明要先啟動離線辨識服務', () => {
    const rec = MODE_OPTIONS.find((o) => o.value === 'record');
    expect(rec?.available).toBe(true);
    expect(rec?.hint).toContain('start-offline.ps1');
  });

  it('影片語言與翻譯語言相同 → 不能開始', () => {
    expect(validateUiSettings({ ...DEFAULT_UI_SETTINGS, sourceLang: 'ja', targetLang: 'ja' })).toContain('相同');
  });

  it('自動偵測不算相同，可以開始', () => {
    expect(validateUiSettings({ ...DEFAULT_UI_SETTINGS, sourceLang: 'auto', targetLang: 'zh' })).toBeNull();
  });
});
