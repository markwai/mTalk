import { findMtalkAppProject, mtalkConfigCommandError } from "@t3tools/client-runtime/mtalk/app";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BookOpenIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { useProjects } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { mtalkAppEnvironment } from "./state";
import { useStartSettingsChat } from "./useSettingsChat";

const GUIDE_PATH = "docs/bigquery-history.md";
// Sent to the agent, so it stays English.
const SETUP_PROMPT =
  "Help me set up optional agent-history export to my own BigQuery project. Follow docs/bigquery-history.md step by step, never ask me to paste credentials into chat, and remind me mTalk itself never contacts BigQuery.";

/** The guide's Markdown as headings and paragraphs, without its `#` markers. */
function GuideText({ text }: { text: string }) {
  const seen = new Map<string, number>();
  const blocks = text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const occurrence = (seen.get(block) ?? 0) + 1;
      seen.set(block, occurrence);
      const heading = block.includes("\n") ? null : /^#{1,6}\s+(.*)$/.exec(block);
      return { key: `${occurrence}:${block}`, heading: heading?.[1] ?? null, block };
    });
  return (
    <div className="space-y-2 pb-3 text-xs text-muted-foreground">
      {blocks.map(({ key, heading, block }) =>
        heading === null ? (
          <p key={key} className="whitespace-pre-wrap">
            {block}
          </p>
        ) : (
          <p key={key} className="font-semibold text-foreground">
            {heading}
          </p>
        ),
      )}
    </div>
  );
}

/**
 * Optional, owner-run history warehouse. The guide is read from this machine's server; nothing here
 * reaches BigQuery or any other network service.
 */
export function MtalkBigQueryHistory({
  environmentId,
  machineLabel = null,
}: {
  environmentId: EnvironmentId;
  machineLabel?: string | null;
}) {
  const gt = useGT();
  const supported = findMtalkAppProject(useProjects(), environmentId) !== null;
  const start = useStartSettingsChat(environmentId);
  const searchDocs = useAtomCommand(mtalkAppEnvironment.docsSearch, { reportFailure: false });
  const [guide, setGuide] = useState<string | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "failed" | "missing">("idle");
  if (!supported) return null;

  const toggleGuide = async () => {
    if (guide !== null) {
      setGuide(null);
      return;
    }
    setStatus("loading");
    const result = await searchDocs({ environmentId, input: { query: "bigquery" } });
    if (result._tag !== "Success") {
      // An interrupted request reports nothing; it simply did not finish.
      setStatus(mtalkConfigCommandError(result) === null ? "idle" : "failed");
      return;
    }
    const text = result.value.matches.find((match) => match.path === GUIDE_PATH)?.text;
    setStatus(text === undefined ? "missing" : "idle");
    setGuide(text ?? null);
  };

  return (
    <SettingsSection
      title={
        machineLabel === null
          ? gt`History warehouse (optional)`
          : gt`History warehouse on ${{ machineLabel }} (optional)`
      }
    >
      <SettingsRow
        title={gt`Your own BigQuery history`}
        description={
          <T>
            mTalk stays local-first and sends no telemetry. For history across your Macs, point your
            own agent-history exporter at your own BigQuery project. mTalk never contacts BigQuery.
          </T>
        }
        control={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={status === "loading"}
              aria-expanded={guide !== null}
              onClick={() => void toggleGuide()}
            >
              <BookOpenIcon />
              {guide === null ? gt`Show setup steps` : gt`Hide setup steps`}
            </Button>
            {start === null ? null : (
              <Button size="sm" variant="outline" onClick={() => void start(SETUP_PROMPT)}>
                <MessageSquareIcon />
                <T>Ask mTalk</T>
              </Button>
            )}
          </div>
        }
      >
        {guide !== null ? <GuideText text={guide} /> : null}
        {status === "missing" ? (
          <p className="pb-3 text-xs text-muted-foreground">
            <T>
              This machine's mTalk does not include the setup guide yet. Update mTalk to read it.
            </T>
          </p>
        ) : null}
        {status === "failed" ? (
          <p className="pb-3 text-xs text-destructive-foreground">
            <T>
              Could not read the setup guide from this machine. Check the connection and try again.
            </T>
          </p>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
