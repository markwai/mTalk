import type { EnvironmentId, PodOrganizerStatus, ServerSettings } from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";

export function choosePodOrganizer(
  machines: readonly { readonly id: EnvironmentId; readonly status: PodOrganizerStatus }[],
  operable: ReadonlySet<EnvironmentId>,
) {
  const ordered = machines
    .filter((m) => m.status.mode !== undefined && operable.has(m.id))
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return (
    ordered.find((m) => m.status.mode === "pinned") ??
    ordered.find((m) => m.status.mode === "auto" && m.status.selection) ??
    ordered.find((m) => m.status.state === "ready") ??
    ordered.find((m) => m.status.state === "paused") ??
    ordered.find((m) => m.status.mode === "auto") ??
    ordered.find((m) => m.status.mode === "manual")
  );
}

export function podOrganizerOptions(status: PodOrganizerStatus, resolve: M) {
  type Setting = ServerSettings["workstreamModelSelection"];
  const options: { id: string; label: string; value: Setting }[] = [
    { id: "auto", label: resolve(msg`Auto · small plan models only`), value: null },
    { id: "manual", label: resolve(msg`Manual · no automatic topic grouping`), value: "manual" },
  ];
  const key = (selection: NonNullable<PodOrganizerStatus["selection"]>) =>
    JSON.stringify([selection.instanceId, selection.model]);
  const selected =
    status.mode === "pinned" && status.selection ? key(status.selection) : (status.mode ?? "auto");
  let current = "";
  let reason: string | null = null;
  for (const model of status.models ?? []) {
    const id = key(model.selection);
    const cost = model.rates
      ? resolve(
          msg`Est. $${{ input: model.rates.input }} in / $${{ output: model.rates.output }} out per million tokens`,
        )
      : model.economical
        ? resolve(msg`Uses plan quota`)
        : resolve(msg`Price unknown · may incur charges`);
    const unavailable =
      model.reason === "quota" || model.reason === "retry"
        ? resolve(msg`Usage limit`)
        : model.reason
          ? resolve(msg`Unavailable`)
          : "";
    const provider =
      model.provider === model.selection.instanceId
        ? model.provider
        : `${model.provider} (${model.selection.instanceId})`;
    const name =
      model.label === model.selection.model
        ? model.label
        : `${model.label} (${model.selection.model})`;
    const label = [name, provider, cost, unavailable].filter(Boolean).join(" · ");
    options.push({
      id,
      label,
      value: { instanceId: model.selection.instanceId, model: model.selection.model },
    });
    if (status.selection && id === key(status.selection)) {
      current = label;
      reason = model.reason;
    }
  }
  const retry =
    status.unavailableUntil && Number.isFinite(Date.parse(status.unavailableUntil))
      ? new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(
          Date.parse(status.unavailableUntil),
        )
      : null;
  const summary =
    status.mode === "manual"
      ? resolve(msg`Automatic topic grouping is off on this machine.`)
      : status.state === "unconfigured"
        ? resolve(
            msg`Group threads manually, or connect a plan or choose a model for automatic Pod grouping.`,
          )
        : status.state === "paused"
          ? [
              current || status.model,
              resolve(msg`Paused`),
              retry
                ? resolve(msg`Retry after ${{ time: retry }}`)
                : reason === "quota"
                  ? resolve(msg`Waiting for quota to reset`)
                  : resolve(msg`Reconnect or choose another model`),
            ]
              .filter(Boolean)
              .join(" · ")
          : current || status.model;
  return {
    options,
    selected,
    summary,
    warning: resolve(
      msg`Auto uses small first-party plan models. Choosing a specific model may use quota or incur charges for background Pod grouping.`,
    ),
  };
}

export function pickPodOrchestratorEnvironment(input: {
  readonly memberEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly operableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
}): EnvironmentId | null {
  const counts = new Map<EnvironmentId, number>();
  for (const id of input.memberEnvironmentIds) {
    if (!input.operableEnvironmentIds.has(id)) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if (counts.size > 0) {
    let best: EnvironmentId | null = null;
    let bestCount = -1;
    for (const [id, count] of counts) {
      if (count > bestCount || (count === bestCount && id === input.primaryEnvironmentId)) {
        best = id;
        bestCount = count;
      }
    }
    if (best) return best;
  }
  if (input.primaryEnvironmentId && input.operableEnvironmentIds.has(input.primaryEnvironmentId)) {
    return input.primaryEnvironmentId;
  }
  return [...input.operableEnvironmentIds][0] ?? null;
}
