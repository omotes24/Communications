import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET as accountMe } from "@/app/api/account/me/route";
import { POST as checkout } from "@/app/api/billing/checkout/route";
import { POST as classifyQuestion } from "@/app/api/classify-question/route";
import {
  getWalletBalance,
  releaseAiTokenReservation,
  reserveAiTokens,
  resetTestTokenState,
  settleAiTokens,
  TokenBalanceError,
} from "@/lib/tokens/service";
import { isUnlimitedUsage } from "@/lib/tokens/usage-mode";

const testUserId = "00000000-0000-4000-8000-000000000001";
const originalEnv = process.env;

function reserve(requestId: string) {
  return reserveAiTokens({
    userId: testUserId,
    requestId,
    operationId: "00000000-0000-4000-8000-0000000000aa",
    feature: "generate-answer",
    provider: "openai",
    model: "gpt-5.6-luna",
    estimatedAmount: 500,
  });
}

function classifyRequest(): Request {
  return new Request("http://localhost/api/classify-question", {
    method: "POST",
    body: JSON.stringify({
      transcript: "学生時代に力を入れたことを教えてください。",
      speaker: "remote",
      source: "remote-audio",
    }),
  });
}

describe("unlimited usage", () => {
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      AI_MOCK_MODE: "true",
      TEST_AUTH_USER_ID: testUserId,
      TOKEN_TEST_MODE: "true",
    };
    // 設定なし（アプリの既定）から始める。
    delete process.env.NEXT_PUBLIC_UNLIMITED_USAGE;
    // 残高 0 から始める。
    resetTestTokenState(testUserId, 0);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("is unlimited unless the token system is switched back on", () => {
    // 設定なしは使い放題。
    expect(isUnlimitedUsage()).toBe(true);
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "";
    expect(isUnlimitedUsage()).toBe(true);
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "true";
    expect(isUnlimitedUsage()).toBe(true);
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "0";
    expect(isUnlimitedUsage()).toBe(true);
    // false と書いたときだけ、トークン制（大文字や前後の空白は気にしない）。
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "false";
    expect(isUnlimitedUsage()).toBe(false);
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = " False ";
    expect(isUnlimitedUsage()).toBe(false);
  });

  it("uses the token system only when the setting says false", async () => {
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "false";
    await expect(reserve("metered-1")).rejects.toBeInstanceOf(
      TokenBalanceError,
    );
    const response = await classifyQuestion(classifyRequest());
    expect(response.status).toBe(402);
  });

  it("skips the balance check and leaves the wallet untouched by default", async () => {
    expect(isUnlimitedUsage()).toBe(true);

    const reservation = await reserve("unlimited-1");
    expect(reservation.reservedAmount).toBe(0);
    await expect(
      settleAiTokens(reservation, { inputTokens: 1000, outputTokens: 400 }),
    ).resolves.toBeUndefined();
    await expect(
      releaseAiTokenReservation(await reserve("unlimited-2"), "api_failed"),
    ).resolves.toBeUndefined();

    const wallet = await getWalletBalance(testUserId);
    expect(wallet.available_balance).toBe(0);
    expect(wallet.reserved_balance).toBe(0);
    expect(wallet.lifetime_consumed).toBe(0);
  });

  it("lets AI routes run with an empty wallet by default", async () => {
    const response = await classifyQuestion(classifyRequest());
    expect(response.status).toBe(200);
  });

  it("refuses token purchases by default", async () => {
    const response = await checkout(
      new Request("http://localhost/api/billing/checkout", {
        method: "POST",
        body: JSON.stringify({ planId: "starter" }),
      }),
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain("使い放題");
  });

  it("leaves the wallet out of the account summary by default", async () => {
    const response = await accountMe();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string; wallet: unknown };
    expect(body.id).toBe(testUserId);
    expect(body.wallet).toBeNull();
  });

  it("puts the wallet in the account summary in token mode", async () => {
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "false";
    resetTestTokenState(testUserId, 1234);
    const response = await accountMe();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      wallet: { available_balance: number } | null;
    };
    expect(body.wallet?.available_balance).toBe(1234);
  });
});
