import { requireApiUser } from "@/lib/auth/server";
import { getWalletBalance } from "@/lib/tokens/service";
import { isUnlimitedUsage } from "@/lib/tokens/usage-mode";

export const dynamic = "force-dynamic";

export async function GET() {
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  // 使い放題のときは残高を使わないので、取りに行かない（wallet は null）。
  const wallet = isUnlimitedUsage()
    ? null
    : await getWalletBalance(auth.user.id);
  return Response.json({
    id: auth.user.id,
    email: auth.user.email,
    wallet,
  });
}
