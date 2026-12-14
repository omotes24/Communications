import { z } from "zod";

import { requireApiUser } from "@/lib/auth/server";
import { jsonError } from "@/lib/privacy/logging";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const maxBodyLength = 400_000;

const diagnosticsRequestSchema = z.object({
  sessionId: z.string().min(1).max(64),
  events: z
    .array(
      z
        .object({ type: z.string().min(1).max(40), at: z.number() })
        .passthrough(),
    )
    .min(1)
    .max(300),
});

/**
 * グラス面接の診断記録を、サーバーのファイル（logs/glasses/日付.jsonl）に追記する。
 * GLASSES_DIAGNOSTICS=true のときだけ受け付ける。文字起こしの文面が入るので、
 * 原因調査のあいだだけ有効にする。
 */
export async function POST(request: Request): Promise<Response> {
  if (process.env.GLASSES_DIAGNOSTICS !== "true") {
    return jsonError("診断の記録は無効です", 404);
  }
  const auth = await requireApiUser();
  if (!auth.ok) {
    return auth.response;
  }

  const raw = await request.text().catch(() => "");
  if (!raw || raw.length > maxBodyLength) {
    return jsonError("診断の記録が大きすぎるか、空です", 400);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return jsonError("診断の記録を読み取れませんでした", 400);
  }
  const parsed = diagnosticsRequestSchema.safeParse(json);
  if (!parsed.success) {
    return jsonError("診断の記録の形式が不正です", 400);
  }

  try {
    // ファイルに書けない環境（サーバーレスなど）でも、読み込みの時点では失敗させない。
    const [{ appendFile, mkdir }, path] = await Promise.all([
      import("node:fs/promises"),
      import("node:path"),
    ]);
    const directory = path.join(process.cwd(), "logs", "glasses");
    await mkdir(directory, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const lines = parsed.data.events
      .map((event) =>
        JSON.stringify({ sessionId: parsed.data.sessionId, ...event }),
      )
      .join("\n");
    await appendFile(
      path.join(directory, `${day}.jsonl`),
      `${lines}\n`,
      "utf8",
    );
  } catch {
    return jsonError("診断の記録を保存できませんでした", 500);
  }
  return Response.json({ ok: true });
}
