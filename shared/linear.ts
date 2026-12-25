// Linear から写したタスクの見分け。印（notes の「同期元: linear:」）は同期だけが付ける。
import type { Task } from "./types";

const MARK = /^同期元: linear:(\S+)$/m;
const KEY = /^Linear (\S+)$/m;

/** Issue の ID。Linear のタスクでなければ null。 */
export const linearId = (notes: string | null | undefined): string | null => MARK.exec(notes ?? "")?.[1] ?? null;

/** 直す先の Issue。リンクは後から足せるので、番号が印と同じものだけを Issue の URL として扱う。 */
export function linearIssue(t: Pick<Task, "notes" | "links">): { key: string | null; url: string | null } | null {
  if (!linearId(t.notes)) return null;
  const key = KEY.exec(t.notes ?? "")?.[1] ?? null;
  const url = t.links.find((u) => {
    const m = /^https:\/\/linear\.app\/[^/]+\/issue\/([^/?#]+)/.exec(u);
    return key !== null && m?.[1].toLowerCase() === key.toLowerCase();
  });
  return { key, url: url ?? null };
}
