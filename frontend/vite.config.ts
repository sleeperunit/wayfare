import { resolve } from "node:path";
import process from "node:process";
import react from "@vitejs/plugin-react";
import { defineConfig, type PluginOption, type ProxyOptions, type UserConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

const BACKEND_DEV_TARGET = process.env.WAYFARE_API_TARGET || "http://127.0.0.1:8000";

function createDevProxy(isOutrayDev: boolean): Record<string, string | ProxyOptions> {
  if (!isOutrayDev) {
    return {
      "/api": BACKEND_DEV_TARGET,
      "/health": BACKEND_DEV_TARGET,
    };
  }
  const tunnelProxy: ProxyOptions = {
    target: BACKEND_DEV_TARGET,
    changeOrigin: true,
    configure(proxy) {
      proxy.on("proxyReq", (proxyReq) => {
        if (proxyReq.getHeader("origin")) {
          proxyReq.setHeader("origin", "http://127.0.0.1:5173");
        }
      });
    },
  };
  return {
    "/api": tunnelProxy,
    "/health": tunnelProxy,
  };
}

interface OutrayUpgradeMessage {
  readonly wsConnectionId: string;
  readonly path: string;
  readonly protocol?: string;
}

interface WsLikeInstance {
  readonly readyState: number;
  readonly protocol: string;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: Uint8Array | string, isBinary: boolean) => void): void;
  on(event: "close", listener: (code: number, reason: Uint8Array) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  send(data: Uint8Array, options?: { binary?: boolean }): void;
  close(code?: number, reason?: string): void;
}

interface OutrayClientShape {
  readonly options: { readonly localPort: number };
  readonly localWebSockets: Map<string, WsLikeInstance>;
  readonly ws: { readonly readyState: number; send(payload: string): void } | null;
  handleWSUpgrade(message: OutrayUpgradeMessage): void;
}

async function patchOutrayWebSocketSubprotocol(): Promise<void> {
  const [{ createRequire }, { pathToFileURL }] = await Promise.all([
    import("node:module"),
    import("node:url"),
  ]);
  const rootRequire = createRequire(import.meta.url);
  const outrayViteEntry = rootRequire.resolve("@outray/vite");
  const outrayViteRequire = createRequire(outrayViteEntry);
  const outrayCoreCjsPath = outrayViteRequire.resolve("@outray/core");
  const outrayCoreEsmUrl = pathToFileURL(
    outrayCoreCjsPath.replace(/index\.js$/, "index.mjs"),
  ).href;
  const outrayCoreRequire = createRequire(outrayCoreCjsPath);

  const coreMod = (await import(outrayCoreEsmUrl)) as {
    OutrayClient: { prototype: OutrayClientShape };
  };
  const WsCtor = outrayCoreRequire("ws") as {
    new (address: string, protocols?: string | string[]): WsLikeInstance;
    readonly OPEN: number;
    readonly CONNECTING: number;
  };

  // Fix @outray/core 0.0.7 passing Sec-WebSocket-Protocol in options.headers instead of `protocols`,
  // which causes `ws` to abort Vite's `vite-hmr` subprotocol handshake.
  coreMod.OutrayClient.prototype.handleWSUpgrade = function handleWSUpgradePatched(
    this: OutrayClientShape,
    message: OutrayUpgradeMessage,
  ): void {
    const wsUrl = `ws://localhost:${this.options.localPort}${message.path}`;
    try {
      const protocols = message.protocol
        ? message.protocol
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean)
        : undefined;
      const localWs = new WsCtor(wsUrl, protocols && protocols.length > 0 ? protocols : undefined);
      localWs.on("open", () => {
        this.localWebSockets.set(message.wsConnectionId, localWs);
        this.ws?.send(
          JSON.stringify({
            type: "ws_upgrade_response",
            wsConnectionId: message.wsConnectionId,
            success: true,
            protocol: localWs.protocol || undefined,
          }),
        );
      });
      localWs.on("message", (data, isBinary) => {
        if (this.ws?.readyState === WsCtor.OPEN) {
          const bytes =
            typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
          let binaryStr = "";
          for (const byte of bytes) {
            binaryStr += String.fromCharCode(byte);
          }
          this.ws.send(
            JSON.stringify({
              type: "ws_frame",
              wsConnectionId: message.wsConnectionId,
              data: globalThis.btoa(binaryStr),
              isBinary,
            }),
          );
        }
      });
      localWs.on("close", (code, reason) => {
        this.localWebSockets.delete(message.wsConnectionId);
        if (this.ws?.readyState === WsCtor.OPEN) {
          this.ws.send(
            JSON.stringify({
              type: "ws_close",
              wsConnectionId: message.wsConnectionId,
              code,
              reason: new TextDecoder().decode(reason),
            }),
          );
        }
      });
      localWs.on("error", (error) => {
        this.localWebSockets.delete(message.wsConnectionId);
        if (localWs.readyState === WsCtor.CONNECTING) {
          this.ws?.send(
            JSON.stringify({
              type: "ws_upgrade_response",
              wsConnectionId: message.wsConnectionId,
              success: false,
              error: `Failed to connect to local WebSocket: ${error.message}`,
            }),
          );
        }
      });
    } catch (error) {
      this.ws?.send(
        JSON.stringify({
          type: "ws_upgrade_response",
          wsConnectionId: message.wsConnectionId,
          success: false,
          error: `Failed to create WebSocket connection: ${error instanceof Error ? error.message : String(error)}`,
        }),
      );
    }
  };
}

