/**
 * Cloudflare Worker 简约短链服务（安全修复 / ES Module 版）
 * KV 绑定变量名：URL_SHORT_KV
 */

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const { pathname } = url;

      if (pathname === "/favicon.ico") {
        return new Response(null, { status: 204 });
      }

      if (pathname === "/") {
        return serveFrontend();
      }

      if (pathname.startsWith("/api/")) {
        return handleAPIRequest(request, env, url);
      }

      return handleRedirect(pathname, env);
    } catch (error) {
      console.error("Error handling request:", error);
      return new Response("服务器内部错误", { status: 500 });
    }
  }
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}

// 使用 SHA-256 哈希存储密码，避免 KV 明文泄露
async function hashPassword(password) {
  const data = new TextEncoder().encode(password);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isValidHttpUrl(input, selfHostname) {
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.hostname.toLowerCase() === selfHostname.toLowerCase()) return false;
    return true;
  } catch {
    return false;
  }
}

async function handleAPIRequest(request, env, reqUrl) {
  const kv = env.URL_SHORT_KV;
  const { pathname } = reqUrl;

  if (pathname === "/api/shorten") {
    if (request.method !== "POST") {
      return jsonResponse({ error: "请求方法不允许" }, 405, { Allow: "POST" });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "请求体格式无效" }, 400);
    }

    const { url, slug, expiry, password, maxVisits } = body;

    if (!url || !isValidHttpUrl(url, reqUrl.hostname)) {
      return jsonResponse({ error: "链接无效，仅支持 http/https 且不能缩短本站域名" }, 400);
    }

    let parsedMaxVisits = null;
    if (maxVisits !== undefined && maxVisits !== null && maxVisits !== "") {
      parsedMaxVisits = parseInt(maxVisits, 10);
      if (isNaN(parsedMaxVisits) || parsedMaxVisits <= 0) {
        return jsonResponse({ error: "最大访问次数必须大于 0" }, 400);
      }
    }

    let expiryTimestamp = null;
    if (expiry) {
      const expiryDate = new Date(expiry);
      if (isNaN(expiryDate.getTime()) || expiryDate.getTime() <= Date.now()) {
        return jsonResponse({ error: "有效期必须大于当前时间" }, 400);
      }
      expiryTimestamp = expiryDate.getTime();
    }

    let shortSlug;
    const reserved = new Set(["api", "favicon.ico"]);
    if (slug) {
      if (slug.length < 3 || slug.length > 64 || !/^[a-zA-Z0-9-_]+$/.test(slug) || reserved.has(slug.toLowerCase())) {
        return jsonResponse({ error: "自定义链接需为 3-64 位字母、数字、横线或下划线" }, 400);
      }
      const existing = await kv.get(slug);
      if (existing) {
        return jsonResponse({ error: "该自定义链接已被使用" }, 400);
      }
      shortSlug = slug;
    } else {
      shortSlug = await generateUniqueSlug(kv);
      if (!shortSlug) {
        return jsonResponse({ error: "系统繁忙，请稍后重试" }, 500);
      }
    }

    const passwordHash = password ? await hashPassword(password) : null;
    const record = {
      url,
      expiry: expiryTimestamp,
      passwordHash,
      created: Date.now(),
      maxVisits: parsedMaxVisits,
      visits: 0
    };

    // 同时写入 KV 原生 expirationTtl（最小 60 秒），自动清理过期键
    const putOptions = {};
    if (expiryTimestamp) {
      const ttlSeconds = Math.floor((expiryTimestamp - Date.now()) / 1000);
      if (ttlSeconds >= 60) {
        putOptions.expirationTtl = ttlSeconds;
      }
    }

    await kv.put(shortSlug, JSON.stringify(record), putOptions);

    return jsonResponse({ shortened: `${reqUrl.origin}/${shortSlug}` });
  }

  if (pathname.startsWith("/api/verify/")) {
    if (request.method !== "POST") {
      return jsonResponse({ error: "请求方法不允许" }, 405, { Allow: "POST" });
    }

    const slug = decodeURIComponent(pathname.slice("/api/verify/".length));
    const raw = await kv.get(slug);
    if (!raw) {
      return jsonResponse({ error: "链接不存在" }, 404);
    }

    const data = JSON.parse(raw);
    const { url, expiry, passwordHash, maxVisits, visits = 0 } = data;

    if (expiry && Date.now() > expiry) {
      await kv.delete(slug);
      return jsonResponse({ error: "链接已过期" }, 410);
    }

    if (maxVisits && visits >= maxVisits) {
      await kv.delete(slug);
      return jsonResponse({ error: "链接访问次数已达上限" }, 410);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "请求体格式无效" }, 400);
    }

    const inputHash = body.password ? await hashPassword(body.password) : "";
    if (!passwordHash || inputHash !== passwordHash) {
      return jsonResponse({ success: false, error: "密码错误" }, 403);
    }

    if (maxVisits) {
      const newVisits = visits + 1;
      if (newVisits >= maxVisits) {
        await kv.delete(slug);
      } else {
        await kv.put(slug, JSON.stringify({ ...data, visits: newVisits }));
      }
    }

    return jsonResponse({ success: true, url });
  }

  return jsonResponse({ error: "接口不存在" }, 404);
}

