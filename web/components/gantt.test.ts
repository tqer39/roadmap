import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Initiative } from "../../shared/types";
import { isoToDay } from "../lib/dates";
import { idxOf, task } from "../lib/fixtures";
import { schedule } from "../lib/schedule";
import { GanttSection } from "./gantt";

const BASE = isoToDay("2026-12-14");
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

describe("ガントのリンク", () => {
  const idx = idxOf([
    task(1, "in_progress", { links: ["https://example.com/issues/1"] }),
    task(2, "todo", { depends_on: ["T-1"] }),
    task(3, "todo", { links: ["https://example.com/issues/3"] }),
    task(4, "todo", { parent: "T-3" }),
    task(5, "todo", { start: "2030-01-01", links: ["https://example.com/issues/5"] }),
    task(6, "todo", { links: ["javascript:alert(1)"] }),
  ]);
  const html = renderToStaticMarkup(
    createElement(GanttSection, {
      active: [initiative],
      idx,
      slots: schedule(idx, BASE),
      base: BASE,
      order: [],
      titleOf: () => initiative.title,
      milestones: [],
      actor: "me",
      onSaved: () => {},
    }),
  );

  it("通常・親の集計・軸外のバーは、外部リンクがあってもタスク詳細へ移る", () => {
    for (const id of [1, 2, 3, 4, 5, 6]) {
      expect(html).toContain(`<a href="#task=T-${id}" aria-label="T-${id} の詳細を開く">`);
    }
    expect(html).toMatch(/aria-label="T-1 の詳細を開く"><rect /);
    expect(html).toMatch(/aria-label="T-3 の詳細を開く"><path class="[^"]* summary"/);
    expect(html).toMatch(/aria-label="T-5 の詳細を開く"><path class="[^"]* edge"/);
  });

  it("外部リンクは別の名前付きリンクで開け、安全でない URL は出さない", () => {
    for (const id of [1, 3, 5]) {
      expect(html).toContain(
        `<a href="https://example.com/issues/${id}" target="_blank" rel="noopener" aria-label="T-${id} の外部リンクを開く">`,
      );
      expect(html.match(new RegExp(`href="https://example.com/issues/${id}"`, "g"))).toHaveLength(1);
    }
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain('aria-label="T-6 の外部リンクを開く"');
  });

  it("図をリンクを含むグループとして公開し、依存の矢印を描く", () => {
    expect(html).toContain('role="group" aria-label="ガントチャート"');
    expect(html).toContain('marker-end="url(#g-arrow)"');
    expect(html).toContain("T-1 → T-2");
  });
});
