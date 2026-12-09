import { useGT } from "gt-react";
import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
export function RelativeAge({ time }: { time: string | number }) {
  const iso = typeof time === "number" ? new Date(time).toISOString() : time;
  const age = useRelativeTimeState(iso);
  return <time dateTime={iso}>{age.status === "relative" ? age.value : ""}</time>;
}

export function ReplyAge({ time }: { time: string }) {
  const gt = useGT();
  const age = useRelativeTimeState(time);
  return (
    <time dateTime={time}>
      {age.status === "relative"
        ? gt`Replied ${{ age: age.value }} ${{ suffix: age.suffix ?? "" }}`
        : ""}
    </time>
  );
}
