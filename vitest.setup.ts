import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";

import { resetAppStorageStoreForTests } from "@/lib/storage/use-app-storage";

// アプリの既定は使い放題（トークン制なし）。トークン制の動き（残高の確認や引き落とし）を
// 確かめる試験があるので、試験ではトークン制に切り替えておく。使い放題の動きを確かめる
// 試験は、その中でこの設定を外す。
process.env.NEXT_PUBLIC_UNLIMITED_USAGE = "false";

// アカウントのデータはページの中で 1 つだけ持つので、試験ごとに開き直した状態に戻す。
afterEach(() => {
  resetAppStorageStoreForTests();
});

function createMemoryStorage(): Storage {
  const values = new Map<string, string>();

  return {
    get length() {
      return values.size;
    },
    clear() {
      values.clear();
    },
    getItem(key) {
      return values.get(key) ?? null;
    },
    key(index) {
      return Array.from(values.keys())[index] ?? null;
    },
    removeItem(key) {
      values.delete(key);
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

const localStorage = createMemoryStorage();
const sessionStorage = createMemoryStorage();

Object.defineProperties(globalThis, {
  localStorage: { configurable: true, value: localStorage },
  sessionStorage: { configurable: true, value: sessionStorage },
});
Object.defineProperties(window, {
  localStorage: { configurable: true, value: localStorage },
  sessionStorage: { configurable: true, value: sessionStorage },
});
