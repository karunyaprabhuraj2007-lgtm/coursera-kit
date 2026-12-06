/**
 * Coursera Full Kit — MAIN World Network Interceptor
 * Passively captures CSRF tokens, userId, and course slug from Coursera's
 * own fetch/XHR requests as a backup signal for content scripts.
 */
(function () {
  if (window.__courseraFullKitInterceptorAttached) return;
  window.__courseraFullKitInterceptorAttached = true;

  const MESSAGE_SOURCE = 'coursera-full-kit-interceptor';
  const originalFetch = window.fetch;
  const originalXHROpen = XMLHttpRequest.prototype.open;
  const originalXHRSend = XMLHttpRequest.prototype.send;
  const originalXHRSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;

  function emit(payload) {
    try {
      window.postMessage({ source: MESSAGE_SOURCE, ...payload }, '*');
    } catch (_) {
      // Ignore postMessage serialization failures
    }
  }

  function normalizeFetchHeaders(headersInit) {
    if (!headersInit) return [];
    try {
      return Array.from(new Headers(headersInit).entries());
    } catch (_) {
      return [];
    }
  }

  window.fetch = async function (resource, initParams) {
    const response = await originalFetch.apply(this, arguments);

    try {
      const clone = response.clone();
      const url = clone.url || (typeof resource === 'string' ? resource : resource?.url || '');
      const contentType = clone.headers.get('content-type') || '';

      let responseBody;
      if (contentType.includes('application/json')) {
        try {
          responseBody = await clone.json();
        } catch (_) {
          // Ignore malformed JSON responses
        }
      }

      const headerSource =
        initParams?.headers || (resource instanceof Request ? resource.headers : undefined);

      emit({
        url,
        contentType,
        response: responseBody,
        request: {
          url,
          method: initParams?.method || (resource instanceof Request ? resource.method : 'GET'),
          headers: normalizeFetchHeaders(headerSource),
          status: clone.status,
        },
      });
    } catch (_) {
      // Never interfere with Coursera's own fetch calls
    }

    return response;
  };

  XMLHttpRequest.prototype.open = function (method, url) {
    this._cfkUrl = url;
    this._cfkMethod = method;
    this._cfkHeaders = {};
    return originalXHROpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (!this._cfkHeaders) this._cfkHeaders = {};
    this._cfkHeaders[name] = value;
    return originalXHRSetRequestHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', function () {
      try {
        const url = this.responseURL || this._cfkUrl || '';
        const contentType = this.getResponseHeader('content-type') || '';
        let responseData;

        if (contentType.includes('application/json')) {
          try {
            responseData = JSON.parse(this.responseText);
          } catch (_) {
            // Ignore non-JSON body
          }
        }

        emit({
          url,
          contentType,
          response: responseData,
          request: {
            url,
            method: this._cfkMethod || 'GET',
            headers: this._cfkHeaders || {},
            status: this.status,
          },
        });
      } catch (_) {
        // Ignore passive capture errors
      }
    });

    return originalXHRSend.apply(this, arguments);
  };
})();
