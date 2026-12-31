import { defineConfig, transformWithOxc } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const sourceJsAsJsx = {
  name: "source-js-as-jsx",
  enforce: "pre",
  async transform(code, id) {
    if (!/[\\/]src[\\/].*\.js$/.test(id)) return null;
    return transformWithOxc(code, id, { lang: "jsx", sourcemap: true });
  },
};

export default defineConfig({
  plugins: [sourceJsAsJsx, react({ include: /\.[jt]sx?$/ })],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    sourcemap: false,
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (/node_modules[\\/](@phosphor-icons|lucide-react)[\\/]/.test(id)) {
            return "vendor-icons";
          }
          if (/node_modules[\\/](recharts|recharts-scale|d3-[^\\/]+|victory-[^\\/]+)[\\/]/.test(id)) {
            return "vendor-charts";
          }
          if (/node_modules[\\/](@radix-ui|cmdk|vaul|sonner)[\\/]/.test(id)) {
            return "vendor-ui";
          }
          if (/node_modules[\\/]leaflet[\\/]/.test(id)) {
            return "vendor-maps";
          }
          if (/node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/.test(id)) {
            return "vendor-react";
          }
        },
      },
    },
  },
  // Local dev/E2E only: same-origin /api proxy so session cookies behave as in
  // production behind Caddy. Has no effect on the production build.
  server: { proxy: { "/api": process.env.DEV_API_TARGET || "http://127.0.0.1:8001" } },
  preview: { proxy: { "/api": process.env.DEV_API_TARGET || "http://127.0.0.1:8001" } },
});
