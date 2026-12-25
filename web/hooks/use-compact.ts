import { useSyncExternalStore } from "react";

// roadmap.css のスマホ用の @media と同じ条件。横向きのスマホは幅が広いので、高さと指の操作で見分ける。
export const COMPACT_QUERY = "(max-width: 600px), (max-height: 500px) and (pointer: coarse)";

const subscribe = (notify: () => void) => {
  const query = matchMedia(COMPACT_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};

export const useCompact = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => matchMedia(COMPACT_QUERY).matches,
    () => false,
  );
