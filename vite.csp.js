/**
 * Vite build plugin that injects a strict zero-external-network Content Security Policy
 * into index.html / jw.html during production builds.
 */
export function strictCspPlugin(isSingleFile) {
  const csp = isSingleFile
    ? [
        "default-src 'none'",
        "script-src 'unsafe-inline' 'wasm-unsafe-eval'",
        "style-src 'unsafe-inline'",
        "img-src data: blob:",
        "font-src data:",
        "connect-src data: blob:",
        "worker-src blob:",
        "media-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join('; ')
    : [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self' data: blob:",
        "worker-src 'self' blob:",
        "media-src 'none'",
        "frame-src 'none'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ');

  return {
    name: 'inject-strict-csp',
    apply: 'build',
    transformIndexHtml(html) {
      const metaTag = `  <meta http-equiv="Content-Security-Policy" content="${csp}" />\n`;
      if (html.includes('http-equiv="Content-Security-Policy"')) return html;
      return html.replace('<meta charset="UTF-8" />\n', `<meta charset="UTF-8" />\n${metaTag}`);
    },
  };
}
