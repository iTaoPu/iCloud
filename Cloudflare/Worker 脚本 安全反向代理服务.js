/**
 * 高性能纯净版反代 (性能安全优化版)
 * 特性：结构与变量兼容、Cookie/正则转义/防循环、降低风控与安全风险
 */

const DEFAULT_CONFIG = {
  TARGET_HOST: '', // 建议通过环境变量 TARGET_HOSTNAME 配置，留空则校验拦截
  FORCE_HTTPS: true,
  CORS_ENABLED: false
};

const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
];

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeHost(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim().toLowerCase();
}

export default {
  async fetch(request, env, ctx) {
    try {
      const actualTargetHost = normalizeHost(env?.TARGET_HOSTNAME || DEFAULT_CONFIG.TARGET_HOST);
      const url = new URL(request.url);
      const proxyHost = url.host;

      // 1. 配置与死循环校验
      if (!actualTargetHost || actualTargetHost === '目标域名') {
        return new Response('Proxy Error: TARGET_HOSTNAME is not configured.', { status: 500 });
      }
      if (actualTargetHost === url.hostname.toLowerCase()) {
        return new Response('Proxy Error: Target host equals proxy host.', { status: 500 });
      }

      const protocol = DEFAULT_CONFIG.FORCE_HTTPS ? 'https:' : url.protocol;
      const targetUrl = new URL(url.pathname + url.search, `${protocol}//${actualTargetHost}`);

      const newHeaders = new Headers(request.headers);
      newHeaders.set('Host', actualTargetHost);
      newHeaders.set('Referer', `${protocol}//${actualTargetHost}/`);

      // 保留原版 IP 锁定 UA 逻辑（仅移除会导致长度错乱的 content-length，不删 cf-* / x-forwarded-*）
      const visitorIP = request.headers.get('cf-connecting-ip') || '127.0.0.1';
      let hash = 0;
      for (let i = 0; i < visitorIP.length; i++) {
        hash = ((hash << 5) - hash) + visitorIP.charCodeAt(i);
        hash |= 0;
      }
      newHeaders.set('User-Agent', UA_POOL[Math.abs(hash) % UA_POOL.length]);
      newHeaders.delete('content-length');

      const response = await fetch(targetUrl.toString(), {
        method: request.method,
        headers: newHeaders,
        body: (request.method !== 'GET' && request.method !== 'HEAD') ? request.body : undefined,
        redirect: 'manual'
      });

      const responseHeaders = new Headers(response.headers);
      const hostRegex = new RegExp(escapeRegExp(actualTargetHost), 'gi');

      // 2. 拦截重定向（转义正则 + 兼容相对/同域跳转）
      const location = responseHeaders.get('Location');
      if (location) {
        try {
          const resolved = new URL(location, targetUrl);
          if (resolved.hostname.toLowerCase() === actualTargetHost) {
            resolved.protocol = url.protocol;
            resolved.host = proxyHost;
            responseHeaders.set('Location', resolved.toString());
          } else {
            responseHeaders.set('Location', location.replace(hostRegex, proxyHost));
          }
        } catch {
          responseHeaders.set('Location', location.replace(hostRegex, proxyHost));
        }
      }

      // 3. 改写多条 Set-Cookie（保留全部 Cookie，兼容 .domain）
      const cookies = typeof responseHeaders.getSetCookie === 'function'
        ? responseHeaders.getSetCookie()
        : (responseHeaders.get('set-cookie') ? [responseHeaders.get('set-cookie')] : []);
      if (cookies.length > 0) {
        responseHeaders.delete('set-cookie');
        for (const cookie of cookies) {
          responseHeaders.append(
            'Set-Cookie',
            cookie.replace(new RegExp(`(;\\s*domain=)\\.?${escapeRegExp(actualTargetHost)}`, 'gi'), `$1${url.hostname}`)
          );
        }
      }

      // 4. 安全与私有化配置（默认关闭全站 * CORS，保留 CSP，仅防收录）
      if (DEFAULT_CONFIG.CORS_ENABLED) {
        responseHeaders.set('Access-Control-Allow-Origin', url.origin);
      }
      responseHeaders.set('X-Robots-Tag', 'noindex, nofollow');
      responseHeaders.delete('x-frame-options');

      const contentType = (responseHeaders.get('content-type') || '').toLowerCase();

      if (contentType.includes('text/html')) {
        responseHeaders.delete('content-length');
        responseHeaders.delete('content-encoding');

        return new HTMLRewriter()
          .on('a, link, img, script, form', {
            element(el) {
              const attr = el.tagName === 'link' || el.tagName === 'a'
                ? 'href'
                : (el.tagName === 'form' ? 'action' : 'src');
              const value = el.getAttribute(attr);
              if (value && value.toLowerCase().includes(actualTargetHost)) {
                el.setAttribute(attr, value.replace(hostRegex, proxyHost));
              }
            }
          })
          .transform(new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: responseHeaders
          }));
      }

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders
      });
    } catch (err) {
      return new Response(`Proxy Error: ${err.message}`, { status: 502 });
    }
  }
};
