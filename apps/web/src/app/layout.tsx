import type { Metadata, Viewport } from "next";
import { AppFrame } from "@/components/shell/app-frame";
import { resolveAppUrl } from "@goalfi/services";
import "./globals.css";
import { WalletProviders } from "@/components/wallet-providers";

export const metadata: Metadata = {
  title: { default: "GoalFi: Turn Your Goals Into Markets", template: "%s · GoalFi" },
  description: "Set goals, challenge your community, prove your progress and predict the outcomes. Powered by Predict pm-AMM on Solana.",
  metadataBase: new URL(resolveAppUrl(process.env).url),
  // Tab and home-screen icons come from app/favicon.ico, app/icon.png and app/apple-icon.png; Next links them
  // with a content hash, so browsers pick up a new logo instead of a cached old one.
  openGraph: { siteName: "GoalFi", type: "website" },
  twitter: { card: "summary_large_image" },
  appleWebApp: { capable: true, title: "GoalFi", statusBarStyle: "default" },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: [{ media: "(prefers-color-scheme: light)", color: "#f1defa" }, { media: "(prefers-color-scheme: dark)", color: "#1c1029" }] };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-dvh font-sans">
        <WalletProviders>
          <AppFrame>{children}</AppFrame>
        </WalletProviders>
      </body>
    </html>
  );
}
