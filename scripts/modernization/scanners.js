/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Pure scanners for the modernization baseline inventory.
 *
 * Every function here takes already-read file content and returns findings. No
 * filesystem, network, or environment access, so each one is directly testable
 * against the fixtures in `__fixtures__`.
 *
 * These are deliberately conservative line scanners rather than full YAML/HCL
 * parsers: the inventory exists to record what the repository actually declares,
 * and a value we cannot read confidently is reported as `unknown` instead of
 * being guessed. See `VERSION_UNKNOWN`.
 */

/** Marker for a version we could not determine from the file itself. */
const VERSION_UNKNOWN = 'unknown';

/** Signal categories, ordered for stable report rendering. */
const CATEGORIES = ['backend', 'frontend', 'container', 'orchestration', 'iac', 'ci'];

/**
 * Dependency-name based signals. `match` is tested against the exact dependency
 * name unless it is a RegExp, which allows scope-wide matches such as MUI v4.
 */
const DEPENDENCY_SIGNALS = [
  { id: 'express', category: 'backend', match: 'express' },
  {
    id: 'express-promise-router',
    category: 'backend',
    match: 'express-promise-router',
  },
  { id: 'react', category: 'frontend', match: 'react' },
  { id: 'react-dom', category: 'frontend', match: 'react-dom' },
  {
    // The v4 line lives under @material-ui/*; v5 renamed the scope to @mui/*,
    // so the old scope is itself the version signal.
    id: 'material-ui-v4',
    category: 'frontend',
    match: /^@material-ui\//,
  },
  { id: 'backstage-ui', category: 'frontend', match: '@backstage/ui' },
  { id: 'nextjs', category: 'frontend', match: 'next' },
];

const MANIFEST_DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

/** Strip comments and trailing whitespace from a line-oriented config file. */
function meaningfulLines(content) {
  return String(content)
    .split(/\r?\n/)
    .map(line => line.replace(/\s+$/, ''))
    .filter(line => line.trim() !== '' && !line.trim().startsWith('#'));
}

/**
 * Read a top-level `key: value` pair from a YAML-ish document. Only unindented
 * keys are considered, so nested keys of the same name cannot shadow the result.
 */
