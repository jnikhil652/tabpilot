/** Compare `MAJOR.MINOR.PATCH` strings. Negative when `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function minorVersion(version: string): string {
  return version.split('.').slice(0, 2).join('.');
}

/**
 * What the user must do when the extension and the CLI/daemon differ. The store
 * updates the extension by itself, so either side can be the older one.
 */
export function versionMismatchHint(extVersion: string, cliVersion: string): string | undefined {
  const diff = compareVersions(extVersion, cliVersion);
  if (diff === 0) return undefined;
  // Patch releases work together, and the Web Store copy often arrives days later.
  if (minorVersion(extVersion) === minorVersion(cliVersion)) return undefined;
  return diff < 0
    ? `extension ${extVersion} is older than TabPilot ${cliVersion} — reload TabPilot at chrome://extensions in this browser profile`
    : `extension ${extVersion} is newer than TabPilot ${cliVersion} — update the tabpilot command, then run "tabpilot doctor --restart"`;
}
