import { beforeAll, describe, expect, it } from "vitest";
import wrangler from "../wrangler.jsonc?raw";
import { freshSample, call as get, raw } from "./test/helpers";

describe("サンプルデータの API", () => {
  beforeAll(freshSample);

  it("取り組みの一覧を返す", async () => {
    const res = await get("/api/initiatives");
    expect(res.status).toBe(200);
    const rows: { id: string; done: number; total: number }[] = await res.json();
    expect(rows.map((r) => r.id)).toEqual(["bookshelf", "garden", "trip"]);
    expect(rows.find((r) => r.id === "garden")).toMatchObject({ done: 1, total: 3 });
  });

  it("取り組みで絞ったタスクを番号の順に返す（既定では閉じたものを除く）", async () => {
    const list = async (q: string): Promise<{ id: string; parent: string | null }[]> =>
      (await get(`/api/tasks?initiative=bookshelf${q}`)).json();
    expect((await list("")).map((r) => r.id)).toEqual(["T-5", "T-6", "T-7"]);
    const all = await list("&all=1");
    expect(all.map((r) => r.id)).toEqual(["T-4", "T-5", "T-6", "T-7"]);
    expect(all.find((r) => r.id === "T-6")?.parent).toBe("T-5");
  });
});

describe("Worker が先に受ける道（設計書 6.1）", () => {
  it("画面・静的アセットも含め、転送と見出しの処理を通す", () => {
    expect(wrangler).toMatch(/"run_worker_first":\s*true/);
    expect(wrangler).toMatch(/"binding":\s*"ASSETS"/);
  });

  it.each([
    "/api/unknown",
    "/mcp",
    "/mcp/x",
    "/login",
    "/logout",
    "/oauth/callback",
    "/authorize",
    "/token",
    "/register",
    "/.well-known/oauth-authorization-server",
  ])("%s に index.html を返さない", async (path) => {
    const res = await raw(path, { redirect: "manual" });
    expect(res.headers.get("content-type") ?? "").not.toContain("text/html");
    expect(await res.text()).not.toContain("<!doctype html>");
  });
});