function topLevelScalar(content, key) {
  for (const line of meaningfulLines(content)) {
    const match = line.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (match && match[1] === key) {
      const value = match[2].trim().replace(/^["']|["']$/g, '');
      return value === '' ? undefined : value;
    }
  }
  return undefined;
}

/** Collect every `key:` value at any indentation, in document order. */
function collectScalars(content, key) {
  const values = [];
  const pattern = new RegExp(`(?:^|\\s)${key}:\\s*(.+)$`);
  for (const line of meaningfulLines(content)) {
    const match = line.match(pattern);
    if (match) {
      const value = match[1].trim().replace(/^["']|["']$/g, '');
      if (value !== '' && !value.startsWith('|') && !value.startsWith('>')) {
        values.push(value);
      }
    }
  }
  return values;
}

function dependencySignalFor(name) {
  return DEPENDENCY_SIGNALS.find(signal =>
    signal.match instanceof RegExp
      ? signal.match.test(name)
      : signal.match === name,
  );
}

/**
 * A semver range only tells us what is permitted, not what resolves. We report
 * the declared range verbatim and mark anything unpinnable as unknown.
 */
function describeRange(range) {
  if (typeof range !== 'string' || range.trim() === '') {
    return { version: VERSION_UNKNOWN, versionConfidence: 'unknown' };
  }
  const trimmed = range.trim();
  if (trimmed === '*' || trimmed === 'latest' || trimmed.startsWith('workspace:')) {
    return { version: trimmed, versionConfidence: 'unknown' };
  }
  return { version: trimmed, versionConfidence: 'declared' };
}

/**
 * Scan one package.json.
 *
 * @param {{ path: string, manifest: object }} input
 * @returns {{ path: string, name: string|undefined, role: string,
 *            isPrivate: boolean, signals: Array<object> }}
 */
function scanPackageManifest({ path, manifest }) {
  const signals = [];
  for (const field of MANIFEST_DEPENDENCY_FIELDS) {
    const deps = manifest && manifest[field];
    if (!deps || typeof deps !== 'object') {
      continue;
    }
    for (const name of Object.keys(deps).sort()) {
      const signal = dependencySignalFor(name);
      if (!signal) {
        continue;
      }
      signals.push({
        id: signal.id,
        category: signal.category,
        detail: `${name} (${field})`,
        ...describeRange(deps[name]),
      });
    }
  }
  return {
    path,
    name: manifest && manifest.name,
    // Backstage records the package's purpose under `backstage.role`; packages
    // predating that convention are grouped as unknown rather than dropped.
    role: (manifest && manifest.backstage && manifest.backstage.role) || VERSION_UNKNOWN,
    isPrivate: Boolean(manifest && manifest.private),
    signals: sortSignals(signals),
  };
}

/**
 * Scan a Dockerfile for base images. An image with no tag or a floating
 * `:latest` tag is reported as unknown, since neither pins a version.
 */
function scanDockerfile({ path, content }) {
  const baseImages = [];
  for (const line of meaningfulLines(content)) {
    const match = line.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/i);
    if (!match) {
      continue;
    }
    const reference = match[1];
    if (reference.includes('@')) {
      const [image, digest] = reference.split('@');
      baseImages.push({
        image,
        version: digest,
        versionConfidence: 'declared',
        pinnedByDigest: true,
      });
      continue;
    }
    // Only split on the final colon so registry ports survive intact.
    const separator = reference.lastIndexOf(':');
    const hasTag = separator > reference.lastIndexOf('/');
    const image = hasTag ? reference.slice(0, separator) : reference;
    const tag = hasTag ? reference.slice(separator + 1) : undefined;
    const floating = !tag || tag === 'latest';
    baseImages.push({
      image,
      version: floating ? VERSION_UNKNOWN : tag,
      versionConfidence: floating ? 'unknown' : 'declared',
      pinnedByDigest: false,
    });
  }
  return { path, kind: 'dockerfile', baseImages };
}

/** Scan a docker-compose file for the images it references. */
function scanComposeFile({ path, content }) {
  const images = collectScalars(content, 'image').map(reference => {
    const separator = reference.lastIndexOf(':');
    const hasTag = separator > reference.lastIndexOf('/');
    return {
      image: hasTag ? reference.slice(0, separator) : reference,
      version: hasTag ? reference.slice(separator + 1) : VERSION_UNKNOWN,
      versionConfidence: hasTag ? 'declared' : 'unknown',
    };
  });
  return { path, kind: 'docker-compose', images };
}

/** Scan a Helm Chart.yaml for chart and app versions. */
function scanHelmChart({ path, content }) {
  const version = topLevelScalar(content, 'version');
  const appVersion = topLevelScalar(content, 'appVersion');
  return {
    path,
    kind: 'helm-chart',
    name: topLevelScalar(content, 'name'),
    chartApiVersion: topLevelScalar(content, 'apiVersion') || VERSION_UNKNOWN,
    version: version || VERSION_UNKNOWN,
    versionConfidence: version ? 'declared' : 'unknown',
    appVersion: appVersion || VERSION_UNKNOWN,
    appVersionConfidence: appVersion ? 'declared' : 'unknown',
  };
}

/**
 * API groups that use the Kubernetes `apiVersion`/`kind` envelope but are not
 * Kubernetes resources. Backstage catalog entities and scaffolder templates both
 * do this, and they vastly outnumber real manifests in this repository.
 */
const NON_KUBERNETES_API_GROUPS = [/(^|\.)backstage\.io$/];

/**
 * Decide whether an `apiVersion` denotes a real Kubernetes resource.
 * Core resources are bare (`v1`); everything else is `group/version`.
 */
function isKubernetesApiVersion(apiVersion) {
  if (typeof apiVersion !== 'string' || apiVersion === '') {
    return false;
  }
  if (!apiVersion.includes('/')) {
    return /^v\d+(?:(?:alpha|beta)\d+)?$/.test(apiVersion);
  }
  const [group] = apiVersion.split('/');
  return !NON_KUBERNETES_API_GROUPS.some(pattern => pattern.test(group));
}

/** A pre-release API version is not a stable compatibility guarantee. */
function isPreReleaseApiVersion(apiVersion) {
  const version = String(apiVersion).includes('/')
    ? String(apiVersion).split('/')[1]
    : String(apiVersion);
  return /(?:alpha|beta)\d*$/.test(version);
}

/**
 * Scan a manifest carrying the `apiVersion`/`kind` envelope. Multi-document
 * files are split on `---` so each document contributes its own pair.
 *
 * Real Kubernetes resources and Backstage entities are reported separately so
 * that catalog files cannot inflate the Kubernetes surface area.
 */
function scanKubernetesManifest({ path, content }) {
  const resources = [];
  const backstageEntities = [];
  for (const doc of String(content).split(/^---\s*$/m)) {
    const apiVersion = topLevelScalar(doc, 'apiVersion');
    const kind = topLevelScalar(doc, 'kind');
    if (!apiVersion || !kind) {
      continue;
    }
    if (isKubernetesApiVersion(apiVersion)) {
      resources.push({
        apiVersion,
        kind,
        preRelease: isPreReleaseApiVersion(apiVersion),
      });
    } else {
      backstageEntities.push({ apiVersion, kind });
    }
  }
  return {
    path,
    kind: 'kubernetes-manifest',
    resources,
    backstageEntities,
  };
}

/** Scan a Terraform file for its required version and provider constraints. */
function scanTerraform({ path, content }) {
  const text = String(content);
  const requiredVersion = text.match(/required_version\s*=\s*"([^"]+)"/);
  const providers = [];
  const providerBlock = text.match(/required_providers\s*{([\s\S]*?)}\s*}/);
  if (providerBlock) {
    const entry = /([A-Za-z0-9_-]+)\s*=\s*{[^}]*?version\s*=\s*"([^"]+)"/g;
    let found;
    while ((found = entry.exec(providerBlock[1])) !== null) {
      providers.push({
        name: found[1],
        version: found[2],
        versionConfidence: 'declared',
      });
    }
  }
  for (const name of text.match(/^\s*provider\s+"([^"]+)"/gm) || []) {
    const bare = name.match(/"([^"]+)"/)[1];
    if (!providers.some(p => p.name === bare)) {
      providers.push({
        name: bare,
        version: VERSION_UNKNOWN,
        versionConfidence: 'unknown',
      });
    }
  }
  return {
    path,
    kind: 'terraform',
    requiredVersion: requiredVersion ? requiredVersion[1] : VERSION_UNKNOWN,
    requiredVersionConfidence: requiredVersion ? 'declared' : 'unknown',
    providers: providers.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** Scan a Pulumi project file for its runtime. */
function scanPulumiProject({ path, content }) {
  const runtime = topLevelScalar(content, 'runtime');
  return {
    path,
    kind: 'pulumi-project',
    name: topLevelScalar(content, 'name'),
    runtime: runtime || VERSION_UNKNOWN,
    runtimeConfidence: runtime ? 'declared' : 'unknown',
  };
}

/**
 * Scan a GitHub Actions workflow for the actions it uses and the runners it
 * targets. An action referenced without `@ref` is reported as unknown.
 */
function scanWorkflow({ path, content }) {
  const actions = [];
  for (const reference of collectScalars(content, 'uses')) {
    const at = reference.lastIndexOf('@');
    if (at === -1) {
      actions.push({
        action: reference,
        version: VERSION_UNKNOWN,
        versionConfidence: 'unknown',
      });
    } else {
      actions.push({
        action: reference.slice(0, at),
        version: reference.slice(at + 1),
        versionConfidence: 'declared',
      });
    }
  }
  const runners = [...new Set(collectScalars(content, 'runs-on'))].sort();
  const nodeVersions = [
    ...new Set(collectScalars(content, 'node-version')),
  ].sort();
  return {
    path,
    kind: 'github-workflow',
    name: topLevelScalar(content, 'name'),
    actions: actions.sort(
      (a, b) => a.action.localeCompare(b.action) || a.version.localeCompare(b.version),
    ),
    runners,
    nodeVersions,
  };
}

/** Stable ordering for signals: category, then id, then detail. */
function sortSignals(signals) {
  return [...signals].sort(
    (a, b) =>
      CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) ||
      a.id.localeCompare(b.id) ||
      String(a.detail).localeCompare(String(b.detail)),
  );
}

module.exports = {
  CATEGORIES,
  DEPENDENCY_SIGNALS,
  VERSION_UNKNOWN,
  collectScalars,
  dependencySignalFor,
  describeRange,
  isKubernetesApiVersion,
  isPreReleaseApiVersion,
  scanComposeFile,
  scanDockerfile,
  scanHelmChart,
  scanKubernetesManifest,
  scanPackageManifest,
  scanPulumiProject,
  scanTerraform,
  scanWorkflow,
  sortSignals,
  topLevelScalar,
};
