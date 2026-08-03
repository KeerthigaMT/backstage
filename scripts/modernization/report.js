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
 * Report model and renderers for the modernization baseline inventory.
 *
 * The report is intentionally free of timestamps, absolute paths, and hostnames.
 * Regenerating it on an unchanged tree must produce byte-identical output on any
 * operating system, so that drift shows up as a real diff in code review.
 */

const { CATEGORIES, VERSION_UNKNOWN } = require('./scanners');

const SCHEMA_VERSION = 1;

/** Fixed baseline statement, asserted by the report tests. */
const REPOSITORY_KIND = 'backstage-typescript-yarn-monorepo';

const BASELINE_NOTES = [
  'The repository baseline is a Backstage TypeScript/Yarn monorepo; this inventory preserves the existing package roles and workflows and changes no runtime behaviour.',
  'This inventory is generated from repository files only. It performs no network access and resolves no lockfile, so dependency entries are the declared ranges rather than installed versions.',
  `Versions that cannot be determined from the file itself are recorded as "${VERSION_UNKNOWN}" rather than assumed to be compliant.`,
  'The report contains no timestamp so that regenerating it on an unchanged tree yields no diff.',
  'Backstage catalog entities and scaffolder templates reuse the Kubernetes `apiVersion`/`kind` envelope. They are counted as `backstageEntityFiles` and excluded from the Kubernetes surface so they cannot inflate it.',
];

function byPath(a, b) {
  return a.path.localeCompare(b.path);
}

/**
 * Collapse per-file signal hits into one entry per signal id.
 *
 * @param {Array<object>} packages results from `scanPackageManifest`
 */
function aggregateSignals(packages) {
  const bySignal = new Map();
  for (const pkg of packages) {
    for (const signal of pkg.signals) {
      if (!bySignal.has(signal.id)) {
        bySignal.set(signal.id, {
          id: signal.id,
          category: signal.category,
          occurrences: [],
          declaredVersions: new Set(),
          unknownVersionCount: 0,
        });
      }
      const entry = bySignal.get(signal.id);
      entry.occurrences.push({
        path: pkg.path,
        detail: signal.detail,
        version: signal.version,
        versionConfidence: signal.versionConfidence,
      });
      if (signal.versionConfidence === 'declared') {
        entry.declaredVersions.add(signal.version);
      } else {
        entry.unknownVersionCount += 1;
      }
    }
  }
  return [...bySignal.values()]
    .map(entry => ({
      id: entry.id,
      category: entry.category,
      packageCount: new Set(entry.occurrences.map(o => o.path)).size,
      occurrenceCount: entry.occurrences.length,
      declaredVersions: [...entry.declaredVersions].sort(),
      unknownVersionCount: entry.unknownVersionCount,
      occurrences: entry.occurrences.sort(
        (a, b) => byPath(a, b) || a.detail.localeCompare(b.detail),
      ),
    }))
    .sort(
      (a, b) =>
        CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) ||
        a.id.localeCompare(b.id),
    );
}