export default defineConfig(async ({ command }): Promise<UserConfig> => {
  // Dev-only phone testing tunnel via outray.dev.
  // Never imported or initialized during `vite build` / `vite preview`, and opt-in via `OUTRAY=1`.
  const isOutrayDev = command === "serve" && process.env.OUTRAY === "1";

  const plugins: PluginOption[] = [
    react(),
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      registerType: "autoUpdate",
      injectRegister: false,
      manifestFilename: "manifest.webmanifest",
      manifest: {
        name: "Wayfare — Public Transit & Tfare Mapper",
        short_name: "Wayfare",
        description:
          "Offline-first informal transit navigation and crowdsourced transport fare guide.",
        theme_color: "#f5f0e5",
        background_color: "#f5f0e5",
        display: "standalone",
        start_url: "/",
        scope: "/",
        icons: [
          {
            src: "/icons/icon.svg",
            sizes: "192x192",
            type: "image/svg+xml",
            purpose: "any",
          },
          {
            src: "/icons/icon-maskable.svg",
            sizes: "512x512",
            type: "image/svg+xml",
            purpose: "maskable",
          },
        ],
        share_target: {
          action: "/import-gpx",
          method: "POST",
          enctype: "multipart/form-data",
          params: {
            title: "title",
            text: "text",
            files: [
              {
                name: "gpx_file",
                accept: [".gpx", "application/gpx+xml", "text/xml"],
              },
            ],
          },
        },
      },
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,json,webmanifest}"],
      },
      devOptions: {
        enabled: false,
      },
    }),
  ];

  if (isOutrayDev) {
    const [{ default: dns }, { default: net }, { default: outray }] = await Promise.all([
      import("node:dns"),
      import("node:net"),
      import("@outray/vite"),
    ]);
    // Node 22's default 250ms Happy Eyeballs timeout drops WSS handshakes on IPv4-only / higher-RTT links.
    dns.setDefaultResultOrder("ipv4first");
    net.setDefaultAutoSelectFamilyAttemptTimeout(5_000);
    await patchOutrayWebSocketSubprotocol();
    plugins.push(
      outray({
        enabled: true,
        subdomain: process.env.OUTRAY_SUBDOMAIN,
        customDomain: process.env.OUTRAY_CUSTOM_DOMAIN,
        apiKey: process.env.OUTRAY_API_KEY,
        local: process.env.OUTRAY_LOCAL === "1",
      }),
    );
  }

  return {
    plugins,
    resolve: {
      alias: {
        "@packs": resolve(__dirname, "../packs"),
      },
    },
    server: {
      port: 5173,
      ...(isOutrayDev ? { allowedHosts: true as const } : {}),
      fs: {
        allow: [resolve(__dirname, "..")],
      },
      proxy: createDevProxy(isOutrayDev),
    },
    build: {
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (id.includes("node_modules/h3-js")) {
              return "h3-spatial";
            }
            if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) {
              return "react-vendor";
            }
            return undefined;
          },
        },
      },
    },
    optimizeDeps: {
      exclude: ["maplibre-gl"],
    },
    worker: {
      format: "es",
    },
  };
});
