import { fileURLToPath } from "node:url";

const publicRoutes = [
  { source: "/login", destination: "/pilot" },
  { source: "/member", destination: "/" },
  { source: "/join", destination: "/pilot/join" },
  { source: "/confirm", destination: "/pilot/confirm" },
  { source: "/access", destination: "/pilot/access" },
  { source: "/status/:cohortId", destination: "/pilot/status/:cohortId" },
];

/** @type {import('next').NextConfig} */
const config = {
  poweredByHeader: false,
  turbopack: { root: fileURLToPath(new URL("../../", import.meta.url)) },
  async rewrites() {
    return publicRoutes;
  },
  async headers() {
    return [
      ...["/pilot/:path*", ...publicRoutes.map(({ source }) => source)].map((source) => ({
        source,
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      })),
      {
        source: "/:path*",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          {
            key: "Content-Security-Policy",
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline'" + (process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""),
              "style-src 'self' 'unsafe-inline'",
              "object-src 'none'",
              "base-uri 'none'",
              "frame-ancestors 'none'",
              "form-action 'self'",
            ].join("; "),
          },
        ],
      },
    ];
  },
};
export default config;