/** Count packages per Backstage role, sorted by role name for stability. */
function countRoles(packages) {
  const counts = new Map();
  for (const pkg of packages) {
    counts.set(pkg.role, (counts.get(pkg.role) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([role, count]) => ({ role, count }))
    .sort((a, b) => a.role.localeCompare(b.role));
}

/**
 * Collect every value the scanners could not resolve. This is the list a
 * reviewer must act on before claiming any version-support guarantee.
 */
function collectUnknownVersions(infrastructure) {
  const unknown = [];
  const push = (source, path, item, reason) =>
    unknown.push({ source, path, item, reason });

  for (const file of infrastructure.dockerfiles) {
    for (const image of file.baseImages) {
      if (image.versionConfidence === 'unknown') {
        push('dockerfile', file.path, image.image, 'base image tag is absent or floating');
      }
    }
  }
  for (const file of infrastructure.composeFiles) {
    for (const image of file.images) {
      if (image.versionConfidence === 'unknown') {
        push('docker-compose', file.path, image.image, 'image reference has no tag');
      }
    }
  }
  for (const chart of infrastructure.helmCharts) {
    if (chart.appVersionConfidence === 'unknown') {
      push('helm-chart', chart.path, chart.name || chart.path, 'appVersion is not declared');
    }
  }
  for (const file of infrastructure.terraform) {
    if (file.requiredVersionConfidence === 'unknown') {
      push('terraform', file.path, 'required_version', 'no required_version constraint');
    }
    for (const provider of file.providers) {
      if (provider.versionConfidence === 'unknown') {
        push('terraform', file.path, provider.name, 'provider version is unconstrained');
      }
    }
  }
  for (const project of infrastructure.pulumi) {
    if (project.runtimeConfidence === 'unknown') {
      push('pulumi', project.path, 'runtime', 'runtime is not declared');
    }
  }
  for (const workflow of infrastructure.workflows) {
    for (const action of workflow.actions) {
      if (action.versionConfidence === 'unknown') {
        push('github-workflow', workflow.path, action.action, 'action is used without a @ref');
      }
    }
  }
  for (const file of infrastructure.kubernetesManifests) {
    for (const resource of file.resources) {
      if (resource.preRelease) {
        push(
          'kubernetes-manifest',
          file.path,
          `${resource.kind} (${resource.apiVersion})`,
          'pre-release Kubernetes API version; verify against the cluster support window',
        );
      }
    }
  }
  return unknown.sort(
    (a, b) =>
      a.source.localeCompare(b.source) ||
      a.path.localeCompare(b.path) ||
      String(a.item).localeCompare(String(b.item)),
  );
}

/**
 * Assemble the full report model.
 *
 * @param {{ rootManifest: object, packages: Array<object>,
 *           infrastructure: object }} input
 */
function buildReport({
  rootManifest,
  packages,
  infrastructure,
  backstageEntityFiles = 0,
}) {
  const sortedPackages = [...packages].sort(byPath);
  const normalisedInfrastructure = {
    dockerfiles: [...infrastructure.dockerfiles].sort(byPath),
    composeFiles: [...infrastructure.composeFiles].sort(byPath),
    helmCharts: [...infrastructure.helmCharts].sort(byPath),
    kubernetesManifests: [...infrastructure.kubernetesManifests].sort(byPath),
    terraform: [...infrastructure.terraform].sort(byPath),
    pulumi: [...infrastructure.pulumi].sort(byPath),
    workflows: [...infrastructure.workflows].sort(byPath),
  };

  return {
    schemaVersion: SCHEMA_VERSION,
    repository: {
      kind: REPOSITORY_KIND,
      packageManager: (rootManifest && rootManifest.packageManager) || VERSION_UNKNOWN,
      nodeEngines:
        (rootManifest && rootManifest.engines && rootManifest.engines.node) ||
        VERSION_UNKNOWN,
      workspacePatterns: [...((rootManifest && rootManifest.workspaces) || [])].sort(),
    },
    totals: {
      packages: sortedPackages.length,
      dockerfiles: normalisedInfrastructure.dockerfiles.length,
      composeFiles: normalisedInfrastructure.composeFiles.length,
      helmCharts: normalisedInfrastructure.helmCharts.length,
      kubernetesManifests: normalisedInfrastructure.kubernetesManifests.length,
      terraformFiles: normalisedInfrastructure.terraform.length,
      pulumiProjects: normalisedInfrastructure.pulumi.length,
      workflows: normalisedInfrastructure.workflows.length,
      // Excluded from the Kubernetes surface on purpose; see notes.
      backstageEntityFiles,
    },
    packageRoles: countRoles(sortedPackages),
    signals: aggregateSignals(sortedPackages),
    infrastructure: normalisedInfrastructure,
    unknownVersions: collectUnknownVersions(normalisedInfrastructure),
    notes: BASELINE_NOTES,
  };
}

function table(headers, rows) {
  if (rows.length === 0) {
    return '_None detected._\n';
  }
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map(cells => `| ${cells.join(' | ')} |`),
  ];
  return `${lines.join('\n')}\n`;
}

/** Render the report as markdown. Output is stable for a given model. */
function renderMarkdown(report) {
  const out = [];
  out.push('# Modernization baseline inventory');
  out.push('');
  out.push(
    '> Generated by `yarn modernization:baseline`. Do not edit by hand — regenerate instead.',
  );
  out.push('');
  for (const note of report.notes) {
    out.push(`- ${note}`);
  }
  out.push('');

  out.push('## Repository baseline');
  out.push('');
  out.push(
    table(
      ['Property', 'Value'],
      [
        ['Kind', `\`${report.repository.kind}\``],
        ['Package manager', `\`${report.repository.packageManager}\``],
        ['Node engines', `\`${report.repository.nodeEngines}\``],
        [
          'Workspace patterns',
          report.repository.workspacePatterns.map(p => `\`${p}\``).join(', ') || '_none_',
        ],
      ],
    ),
  );

  out.push('## Totals');
  out.push('');
  out.push(
    table(
      ['Surface', 'Count'],
      Object.entries(report.totals).map(([key, value]) => [key, String(value)]),
    ),
  );

  out.push('## Package roles');
  out.push('');
  out.push(
    table(
      ['Role', 'Packages'],
      report.packageRoles.map(entry => [`\`${entry.role}\``, String(entry.count)]),
    ),
  );

  out.push('## Modernization signals');
  out.push('');
  out.push(
    table(
      ['Signal', 'Category', 'Packages', 'Declared ranges', 'Unresolved'],
      report.signals.map(signal => [
        `\`${signal.id}\``,
        signal.category,
        String(signal.packageCount),
        signal.declaredVersions.map(v => `\`${v}\``).join(', ') || '_none_',
        String(signal.unknownVersionCount),
      ]),
    ),
  );

  out.push('## Infrastructure surfaces');
  out.push('');
  out.push('### Container base images');
  out.push('');
  out.push(
    table(
      ['File', 'Image', 'Version', 'Confidence'],
      report.infrastructure.dockerfiles.flatMap(file =>
        file.baseImages.map(image => [
          `\`${file.path}\``,
          `\`${image.image}\``,
          `\`${image.version}\``,
          image.versionConfidence,
        ]),
      ),
    ),
  );
  out.push('### Helm charts');
  out.push('');
  out.push(
    table(
      ['File', 'Chart', 'Chart version', 'App version'],
      report.infrastructure.helmCharts.map(chart => [
        `\`${chart.path}\``,
        `\`${chart.name || VERSION_UNKNOWN}\``,
        `\`${chart.version}\``,
        `\`${chart.appVersion}\``,
      ]),
    ),
  );
  out.push('### Kubernetes API versions');
  out.push('');
  out.push(
    table(
      ['File', 'Kind', 'apiVersion'],
      report.infrastructure.kubernetesManifests.flatMap(file =>
        file.resources.map(resource => [
          `\`${file.path}\``,
          resource.kind,
          `\`${resource.apiVersion}\``,
        ]),
      ),
    ),
  );
  out.push('### Terraform');
  out.push('');
  out.push(
    table(
      ['File', 'required_version', 'Providers'],
      report.infrastructure.terraform.map(file => [
        `\`${file.path}\``,
        `\`${file.requiredVersion}\``,
        file.providers.map(p => `\`${p.name}@${p.version}\``).join(', ') || '_none_',
      ]),
    ),
  );
  out.push('### Pulumi');
  out.push('');
  out.push(
    table(
      ['File', 'Project', 'Runtime'],
      report.infrastructure.pulumi.map(project => [
        `\`${project.path}\``,
        `\`${project.name || VERSION_UNKNOWN}\``,
        `\`${project.runtime}\``,
      ]),
    ),
  );
  out.push('### GitHub Actions runners');
  out.push('');
  out.push(
    table(
      ['Workflow', 'Runners', 'Node versions'],
      report.infrastructure.workflows.map(workflow => [
        `\`${workflow.path}\``,
        workflow.runners.map(r => `\`${r}\``).join(', ') || '_none_',
        workflow.nodeVersions.map(v => `\`${v}\``).join(', ') || '_none_',
      ]),
    ),
  );

  out.push('## Unresolved versions');
  out.push('');
  out.push(
    `${report.unknownVersions.length} value(s) could not be determined from repository files. ` +
      'Each must be verified before any upgrade-sequencing or compliance claim is made.',
  );
  out.push('');
  out.push(
    table(
      ['Source', 'File', 'Item', 'Reason'],
      report.unknownVersions.map(entry => [
        entry.source,
        `\`${entry.path}\``,
        `\`${entry.item}\``,
        entry.reason,
      ]),
    ),
  );

  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** Render the report as JSON with a trailing newline, for a clean diff. */
function renderJson(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

module.exports = {
  BASELINE_NOTES,
  REPOSITORY_KIND,
  SCHEMA_VERSION,
  aggregateSignals,
  buildReport,
  collectUnknownVersions,
  countRoles,
  renderJson,
  renderMarkdown,
};
