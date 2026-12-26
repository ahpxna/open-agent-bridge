import {describe, expect, it} from 'vitest';
import {chooseModel, labels} from '../gemini-web/gemini-chat-labels.js';
import {chatUrl, decodeThreads, encodeThreads} from '../gemini-web/gemini-chat-threads.js';

describe('Gemini chat thread store', () => {
  it('round trips named threads, including names that are object properties', () => {
    const threads = new Map([['research', 'https://gemini.google.com/app/abc123'],
      ['__proto__', 'https://gemini.google.com/app/xyz456']]);
    expect(decodeThreads(encodeThreads(threads))).toEqual(threads);
  });
  it('rejects malformed stores and non-chat URLs', () => {
    for (const input of ['null', '[]', '{"name":123}', '{"name":"https://example.com/app/a"}'])
      expect(() => decodeThreads(input)).toThrow();
    for (const url of ['https://gemini.google.com/app', 'https://gemini.google.com/app/abc?x=1',
      'https://gemini.google.com.evil.test/app/abc', 'https://user@gemini.google.com/app/abc'])
      expect(() => chatUrl(url)).toThrow();
  });
  it('normalizes trailing slashes', () => {
    expect(chatUrl('https://gemini.google.com/app/abc/')).toBe('https://gemini.google.com/app/abc');
  });
});

describe('Gemini chat label matching', () => {
  it('prefers Helium regardless of order', () => {
    expect(chooseModel([{label: 'Auto', disabled: false}, {label: 'Everyday help Helium', disabled: false}])?.label).toBe('Everyday help Helium');
  });
  it('falls back to English or Vietnamese Auto on quota or missing Helium', () => {
    for (const label of ['Auto', 'Tự động (nhanh)'])
      expect(chooseModel([{label: 'Helium', disabled: true}, {label, disabled: false}])?.label).toBe(label);
    expect(chooseModel([{label: 'Auto', disabled: false}])?.label).toBe('Auto');
  });
  it('never chooses disabled Auto or an unrelated model', () => {
    expect(chooseModel([{label: 'Auto', disabled: true}, {label: 'Pro', disabled: false}])).toBeUndefined();
  });
  it('recognizes both languages for the probe controls', () => {
    for (const label of ['Import code', 'Nhập mã']) expect(labels.importCode.test(label)).toBe(true);
    for (const label of ['More uploads', 'Tải lên khác']) expect(labels.moreUploads.test(label)).toBe(true);
    for (const label of ['Send message', 'Gửi tin nhắn']) expect(labels.send.test(label)).toBe(true);
    expect(labels.send.test('Send feedback')).toBe(false);
  });
});
