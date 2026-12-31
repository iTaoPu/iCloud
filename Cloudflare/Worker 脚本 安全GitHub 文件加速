/**
 * 简介：支持 GitHub Release/Archive/Raw/Gist 反代、blob/raw 转 jsDelivr、IP 哈希选 CDN 与内置转换页面的 Cloudflare Workers 脚本。
 *
 * 功能说明：
 * - 路由与分流：支持自定义 PREFIX（默认 /），匹配 GitHub 仓库/Release/Gist/Raw 链接；blob/raw 可按配置跳转 jsDelivr 或走 raw 代理。
 * - 请求与缓存：过滤 Cookie/Authorization 等隐私头，保留多值头，控制最大重定向次数（默认 10），默认缓存 3600s 并补充 X-Robots-Tag: noindex, nofollow。
 * - 并发隔离：每次请求克隆 UA 黑名单，避免 env.UA 污染全局状态；拦截自循环回源与非 HTTP(S) 跳转。
 * - 交互页面：内置单页转换器，修复 CSS 非法关键字，补全提交链接协议校验。
 *
 * 环境变量（可选）：
 * - JSDELIVR：1 启用 jsDelivr 跳转，0 走 raw 反代
 * - JSDELIVR_CDNS：逗号分隔的 CDN 域名列表
 * - UA：逗号分隔的附加屏蔽 UA 关键词
 * - URL302 / URL：未匹配路径时的 302 跳转或回退反代地址（支持 'nginx'）
 */
const BASE_BLOCKED_UA = ['netcraft'];

// 前缀，如果自定义路由为 example.com/gh/*，将 PREFIX 改为 '/gh/'，注意少一个杠都会错
const PREFIX = '/';

// 默认配置，可通过环境变量覆盖
const DEFAULT_CONFIG = {
	jsdelivr: 1,
	jsdelivr_cdns: ['fastly.jsdelivr.net', 'cdn.jsdelivr.net', 'gcore.jsdelivr.net']
};

const whiteList = []; // 白名单，路径中包含白名单字符的请求才会通过，例如 ['/username/']

/** @type {ResponseInit} */
const PREFLIGHT_INIT = {
	status: 204,
	headers: new Headers({
		'access-control-allow-origin': '*',
		'access-control-allow-methods': 'GET,POST,PUT,PATCH,TRACE,DELETE,HEAD,OPTIONS',
		'access-control-max-age': '1728000',
	}),
};

const REGEXPS = {
	exp1: /^(?:https?:\/\/)?github\.com\/.+?\/.+?\/(?:releases|archive)\/.*$/i,
	exp2: /^(?:https?:\/\/)?github\.com\/.+?\/.+?\/(?:blob|raw)\/.*$/i,
	exp3: /^(?:https?:\/\/)?github\.com\/.+?\/.+?\/(?:info|git-).*$/i,
	exp4: /^(?:https?:\/\/)?raw\.(?:githubusercontent|github)\.com\/.+/i,
	exp5: /^(?:https?:\/\/)?gist\.(?:githubusercontent|github)\.com\/.+?\/.+?\/.+$/i,
	exp6: /^(?:https?:\/\/)?github\.com\/.+?\/.+?\/tags.*$/i
};

function newUrl(urlStr) {
	try {
		const u = new URL(urlStr);
		return u.protocol === 'https:' || u.protocol === 'http:' ? u : null;
	} catch {
		return null;
	}
}

function checkUrl(u) {
	return Object.values(REGEXPS).some((exp) => exp.test(u));
}

function hashString(str) {
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		hash = ((hash << 5) - hash) + str.charCodeAt(i);
		hash |= 0;
	}
	return Math.abs(hash);
}

function selectCdnByPath(path, cdns) {
	if (!Array.isArray(cdns) || cdns.length === 0) return 'fastly.jsdelivr.net';
	return cdns[hashString(path) % cdns.length];
}

function convertToJsDelivr(urlStr, cdns) {
	const url = newUrl(urlStr);
	if (!url) return null;
	const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/);
	if (!match) return null;
	const [, owner, repo, rest] = match;
	const cdnDomain = selectCdnByPath(`${owner}/${repo}/${rest}`, cdns);
	return `https://${cdnDomain}/gh/${owner}/${repo}@${rest}${url.search}`;
}