async function handleRedirect(pathname, env) {
  const kv = env.URL_SHORT_KV;
  const slug = pathname.slice(1);
  if (!slug) return new Response("链接不存在", { status: 404 });

  const raw = await kv.get(slug);
  if (!raw) {
    return new Response("链接不存在", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }

  const data = JSON.parse(raw);
  const { url, expiry, passwordHash, maxVisits, visits = 0 } = data;

  if (expiry && Date.now() > expiry) {
    await kv.delete(slug);
    return new Response("链接已过期", {
      status: 410,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }

  if (maxVisits && visits >= maxVisits) {
    await kv.delete(slug);
    return new Response("链接访问次数已达上限", {
      status: 410,
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }

  if (passwordHash) {
    return servePasswordPage(slug);
  }

  if (maxVisits) {
    const newVisits = visits + 1;
    if (newVisits >= maxVisits) {
      await kv.delete(slug);
    } else {
      await kv.put(slug, JSON.stringify({ ...data, visits: newVisits }));
    }
  }

  return Response.redirect(url, 302);
}

async function generateUniqueSlug(kv, length = 6, maxAttempts = 10) {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  for (let i = 0; i < maxAttempts; i++) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    const slug = Array.from(bytes, (b) => chars[b % chars.length]).join("");
    const existing = await kv.get(slug);
    if (!existing) return slug;
  }
  return null;
}

function servePasswordPage(slug) {
  const safeSlug = JSON.stringify(slug);
  const html = `<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>密码保护链接</title>
  <link href="https://fastly.jsdelivr.net/npm/tailwindcss@2.2.19/dist/tailwind.min.css" rel="stylesheet">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🔒</text></svg>">
</head>
<body class="bg-gray-100">
  <main class="container mx-auto p-4 max-w-md min-h-screen flex items-center justify-center">
    <div class="bg-white rounded-lg shadow-md p-6 w-full">
      <h1 class="text-2xl font-bold mb-6 text-center text-gray-800">密码保护链接</h1>
      <form id="password-form" class="space-y-4">
        <div>
          <label for="password" class="block text-sm font-medium text-gray-700 mb-1">请输入访问码：</label>
          <input id="password" type="password" class="w-full p-2 border border-gray-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500" required>
        </div>
        <button type="submit" class="w-full bg-blue-500 text-white py-2 px-4 rounded-md hover:bg-blue-600 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2">
          访问链接
        </button>
      </form>
      <div id="error" class="mt-4 text-red-500 text-center"></div>
    </div>
  </main>
  <script>
    const SLUG = ${safeSlug};
    document.getElementById('password-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      const pwd = document.getElementById('password').value;
      const errDiv = document.getElementById('error');
      btn.disabled = true;
      btn.textContent = '验证中...';
      errDiv.textContent = '';
      try {
        const res = await fetch('/api/verify/' + encodeURIComponent(SLUG), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pwd })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          window.location.href = data.url;
        } else {
          errDiv.textContent = data.error || '密码错误';
        }
      } catch {
        errDiv.textContent = '发生错误，请重试';
      } finally {
        btn.disabled = false;
        btn.textContent = '访问链接';
      }
    });
  </script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "X-Robots-Tag": "noindex, nofollow"
    }
  });
}

function serveFrontend() {
  const frontendHTML = `<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>短链接生成器</title>
  <link href="https://fastly.jsdelivr.net/npm/tailwindcss@2.2.19/dist/tailwind.min.css" rel="stylesheet">
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🔗</text></svg>">
</head>
<body class="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100">
  <main class="container mx-auto p-6 max-w-2xl">
    <div class="text-center mb-12">
      <h1 class="text-6xl font-extrabold mb-4">
        <span class="bg-clip-text text-transparent bg-gradient-to-r from-blue-500 via-indigo-500 to-purple-500 hover:from-purple-500 hover:via-indigo-500 hover:to-blue-500 transition-all duration-500">
          简约短链
        </span>
      </h1>
      <p class="text-gray-600 text-lg mb-4">简单、安全的链接缩短服务</p>
    </div>

    <div class="bg-white rounded-xl shadow-lg p-8 backdrop-blur-sm bg-opacity-90">
      <form id="shorten-form" class="space-y-6">
        <div class="space-y-4">
          <div>
            <label for="url" class="block text-sm font-semibold text-gray-700 mb-2">
              输入链接 <span class="text-gray-500 font-normal">（必填）</span>
            </label>
            <input id="url" type="url" class="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200" placeholder="https://example.com" required>
          </div>
          <div class="grid md:grid-cols-2 gap-4">
            <div>
              <label for="slug" class="block text-sm font-semibold text-gray-700 mb-2">
                自定义短链接 <span class="text-gray-500 font-normal">（可选）</span>
              </label>
              <input id="slug" type="text" class="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200" placeholder="自定义链接">
            </div>
            <div>
              <label for="expiry" class="block text-sm font-semibold text-gray-700 mb-2">
                有效期 <span class="text-gray-500 font-normal">（可选）</span>
              </label>
              <select id="expiry" class="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200">
                <option value="">永久有效</option>
                <option value="1h">1小时</option>
                <option value="24h">24小时</option>
                <option value="7d">7天</option>
                <option value="30d">30天</option>
                <option value="custom">自定义时间</option>
              </select>
              <input id="customExpiry" type="datetime-local" class="hidden w-full mt-2 p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200">
            </div>
          </div>
          <div class="grid md:grid-cols-2 gap-4">
            <div>
              <label for="password" class="block text-sm font-semibold text-gray-700 mb-2">
                访问密码 <span class="text-gray-500 font-normal">（可选）</span>
              </label>
              <input id="password" type="password" class="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200" placeholder="设置密码">
            </div>
            <div>
              <label for="maxVisits" class="block text-sm font-semibold text-gray-700 mb-2">
                最大访问次数 <span class="text-gray-500 font-normal">（可选）</span>
              </label>
              <input id="maxVisits" type="number" min="1" class="w-full p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition duration-200" placeholder="10">
            </div>
          </div>
        </div>
        <button type="submit" class="w-full bg-gradient-to-r from-blue-500 to-indigo-600 text-white py-3 px-6 rounded-lg font-medium hover:from-blue-600 hover:to-indigo-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transform hover:-translate-y-0.5 transition duration-200">
          生成短链接
        </button>
      </form>
      <div id="result" class="mt-8"></div>
    </div>
  </main>

  <script>
    document.getElementById('shorten-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      const resultDiv = document.getElementById('result');
      btn.disabled = true;
      btn.textContent = '生成中...';
      resultDiv.innerHTML = '';

      try {
        const expiry = document.getElementById('expiry').value;
        let expiryDate = null;
        if (expiry) {
          const now = Date.now();
          if (expiry === '1h') expiryDate = new Date(now + 3600000);
          else if (expiry === '24h') expiryDate = new Date(now + 86400000);
          else if (expiry === '7d') expiryDate = new Date(now + 7 * 86400000);
          else if (expiry === '30d') expiryDate = new Date(now + 30 * 86400000);
          else if (expiry === 'custom') {
            const val = document.getElementById('customExpiry').value;
            if (val) expiryDate = new Date(val);
          }
        }

        const res = await fetch('/api/shorten', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: document.getElementById('url').value.trim(),
            slug: document.getElementById('slug').value.trim(),
            expiry: expiryDate && !isNaN(expiryDate.getTime()) ? expiryDate.toISOString() : null,
            password: document.getElementById('password').value,
            maxVisits: document.getElementById('maxVisits').value
          })
        });

        const data = await res.json();
        const box = document.createElement('div');
        box.className = res.ok ? 'p-4 bg-green-50 rounded-lg' : 'p-4 bg-red-50 rounded-lg';

        if (res.ok) {
          const title = document.createElement('p');
          title.className = 'text-green-800 font-medium mb-2';
          title.textContent = '短链接生成成功！';

          const row = document.createElement('div');
          row.className = 'flex items-center gap-2';

          const input = document.createElement('input');
          input.type = 'text';
          input.readOnly = true;
          input.value = data.shortened;
          input.className = 'flex-1 p-2 border border-gray-300 rounded bg-white';

          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.textContent = '复制';
          copyBtn.className = 'px-4 py-2 bg-blue-500 text-white rounded hover:bg-blue-600 transition-colors';
          copyBtn.onclick = () => copyToClipboard(copyBtn, data.shortened);

          row.append(input, copyBtn);
          box.append(title, row);
        } else {
          const p = document.createElement('p');
          p.className = 'text-red-800';
          p.textContent = data.error || '生成失败';
          box.appendChild(p);
        }
        resultDiv.appendChild(box);
      } catch {
        const box = document.createElement('div');
        box.className = 'p-4 bg-red-50 rounded-lg';
        const p = document.createElement('p');
        p.className = 'text-red-800';
        p.textContent = '生成短链接时发生错误，请重试';
        box.appendChild(p);
        resultDiv.appendChild(box);
      }

      btn.disabled = false;
      btn.textContent = '生成短链接';
    });

    document.getElementById('expiry').addEventListener('change', function() {
      document.getElementById('customExpiry').classList.toggle('hidden', this.value !== 'custom');
    });

    function copyToClipboard(button, text) {
      navigator.clipboard.writeText(text).then(() => {
        button.textContent = '已复制!';
        button.classList.replace('bg-blue-500', 'bg-green-500');
        setTimeout(() => {
          button.textContent = '复制';
          button.classList.replace('bg-green-500', 'bg-blue-500');
        }, 2000);
      }).catch(() => {
        button.textContent = '复制失败';
        setTimeout(() => { button.textContent = '复制'; }, 2000);
      });
    }
  </script>
</body>
</html>`;

  return new Response(frontendHTML, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache, no-store, must-revalidate",
      "X-Robots-Tag": "noindex, nofollow"
    }
  });
}
