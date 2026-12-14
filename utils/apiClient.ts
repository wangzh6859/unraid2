import { NativeModules, AppState } from 'react-native';

// -------------------------------------------------------------
// 全局标记：拦截器用它保存原始 fetch，避免包装后递归调用自身。
// 测试文件会成对替换 globalThis.fetch 与 globalThis._originalFetch。
// -------------------------------------------------------------
declare global {
  // eslint-disable-next-line no-var
  var _originalFetch: ((input: any, init?: any) => Promise<any>) | undefined;
  // eslint-disable-next-line no-var
  var _apiNetworkInterceptorInstalled: boolean | undefined;
}

// -------------------------------------------------------------
// 请求诊断日志（内存环形缓冲，仅保留最近 50 条，不落盘）
// 目的：连接不稳时能看到「哪次请求、花了多久、什么错」，而不是靠猜。
// -------------------------------------------------------------
interface RequestLogEntry {
  at: number;
  url: string;
  ms: number;
  status: number;
  ok: boolean;
  attempt: number;
  error?: 'timeout' | 'http' | 'network';
}

type ApiError = Error & {
  status?: number;
  isHttpError?: boolean;
  isNetworkError?: boolean;
  responseBody?: unknown;
};

const REQUEST_LOG_LIMIT = 50;
const requestLog: RequestLogEntry[] = [];

function sanitizeLogUrl(url: unknown): string {
  try {
    // Token 绝不能进日志
    return String(url)
      .replace(/([?&]token=)[^&]*/gi, '$1***')
      .slice(0, 240);
  } catch (_) {
    return '(invalid url)';
  }
}

function pushRequestLog(entry: Omit<RequestLogEntry, 'at'>): void {
  requestLog.push({ at: Date.now(), ...entry });
  if (requestLog.length > REQUEST_LOG_LIMIT) requestLog.shift();
}

/** 返回最新的日志在前 */
export function getRequestLog(): RequestLogEntry[] {
  return requestLog.slice().reverse();
}

export function clearRequestLog(): void {
  requestLog.length = 0;
}

/**
 * Evicts and resets OkHttp's connection pool and cancel any hung requests in native layer
 */
export function resetNetworkPool(): void {
  try {
    if (NativeModules.WakeOnLan && typeof NativeModules.WakeOnLan.resetNetworkConnections === 'function') {
      NativeModules.WakeOnLan.resetNetworkConnections().catch(() => {});
    }
  } catch (_) {}
}

// Track when app resumes from background (commonly happens when user switches VPN in quick settings/VPN app)
if (AppState) {
  AppState.addEventListener('change', (nextState) => {
    if (nextState === 'active') {
      resetNetworkPool();
    }
  });
}

/**
 * Resilient API Fetch for Unraid Mobile Manager
 *
 * Solves:
 * 1. OkHttp Connection Pool Stale Sockets after VPN / Proxy toggle
 * 2. Android network routing table changes (wlan0 <-> tun0)
 * 3. Cache-busting to prevent stale proxy responses
 * 4. Automatic retry on network route change
 */
