import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import UsagePage from "@/app/account/usage/page";

const service = vi.hoisted(() => ({
  getWalletBalance: vi.fn(),
  listLedgerEvents: vi.fn(),
  listUsageEvents: vi.fn(),
}));

vi.mock("@/lib/tokens/service", () => service);

vi.mock("@/lib/auth/server", () => ({
  requireCurrentUser: async () => ({
    id: "user-1",
    email: "user@example.com",
    source: "test",
  }),
}));

vi.mock("@/lib/billing/grants", () => ({
  settleCheckoutSessionForUser: vi.fn(),
}));

vi.mock("@/components/layout/AppShell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const usageEvent = {
  created_at: new Date().toISOString(),
  feature: "generate-answer",
  model: "gpt-6-luna",
  calculated_app_tokens: 4321,
  status: "success",
  latency_ms: 900,
};

const ledgerEvent = {
  created_at: new Date().toISOString(),
  event_type: "consume",
  amount: -777,
  available_balance_after: 5000,
  reserved_balance_after: 0,
  feature: "classify-question",
  model: "gpt-6-luna",
};

describe("usage page", () => {
  beforeEach(() => {
    service.listUsageEvents.mockResolvedValue([usageEvent]);
    service.listLedgerEvents.mockResolvedValue([ledgerEvent]);
    service.getWalletBalance.mockResolvedValue({
      available_balance: 5000,
      reserved_balance: 12,
      lifetime_granted: 6000,
      lifetime_consumed: 988,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    // 試験の既定（トークン制）に戻す。
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "false";
  });

  it("shows only the usage when usage is unlimited, without reading the wallet", async () => {
    // 設定なし（アプリの既定）は使い放題。
    delete process.env.NEXT_PUBLIC_UNLIMITED_USAGE;
    // 残高が読めない状態でも、使い放題なら読まないので困らない。
    service.getWalletBalance.mockRejectedValue(new Error("wallet down"));
    service.listLedgerEvents.mockRejectedValue(new Error("ledger down"));

    render(await UsagePage({}));

    expect(
      screen.getByRole("heading", { level: 1, name: "利用履歴" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "日別のAI利用量" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "直近のAI利用" }),
    ).toBeInTheDocument();
    // 利用の記録は出る。
    expect(screen.getByText("generate-answer")).toBeInTheDocument();
    expect(screen.getAllByText("4,321").length).toBeGreaterThan(0);

    // 残高・購入・増減は出ない。
    expect(screen.queryByText("利用可能残高")).not.toBeInTheDocument();
    expect(screen.queryByText("予約中残高")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "トークンを追加" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("直近のトークン増減")).not.toBeInTheDocument();
    expect(screen.queryByText("日別トークン消費")).not.toBeInTheDocument();

    expect(service.getWalletBalance).not.toHaveBeenCalled();
    expect(service.listLedgerEvents).not.toHaveBeenCalled();
    expect(service.listUsageEvents).toHaveBeenCalledWith("user-1", 120);
  });

  it("shows the balance, the purchase link and the ledger in token mode", async () => {
    render(await UsagePage({}));

    expect(
      screen.getByRole("heading", { level: 1, name: "トークン利用" }),
    ).toBeInTheDocument();
    expect(screen.getByText("利用可能残高")).toBeInTheDocument();
    expect(screen.getByText("5,000")).toBeInTheDocument();
    expect(screen.getByText("予約中残高")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "トークンを追加" }),
    ).toHaveAttribute("href", "/pricing");
    expect(
      screen.getByRole("heading", { name: "日別トークン消費" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "直近のトークン増減" }),
    ).toBeInTheDocument();
    expect(screen.getByText("classify-question")).toBeInTheDocument();
    expect(screen.getByText("-777")).toBeInTheDocument();

    expect(service.getWalletBalance).toHaveBeenCalledWith("user-1");
    expect(service.listLedgerEvents).toHaveBeenCalledWith("user-1");
  });

  it("says so when there is no ledger entry yet in token mode", async () => {
    service.listLedgerEvents.mockResolvedValue([]);

    render(await UsagePage({}));

    expect(
      screen.getByText("まだトークン増減はありません。"),
    ).toBeInTheDocument();
  });
});
