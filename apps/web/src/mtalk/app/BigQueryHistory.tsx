import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { BookOpenIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import { mtalkAppEnvironment } from "./state";
import { useStartSettingsChat } from "./useSettingsChat";

const GUIDE_PATH = "docs/bigquery-history.md";
// Sent to the agent, so it stays English.
const SETUP_PROMPT =
  "Help me set up optional agent-history export to my own BigQuery project. Follow docs/bigquery-history.md step by step, never ask me to paste credentials into chat, and remind me mTalk itself never contacts BigQuery.";

/**
 * Optional, owner-run history warehouse. The guide is read from this machine's server; nothing here
 * reaches BigQuery or any other network service.
 */
export function MtalkBigQueryHistory({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const start = useStartSettingsChat(environmentId);
  const searchDocs = useAtomCommand(mtalkAppEnvironment.docsSearch, { reportFailure: false });
  const [guide, setGuide] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  if (start === null) return null;

  const toggleGuide = async () => {
    if (guide !== null) {
      setGuide(null);
      return;
    }
    setLoading(true);
    const result = await searchDocs({ environmentId, input: { query: "bigquery" } });
    setLoading(false);
    const text =
      result._tag === "Success"
        ? result.value.matches.find((match) => match.path === GUIDE_PATH)?.text
        : undefined;
    setFailed(text === undefined);
    setGuide(text ?? null);
  };

  return (
    <SettingsSection title={gt`History warehouse (optional)`}>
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
              disabled={loading}
              aria-expanded={guide !== null}
              onClick={() => void toggleGuide()}
            >
              <BookOpenIcon />
              {guide === null ? gt`Show setup steps` : gt`Hide setup steps`}
            </Button>
            <Button size="sm" variant="outline" onClick={() => void start(SETUP_PROMPT)}>
              <MessageSquareIcon />
              <T>Ask mTalk</T>
            </Button>
          </div>
        }
      >
        {guide !== null ? (
          <p className="whitespace-pre-wrap pb-3 text-xs text-muted-foreground">{guide}</p>
        ) : null}
        {failed ? (
          <p className="pb-3 text-xs text-muted-foreground">
            <T>
              This machine's mTalk does not include the setup guide yet. Update mTalk to read it.
            </T>
          </p>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
