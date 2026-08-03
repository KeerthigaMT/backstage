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

const fs = require('node:fs');
const { join } = require('node:path');

const {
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
} = require('./scanners');

const FIXTURES = join(__dirname, '__fixtures__');
const readFixture = name => fs.readFileSync(join(FIXTURES, name), 'utf8');

describe('topLevelScalar', () => {
  it('reads an unindented key and ignores nested keys of the same name', () => {
    const content = ['name: outer', 'spec:', '  name: inner'].join('\n');
    expect(topLevelScalar(content, 'name')).toBe('outer');
  });

  it('returns undefined for a missing or valueless key', () => {
    expect(topLevelScalar('kind: Component', 'name')).toBeUndefined();
    expect(topLevelScalar('name:', 'name')).toBeUndefined();
  });
});

describe('scanPackageManifest', () => {
  const result = scanPackageManifest({
    path: 'scripts/modernization/__fixtures__/sample-package.json',
    manifest: JSON.parse(readFixture('sample-package.json')),
  });
  const idsFor = id => result.signals.filter(signal => signal.id === id);

  it('reads the Backstage role and privacy flag', () => {
    expect(result.role).toBe('frontend-plugin');
    expect(result.isPrivate).toBe(true);
    expect(result.name).toBe('@internal/fixture-plugin');
  });

  it('detects every dependency signal the inventory reports on', () => {
    const ids = [...new Set(result.signals.map(signal => signal.id))].sort();
    expect(ids).toEqual([
      'backstage-ui',
      'express',
      'express-promise-router',
      'material-ui-v4',
      'nextjs',
      'react',
      'react-dom',
    ]);
  });

  it('ignores dependencies that are not modernization signals', () => {
    const details = result.signals.map(signal => signal.detail).join(' ');
    expect(details).not.toContain('unrelated-library');
    expect(details).not.toContain('some-dev-tool');
  });

  it('matches the whole @material-ui scope, not just core', () => {
    expect(idsFor('material-ui-v4').map(s => s.detail).sort()).toEqual([
      '@material-ui/core (dependencies)',
      '@material-ui/icons (dependencies)',
    ]);
  });

  it('records the declared range verbatim rather than resolving it', () => {
    expect(idsFor('express')[0]).toMatchObject({
      version: '^4.22.0',
      versionConfidence: 'declared',
    });
  });

  it('treats a workspace protocol range as unknown', () => {
    expect(idsFor('backstage-ui')[0]).toMatchObject({
      version: 'workspace:^',
      versionConfidence: 'unknown',
    });
  });

  it('reports the same dependency once per manifest field', () => {
    expect(idsFor('react').map(signal => signal.detail)).toEqual([
      'react (dependencies)',
      'react (devDependencies)',
      'react (peerDependencies)',
    ]);
  });

  it('does not treat react-dom as a react match', () => {
    expect(idsFor('react').every(s => s.detail.startsWith('react ('))).toBe(true);
    expect(idsFor('react-dom')).toHaveLength(1);
  });

  it('marks a wildcard range as unknown', () => {
    const wildcard = scanPackageManifest({
      path: 'p/package.json',
      manifest: { dependencies: { express: '*' } },
    });
    expect(wildcard.signals[0].versionConfidence).toBe('unknown');
  });

  it('falls back to an unknown role when backstage.role is absent', () => {
    const bare = scanPackageManifest({ path: 'p/package.json', manifest: {} });
    expect(bare.role).toBe('unknown');
    expect(bare.signals).toEqual([]);
  });
});

describe('scanDockerfile', () => {
  const result = scanDockerfile({
    path: 'f/Dockerfile',
    content: readFixture('sample-Dockerfile'),
  });

  it('reads a pinned tag', () => {
    expect(result.baseImages[0]).toMatchObject({
      image: 'node',
      version: '24-trixie-slim',
      versionConfidence: 'declared',
      pinnedByDigest: false,
    });
  });

  it('reports an untagged image as unknown instead of assuming latest', () => {
    expect(result.baseImages[1]).toMatchObject({
      image: 'cgr.dev/chainguard/wolfi-base',
      version: 'unknown',
      versionConfidence: 'unknown',
    });
  });

  it('recognises a digest pin and keeps the registry port intact', () => {
    expect(result.baseImages[2]).toMatchObject({
      image: 'registry.example.com:5000/backstage/backend',
      versionConfidence: 'declared',
      pinnedByDigest: true,
    });
  });

  it('treats an explicit latest tag as unknown', () => {
    const latest = scanDockerfile({
      path: 'f/Dockerfile',
      content: 'FROM node:latest',
    });
    expect(latest.baseImages[0].versionConfidence).toBe('unknown');
  });

  it('honours a --platform flag before the image reference', () => {
    const platform = scanDockerfile({
      path: 'f/Dockerfile',
      content: 'FROM --platform=linux/amd64 node:24',
    });
    expect(platform.baseImages[0]).toMatchObject({ image: 'node', version: '24' });
  });
});

describe('scanComposeFile', () => {
  it('splits image references and flags untagged ones', () => {
    const result = scanComposeFile({
      path: 'f/docker-compose.yml',
      content: readFixture('sample-docker-compose.yml'),
    });
    expect(result.images).toEqual([
      { image: 'postgres', version: '16-alpine', versionConfidence: 'declared' },
      { image: 'redis', version: 'unknown', versionConfidence: 'unknown' },
    ]);
  });
});

