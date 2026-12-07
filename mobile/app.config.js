/**
 * The phone app's version follows the VOOL release it ships with (cut list 114).
 *
 * app.json carried Expo's defaults, 1.0.0 and versionCode 1, on every signed APK, so Android and the
 * person saw the same version for every release, and an update could never be told from the copy already
 * installed. The release's own version comes from the repository's pyproject.toml, the one number the
 * release steps change; versionCode (and the iOS build number) is major*10000 + minor*100 + patch, so
 * 0.8.1 is 801 and every later release counts higher. A version that cannot be read stops the build
 * instead of quietly shipping 1.0.0 again.
 */
import fs from "node:fs";
import path from "node:path";

export function voolVersion(projectRoot) {
  const pyproject = fs.readFileSync(path.join(projectRoot, "..", "pyproject.toml"), "utf8");
  const project = pyproject.split(/^\[/m).find(section => section.startsWith("project]"));
  const match = project && /^version\s*=\s*"(\d{1,3})\.(\d{1,2})\.(\d{1,2})"\s*$/m.exec(project);
  if (!match) throw new Error("VOOL's version could not be read from pyproject.toml [project] version");
  const [major, minor, patch] = match.slice(1).map(Number);
  return {name: `${major}.${minor}.${patch}`, code: major * 10000 + minor * 100 + patch};
}

export default ({config, projectRoot}) => {
  const version = voolVersion(projectRoot || process.cwd());
  return {
    ...config,
    version: version.name,
    android: {...config.android, versionCode: version.code},
    ios: {...config.ios, buildNumber: String(version.code)},
  };
};
