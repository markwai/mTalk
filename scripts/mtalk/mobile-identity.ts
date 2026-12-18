/**
 * The one place the mobile app's name, URL scheme and bundle id are spelled. `apps/mobile/app.config.ts`
 * builds from it, and every script that builds, installs, opens or deep-links the app reads it, so an
 * upstream merge cannot leave tooling pointed at upstream's app.
 */
function identity(
  appName: string,
  scheme: string,
  bundleId: string,
  legacySchemes: ReadonlyArray<string> = [],
) {
  return {
    appName,
    /** The scheme the app builds its own links with. */
    scheme,
    /** Every scheme the OS hands to the app, current one first. */
    schemes: [scheme, ...legacySchemes],
    bundleId,
    // Expo names the Xcode workspace, scheme and .app after the app name with punctuation removed.
    xcodeName: appName.replace(/[^A-Za-z0-9]/g, ""),
  };
}

export const MOBILE_IDENTITY = {
  development: identity("Velo Dev", "velo-dev", "com.markwai.velo.dev"),
  preview: identity("Velo Preview", "velo-preview", "com.markwai.velo.preview"),
  // Pairing codes and links handed out before the rename use the former scheme, so the store build
  // keeps answering it. It is a new app to iOS and Android: the bundle id changed with the name.
  production: identity("Velo", "velo", "com.markwai.velo", ["mtalk"]),
};

export const DEV_CLIENT = MOBILE_IDENTITY.development;
