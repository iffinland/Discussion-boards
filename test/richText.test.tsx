import { render } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';

import RichTextContent from '../src/components/forum/RichTextContent';
import {
  parseRichText,
  sanitizeImageSource,
} from '../src/services/forum/richTextParser';

vi.mock('qapp-core', () => ({ useAuth: () => ({}) }));

const ATTACKS = [
  // Ran a script in Chrome with version 1.1.
  '[img]https://x/[b]a[/b] qortal://x/onerror=window.__pwn=1//[/img]',
  '<img src=x onerror=window.__pwn=1>',
  '<script>window.__pwn=1</script>',
  '[img]javascript:window.__pwn=1[/img]',
  '[img]https://x/" onerror="window.__pwn=1[/img]',
  '[color=#ffffff" onmouseover="window.__pwn=1]a[/color]',
  '[code]</code><img src=x onerror=window.__pwn=1>[/code]',
  'qortal://APP/x"onmouseover="window.__pwn=1',
  '[imgqdn]a|b|"><img src=x onerror=window.__pwn=1>[/imgqdn]',
  '&lt;img src=x onerror=window.__pwn=1&gt;',
];

describe('post text', () => {
  test.each(ATTACKS)('cannot create a script: %s', (text) => {
    const { container } = render(<RichTextContent value={text} />);
    expect(container.querySelector('script, iframe, object')).toBeNull();
    container.querySelectorAll('*').forEach((element) => {
      element.getAttributeNames().forEach((name) => {
        expect(name.startsWith('on')).toBe(false);
        expect(element.getAttribute(name)).not.toMatch(/^\s*javascript:/i);
      });
    });
  });

  test('keeps formatting, links and code', () => {
    expect(parseRichText('[b]a[/b]\n[code][b]x[/b][/code]')).toEqual([
      {
        type: 'container',
        tag: 'b',
        color: undefined,
        children: [{ type: 'text', text: 'a' }],
      },
      { type: 'break' },
      { type: 'code', text: '[b]x[/b]', isInline: false },
    ]);
    expect(parseRichText('see qortal://APP/Test.')).toEqual([
      { type: 'text', text: 'see ' },
      { type: 'link', href: 'qortal://APP/Test' },
      { type: 'text', text: '.' },
    ]);
  });

  test('shows a tag without a pair as text', () => {
    expect(parseRichText('[b]a')).toEqual([
      { type: 'text', text: '[b]' },
      { type: 'text', text: 'a' },
    ]);
  });

  test('handles long and deeply nested text quickly', () => {
    const startedAt = performance.now();
    parseRichText('[b]'.repeat(20_000) + '[/b]'.repeat(20_000));
    parseRichText('[img]'.repeat(50_000));
    expect(performance.now() - startedAt).toBeLessThan(3000);
  });

  test('accepts only addresses of pictures', () => {
    expect(sanitizeImageSource('https://x/a.png')).toBe('https://x/a.png');
    expect(sanitizeImageSource('/arbitrary/IMAGE/n/i')).toBe(
      '/arbitrary/IMAGE/n/i'
    );
    expect(sanitizeImageSource('/arbitrary/../admin/stop')).toBeNull();
    expect(sanitizeImageSource('//evil/arbitrary/a')).toBeNull();
    expect(sanitizeImageSource('data:text/html,x')).toBeNull();
  });
});