export async function apiFetch(
  url: string,
  options: any = {},
  timeoutMs = 6000,
  maxRetries = 1,
): Promise<any> {
  let attempt = 0;
  let lastError: ApiError | null = null;

  while (attempt <= maxRetries) {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    // Append cache buster if not present
    let finalUrl = url;
    if (typeof finalUrl === 'string' && !finalUrl.includes('_t=')) {
      finalUrl += (finalUrl.includes('?') ? '&' : '?') + `_t=${Date.now()}`;
    }

    const mergedHeaders: Record<string, string> = {
      'Accept': 'application/json, text/plain, */*',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      ...(options.headers as Record<string, string> | undefined || {}),
    };

    let fetchSignal = controller.signal;
    let onCallerAbort: (() => void) | null = null;
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw new Error('Aborted');
      }
      onCallerAbort = () => controller.abort();
      options.signal.addEventListener('abort', onCallerAbort);
    }

    try {
      const rawFetch = globalThis._originalFetch || fetch;
      const res: any = await rawFetch(finalUrl, {
        ...options,
        headers: mergedHeaders,
        signal: fetchSignal as any,
      });
      clearTimeout(timer);
      if (options.signal && onCallerAbort) {
        options.signal.removeEventListener('abort', onCallerAbort);
      }
      pushRequestLog({
        url: sanitizeLogUrl(finalUrl),
        ms: Date.now() - startedAt,
        status: res.status,
        ok: res.ok,
        attempt: attempt + 1,
      });
      return res;
    } catch (caught) {
      const err = caught as ApiError;
      pushRequestLog({
        url: sanitizeLogUrl(finalUrl),
        ms: Date.now() - startedAt,
        status: err?.status || 0,
        ok: false,
        attempt: attempt + 1,
        error: err?.name === 'AbortError' ? 'timeout' : (err?.isHttpError ? 'http' : 'network'),
      });
      clearTimeout(timer);
      if (options.signal && onCallerAbort) {
        options.signal.removeEventListener('abort', onCallerAbort);
      }
      lastError = err;
      attempt++;

      // If caller intentionally aborted via external signal, don't retry
      if (options.signal?.aborted) {
        throw err;
      }

      if (attempt <= maxRetries) {
        // Evict OkHttp socket pool so the retry binds to the new routing interface
        resetNetworkPool();
        // Wait 350ms for network routing table (tun0 / wlan0) to settle
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      break;
    }
  }

  const err: ApiError = lastError || new Error('网络请求失败，请检查网络连接或梯子/代理设置');
  // 标记为网络层错误，便于调用方区分「连不上」与「连上了但被拒绝」
  if (!err.isHttpError) {
    err.isNetworkError = true;
  }
  throw err;
}

/**
 * Helper to fetch and parse JSON with automatic network resilience
 */
export async function apiFetchJson(
  url: string,
  options: any = {},
  timeoutMs = 6000,
  maxRetries = 1,
): Promise<any> {
  const res = await apiFetch(url, options, timeoutMs, maxRetries);
  if (!res.ok) {
    let errBody: any = null;
    try {
      errBody = await res.json();
    } catch (_) {}
    // 把 HTTP 状态码带出去：401/403 是鉴权问题、429 是限流，都不能当成「服务器离线」处理
    const httpErr: ApiError = new Error(errBody?.message || `服务端响应错误 (HTTP ${res.status})`);
    httpErr.status = res.status;
    httpErr.isHttpError = true;
    httpErr.responseBody = errBody;
    throw httpErr;
  }
  const rawText = (await res.text()).trim();
  if (!rawText) {
    return { status: 'success', items: [] };
  }
  try {
    return JSON.parse(rawText);
  } catch (parseErr) {
    // If string has BOM or unexpected prefix
    const jsonStart = rawText.indexOf('{');
    const jsonEnd = rawText.lastIndexOf('}');
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      return JSON.parse(rawText.substring(jsonStart, jsonEnd + 1));
    }
    throw parseErr;
  }
}

/**
 * Install global network interceptor
 * 所有 api.php 请求都走 apiFetch，以获得超时、重试与连接池重置能力。
 */
export function installApiNetworkInterceptor(): void {
  if (globalThis._apiNetworkInterceptorInstalled) return;
  globalThis._apiNetworkInterceptorInstalled = true;
  globalThis._originalFetch = globalThis.fetch;

  const wrappedFetch = async function (input: any, init: any = {}): Promise<any> {
    const urlStr = typeof input === 'string' ? input : (input?.url || '');
    if (urlStr && urlStr.includes('api.php')) {
      // It's a backend Unraid API call: route through resilient apiFetch
      return apiFetch(urlStr, init, 6000, 1);
    }
    return globalThis._originalFetch!(input, init);
  };

  globalThis.fetch = wrappedFetch as typeof fetch;
}

// Auto-install interceptor on import so all screens benefit automatically
installApiNetworkInterceptor();
