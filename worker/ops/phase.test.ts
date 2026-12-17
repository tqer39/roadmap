import { beforeEach, describe, expect, it } from "vitest";
import { PHASES, type Task } from "../../shared/types";
import { call, freshSample, op, rows } from "../test/helpers";

beforeEach(freshSample);

describe("工程は状態と独立した任意の値", () => {
  it("全工程と未設定を保存して読み戻せ、ほかの項目は変えない", async () => {
    let previous = (await (await call("/api/tasks/T-3")).json()) as Task;
    for (const phase of [...PHASES, null]) {
      const result = await op("set_phase", { id: previous.id, version: previous.version, phase });
      expect(result.status).toBe(200);
      const current = (await (await call("/api/tasks/T-3")).json()) as Task;
      expect(current).toEqual({
        ...previous,
        phase,
        version: previous.version + 1,
        updated_at: current.updated_at,
        updated_by: current.updated_by,
      });
      previous = current;
    }
    expect(await rows("SELECT op FROM events WHERE task_id = 'T-3'")).toHaveLength(PHASES.length + 1);
  });

  it("未知の工程は書かずに断る", async () => {
    const before = await rows("SELECT * FROM tasks WHERE id = 'T-3'");
    expect((await op("set_phase", { id: "T-3", version: 1, phase: "未知" })).status).toBe(400);
    expect(await rows("SELECT * FROM tasks WHERE id = 'T-3'")).toEqual(before);
    expect(await rows("SELECT * FROM events")).toEqual([]);
  });

  it("CLI と同じく工程を省略すると未設定に戻す", async () => {
    const result = await op("set_phase", { id: "T-3", version: 1 });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ phase: null, version: 2 });
  });
});
