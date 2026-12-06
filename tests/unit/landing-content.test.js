// SPDX-License-Identifier: AGPL-3.0-or-later
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLandingPage } from '../../lib/parse-landing.js';

// Guards the LIN-726 landing rebuild contract: the sign-in CTAs moved out of the
// content tree into the brand hero, and a small Harbour OS section anchors the
// bottom of the page linking os.harbour.cat.
test('landing.md no longer carries the in-tree Login/sign-in section', () => {
  const { projects, issues } = parseLandingPage('./content/landing.md');
  assert.ok(!projects.some(p => p.name === 'Login'), 'Login section removed');
  // The old "Connect with Linear" CTA row is gone (the hero owns sign-in now).
  assert.ok(!issues.some(i => i.title === 'Connect with Linear'));
  assert.ok(!issues.some(i => i.url === '/auth/linear'));
});

test('landing.md ends with a small Harbour OS section linking os.harbour.cat', () => {
  const { projects, issues } = parseLandingPage('./content/landing.md');
  const harbourOs = projects.find(p => p.name === 'Harbour OS');
  assert.ok(harbourOs, 'Harbour OS project present');
  // It is the last section on the page.
  assert.equal(projects[projects.length - 1].name, 'Harbour OS');

  const osIssue = issues.find(i => i.url === 'https://os.harbour.cat');
  assert.ok(osIssue, 'os.harbour.cat link present');
  assert.equal(osIssue.project.id, harbourOs.id);
});

// LIN-3510: the public self-host copy must not send every self-hoster to a
// Linear OAuth app. Harbour has several backends and the local one needs no
// keys, so the prompt asks which backend the reader wants, names every one the
// registry knows, and points at the README's Setup, which opens with that choice.
// The registry is the oracle: a new backend fails here until the copy names it.
async function selfHostCopy() {
  await import('../../lib/providers/index.js');
  const { getAllProviders } = await import('../../lib/providers/registry.js');
  const { issues } = parseLandingPage('./content/landing.md');
  const summary = issues.find(i => i.identifier === 'LV-11').description;
  const parts = issues.find(i => i.identifier === 'LV-12').description.split('\n---\n');
  // [intro, prompt, trailing '---']: the prompt stays one line between two delimiters.
  assert.equal(parts.length, 2, 'LV-12 keeps the prompt between two --- lines');
  const prompt = parts[1].replace(/\n---$/, '');
  assert.ok(!prompt.includes('\n'), 'the prompt stays one line');
  return { summary, prompt, providers: getAllProviders() };
}

test('LIN-3510: the self-host prompt names no single backend as the setup path', async () => {
  const { prompt, providers } = await selfHostCopy();
  assert.doesNotMatch(prompt, /Create a Linear OAuth app/i);
  assert.doesNotMatch(prompt, /linear\.app\/settings/i, 'no Linear-only settings URL');
  assert.ok(providers.length >= 4, 'every backend is registered');
  for (const p of providers) {
    const word = p.ui.displayName.split(/\s+/)[0];
    assert.match(prompt, new RegExp(`\\b${word}\\b`, 'i'), `prompt names the ${p.name} backend (${word})`);
  }
  assert.match(prompt, /local workspace[^.]*needs no keys/i, 'prompt says the local workspace needs no keys');
});

test('LIN-3510: the self-host prompt keeps its clone, .env and run steps', async () => {
  const { prompt } = await selfHostCopy();
  assert.match(prompt, /https:\/\/github\.com\/JKershaw\/LinearViewer/);
  assert.match(prompt, /Clone and install dependencies/i);
  assert.match(prompt, /\.env/);
  assert.match(prompt, /Run it/i);
  assert.match(prompt, /README/, 'prompt points at the README Setup for per-backend steps');
});

test('LIN-3510: the self-host summary does not require an OAuth app', async () => {
  const { summary } = await selfHostCopy();
  assert.doesNotMatch(summary, /an OAuth app for your backend, that's it/i);
  assert.match(summary, /local workspace needs no keys/i);
});

test('LIN-3510: the README Setup opens with a choice of backend, not Linear', async () => {
  const { readFileSync } = await import('node:fs');
  const readme = readFileSync('./README.md', 'utf8');
  const setup = readme.split(/^## Setup$/m)[1].split(/^## /m)[0];
  const first = setup.match(/^### 1\. (.+)$/m)[1];
  for (const name of ['Linear', 'GitHub', 'Jira']) {
    assert.ok(!first.includes(name), `Setup step 1 (${first}) names no single provider`);
  }
  assert.match(setup, /\+ Local workspace/, 'Setup names the local workspace path');
});
