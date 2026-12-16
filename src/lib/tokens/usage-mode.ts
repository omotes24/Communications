/**
 * 使い放題かどうか。既定は使い放題で、トークン制は使わない。
 *
 * 使い放題のあいだは、残高の確認・予約・引き落としをせず、残高の表示や購入の導線も
 * 出さない。利用の記録（ai_usage_events）だけは残す。
 * トークン制に戻すときだけ、NEXT_PUBLIC_UNLIMITED_USAGE=false を設定する（それ以外の値と
 * 未設定は使い放題）。画面（クライアント）からも読むので NEXT_PUBLIC_ を付けている。
 * 値はビルド時に埋め込まれる。
 */
export function isUnlimitedUsage(): boolean {
  const setting = process.env.NEXT_PUBLIC_UNLIMITED_USAGE;
  return setting?.trim().toLowerCase() !== "false";
}
