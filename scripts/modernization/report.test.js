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

/* eslint-disable @backstage/no-undeclared-imports */

const {
  REPOSITORY_KIND,
  SCHEMA_VERSION,
  aggregateSignals,
  buildReport,
  collectUnknownVersions,
  countRoles,
  renderJson,
  renderMarkdown,
} = require('./report');

const emptyInfrastructure = () => ({
  dockerfiles: [],
  composeFiles: [],
  helmCharts: [],
  kubernetesManifests: [],
  terraform: [],
  pulumi: [],
  workflows: [],
});

const rootManifest = {
  packageManager: 'yarn@4.8.1',
  engines: { node: '22 || 24' },
  workspaces: ['plugins/*', 'packages/*'],
};

const samplePackages = [
  {
    path: 'packages/b/package.json',
    role: 'backend-plugin',
    isPrivate: false,
    signals: [
      {
        id: 'express',
        category: 'backend',
        detail: 'express (dependencies)',
        version: '^4.22.0',
        versionConfidence: 'declared',
      },
    ],
  },
  {
    path: 'packages/a/package.json',
    role: 'frontend-plugin',
    isPrivate: false,
    signals: [
      {
        id: 'express',
        category: 'backend',
        detail: 'express (dependencies)',
        version: '^4.21.0',
        versionConfidence: 'declared',
      },
      {
        id: 'backstage-ui',
        category: 'frontend',
        detail: '@backstage/ui (dependencies)',
        version: 'workspace:^',
        versionConfidence: 'unknown',
      },
    ],
  },
];

describe('countRoles', () => {
  it('counts packages per role, sorted by role name', () => {
    expect(countRoles(samplePackages)).toEqual([
      { role: 'backend-plugin', count: 1 },
      { role: 'frontend-plugin', count: 1 },
    ]);
  });

  it('groups repeated roles', () => {
    const repeated = [{ role: 'x' }, { role: 'x' }, { role: 'y' }].map(p => ({
      ...p,
      path: 'p',
      signals: [],
    }));
    expect(countRoles(repeated)).toEqual([
      { role: 'x', count: 2 },
      { role: 'y', count: 1 },
    ]);
  });
});

describe('aggregateSignals', () => {
  const aggregated = aggregateSignals(samplePackages);

  it('collapses one entry per signal id, backend category first', () => {
    expect(aggregated.map(signal => signal.id)).toEqual([
      'express',
      'backstage-ui',
    ]);
  });

  it('counts distinct packages and total occurrences', () => {
    const express = aggregated.find(signal => signal.id === 'express');
    expect(express.packageCount).toBe(2);
    expect(express.occurrenceCount).toBe(2);
  });

  it('collects declared ranges in sorted order', () => {
    const express = aggregated.find(signal => signal.id === 'express');
    expect(express.declaredVersions).toEqual(['^4.21.0', '^4.22.0']);
  });

  it('counts unresolved versions separately from declared ones', () => {
    const ui = aggregated.find(signal => signal.id === 'backstage-ui');
    expect(ui.declaredVersions).toEqual([]);
    expect(ui.unknownVersionCount).toBe(1);
  });

  it('sorts occurrences by path so output is stable', () => {
    const express = aggregated.find(signal => signal.id === 'express');
    expect(express.occurrences.map(o => o.path)).toEqual([
      'packages/a/package.json',
      'packages/b/package.json',
    ]);
  });
});

describe('collectUnknownVersions', () => {
  it('reports floating base images, unconstrained providers and unpinned actions', () => {
    const infrastructure = {
      ...emptyInfrastructure(),
      dockerfiles: [
        {
          path: 'a/Dockerfile',
          baseImages: [
            { image: 'redis', version: 'unknown', versionConfidence: 'unknown' },
            { image: 'node', version: '24', versionConfidence: 'declared' },
          ],
        },
      ],
      terraform: [
        {
          path: 'b/main.tf',
          requiredVersion: 'unknown',
          requiredVersionConfidence: 'unknown',
          providers: [
            { name: 'local', version: 'unknown', versionConfidence: 'unknown' },
          ],
        },
      ],
      workflows: [
        {
          path: 'c/ci.yml',
          actions: [
            { action: './local', version: 'unknown', versionConfidence: 'unknown' },
          ],
        },
      ],
    };
    const unknown = collectUnknownVersions(infrastructure);
    expect(unknown.map(entry => `${entry.source}:${entry.item}`)).toEqual([
      'dockerfile:redis',
      'github-workflow:./local',
      'terraform:local',
      'terraform:required_version',
    ]);
  });

  it('flags pre-release Kubernetes API versions as unverified', () => {
    const unknown = collectUnknownVersions({
      ...emptyInfrastructure(),
      kubernetesManifests: [
        {
          path: 'k/ingress.yaml',
          resources: [
            {
              apiVersion: 'networking.k8s.io/v1beta1',
              kind: 'Ingress',
              preRelease: true,
            },
            { apiVersion: 'apps/v1', kind: 'Deployment', preRelease: false },
          ],
        },
      ],
    });
    expect(unknown).toHaveLength(1);
    expect(unknown[0].item).toBe('Ingress (networking.k8s.io/v1beta1)');
  });

  it('returns nothing when every version is declared', () => {
    expect(collectUnknownVersions(emptyInfrastructure())).toEqual([]);
  });
});

