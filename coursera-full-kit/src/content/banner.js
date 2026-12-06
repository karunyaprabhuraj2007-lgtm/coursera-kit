/**
 * Coursera Full Kit — In-Page Status Banner
 */
(function () {
  const root = (window.CourseraFullKit = window.CourseraFullKit || {});
  const BANNER_ID = 'coursera-full-kit-banner';
  const STYLE_ID = 'coursera-full-kit-banner-styles';

  let hideTimer = null;

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      @keyframes cfk-spin { to { transform: rotate(360deg); } }
      #${BANNER_ID} {
        position: fixed;
        bottom: 24px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483647;
        display: flex;
        align-items: center;
        gap: 10px;
        max-width: 90vw;
        padding: 12px 22px;
        border-radius: 9999px;
        color: #ffffff;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
        font-size: 14px;
        font-weight: 600;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(8px);
        transition: opacity 0.25s ease, transform 0.25s ease;
      }
      #${BANNER_ID} .cfk-spinner {
        width: 15px;
        height: 15px;
        border: 2px solid rgba(255, 255, 255, 0.35);
        border-top-color: #ffffff;
        border-radius: 50%;
        animation: cfk-spin 0.8s linear infinite;
        flex-shrink: 0;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function show(text, type = 'info', autoHideMs = 0) {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }

    ensureStyles();

    let banner = document.getElementById(BANNER_ID);
    if (!banner) {
      banner = document.createElement('div');
      banner.id = BANNER_ID;
      document.body.appendChild(banner);
    }

    banner.style.opacity = '1';

    const colors = {
      info: 'linear-gradient(135deg, #2563eb, #4f46e5)',
      success: 'linear-gradient(135deg, #059669, #10b981)',
      error: 'linear-gradient(135deg, #dc2626, #ef4444)',
      warning: 'linear-gradient(135deg, #d97706, #f59e0b)',
    };
    banner.style.background = colors[type] || colors.info;

    banner.innerHTML = '';
    if (type === 'info') {
      const spinner = document.createElement('span');
      spinner.className = 'cfk-spinner';
      banner.appendChild(spinner);
    } else {
      const icon = document.createElement('span');
      icon.textContent = type === 'success' ? '✅' : type === 'warning' ? '⚠️' : '❌';
      banner.appendChild(icon);
    }

    const label = document.createElement('span');
    label.textContent = text;
    banner.appendChild(label);

    if (autoHideMs > 0) {
      hideTimer = setTimeout(hide, autoHideMs);
    }
  }

  function hide() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    const banner = document.getElementById(BANNER_ID);
    if (!banner) return;
    banner.style.opacity = '0';
    setTimeout(() => banner.remove(), 260);
  }

  root.banner = { show, hide };
})();
