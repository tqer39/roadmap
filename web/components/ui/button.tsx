import type * as React from "react";
import { cn } from "../../lib/utils";

// Card と同じテーマ変数を使い、キーボードと無効状態の見た目を共通にする。
export function Button({ className, type = "button", ...props }: React.ComponentProps<"button">) {
  return (
    <button
      type={type}
      data-slot="button"
      className={cn(
        "inline-flex size-9 cursor-pointer items-center justify-center rounded-md border border-border bg-card text-card-foreground text-xl hover:bg-background focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground disabled:pointer-events-none disabled:opacity-40",
        className,
      )}
      {...props}
    />
  );
}