function buildBlockedUaList(env) {
	const list = [...BASE_BLOCKED_UA];
	if (env?.UA) {
		for (const item of String(env.UA).split(',')) {
			const trimmed = item.trim().toLowerCase();
			if (trimmed && !list.includes(trimmed)) list.push(trimmed);
		}
	}
	return list;
}

function httpHandler(req, pathname, workerHost) {
	const reqHdrRaw = req.headers;
	if (req.method === 'OPTIONS' && reqHdrRaw.has('access-control-request-headers')) {
		return new Response(null, PREFLIGHT_INIT);
	}

	const reqHdrNew = new Headers();
	const privacyHeaders = new Set(['cookie', 'authorization', 'proxy-authorization']);
	for (const [key, value] of reqHdrRaw) {
		if (!privacyHeaders.has(key.toLowerCase())) {
			reqHdrNew.append(key, value);
		}
	}

	if (whiteList.length > 0 && !whiteList.some((item) => pathname.includes(item))) {
		return new Response('blocked', { status: 403 });
	}

	let urlStr = pathname;
	if (!/^https?:\/\//i.test(urlStr)) {
		urlStr = 'https://' + urlStr;
	}
	const urlObj = newUrl(urlStr);
	if (!urlObj) {
		return new Response('Invalid URL', { status: 400 });
	}
	if (urlObj.hostname.toLowerCase() === workerHost.toLowerCase()) {
		return new Response('Loop detected', { status: 508 });
	}

	return proxy(urlObj, {
		method: req.method,
		headers: reqHdrNew,
		redirect: 'manual',
		body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body
	}, 0, workerHost);
}

