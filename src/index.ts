import type { Plugin, IndexHtmlTransformContext, IndexHtmlTransformResult } from 'vite';

export interface FpsPluginOptions {
  enabled?: boolean | 'dev' | 'build';
  updateIntervalMs?: number;
  smoothingTauMs?: number;
  skipFrameThresholdMs?: number;
  pauseOnHidden?: boolean;
  maxDisplayFps?: number;
  position?: 'tl' | 'tr' | 'bl' | 'br';
  zIndex?: number;
  storageKey?: string;
  showInIframe?: boolean;
  percentileWindowSize?: number;
}

const VIRTUAL_ID = 'virtual:fps-meter-client';
const RESOLVED_VIRTUAL_ID = '\0' + VIRTUAL_ID;

export default function fpsMeterPlugin(userOptions: FpsPluginOptions = {}): Plugin {
  const defaults: Required<Omit<FpsPluginOptions, 'enabled'>> = {
    updateIntervalMs: 250,
    smoothingTauMs: 300,
    skipFrameThresholdMs: 400,
    pauseOnHidden: true,
    maxDisplayFps: 240,
    position: 'tl',
    zIndex: 2_147_483_647,
    storageKey: 'vite:fps-meter',
    showInIframe: true,
    percentileWindowSize: 300,
  };

  let command: 'serve' | 'build' = 'serve';

  const options = { ...defaults, ...userOptions };
  const enabledOpt = userOptions.enabled ?? 'dev';

  const shouldEnable = (): boolean => {
    if (enabledOpt === true) return true;
    if (enabledOpt === false) return false;
    if (enabledOpt === 'dev') return command === 'serve';
    if (enabledOpt === 'build') return command === 'build';

    return false;
  };

  return {
    name: 'vite-plugin-fps-meter',
    enforce: 'pre',

    configResolved(cfg): void {
      command = cfg.command;
    },

    resolveId(id: string): string | null {
      if (!shouldEnable()) return null;
      if (id === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;

      return null;
    },

    load(id: string): string | null {
      if (id !== RESOLVED_VIRTUAL_ID || !shouldEnable()) return null;

      const runtime = JSON.stringify({
        ...options,
      });

      return `
        const RUNTIME = ${runtime};

        class FpsMeter {
          constructor(opts) {
            this.updateIntervalMs = opts.updateIntervalMs;
            this.tauMs = opts.smoothingTauMs;
            this.skipThresholdMs = opts.skipFrameThresholdMs;
            this.pauseOnHidden = opts.pauseOnHidden;
            this.maxDisplayFps = opts.maxDisplayFps;
            this.percentileWindowSize = opts.percentileWindowSize;

            this.rafId = null;
            this.lastTs = 0;
            this.accUpdate = 0;
            this.emaMs = 0;
            this.listeners = new Set();

            this.frameDurations = [];
            this.longTaskObserver = null;
            this.accLongTaskMs = 0;
            this.isVisBound = false;

            this._onVis = this._onVis.bind(this);
          }

          start() {
            if (this.rafId != null) return;

            this.accLongTaskMs = 0;

            if (typeof PerformanceObserver !== "undefined") {
              try {
                this.longTaskObserver = new PerformanceObserver((list) => {
                  const entries = list.getEntries();

                  for (let i = 0; i < entries.length; i++) {
                    const e = entries[i];

                    if (e && typeof e.duration === "number") this.accLongTaskMs += e.duration;
                  }
                });

                this.longTaskObserver.observe({ type: "longtask", buffered: true });
              } catch (_) {
                this.longTaskObserver = null;
              }
            }

            const tick = (ts) => {
              if (this.lastTs === 0) {
                this.lastTs = ts;
                this.rafId = requestAnimationFrame(tick);

                return;
              }

              let dt = ts - this.lastTs;

              this.lastTs = ts;

              if (dt > this.skipThresholdMs) {
                this.rafId = requestAnimationFrame(tick);

                return;
              }

              const alpha = 1 - Math.exp(-dt / this.tauMs);

              if (this.emaMs === 0) this.emaMs = dt; else this.emaMs += alpha * (dt - this.emaMs);

              this.accUpdate += dt;

              const fh = this.frameDurations;

              fh.push(dt);

              if (fh.length > this.percentileWindowSize) fh.shift();

              if (this.accUpdate >= this.updateIntervalMs) {
                const ms = this.emaMs;
                const fps = Math.min(this.maxDisplayFps, ms > 0 ? 1000 / ms : 0);
                const longTaskPct = Math.max(0, Math.min(100, this.accUpdate > 0 ? (this.accLongTaskMs / this.accUpdate) * 100 : 0));

                let p95 = ms;
                let p99 = ms;

                if (fh.length > 5) {
                  const copy = fh.slice().sort((a, b) => a - b);
                  const q = (p) => {
                    const idx = Math.min(copy.length - 1, Math.max(0, Math.floor(p * (copy.length - 1))));

                    return copy[idx];
                  };

                  p95 = q(0.95);
                  p99 = q(0.99);
                }

                for (const cb of this.listeners) cb({ fps, ms, p95, p99, longTaskPct });
 
                this.accUpdate = 0;
                this.accLongTaskMs = 0;
              }

              this.rafId = requestAnimationFrame(tick);
            };

            this.rafId = requestAnimationFrame(tick);

            if (!this.isVisBound) {
              document.addEventListener("visibilitychange", this._onVis, { passive: true });

              this.isVisBound = true;
            }
          }

          stop() {
            if (this.rafId != null) cancelAnimationFrame(this.rafId);

            this.rafId = null;
            this.lastTs = 0;
            this.accUpdate = 0;

            if (this.longTaskObserver) {
              try { this.longTaskObserver.disconnect(); } catch (_) {}

              this.longTaskObserver = null;
            }
          }

          destroy() {
            this.stop();

            if (this.isVisBound) {
              try { document.removeEventListener("visibilitychange", this._onVis); } catch (_) {}

              this.isVisBound = false;
            }
          }

          subscribe(listener) {
            this.listeners.add(listener);

            return () => this.listeners.delete(listener);
          }

          get currentFps() { return this.emaMs > 0 ? 1000 / this.emaMs : 0; }
          get currentMs()  { return this.emaMs; }

          _onVis() {
            if (!this.pauseOnHidden) {
              if (!document.hidden) { this.lastTs = 0; this.accUpdate = 0; }

              return;
            }

            if (document.hidden) this.stop();

            else this.start();
          }
        }

        
        function setBadgePosition(style, pos) {
          style.top = ""; style.bottom = ""; style.left = ""; style.right = "";

          if (pos.includes("t")) style.top = "10px"; else style.bottom = "10px";
          if (pos.includes("l")) style.left = "10px"; else style.right = "10px";
        }

        function parseBool(v, fallback) {
          if (v === "1" || v === "true") return true;
          if (v === "0" || v === "false") return false;

          return fallback;
        }

        function mountBadge(options) {
          const badge = document.createElement("div");

          badge.setAttribute("data-fps-meter-badge", "1");
 
          const style = badge.style;
   
          style.position = "fixed";
          style.zIndex = String(options.zIndex);
          style.padding = "6px 10px";
          style.borderRadius = "3px";
          style.background = "rgba(0,0,0,0.65)";
          style.color = "#fff";
          style.font = "12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace";
          style.boxShadow = "0 4px 12px rgba(0,0,0,0.25)";
          style.userSelect = "none";
          style.pointerEvents = "auto";
          style.cursor = "pointer";
          style.backdropFilter = "blur(3px)";

          const originalPos = options.position;

          let currentPos = originalPos;

          setBadgePosition(style, currentPos);

          badge.textContent = "— FPS";
          badge.title = "Click: FPS → ms → p95 → p99";

          document.body.appendChild(badge);

          const meter = new FpsMeter(options);

          let displayMode = "fps";

          const unsub = meter.subscribe(({ fps, ms, p95, p99, longTaskPct }) => {
            let text;

            if (displayMode === "fps") text = Math.max(0, Math.min(options.maxDisplayFps, fps)).toFixed(0) + " FPS  •  LT: " + longTaskPct.toFixed(0) + "%";

            else if (displayMode === "ms") text = ms.toFixed(1) + " ms  •  LT: " + longTaskPct.toFixed(0) + "%";
            else if (displayMode === "p95") text = "p95 " + p95.toFixed(1) + " ms  •  LT: " + longTaskPct.toFixed(0) + "%";
            else text = "p99 " + p99.toFixed(1) + " ms  •  LT: " + longTaskPct.toFixed(0) + "%";

            if (badge.textContent !== text) badge.textContent = text;
          });

          meter.start();

          const onClick = (e) => {
            displayMode = displayMode === "fps" ? "ms" : displayMode === "ms" ? "p95" : displayMode === "p95" ? "p99" : "fps";
          };

          badge.addEventListener("click", onClick, { passive: true });

          const hasOverlay = () => !!document.querySelector("vite-error-overlay");
          const updateOverlayAwarePos = () => {
            const wantBottom = hasOverlay() && originalPos.includes("t");
            const mapped = wantBottom
              ? (originalPos === "tl" ? "bl" : originalPos === "tr" ? "br" : originalPos)
              : originalPos;

            if (mapped !== currentPos) {
              currentPos = mapped;

              setBadgePosition(style, currentPos);
            }
          };

          updateOverlayAwarePos();

          const mo = new MutationObserver(updateOverlayAwarePos);

          mo.observe(document.documentElement || document.body, { childList: true, subtree: true });

          return () => { unsub(); meter.destroy(); try { mo.disconnect(); } catch (_) {} badge.removeEventListener("click", onClick); badge.remove(); };
        }

        function initToggle(options) {
          if (!options.showInIframe && window.self !== window.top) return () => {};

          const key = options.storageKey;
          const url = new URL(window.location.href);
          const qs = url.searchParams.get("fps");
          const fromQuery = parseBool(qs, null);
          const stored = localStorage.getItem(key);
          const fromStore = stored == null ? null : parseBool(stored, null);

          let on = fromQuery ?? fromStore ?? true;
          let unmount = null;

          function ensureMount() {
            if (on && !unmount) unmount = mountBadge(options);
          }

          function ensureUnmount() {
            if (!on && unmount) { unmount(); unmount = null; }
          }

          function setOn(next) {
            on = !!next;

            localStorage.setItem(key, on ? "1" : "0");

            on ? ensureMount() : ensureUnmount();
          }

          if (on) ensureMount();
          if (fromQuery != null) setOn(fromQuery);

          (window).__fpsMeter = { setEnabled: setOn, isEnabled: () => on };

          return () => {
            if (unmount) { unmount(); unmount = null; }

            delete (window).__fpsMeter;
          };
        }

        export default function init(user = {}) {
          const opts = { ...RUNTIME, ...user };

          return initToggle(opts);
        }

        if (typeof window !== "undefined" && !window.__fpsMeterAutoStarted) {
          window.__fpsMeterAutoStarted = true;

          init();
        }
      `;
    },

    transformIndexHtml(
      _html: string,
      _ctx?: IndexHtmlTransformContext,
    ): IndexHtmlTransformResult | void {
      void _html;
      void _ctx;

      if (!shouldEnable()) return;

      return [
        {
          tag: 'script',
          attrs: { type: 'module', src: '/@id/' + VIRTUAL_ID },
          injectTo: 'body',
        },
      ];
    },
  };
}
