import { Link } from "@tanstack/react-router";
import { useClientSettings } from "../../hooks/useSettings";
import { readWorkstreamTag } from "@t3tools/client-runtime/mtalk/workstreams";
export function WorkstreamRowLabel({ tags }: { tags: readonly string[] }) {
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const name = readWorkstreamTag(tags);
  return enabled && typeof name === "string" ? (
    <Link
      to="/workstreams/$workstream"
      params={{ workstream: name }}
      className="truncate text-xs text-muted-foreground hover:underline"
      onClick={(e) => e.stopPropagation()}
    >
      {name}
    </Link>
  ) : null;
}
