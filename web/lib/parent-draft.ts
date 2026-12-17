import type { Task } from "../../shared/types";

type ParentSource = Pick<Task, "parent" | "version">;
export type ParentDraft = ParentSource & { originalParent: string | null };

/** 未編集の間だけライブの値を使い、選んだ後は元の版と下書きを一緒に保持する。 */
export function parentEditor(draft: ParentDraft | null, current: ParentSource) {
  const dirty = draft !== null;
  const source = dirty ? draft : current;
  return {
    parent: source.parent,
    version: source.version,
    dirty,
    conflict: dirty && source.version !== current.version,
  };
}

export function selectParent(
  draft: ParentDraft | null,
  current: ParentSource,
  parent: string | null,
): ParentDraft | null {
  const source = draft ?? { ...current, originalParent: current.parent };
  if (parent === current.parent && source.version === current.version) return null;
  return { ...source, parent };
}

/** 新しい版を使うのは、利用者が現在の親を確認して継続を選んだときだけ。 */
export function confirmParent(draft: ParentDraft | null, current: ParentSource): ParentDraft | null {
  return draft && draft.parent !== current.parent
    ? { ...draft, version: current.version, originalParent: current.parent }
    : null;
}
