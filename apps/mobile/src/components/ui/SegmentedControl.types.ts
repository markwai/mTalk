export interface SegmentedControlProps<Value extends number | string> {
  readonly options: readonly {
    readonly value: Value;
    readonly label: string;
    readonly accessibilityLabel?: string;
  }[];
  readonly selected: Value;
  readonly onSelect: (value: Value) => void;
  /** On iOS the standalone control uses 32, 36 or 46 points. Android defaults to 40. */
  readonly size?: "default" | "compact" | "large";
  readonly variant?: "standalone" | "card";
  readonly role?: "tab" | "button";
  readonly className?: string;
}
