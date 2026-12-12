import { msg, useMessages } from "gt-react-native";
import { SettingsLegalDocumentRouteScreen } from "./components/SettingsLegalDocumentRouteScreen";
import { LEGAL_URL, USE_PROJECT_README } from "./lib/legal-document-url";

export const LEGAL_DOCUMENT_TITLE = USE_PROJECT_README
  ? "README"
  : msg({ context: "legal documents page title" })`Legal`;

export function SettingsLegalRouteScreen() {
  const m = useMessages();
  return (
    <SettingsLegalDocumentRouteScreen
      documentName={m(LEGAL_DOCUMENT_TITLE)}
      documentUrl={LEGAL_URL}
    />
  );
}