async function proxy(urlObj, reqInit, redirectCount = 0, workerHost = '') {
	const MAX_REDIRECTS = 10;
	if (redirectCount > MAX_REDIRECTS) {
		return new Response('Too many redirects', { status: 508 });
	}
	if (!urlObj || (workerHost && urlObj.hostname.toLowerCase() === workerHost.toLowerCase())) {
		return new Response('Loop detected', { status: 508 });
	}

	let res;
	try {
		res = await fetch(urlObj.href, {
			...reqInit,
			cf: { cacheTtl: 3600 }
		});
	} catch (err) {
		if (err?.name === 'FetchError' && String(err?.message || '').includes('NetworkError')) {
			return new Response('Network error', { status: 504 });
		}
		return new Response(`Fetch failed: ${err?.message || 'unknown error'}`, { status: 502 });
	}

	const resHdrNew = new Headers();
	const allowedHeaders = new Set([
		'content-type', 'content-length', 'content-disposition',
		'content-encoding', 'content-range', 'accept-ranges',
		'etag', 'last-modified', 'cache-control', 'expires',
		'pragma'
	]);

	for (const [key, value] of res.headers) {
		const lowerKey = key.toLowerCase();
		if (allowedHeaders.has(lowerKey)) {
			resHdrNew.append(key, value);
		}
	}

	if (!resHdrNew.has('cache-control')) {
		resHdrNew.set('cache-control', 'public, max-age=3600');
	}

	if (res.headers.has('location')) {
		let locationUrl;
		try {
			locationUrl = new URL(res.headers.get('location'), urlObj.href);
		} catch {
			return new Response('Invalid redirect location', { status: 502 });
		}
		if (locationUrl.protocol !== 'https:' && locationUrl.protocol !== 'http:') {
			return new Response('Unsupported redirect protocol', { status: 502 });
		}
		if (checkUrl(locationUrl.href)) {
			resHdrNew.set('location', PREFIX.replace(/\/+$/, '') + '/' + locationUrl.href);
		} else {
			return proxy(locationUrl, {
				...reqInit,
				method: reqInit.method === 'HEAD' ? 'HEAD' : 'GET',
				body: undefined
			}, redirectCount + 1, workerHost);
		}
	}

	resHdrNew.set('access-control-expose-headers', '*');
	resHdrNew.set('access-control-allow-origin', '*');
	resHdrNew.set('x-robots-tag', 'noindex, nofollow');

	return new Response(res.body, {
		status: res.status,
		headers: resHdrNew
	});
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const normalizedPrefix = PREFIX.endsWith('/') ? PREFIX : `${PREFIX}/`;

		const config = {
			jsdelivr: env?.JSDELIVR !== undefined ? Number.parseInt(env.JSDELIVR, 10) : DEFAULT_CONFIG.jsdelivr,
			jsdelivr_cdns: env?.JSDELIVR_CDNS
				? String(env.JSDELIVR_CDNS).split(',').map((s) => s.trim()).filter(Boolean)
				: DEFAULT_CONFIG.jsdelivr_cdns
		};

		const blockedUa = buildBlockedUaList(env);
		const userAgent = (request.headers.get('User-Agent') || '').toLowerCase();
		if (blockedUa.some((item) => userAgent.includes(item))) {
			return new Response(nginx(), {
				headers: { 'Content-Type': 'text/html; charset=UTF-8', 'X-Robots-Tag': 'noindex, nofollow' }
			});
		}

		const qPath = url.searchParams.get('q');
		if (qPath) {
			return Response.redirect(`${url.origin}${normalizedPrefix}${qPath}`, 301);
		}
		if (url.pathname.toLowerCase() === '/favicon.ico') {
			return Response.redirect('https://cdn.jsdmirror.com/gh/iTaoPu/CF-Workers-GitHub@main/jsdelivr.ico', 302);
		}

		const rawSlice = url.pathname.startsWith(normalizedPrefix)
			? url.pathname.slice(normalizedPrefix.length) + url.search
			: '';

		if (!rawSlice) {
			return new Response(githubInterface(normalizedPrefix), {
				headers: { 'Content-Type': 'text/html; charset=UTF-8' }
			});
		}

		const normalizedTarget = rawSlice.replace(/^https?:\/+/i, 'https://');
		const targetUrl = newUrl(/^https?:\/\//i.test(normalizedTarget) ? normalizedTarget : `https://${normalizedTarget}`);
		if (!targetUrl) {
			return new Response(githubInterface(normalizedPrefix), {
				headers: { 'Content-Type': 'text/html; charset=UTF-8' }
			});
		}

		const fullTarget = targetUrl.href;
		if (REGEXPS.exp2.test(fullTarget)) {
			if (config.jsdelivr) {
				const jsdelivrUrl = convertToJsDelivr(fullTarget, config.jsdelivr_cdns);
				if (!jsdelivrUrl) {
					return new Response('无法转换为 jsDelivr 链接，请检查 URL 格式', { status: 400 });
				}
				return Response.redirect(jsdelivrUrl, 302);
			}
			const rawUrl = fullTarget.replace('/blob/', '/raw/');
			return httpHandler(request, rawUrl, url.hostname);
		}

		if (
			REGEXPS.exp4.test(fullTarget) ||
			REGEXPS.exp1.test(fullTarget) ||
			REGEXPS.exp5.test(fullTarget) ||
			REGEXPS.exp6.test(fullTarget) ||
			REGEXPS.exp3.test(fullTarget)
		) {
			return httpHandler(request, fullTarget, url.hostname);
		}

		if (env?.URL302) {
			return Response.redirect(env.URL302, 302);
		}
		if (env?.URL) {
			if (String(env.URL).toLowerCase() === 'nginx') {
				return new Response(nginx(), {
					headers: { 'Content-Type': 'text/html; charset=UTF-8' }
				});
			}
			const fallbackTarget = newUrl(env.URL);
			if (!fallbackTarget || fallbackTarget.hostname.toLowerCase() === url.hostname.toLowerCase()) {
				return new Response('Invalid fallback URL', { status: 500 });
			}
			fallbackTarget.pathname = url.pathname;
			fallbackTarget.search = url.search;
			return fetch(new Request(fallbackTarget.href, request));
		}

		return new Response(githubInterface(normalizedPrefix), {
			headers: { 'Content-Type': 'text/html; charset=UTF-8' }
		});
	}
};

