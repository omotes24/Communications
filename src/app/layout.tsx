import type { Metadata } from "next";

import {
  appColorModeOptions,
  appColorModeStorageKey,
  appThemeOptions,
  appThemeStorageKey,
  defaultAppColorMode,
  resolveAppTheme,
} from "@/lib/theme";
import "./globals.css";

const appDescription = "面接の前から、本番まで、あなたの味方。";

export const metadata: Metadata = {
  title: process.env.NEXT_PUBLIC_APP_NAME ?? "Yell for You 1.5",
  description: appDescription,
  openGraph: {
    description: appDescription,
  },
  twitter: {
    description: appDescription,
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const appTheme = resolveAppTheme(process.env.NEXT_PUBLIC_APP_THEME);
  const allowedThemes = JSON.stringify(
    appThemeOptions.map((option) => option.id),
  );
  const allowedColorModes = JSON.stringify(
    appColorModeOptions.map((option) => option.id),
  );
  // http の LAN アドレス（スマホから Mac の開発サーバーを開くときなど）では
  // crypto.randomUUID が使えないので、どのコンポーネントより先に補う。
  // Even Realities アプリの中で開くと、アプリがどのページにも
  // window._listenEvenAppMessage を呼んでくる。受け口を持つのは SDK を読み込む
  // /glasses だけなので、ほかのページでは空の受け口を置いてエラーを防ぐ
  // （SDK は読み込み時にこれを自分の受け口で置き換える）。
  // Even アプリがページを閉じる・読み直すとき、アプリ側のスクリプトが送信先を失って
  // InvalidAccessError（postMessage）を投げることがある。こちらでは防げず害もないので、
  // その例外だけを未処理エラーとして扱わない。
  const themeBootstrapScript = `
(() => {
  try {
    const c = window.crypto;
    if (c && typeof c.randomUUID !== "function" && typeof c.getRandomValues === "function") {
      c.randomUUID = () => {
        const b = c.getRandomValues(new Uint8Array(16));
        b[6] = (b[6] & 15) | 64;
        b[8] = (b[8] & 63) | 128;
        let h = "";
        for (let i = 0; i < 16; i += 1) h += (b[i] + 256).toString(16).slice(1);
        return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
      };
    }
  } catch {}
  try {
    if (typeof window._listenEvenAppMessage !== "function") {
      window._listenEvenAppMessage = () => {};
    }
  } catch {}
  try {
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason;
      if (reason && reason.name === "InvalidAccessError" && String(reason.stack || "").includes("postMessage")) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
  } catch {}
  try {
    const storedTheme = window.localStorage.getItem(${JSON.stringify(appThemeStorageKey)});
    if (${allowedThemes}.includes(storedTheme)) {
      document.documentElement.dataset.appTheme = storedTheme;
    }
    const storedColorMode = window.localStorage.getItem(${JSON.stringify(appColorModeStorageKey)});
    if (${allowedColorModes}.includes(storedColorMode)) {
      document.documentElement.dataset.appMode = storedColorMode;
    }
  } catch {}
})();
`;

  return (
    <html
      lang="ja"
      suppressHydrationWarning
      data-app-theme={appTheme}
      data-app-mode={defaultAppColorMode}
      className="h-full antialiased"
    >
      <body className="min-h-full flex flex-col">
        <script dangerouslySetInnerHTML={{ __html: themeBootstrapScript }} />
        {children}
      </body>
    </html>
  );
}
