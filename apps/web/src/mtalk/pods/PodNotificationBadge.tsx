import { cn } from "../../lib/utils";

/**
 * Classic 2000s iOS-style glossy red notification badge for Pod headings in the Pods tab.
 */
export function PodNotificationCountBadge(props: {
  readonly count: number;
  readonly className?: string;
  readonly label?: string;
}) {
  return (
    <span
      aria-label={props.label}
      className={cn(
        "relative inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 text-2xs leading-none font-bold text-white tabular-nums select-none",
        props.className,
      )}
      style={{
        background: "linear-gradient(180deg, #ff5e57 0%, #e61c17 54%, #bf0a08 100%)",
        border: "1.5px solid rgba(255, 255, 255, 0.9)",
        boxShadow:
          "0 1.5px 4px rgba(215, 0, 21, 0.42), 0 1px 1.5px rgba(0, 0, 0, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.55)",
        textShadow: "0 -1px 0 rgba(120, 0, 0, 0.55)",
      }}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute top-[1px] right-[3px] left-[3px] h-[42%] rounded-full"
        style={{
          background:
            "linear-gradient(180deg, rgba(255, 255, 255, 0.46) 0%, rgba(255, 255, 255, 0.05) 100%)",
        }}
      />
      <span className="relative">{props.count}</span>
    </span>
  );
}

/**
 * Classic 2000s iOS-style glossy red notification dot for unread/needs-you rows in the Pods tab.
 */
export function PodNotificationDot(props: {
  readonly className?: string;
  readonly label?: string;
}) {
  return (
    <span
      aria-hidden={props.label === undefined ? true : undefined}
      aria-label={props.label}
      className={cn("inline-block size-[9px] shrink-0 rounded-full", props.className)}
      style={{
        background: "radial-gradient(circle at 35% 28%, #ff857e 0%, #f0221c 48%, #b80907 100%)",
        border: "1.25px solid rgba(255, 255, 255, 0.88)",
        boxShadow: "0 1px 3.5px rgba(230, 28, 23, 0.52)",
      }}
    />
  );
}