describe('buildReport', () => {
  const report = buildReport({
    rootManifest,
    packages: samplePackages,
    infrastructure: emptyInfrastructure(),
    backstageEntityFiles: 306,
  });

  it('records the schema version and repository baseline', () => {
    expect(report.schemaVersion).toBe(SCHEMA_VERSION);
    expect(report.repository.kind).toBe(REPOSITORY_KIND);
    expect(report.repository.packageManager).toBe('yarn@4.8.1');
    expect(report.repository.nodeEngines).toBe('22 || 24');
  });

  it('sorts workspace patterns rather than trusting manifest order', () => {
    expect(report.repository.workspacePatterns).toEqual([
      'packages/*',
      'plugins/*',
    ]);
  });

  it('counts Backstage entity files outside the Kubernetes surface', () => {
    expect(report.totals.kubernetesManifests).toBe(0);
    expect(report.totals.backstageEntityFiles).toBe(306);
  });

  it('states the Backstage monorepo baseline in its notes', () => {
    expect(report.notes.join(' ')).toContain(
      'Backstage TypeScript/Yarn monorepo',
    );
    expect(report.notes.join(' ')).toContain('preserves the existing package roles');
  });

  it('falls back to unknown when the root manifest omits fields', () => {
    const bare = buildReport({
      rootManifest: {},
      packages: [],
      infrastructure: emptyInfrastructure(),
    });
    expect(bare.repository.packageManager).toBe('unknown');
    expect(bare.repository.nodeEngines).toBe('unknown');
    expect(bare.totals.backstageEntityFiles).toBe(0);
  });

  it('is deterministic regardless of input order', () => {
    const reversed = buildReport({
      rootManifest,
      packages: [...samplePackages].reverse(),
      infrastructure: emptyInfrastructure(),
      backstageEntityFiles: 306,
    });
    expect(renderJson(reversed)).toBe(renderJson(report));
  });
});

describe('renderMarkdown', () => {
  const report = buildReport({
    rootManifest,
    packages: samplePackages,
    infrastructure: emptyInfrastructure(),
    backstageEntityFiles: 306,
  });
  const markdown = renderMarkdown(report);

  it('contains no timestamp, so regeneration produces no diff', () => {
    expect(markdown).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(markdown.toLowerCase()).not.toContain('generated at');
  });

  it('renders the expected sections', () => {
    for (const heading of [
      '# Modernization baseline inventory',
      '## Repository baseline',
      '## Totals',
      '## Package roles',
      '## Modernization signals',
      '## Infrastructure surfaces',
      '## Unresolved versions',
    ]) {
      expect(markdown).toContain(heading);
    }
  });

  it('renders empty sections explicitly rather than omitting them', () => {
    expect(markdown).toContain('_None detected._');
  });

  it('ends with exactly one trailing newline', () => {
    expect(markdown.endsWith('\n')).toBe(true);
    expect(markdown.endsWith('\n\n')).toBe(false);
  });

  it('is byte-identical across repeated renders', () => {
    expect(renderMarkdown(report)).toBe(markdown);
  });
});

describe('renderJson', () => {
  it('pretty-prints with a trailing newline for a clean diff', () => {
    const json = renderJson(
      buildReport({
        rootManifest,
        packages: [],
        infrastructure: emptyInfrastructure(),
      }),
    );
    expect(json.endsWith('\n')).toBe(true);
    expect(json).toContain('\n  "schemaVersion": 1');
    expect(() => JSON.parse(json)).not.toThrow();
  });
});
