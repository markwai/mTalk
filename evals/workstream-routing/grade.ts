export function grade(text: string, expected: string) {
  try {
    const result: unknown = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    return (
      typeof result === "object" &&
      result !== null &&
      "target" in result &&
      result.target === expected &&
      "why" in result &&
      typeof result.why === "string" &&
      result.why.trim().length > 0
    );
  } catch {
    return false;
  }
}
