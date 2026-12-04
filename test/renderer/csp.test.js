/**
 * CSP guard for the renderer document.
 *
 * jsdom does not enforce Content-Security-Policy, so a broken policy would
 * only show up when a real Chromium loads the page (blank window, missing
 * fonts, broken preview). These checks pin the policy's shape and the markup
 * assumptions it relies on:
 *   - the meta tag exists, early, and allows the local script/style/font set
 *   - there are no inline <script> blocks or event-handler attributes
 *   - no remote http(s) asset URLs crept in
 */
const fs = require('fs');
const path = require('path');

const htmlPath = path.join(__dirname, '..', '..', 'renderer', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');

function cspContent() {
  // content is double-quoted in the document, and the policy itself contains
  // single quotes ('self'), so match on the double quote only.
  const match = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
  return match ? match[1] : null;
}

describe('renderer Content-Security-Policy', () => {
  test('the meta tag exists and precedes every stylesheet and script', () => {
    const csp = cspContent();
    expect(csp).toBeTruthy();
    const cspIndex = html.indexOf('Content-Security-Policy');
    const firstAsset = html.search(/<link\b|<script\b/i);
    expect(firstAsset).toBeGreaterThan(-1);
    expect(cspIndex).toBeLessThan(firstAsset);
  });

  test('locks down the risky directives', () => {
    const directives = Object.fromEntries(
      cspContent().split(';').map(part => part.trim()).filter(Boolean).map(part => {
        const [name, ...values] = part.split(/\s+/);
        return [name, values.join(' ')];
      })
    );

    expect(directives['default-src']).toBeDefined();
    expect(directives['script-src']).not.toContain('unsafe-inline');
    expect(directives['script-src']).not.toContain('unsafe-eval');
    expect(directives['object-src']).toBe("'none'");
    expect(directives['base-uri']).toBe("'none'");
    expect(directives['frame-src']).toBe("'none'");
    expect(directives['connect-src']).toBe("'none'");

    // The document is file://; the scheme has to be allowed explicitly.
    expect(directives['script-src']).toContain('file:');
    expect(directives['style-src']).toContain('file:');
    expect(directives['font-src']).toContain('file:');
    // Video thumbnails/previews are file URLs; watermark previews are data URLs.
    expect(directives['img-src']).toContain('data:');
    expect(directives['media-src']).toContain('blob:');
  });

  test('has no inline script blocks or inline event handlers', () => {
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
  });

  test('loads no remote assets', () => {
    expect(html).not.toMatch(/(src|href)\s*=\s*["']https?:\/\//i);
    const css = fs.readFileSync(path.join(__dirname, '..', '..', 'renderer', 'styles', 'index.css'), 'utf8');
    expect(css).not.toMatch(/url\(\s*["']?https?:\/\//i);
  });
});
