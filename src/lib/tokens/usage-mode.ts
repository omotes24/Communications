/**
 * トークン制を止めて使い放題にする設定。
 *
 * NEXT_PUBLIC_UNLIMITED_USAGE=true のあいだは、残高の確認・予約・引き落としをせず、
 * 残高の表示や購入の導線も出さない。利用の記録（ai_usage_events）だけは残す。
 * 画面（クライアント）からも読むので NEXT_PUBLIC_ を付けている。値はビルド時に埋め込まれる。
 */
export function isUnlimitedUsage(): boolean {
  return process.env.NEXT_PUBLIC_UNLIMITED_USAGE === "true";
}
