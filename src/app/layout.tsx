import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AI Copy-Trader Dashboard",
  description: "Monitor and control the AI copy-trading worker and MT5 follower.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