describe('scanHelmChart', () => {
  it('reads chart and app versions', () => {
    expect(
      scanHelmChart({ path: 'f/Chart.yaml', content: readFixture('sample-Chart.yaml') }),
    ).toMatchObject({
      name: 'backstage-fixture',
      chartApiVersion: 'v2',
      version: '1.4.2',
      versionConfidence: 'declared',
      appVersion: '1.28.0',
      appVersionConfidence: 'declared',
    });
  });

  it('reports a missing appVersion as unknown', () => {
    expect(
      scanHelmChart({
        path: 'f/Chart.yaml',
        content: readFixture('sample-Chart-no-appversion.yaml'),
      }),
    ).toMatchObject({ appVersion: 'unknown', appVersionConfidence: 'unknown' });
  });
});

describe('kubernetes api version classification', () => {
  it.each([
    ['v1', true],
    ['apps/v1', true],
    ['networking.k8s.io/v1beta1', true],
    ['backstage.io/v1alpha1', false],
    ['scaffolder.backstage.io/v1beta3', false],
    ['', false],
  ])('classifies %s as kubernetes=%s', (apiVersion, expected) => {
    expect(isKubernetesApiVersion(apiVersion)).toBe(expected);
  });

  it.each([
    ['apps/v1', false],
    ['networking.k8s.io/v1beta1', true],
    ['extensions/v1beta1', true],
    ['v1alpha1', true],
  ])('detects pre-release status of %s as %s', (apiVersion, expected) => {
    expect(isPreReleaseApiVersion(apiVersion)).toBe(expected);
  });
});

describe('scanKubernetesManifest', () => {
  const result = scanKubernetesManifest({
    path: 'f/manifest.yaml',
    content: readFixture('sample-k8s.yaml'),
  });

  it('collects only real Kubernetes resources', () => {
    expect(result.resources).toEqual([
      { apiVersion: 'apps/v1', kind: 'Deployment', preRelease: false },
      {
        apiVersion: 'networking.k8s.io/v1beta1',
        kind: 'Ingress',
        preRelease: true,
      },
    ]);
  });

  it('separates Backstage entities so they cannot inflate the surface', () => {
    expect(result.backstageEntities).toEqual([
      { apiVersion: 'backstage.io/v1alpha1', kind: 'Component' },
      { apiVersion: 'scaffolder.backstage.io/v1beta3', kind: 'Template' },
    ]);
  });
});

describe('scanTerraform', () => {
  const result = scanTerraform({
    path: 'f/main.tf',
    content: readFixture('sample.tf'),
  });

  it('reads the required_version constraint', () => {
    expect(result.requiredVersion).toBe('>= 1.9.0');
    expect(result.requiredVersionConfidence).toBe('declared');
  });

  it('reads constrained providers and flags unconstrained ones', () => {
    expect(result.providers).toEqual([
      { name: 'aws', version: '~> 5.60', versionConfidence: 'declared' },
      { name: 'local', version: 'unknown', versionConfidence: 'unknown' },
      { name: 'random', version: '3.6.2', versionConfidence: 'declared' },
    ]);
  });

  it('reports a missing required_version as unknown', () => {
    const bare = scanTerraform({ path: 'f/main.tf', content: 'resource "x" "y" {}' });
    expect(bare.requiredVersion).toBe('unknown');
    expect(bare.requiredVersionConfidence).toBe('unknown');
  });
});

describe('scanPulumiProject', () => {
  it('reads the declared runtime', () => {
    expect(
      scanPulumiProject({
        path: 'f/Pulumi.yaml',
        content: readFixture('sample-Pulumi.yaml'),
      }),
    ).toMatchObject({
      name: 'backstage-fixture-infra',
      runtime: 'nodejs',
      runtimeConfidence: 'declared',
    });
  });

  it('reports a missing runtime as unknown', () => {
    expect(
      scanPulumiProject({ path: 'f/Pulumi.yaml', content: 'name: no-runtime' }),
    ).toMatchObject({ runtime: 'unknown', runtimeConfidence: 'unknown' });
  });
});

describe('scanWorkflow', () => {
  const result = scanWorkflow({
    path: '.github/workflows/fixture.yml',
    content: readFixture('sample-workflow.yml'),
  });

  it('reads the workflow name', () => {
    expect(result.name).toBe('Fixture CI');
  });

  it('splits action references at the final @', () => {
    expect(result.actions).toContainEqual({
      action: 'actions/checkout',
      version: 'v4',
      versionConfidence: 'declared',
    });
  });

  it('reports an unversioned action as unknown', () => {
    expect(result.actions).toContainEqual({
      action: './.github/actions/local-composite',
      version: 'unknown',
      versionConfidence: 'unknown',
    });
  });

  it('collects a sorted, de-duplicated set of runners and node versions', () => {
    expect(result.runners).toEqual(['ubuntu-24.04', 'ubuntu-latest']);
    expect(result.nodeVersions).toEqual(['22', '24']);
  });
});

describe('sortSignals', () => {
  it('orders by category, then id, then detail', () => {
    const sorted = sortSignals([
      { id: 'react', category: 'frontend', detail: 'b' },
      { id: 'express', category: 'backend', detail: 'a' },
      { id: 'react', category: 'frontend', detail: 'a' },
    ]);
    expect(sorted.map(s => `${s.id}:${s.detail}`)).toEqual([
      'express:a',
      'react:a',
      'react:b',
    ]);
  });

  it('does not mutate its input', () => {
    const input = [
      { id: 'react', category: 'frontend', detail: 'b' },
      { id: 'express', category: 'backend', detail: 'a' },
    ];
    sortSignals(input);
    expect(input[0].id).toBe('react');
  });
});
