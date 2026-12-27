// Linear が正本の欄を、同期以外の書き込みから守る。操作の名前でなく変更の前後で比べるので、
// CLI・MCP・画面のどこから来ても、操作が増えても、同じ検証を通る。
import { linearId, linearIssue } from "../../shared/linear";
import type { Task } from "../../shared/types";
import { OpError } from "./fields";
import type { Index } from "./graph";

export function guardLinear(tasks: Index, before: Task | null, after: Task): void {
  const id = linearId(before?.notes);
  if (linearId(after.notes) !== id) {
    // 印が消えると次の同期で二重になり、勝手に付くと別の Issue の値で上書きされる。
    const issue = before && linearIssue(before);
    throw new OpError(
      409,
      `${after.id} の「同期元: linear:」の行は同期だけが変えます。残したまま書いてください`,
      "linear_managed",
      issue?.url,
    );
  }
  if (!before || !id) return;
  const isLinear = (tid: string | null) => tid !== null && linearId(tasks.get(tid)?.notes) !== null;
  // Item や手書きのタスクが相手の依存・親子は、Linear に書けないので roadmap で変えてよい。
  const moved = [...before.depends_on, ...after.depends_on].filter(
    (d) => before.depends_on.includes(d) !== after.depends_on.includes(d),
  );
  const changed = [
    before.title !== after.title && "題名",
    (before.status !== after.status || before.completed !== after.completed) && "状態",
    before.due !== after.due && "期限",
    moved.some(isLinear) && "依存（Issue どうし）",
    before.parent !== after.parent && (isLinear(before.parent) || isLinear(after.parent)) && "親子（Issue どうし）",
  ].filter(Boolean);
  if (!changed.length) return;
  const issue = linearIssue(before);
  const where = [issue?.key, issue?.url].filter(Boolean).join(" ");
  throw new OpError(
    409,
    `${before.id} の${changed.join("・")}は Linear が正本なので、ここでは変えられません。` +
      `Linear の Issue で変えると、次の同期で写ります${where ? `: ${where}` : ""}`,
    "linear_managed",
    issue?.url,
  );
}
