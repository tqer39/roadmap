import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Initiative } from "../../shared/types";
import { cardModel } from "../lib/card";
import { idxOf, task } from "../lib/fixtures";
import { InitiativeCard } from "./initiative-card";

const initiative: Initiative = {
  id: "demo",
  title: "架空の取り組み",
  summary: null,
  status: "active",
  environment: null,
  target: null,
  links: [],
  version: 1,
};
const tasks = [
  ...[1, 2, 3, 4].map((n) => task(n, "in_progress")),
  task(5, "todo"),
  task(6, "todo", { blocked_reason: "架空の到着待ち" }),
];
const idx = idxOf(tasks);
let root: Root;
let host: HTMLDivElement;

async function render(compact: boolean, filter?: string) {
  vi.stubGlobal("matchMedia", () => ({ matches: compact, addEventListener() {}, removeEventListener() {} }));
  await act(async () =>
    root.render(<InitiativeCard model={cardModel(initiative, tasks, idx, [])} idx={idx} order={[]} filter={filter} />),
  );
}
const tag = (kind: string) => host.querySelector(`.g-${kind}`)?.tagName;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("取り組みのカード", () => {
  it("PC ではどの欄もたたまない", async () => {
    await render(false);
    expect([tag("running"), tag("ready"), tag("stuck")]).toEqual(["SECTION", "SECTION", "SECTION"]);
    expect(host.querySelector(".more")).toBeNull();
  });

  it("スマホでは動いているものを 3 件まで出し、ほかの欄は件数だけにたたむ", async () => {
    await render(true);
    expect(tag("running")).toBe("SECTION");
    expect(host.querySelector(".more summary")?.textContent).toBe("ほか 1 件");
    expect([tag("ready"), tag("stuck")]).toEqual(["DETAILS", "DETAILS"]);
    // たたんでも、読み上げの見出し移動で飛べるようにする
    expect(host.querySelector(".g-stuck summary h4")?.textContent).toBe("止まっている 1");
  });

  it("スマホでも、絞り込んだ欄は開いて見せる", async () => {
    await render(true, "stuck");
    expect([tag("ready"), tag("stuck")]).toEqual(["DETAILS", "SECTION"]);
    await render(true, "ready");
    expect([tag("ready"), tag("stuck")]).toEqual(["SECTION", "DETAILS"]);
  });
});
