import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import "./styles.css";

export const metadata: Metadata = {
  title: "tabehodai pilot",
  description: "Inference access for the tabehodai pilot.",
  icons: { icon: { url: "/tabehodai.svg", type: "image/svg+xml", sizes: "any" } },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { colorScheme: "dark", themeColor: "#071009" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
