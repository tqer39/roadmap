// 長いメモの本文（tasks.notes_body。YAML の notes/<id>.md から移したもの）を、本番の切り替えの前に
// API から読めること、書き込みで消えないこと、画面の全体には載らないことを確かめる。
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { call, freshSample, op } from "../test/helpers";

beforeEach(freshSample);

// D1 の 1 文の上限（100KB）を超える長さは、移行の SQL が分けて足す。ここでは 1 文で入る長さで確かめる。
const BODY = `# 経緯\n\n${"長い本文。".repeat(5000)}\n\n- 改行や記号 <a href="x">&</a> もそのまま\n`;

const setBody = (id: string, body: string) =>
  env.DB.prepare("UPDATE tasks SET notes_body = ? WHERE id = ?").bind(body, id).run();

describe("長いメモの本文", () => {
  it("GET /api/tasks/:id で読め、書き込みをしても変わらない", async () => {
    await setBody("T-3", BODY);
    expect(((await (await call("/api/tasks/T-3")).json()) as { notes_body: string }).notes_body).toBe(BODY);

    expect((await op("block", { id: "T-3", reason: "待ち" })).status).toBe(200);
    expect((await op("set_status", { id: "T-3", status: "in_progress" })).status).toBe(200);
    const after = (await (await call("/api/tasks/T-3")).json()) as { notes_body: string; version: number };
    expect(after.notes_body).toBe(BODY);
    expect(after.version).toBe(3);
  });

  it("本文の無いタスクは null。一覧と画面の全体には載せない", async () => {
    await setBody("T-3", BODY);
    expect(((await (await call("/api/tasks/T-2")).json()) as { notes_body: unknown }).notes_body).toBeNull();
    const board = await (await call("/api/board")).text();
    const list = await (await call("/api/tasks?all=true")).text();
    expect(board).not.toContain("notes_body");
    expect(list).not.toContain("notes_body");
  });
});
