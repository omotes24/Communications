import { redirect } from "next/navigation";

import { GlassesInterviewScreen } from "@/components/glasses/GlassesInterviewScreen";
import { getCurrentUser } from "@/lib/auth/server";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "面接（グラス）",
};

/**
 * Even G2 用の面接画面。Even Realities アプリの WebView でこの URL を開くと、
 * グラスに HUD が出る。ふつうのブラウザで開いた場合は表示の写しだけが動く。
 */
export default async function GlassesPage() {
  const user = await getCurrentUser();
  if (!user) {
    redirect("/auth/login?next=/glasses");
  }

  return (
    <main className="min-h-full flex-1 bg-[var(--background)]">
      <GlassesInterviewScreen
        diagnostics={process.env.GLASSES_DIAGNOSTICS === "true"}
      />
    </main>
  );
}
