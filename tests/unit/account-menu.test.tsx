import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountMenu } from "@/components/layout/AccountMenu";

const router = vi.hoisted(() => ({
  replace: vi.fn(),
  refresh: vi.fn(),
}));

const auth = vi.hoisted(() => ({
  getUser: vi.fn(),
  onAuthStateChange: vi.fn(() => ({
    data: { subscription: { unsubscribe: vi.fn() } },
  })),
  signOut: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));

vi.mock("@/lib/supabase/client", () => ({
  createSupabaseBrowserClient: () => ({ auth }),
}));

function accountSummary(wallet: unknown): Response {
  return new Response(JSON.stringify({ email: "user@example.com", wallet }), {
    headers: { "Content-Type": "application/json" },
  });
}

describe("AccountMenu", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    // 試験の既定（トークン制）に戻す。
    process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "false";
  });

  it("opens account actions from settings instead of the login status", async () => {
    auth.getUser.mockResolvedValue({
      data: { user: { email: "user@example.com" } },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            email: "user@example.com",
            wallet: { available_balance: 1200, reserved_balance: 0 },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    render(<AccountMenu />);

    const accountStatus = await screen.findByRole("link", {
      name: "ログイン中: user@example.com",
    });
    expect(accountStatus).toHaveAttribute("href", "/account");
    expect(
      screen.queryByRole("link", { name: "アカウント設定" }),
    ).not.toBeInTheDocument();

    const settingsButton = screen.getByRole("button", { name: "設定メニュー" });
    fireEvent.click(settingsButton);

    expect(
      screen.getByRole("link", { name: "アカウント設定" }),
    ).toHaveAttribute("href", "/account");
    expect(settingsButton).toHaveAttribute("aria-expanded", "true");
  });

  it("shows login actions in settings for anonymous users", async () => {
    auth.getUser.mockResolvedValue({ data: { user: null } });

    render(<AccountMenu />);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Login" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "設定メニュー" }));

    expect(screen.getByRole("link", { name: "ログイン" })).toHaveAttribute(
      "href",
      "/auth/login",
    );
    expect(screen.getByRole("link", { name: "新規登録" })).toHaveAttribute(
      "href",
      "/auth/sign-up",
    );
  });

  it("falls back to the login action when auth state loading fails", async () => {
    auth.getUser.mockRejectedValue(new Error("network unavailable"));

    render(<AccountMenu />);

    expect(
      await screen.findByRole("link", { name: "Login" }),
    ).toBeInTheDocument();
  });

  it("shows 使い放題 and never asks for a balance when usage is unlimited", async () => {
    // 設定なし（アプリの既定）は使い放題。
    delete process.env.NEXT_PUBLIC_UNLIMITED_USAGE;
    auth.getUser.mockResolvedValue({
      data: { user: { email: "user@example.com" } },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<AccountMenu />);

    expect(
      await screen.findByRole("link", { name: "使い放題" }),
    ).toHaveAttribute("href", "/account/usage");
    expect(
      screen.getByRole("link", { name: "ログイン中: user@example.com" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "設定メニュー" }));
    expect(screen.getByRole("link", { name: "利用履歴" })).toHaveAttribute(
      "href",
      "/account/usage",
    );
    expect(screen.queryByText(/トークン|tokens/)).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the balance and the purchase link in token mode", async () => {
    auth.getUser.mockResolvedValue({
      data: { user: { email: "user@example.com" } },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        accountSummary({ available_balance: 1200, reserved_balance: 0 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    render(<AccountMenu />);

    expect(
      await screen.findByRole("link", { name: "1,200 tokens" }),
    ).toHaveAttribute("href", "/account/usage");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/account/me",
      expect.anything(),
    );
    expect(
      screen.queryByRole("link", { name: "使い放題" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "設定メニュー" }));
    expect(screen.getByRole("link", { name: "トークン利用" })).toHaveAttribute(
      "href",
      "/account/usage",
    );
    expect(screen.getByRole("link", { name: "トークン購入" })).toHaveAttribute(
      "href",
      "/pricing",
    );
  });

  it("shows no balance and no error when the server sends no wallet", async () => {
    // 画面はトークン制のつもりでも、サーバーが使い放題なら wallet は null で返る。
    auth.getUser.mockResolvedValue({
      data: { user: { email: "user@example.com" } },
    });
    const fetchMock = vi.fn().mockResolvedValue(accountSummary(null));
    vi.stubGlobal("fetch", fetchMock);

    render(<AccountMenu />);
    await screen.findByRole("link", { name: "ログイン中: user@example.com" });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    // 返事を読み終えるまで待つ。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    fireEvent.click(screen.getByRole("button", { name: "設定メニュー" }));
    expect(screen.queryByText(/tokens/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/トークン残高の取得に失敗しました/),
    ).not.toBeInTheDocument();
  });

  it("tells the user when the balance could not be loaded in token mode", async () => {
    auth.getUser.mockResolvedValue({
      data: { user: { email: "user@example.com" } },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("{}", { status: 500 })),
    );

    render(<AccountMenu />);
    await screen.findByRole("link", { name: "ログイン中: user@example.com" });
    fireEvent.click(screen.getByRole("button", { name: "設定メニュー" }));

    expect(
      await screen.findByText(/トークン残高の取得に失敗しました/),
    ).toBeInTheDocument();
  });
});