function githubInterface(prefix) {
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
	<title>GitHub 文件加速</title>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<style>
		:root {
			--primary-color: #0d1117;
			--secondary-color: #161b22;
			--text-color: #f0f6fc;
			--accent-color: #58a6ff;
			--gradient-start: #24292e;
			--gradient-end: #0d1117;
			--shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
			--border-color: rgba(255, 255, 255, 0.1);
			--github-corner-bg: #f0f6fc;
			--github-corner-fg: rgb(21, 26, 31);
		}
		* { box-sizing: border-box; margin: 0; padding: 0; }
		body {
			font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
			min-height: 100vh;
			background: linear-gradient(135deg, var(--gradient-start) 0%, var(--gradient-end) 100%);
			color: var(--text-color);
			display: flex;
			justify-content: center;
			align-items: center;
			padding: 20px;
		}
		.container { width: 100%; max-width: 800px; padding: 40px 20px; text-align: center; }
		.title { font-size: 2.5rem; font-weight: 600; margin-bottom: 1.5rem; }
		.title .emoji { display: inline-block; color: #f1fa8c; margin-right: 8px; }
		.search-container { position: relative; max-width: 600px; margin: 2rem auto; }
		.search-input {
			width: 100%; height: 56px; padding: 0 60px 0 24px; font-size: 1rem; color: #1f2937;
			background: rgba(255, 255, 255, 0.95); border: 2px solid transparent; border-radius: 12px; box-shadow: var(--shadow);
		}
		.search-input:focus { border-color: var(--accent-color); background: #fff; outline: none; }
		.search-button {
			position: absolute; right: 8px; top: 50%; transform: translateY(-50%);
			width: 44px; height: 44px; border: none; border-radius: 8px; background: var(--accent-color); color: #fff; cursor: pointer;
		}
		.tips { margin-top: 2rem; color: rgba(240, 246, 252, 0.8); line-height: 1.6; text-align: left; padding-left: 1.8rem; }
		.converted-link-container {
			margin-top: 2.5rem; padding: 1.5rem; background: rgba(255, 255, 255, 0.05);
			border-radius: 12px; border: 1px solid var(--border-color); text-align: left;
		}
		.converted-link-title { color: var(--accent-color); font-size: 1.1rem; font-weight: 600; margin-bottom: 1rem; }
		.link-box { display: flex; gap: 10px; align-items: center; }
		.link-box input {
			flex: 1; height: 44px; padding: 0 15px; background: rgba(255, 255, 255, 0.1);
			border: 1px solid var(--border-color); border-radius: 8px; color: var(--text-color); font-family: monospace;
		}
		.copy-btn {
			height: 44px; padding: 0 20px; background: linear-gradient(135deg, #f72585 0%, #7209b7 100%);
			border: none; border-radius: 8px; color: #fff; cursor: pointer; display: flex; align-items: center; gap: 6px;
		}
		.copy-btn svg { width: 16px; height: 16px; fill: currentColor; }
		.github-corner { position: fixed; top: 0; right: 0; z-index: 999; }
		.github-corner svg { fill: var(--github-corner-bg); color: var(--github-corner-fg); width: 80px; height: 80px; }
		.github-corner .octo-body, .github-corner .octo-arm { fill: var(--github-corner-fg) !important; }
		.copyright { text-align: center; margin-top: 4rem; color: rgba(240, 246, 252, 0.6); font-size: 0.9rem; }
		@media (max-width: 640px) {
			.link-box { flex-direction: column; align-items: stretch; }
			.copy-btn { justify-content: center; }
		}
	</style>
</head>
<body>
	<a target="_blank" rel="noopener noreferrer" class="github-corner" aria-label="View source on Github">
		<svg viewBox="0 0 250 250" aria-hidden="true">
			<path d="M0,0 L115,115 L130,115 L142,142 L250,250 L250,0 Z"></path>
			<path d="M128.3,109.0 C113.8,99.7 119.0,89.6 119.0,89.6 C122.0,82.7 120.5,78.6 120.5,78.6 C119.2,72.0 123.4,76.3 123.4,76.3 C127.3,80.9 125.5,87.3 125.5,87.3 C122.9,97.6 130.6,101.9 134.4,103.2" fill="currentColor" class="octo-arm"></path>
			<path d="M115.0,115.0 C114.9,115.1 118.7,116.5 119.8,115.4 L133.7,101.6 C136.9,99.2 139.9,98.4 142.2,98.6 C133.8,88.0 127.5,74.4 143.8,58.0 C148.5,53.4 154.0,51.2 159.7,51.0 C160.3,49.4 163.2,43.6 171.4,40.1 C171.4,40.1 176.1,42.5 178.8,56.2 C183.1,58.6 187.2,61.8 190.9,65.4 C194.5,69.0 197.7,73.2 200.1,77.6 C213.8,80.2 216.3,84.9 216.3,84.9 C212.7,93.1 206.9,96.0 205.4,96.6 C205.1,102.4 203.0,107.8 198.3,112.5 C181.9,128.9 168.3,122.5 157.7,114.1 C157.9,116.9 156.7,120.9 152.7,124.9 L141.0,136.5 C139.8,137.7 141.6,141.9 141.8,141.8 Z" fill="currentColor" class="octo-body"></path>
		</svg>
	</a>
	<div class="container">
		<h1 class="title"><span class="emoji">🚂</span>GitHub 文件加速 · 公益服务</h1>
		<form onsubmit="toSubmit(event)" class="search-container">
			<input type="text" class="search-input" id="github-url" name="q" placeholder="请输入 GitHub 文件链接" required>
			<button type="submit" class="search-button" aria-label="加速">
				<svg width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
					<path d="M13 5l7 7-7 7M5 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"/>
				</svg>
			</button>
		</form>
		<div class="tips">
			<p>✨ 支持带协议头(https://)或者不带协议头的 GitHub 链接</p>
			<p>🚀 release、archive 使用 Cloudflare 加速，文件会跳转至 jsDelivr</p>
			<p>⚠️ 注意：暂不支持文件夹下载</p>
		</div>
		<div class="converted-link-container">
			<div class="converted-link-title">🔗 转换后的加速链接</div>
			<div class="link-box">
				<input type="text" id="converted-link" readonly placeholder="输入上方链接后自动生成">
				<button type="button" class="copy-btn" id="copy-btn" onclick="copyLink()">复制链接</button>
			</div>
		</div>
		<div class="copyright">&copy; 2022-<span id="current-year"></span> 蜂巢·隱曜</div>
	</div>
	<script>
		const prefix = ${JSON.stringify(prefix)};
		const inputField = document.getElementById('github-url');
		const convertedInput = document.getElementById('converted-link');
		let copyTimer = null;

		function normalizeGithubInput(raw) {
			let val = raw.trim();
			if (!val) return '';
			if (!/^https?:\/\//i.test(val)) val = 'https://' + val;
			return val;
		}

		inputField.addEventListener('input', function() {
			const normalized = normalizeGithubInput(this.value);
			convertedInput.value = normalized ? window.location.origin + prefix + normalized : '';
		});

		function copyLink() {
			const copyBtn = document.getElementById('copy-btn');
			if (!convertedInput.value) return;
			navigator.clipboard.writeText(convertedInput.value).then(() => {
				if (copyTimer) clearTimeout(copyTimer);
				const originalText = copyBtn.dataset.original || copyBtn.textContent;
				copyBtn.dataset.original = originalText;
				copyBtn.style.background = 'linear-gradient(135deg, #00b894 0%, #00a085 100%)';
				copyBtn.textContent = '已复制✨';
				copyTimer = setTimeout(() => {
					copyBtn.style.background = '';
					copyBtn.textContent = originalText;
					copyTimer = null;
				}, 2000);
			}).catch(() => alert('复制失败，请手动复制'));
		}

		function toSubmit(e) {
			e.preventDefault();
			const normalized = normalizeGithubInput(inputField.value);
			if (!normalized) return;
			window.open(window.location.origin + prefix + normalized, '_blank', 'noopener,noreferrer');
		}

		document.getElementById('current-year').textContent = new Date().getFullYear();
	</script>
</body>
</html>`;
}

function nginx() {
	return `<!DOCTYPE html>
<html>
<head>
<title>Welcome to nginx!</title>
<style>body { width: 35em; margin: 0 auto; font-family: Tahoma, Verdana, Arial, sans-serif; }</style>
</head>
<body>
<h1>Welcome to nginx!</h1>
<p>If you see this page, the nginx web server is successfully installed and working.</p>
</body>
</html>`;
}
