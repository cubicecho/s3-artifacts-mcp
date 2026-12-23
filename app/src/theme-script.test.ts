import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { THEME_PRE_PAINT_SCRIPT } from '@/components/ui/theme-preference-base';

// The theme is applied by an inline script in index.html, before the bundle loads, so a dark-theme reader gets no
// white flash. It is cubeui's script pasted whole: an edited or stale copy brings the flash back, or reads keys the
// app no longer writes, and nothing else would notice.

const INDEX_HTML = new URL('../index.html', import.meta.url);

describe('index.html', () => {
  it("inlines cubeui's pre-paint script exactly as published", () => {
    const html = readFileSync(INDEX_HTML, 'utf8');

    expect(html).toContain(`<script>${THEME_PRE_PAINT_SCRIPT}</script>`);
  });
});
