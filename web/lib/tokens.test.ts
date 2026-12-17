import { describe, expect, it, vi } from "vitest";
import { canManageTokens, tokenMutation, tokenRequest } from "./tokens";

describe("個人用トークンの要求", () => {
  it.each(["headers", "body"])("%s の応答がない要求は時間切れにして操作を再開できる", async (phase) => {
    vi.useFakeTimers();
    try {
      const send = (async (_url, init) => {
        const pending = () =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("synthetic-secret")));
          });
        return phase === "headers" ? pending() : ({ ok: true, json: pending } as unknown as Response);
      }) as typeof fetch;
      const result = expect(tokenRequest("/api/tokens", {}, send)).rejects.toThrow("操作を確認できませんでした");
      await vi.advanceTimersByTimeAsync(30_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });
  it("管理者の読み書き Cookie だけに入口を出す", () => {
    const admin = { kind: "cookie", scope: "write", admin: true, csrf: "csrf" };
    expect(canManageTokens(admin)).toBe(true);
    for (const override of [{ kind: "token" }, { scope: "read" }, { admin: false }]) {
      expect(canManageTokens({ ...admin, ...override })).toBe(false);
    }
  });

  it("発行と失効に新しく取得した CSRF と同一オリジンの Cookie を使う", async () => {
    for (const method of ["POST", "DELETE"] as const) {
      const calls: [string, RequestInit | undefined][] = [];
      const send = (async (url, init) => {
        calls.push([String(url), init]);
        return Response.json(
          url === "/api/session" ? { kind: "cookie", admin: true, scope: "write", csrf: "fresh-csrf" } : { ok: true },
        );
      }) as typeof fetch;
      const body = method === "POST" ? { name: "laptop", scope: "read" as const } : undefined;
      await tokenMutation(
        method === "POST" ? "/api/tokens" : "/api/tokens/7",
        method,
        new AbortController().signal,
        body,
        send,
      );
      expect(calls[0][0]).toBe("/api/session");
      expect(calls[1][1]).toMatchObject({
        method,
        credentials: "same-origin",
        cache: "no-store",
        headers: { "x-csrf-token": "fresh-csrf" },
      });
      expect(calls[1][1]?.body).toBe(body ? JSON.stringify(body) : undefined);
    }
  });

  it("管理者でない主体では書き込みを送らない", async () => {
    let count = 0;
    const send = (async () => {
      count++;
      return Response.json({ kind: "cookie", admin: false, scope: "write", csrf: "csrf" });
    }) as typeof fetch;
    await expect(
      tokenMutation("/api/tokens", "POST", new AbortController().signal, { name: "x", scope: "read" }, send),
    ).rejects.toThrow("管理者");
    expect(count).toBe(1);
  });

  it("失敗した本文と例外の値をエラー文へ転記せず、自動再送しない", async () => {
    for (const failure of [
      () => Response.json({ message: "synthetic-secret" }, { status: 500 }),
      () => {
        throw new Error("synthetic-secret");
      },
    ]) {
      let count = 0;
      const send = (async () => {
        count++;
        return failure();
      }) as typeof fetch;
      await expect(tokenRequest("/api/tokens", {}, send)).rejects.toThrow("操作を確認できませんでした");
      try {
        await tokenRequest("/api/tokens", {}, send);
      } catch (e) {
        expect(String(e)).not.toContain("synthetic-secret");
      }
      expect(count).toBe(2);
    }
  });
});
