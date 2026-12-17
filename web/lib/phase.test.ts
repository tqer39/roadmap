import { afterEach, describe, expect, it, vi } from "vitest";
import { task } from "./fixtures";
import { phaseChange, readTask, savePhase } from "./phase";

afterEach(() => vi.restoreAllMocks());

describe("工程の保存", () => {
  it("セッションの CSRF と読んだ版を送り、応答を失った再送では同じ操作を使う", async () => {
    const change = phaseChange(task(1, "todo", { version: 7 }), "設計");
    const fetcher = vi.spyOn(globalThis, "fetch");
    fetcher.mockResolvedValueOnce(Response.json({ csrf: "test-csrf" }));
    fetcher.mockRejectedValueOnce(new TypeError("network"));
    await expect(savePhase(change)).rejects.toThrow("network");
    fetcher.mockResolvedValueOnce(Response.json({ csrf: "new-csrf" }));
    fetcher.mockResolvedValueOnce(Response.json({ id: "T-1", phase: "設計", version: 8 }));
    expect(await savePhase(change)).toMatchObject({ phase: "設計", version: 8 });
    const first = fetcher.mock.calls[1];
    const retry = fetcher.mock.calls[3];
    expect(first[0]).toBe("/api/ops/set_phase");
    expect(first[1]?.body).toBe(retry[1]?.body);
    expect(JSON.parse(String(first[1]?.body))).toMatchObject({ args: { id: "T-1", version: 7, phase: "設計" } });
    expect(retry[1]?.headers).toMatchObject({ "x-csrf-token": "new-csrf" });
  });

  it("未設定は null で送り、競合を利用者に知らせる", async () => {
    const change = phaseChange(task(1, "todo"), null);
    expect(change.args.phase).toBeNull();
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ csrf: "test-csrf" }))
      .mockResolvedValueOnce(Response.json({ error: "version_conflict" }, { status: 409 }));
    await expect(savePhase(change)).rejects.toThrow("競合");
  });

  it("サインインが切れたら書き込みを送らない", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(savePhase(phaseChange(task(1, "todo"), "実装"))).rejects.toThrow("サインイン");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, "op_aborted"],
    [503, "write_failed"],
  ])("確定した失敗 %s %s は同じ操作の再送を求めない", async (status, error) => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ csrf: "test-csrf" }))
      .mockResolvedValueOnce(Response.json({ error }, { status }));
    await expect(savePhase(phaseChange(task(1, "todo"), "設計"))).rejects.toMatchObject({ retrySame: false });
  });

  it.each([
    [503, "maintenance"],
    [401, "unauthorized"],
    [403, "forbidden"],
  ])("照合より前の拒否 %s %s では以前の要求の操作 ID を残す", async (status, error) => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ csrf: "test-csrf" }))
      .mockResolvedValueOnce(Response.json({ error }, { status }));
    await expect(savePhase(phaseChange(task(1, "todo"), "設計"))).rejects.toMatchObject({ retrySame: true });
  });

  it("成否不明のサーバー障害は同じ操作を再送できる", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ csrf: "test-csrf" }))
      .mockResolvedValueOnce(new Response("gateway", { status: 502 }));
    await expect(savePhase(phaseChange(task(1, "todo"), "設計"))).rejects.toMatchObject({ retrySame: true });
  });

  it("最新の工程を読み直す", async () => {
    const latest = task(1, "todo", { phase: "検証", version: 8 });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(latest));
    expect(await readTask("T-1")).toEqual(latest);
  });
});
