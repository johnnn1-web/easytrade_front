import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Pin the root to this folder: a stray ~/package-lock.json made Turbopack pick the home dir as root
  // and crash reading ~/Desktop (macOS "Operation not permitted").
  turbopack: { root: path.join(__dirname) },
  serverExternalPackages: ["mongoose", "canvas"],
  // Telegram grafiklari uchun shrift — serverless funksiyaga qo'shilsin.
  outputFileTracingIncludes: {
    "/api/**": ["./lib/server/assets/fonts/**/*"],
  },
};

export default nextConfig;
