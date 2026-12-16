import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ApiResponseError,
  readApiJson,
  toClientErrorMessage,
} from "@/lib/api/read-api-json";
import { toPublicError } from "@/lib/privacy/logging";

function reply(body: string, status: number): Response {
  return new Response(body, { status });
}

describe("reading API responses in the browser", () => {
  it("returns the JSON body of a successful response", async () => {
    await expect(
      readApiJson(reply(JSON.stringify({ label: "調査メモ" }), 200), "失敗"),
    ).resolves.toEqual({ label: "調査メモ" });
  });

  it("shows the reason the server gave", async () => {
    const error = await readApiJson(
      reply(JSON.stringify({ error: "企業調査結果の解析に失敗しました" }), 502),
      "企業調査に失敗しました",
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiResponseError);
    expect((error as ApiResponseError).message).toBe(
      "企業調査結果の解析に失敗しました",
    );
    expect((error as ApiResponseError).status).toBe(502);
  });

  it("never shows a parser message when the hosting returns an error page", async () => {
    // 処理が時間切れになると、ホスティング側の JSON ではない本文が返る。
    const timeout = await readApiJson(
      reply(
        "An error occurred with your deployment\n\nFUNCTION_INVOCATION_TIMEOUT",
        504,
      ),
      "企業調査に失敗しました",
    ).catch((caught: unknown) => caught);
    expect((timeout as Error).message).toContain("時間内に終わりませんでした");

    const html = await readApiJson(
      reply("<!DOCTYPE html><html><body>Bad Gateway</body></html>", 502),
      "企業調査に失敗しました",
    ).catch((caught: unknown) => caught);
    expect((html as Error).message).toContain("一時的に応答できません");

    const unknown = await readApiJson(
      reply("Internal Server Error", 500),
      "企業調査に失敗しました",
    ).catch((caught: unknown) => caught);
    expect((unknown as Error).message).toBe("企業調査に失敗しました");

    for (const error of [timeout, html, unknown]) {
      expect((error as Error).message).not.toMatch(/JSON|Unexpected|token/);
    }
  });

  it("reports a successful response it cannot read, without the parser message", async () => {
    // 本文が途中で切れた成功の応答。
    const error = await readApiJson(
      reply('{"label":"調査メモ","business":"事業内容は', 200),
      "企業調査に失敗しました",
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiResponseError);
    expect((error as Error).message).toContain("応答を読み取れませんでした");
    expect((error as Error).message).not.toMatch(/Unterminated|JSON/);
  });

  it("uses the fallback when a failed response has an empty reason", async () => {
    const error = await readApiJson(
      reply(JSON.stringify({ error: "  " }), 400),
      "面接前学習に失敗しました",
    ).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("面接前学習に失敗しました");
  });
});

describe("error text shown on the screen", () => {
  it("hides parser and network internals", () => {
    let syntaxError: unknown = null;
    try {
      JSON.parse('{"answer":"途中で');
    } catch (caught) {
      syntaxError = caught;
    }
    expect(toClientErrorMessage(syntaxError, "失敗しました")).toContain(
      "応答を読み取れませんでした",
    );
    for (const message of [
      "Failed to fetch",
      "Load failed",
      "NetworkError when attempting to fetch resource.",
    ]) {
      expect(
        toClientErrorMessage(new TypeError(message), "失敗しました"),
      ).toContain("サーバーに接続できませんでした");
    }
  });

  it("keeps a message meant for the user, and falls back otherwise", () => {
    expect(
      toClientErrorMessage(
        new ApiResponseError("トークン残高が足りません", 402),
        "失敗しました",
      ),
    ).toBe("トークン残高が足りません");
    expect(toClientErrorMessage(new Error(""), "失敗しました")).toBe(
      "失敗しました",
    );
    expect(toClientErrorMessage("x", "失敗しました")).toBe("失敗しました");
  });
});

describe("public error text for validation failures", () => {
  const schema = z.object({
    fileName: z.string().trim().min(1, "ファイル名が空です"),
    count: z.number().max(3),
  });

  it("shows the message written in the schema, not zod's JSON dump", () => {
    const result = schema.safeParse({ fileName: " ", count: 1 });
    expect(result.success).toBe(false);
    let thrown: unknown = null;
    try {
      schema.parse({ fileName: " ", count: 1 });
    } catch (caught) {
      thrown = caught;
    }
    expect(toPublicError(thrown)).toBe("ファイル名が空です");
  });

  it("uses a fixed sentence when the schema has no message of its own", () => {
    let thrown: unknown = null;
    try {
      schema.parse({ fileName: "履歴書.pdf", count: 9 });
    } catch (caught) {
      thrown = caught;
    }
    const message = toPublicError(thrown);
    expect(message).toContain("形式が正しくありません");
    expect(message).not.toMatch(/too_big|code|\[|\{/);
  });

  it("still hides JSON parser messages from truncated AI output", () => {
    let thrown: unknown = null;
    try {
      JSON.parse('{"companyName":"三井住友信託銀行","business":"信託');
    } catch (caught) {
      thrown = caught;
    }
    const message = toPublicError(thrown);
    expect(message).toBe("応答の解析に失敗しました。もう一度お試しください。");
    expect(message).not.toMatch(/Unterminated|position/);
  });
});
