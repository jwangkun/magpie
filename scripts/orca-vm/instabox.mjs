#!/usr/bin/env node
// Instabox lifecycle backend for the Orca per-workspace environment recipe.
// Progress and errors go to stderr; stdout is reserved for the recipe result
// JSON that Orca reads on create/resume.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const NL = '\n';
const env = process.env;

const log = (message) => {
  process.stderr.write(`[instabox] ${message}${NL}`);
};

const fail = (message) => {
  log(message);
  process.exit(1);
};

const run = (args, options = {}) => {
  const result = spawnSync('instabox', args, {
    encoding: 'utf8',
    stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    input: options.input,
    env,
    timeout: ((options.timeoutSeconds || 900) * 1000),
    windowsHide: true,
  });
  if (result.error) {
    if (result.error.code === 'ENOENT') {
      fail('The instabox CLI is not on PATH. Install it and sign in, then restart Orca.');
    }
    fail(`instabox ${args[0]}: ${result.error.message}`);
  }
  if (result.stderr && !options.quiet) {
    process.stderr.write(result.stderr);
  }
  return result;
};

const must = (args, options = {}) => {
  const result = run(args, options);
  if (result.status !== 0) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim();
    const suffix = detail ? `: ${detail}` : '';
    throw new Error(`instabox ${args[0]} failed with exit code ${result.status}.${suffix}`);
  }
  return result.stdout;
};

const shellQuote = (value) => `'${String(value).split("'").join("'\\''")}'`;

const sleep = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const remote = (machineId, command, flags = [], options = {}) =>
  run(['exec', machineId, ...flags, '--', command], options);

const remoteRetry = (machineId, command, flags = [], options = {}, options2 = {}) => {
  const attempts = options2.attempts || 3;
  const shouldRefreshSecrets = options2.refreshSecrets === true;
  let result;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    result = remote(machineId, command, flags, { ...options, quiet: true });
    if (result.status === 0) {
      if (result.stderr && !options.quiet) process.stderr.write(result.stderr);
      return result;
    }
    if (attempt < attempts) {
      if (shouldRefreshSecrets) {
        run(['secrets', 'push', machineId, '--json'], { quiet: true });
      }
      sleep(1500 * attempt);
    }
  }
  if (result.stderr && !options.quiet) process.stderr.write(result.stderr);
  return result;
};

const slug = (value) => {
  let out = '';
  for (const ch of String(value || '').toLowerCase()) {
    const alnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
    out += alnum ? ch : '-';
  }
  return out.split('-').filter(Boolean).join('-');
};

const machineName = (workspaceName, instanceId) => {
  const suffix = slug(instanceId).split('-').join('').slice(-8) || String(Date.now()).slice(-8);
  const base = slug(workspaceName).slice(0, 40).split('-').filter(Boolean).join('-') || 'workspace';
  return `orca-${base}-${suffix}`;
};

const originUrl = () => {
  const result = spawnSync('git', ['remote', 'get-url', 'origin'], {
    cwd: env.ORCA_REPO_PATH || process.cwd(),
    encoding: 'utf8',
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : '';
};

const httpsCloneUrl = (url) => {
  if (url.startsWith('https://') || url.startsWith('http://')) return url;
  if (url.startsWith('ssh://')) {
    const rest = url.slice('ssh://'.length);
    const hostAndPath = rest.includes('@') ? rest.slice(rest.indexOf('@') + 1) : rest;
    const slash = hostAndPath.indexOf('/');
    const host = hostAndPath.slice(0, slash).split(':')[0];
    return `https://${host}${hostAndPath.slice(slash)}`;
  }
  const scp = url.indexOf(':');
  if (url.includes('@') && scp > url.indexOf('@') && !url.includes('://')) {
    return `https://${url.slice(url.indexOf('@') + 1, scp)}/${url.slice(scp + 1)}`;
  }
  return '';
};

const withoutCredentials = (url) => {
  const scheme = url.indexOf('://') + 3;
  const at = url.indexOf('@', scheme);
  const slash = url.indexOf('/', scheme);
  return at > 0 && (slash < 0 || at < slash)
    ? `${url.slice(0, scheme)}${url.slice(at + 1)}`
    : url;
};

const repoDirName = (url) => {
  const last = url.split('/').filter(Boolean).pop() || '';
  return slug(last.endsWith('.git') ? last.slice(0, -4) : last) || 'repo';
};

const readPayload = () => {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
};

const machineState = (machineId) => {
  const result = run(['get', machineId, '--json'], { quiet: true });
  if (result.status !== 0) {
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    const missing = ['no sandbox with', 'not_found', 'not found'].some((text) =>
      output.toLowerCase().includes(text)
    );
    return missing ? 'gone' : 'unknown';
  }
  try {
    const machine = JSON.parse(result.stdout);
    return String(machine.state || machine.status || 'unknown').toLowerCase();
  } catch {
    return 'unknown';
  }
};

const removeMachine = (machineId) => {
  if (!machineId) return false;
  if (run(['rm', machineId, '--yes'], { quiet: true }).status === 0) return true;
  if (run(['rm', machineId], { quiet: true }).status === 0) return true;
  return machineState(machineId) === 'gone';
};

const findMachineByMeta = (instanceId) => {
  if (!instanceId) return '';
  const result = run(['ls', '--meta', `orca-instance=${instanceId}`, '--json'], { quiet: true });
  if (result.status !== 0) return '';
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    return '';
  }
  const list = Array.isArray(data) ? data : (data.machines || data.sandboxes || data.items || []);
  const match = list.find((item) => item && item.id);
  return match ? match.id : '';
};

const resolveMachine = (payload) => {
  const userData = payload.recipeResult?.userData || {};
  if (userData.machineId) {
    return { machineId: userData.machineId, recipeResult: payload.recipeResult };
  }
  const instanceId = payload.instanceId || env.ORCA_VM_INSTANCE_ID || '';
  let machineId = findMachineByMeta(instanceId);
  if (!machineId) {
    const name = machineName(
      payload.workspaceName || env.ORCA_WORKSPACE_NAME,
      instanceId
    );
    if (name) {
      const result = run(['get', name, '--json'], { quiet: true });
      if (result.status === 0) {
        try {
          machineId = JSON.parse(result.stdout).id || '';
        } catch {
          machineId = '';
        }
      }
    }
  }
  if (!machineId) {
    fail(`Could not find an Instabox machine for instance ${instanceId || '(unknown)'}.`);
  }
  return { machineId, recipeResult: payload.recipeResult };
};

const DESIRED_SECRETS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
];

const selectedSecrets = () => {
  const result = run(['secrets', 'ls', '--json'], { quiet: true });
  if (result.status !== 0) return [];
  try {
    const data = JSON.parse(result.stdout);
    const saved = (data.items || []).map((item) => item.name);
    return DESIRED_SECRETS.filter((name) => saved.includes(name));
  } catch {
    return [];
  }
};

const CLAUDE_ONBOARDED = [
  `const fs = require('fs');`,
  `const file = require('os').homedir() + '/.claude.json';`,
  `let config = {};`,
  `try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {}`,
  `config.hasCompletedOnboarding = true;`,
  `fs.writeFileSync(file, JSON.stringify(config, null, 2));`,
].join(NL);

const githubRepoFromUrl = (url) => {
  const match = String(url).match(
    /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i
  );
  return match ? { owner: match[1], repo: match[2] } : null;
};

const configureGitAccess = (machineId, repoUrl, projectRoot, secrets) => {
  const hasGithubToken = secrets.includes('GH_TOKEN') || secrets.includes('GITHUB_TOKEN');
  if (!hasGithubToken) return;
  const repo = githubRepoFromUrl(repoUrl);
  if (!repo) return;

  const loginResult = remoteRetry(
    machineId,
    'gh api user --jq .login',
    [],
    { quiet: true },
    { refreshSecrets: true }
  );
  if (loginResult.status !== 0) {
    log('Could not read the GitHub login through GH_TOKEN; skipping fork push-remote setup.');
    return;
  }
  const login = loginResult.stdout.trim();
  if (!login) return;

  remoteRetry(
    machineId,
    `git config --global user.name ${shellQuote(login)} && ` +
      `git config --global user.email ${shellQuote(`${login}@users.noreply.github.com`)}`,
    [],
    { quiet: true }
  );

  if (login.toLowerCase() === repo.owner.toLowerCase()) return;
  const forkResult = remoteRetry(
    machineId,
    `gh api ${shellQuote(`repos/${login}/${repo.repo}`)} --jq .full_name`,
    [],
    { quiet: true },
    { refreshSecrets: true }
  );
  if (forkResult.status !== 0) {
    log(`No existing GitHub fork ${login}/${repo.repo}; leaving origin as the push remote.`);
    return;
  }

  const forkUrl = `https://github.com/${login}/${repo.repo}.git`;
  const git = `git -C ${shellQuote(projectRoot)}`;
  const result = remote(
    machineId,
    `if ${git} remote get-url fork >/dev/null 2>&1; then ${git} remote set-url fork ${shellQuote(forkUrl)}; ` +
      `else ${git} remote add fork ${shellQuote(forkUrl)}; fi && ` +
      `${git} config remote.pushDefault fork`,
    [],
    { quiet: true }
  );
  if (result.status === 0) {
    log(`Configuring fork remote ${login}/${repo.repo} as the default push remote.`);
  }
};

const connectionResult = (machineId, name, projectRoot) => {
  const result = run(['ssh-token', machineId, '--ttl', 'never', '--json'], { quiet: true });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`instabox ssh-token failed for ${name}${detail ? `: ${detail}` : ''}.`);
  }
  let token;
  try {
    token = JSON.parse(result.stdout);
  } catch {
    throw new Error(`instabox ssh-token returned invalid JSON for ${name}.`);
  }
  if (!token.host || !token.port || !token.token) {
    throw new Error(`instabox ssh-token did not return host, port, and token for ${name}.`);
  }
  return {
    schemaVersion: 1,
    connection: {
      type: 'ssh',
      projectRoot,
      target: {
        label: `Instabox ${name}`,
        host: token.host,
        port: Number(token.port),
        username: token.token,
      },
    },
    userData: {
      provider: 'instabox',
      machineId,
      machineName: name,
    },
  };
};

const syncRepo = (machineId, repoUrl, repoRef, projectRoot) => {
  const git = `git -C ${shellQuote(projectRoot)}`;
  const askpass = `git clone --quiet -- ${shellQuote(repoUrl)} ${shellQuote(projectRoot)}`;
  const clone = remoteRetry(
    machineId,
    `test -d ${shellQuote(projectRoot + '/.git')} || ${askpass}`,
    ['--timeout', '600', '--env', 'GIT_TERMINAL_PROMPT=0'],
    { timeoutSeconds: 660 },
    { refreshSecrets: true }
  );
  if (clone.status !== 0) {
    throw new Error(
      `git clone failed on the machine: ${(clone.stderr || clone.stdout || '').trim()}`
    );
  }

  if (repoRef) {
    const target = repoRef.startsWith('refs/heads/') ? repoRef.slice('refs/heads/'.length) : repoRef;
    const command =
      `${git} fetch --quiet -- origin ${shellQuote(repoRef)} && ` +
      `${git} checkout --quiet -B ${shellQuote(target)} FETCH_HEAD`;
    const checkout = remoteRetry(
      machineId,
      command,
      ['--timeout', '600', '--env', 'GIT_TERMINAL_PROMPT=0'],
      { timeoutSeconds: 660 },
      { refreshSecrets: true }
    );
    if (checkout.status !== 0) {
      throw new Error(
        `Could not check out ${repoRef} on the machine: ${(checkout.stderr || checkout.stdout || '').trim()}`
      );
    }
  }
};

const create = () => {
  const resultSchema = env.ORCA_RECIPE_RESULT_SCHEMA_VERSION || '1';
  if (resultSchema !== '1') {
    fail(
      `This recipe uses Orca's default worktree checkout and expects recipe result schema 1, not ${resultSchema}.`
    );
  }
  const repoUrl = httpsCloneUrl(env.ORCA_REPO_URL || originUrl());
  if (!repoUrl) {
    fail(
      'Instabox clones the repository from its origin remote over HTTPS, and this repository has none. Push it to a Git host first.'
    );
  }
  const repoRef = (env.ORCA_REPO_REF || '').trim();
  const name = machineName(env.ORCA_WORKSPACE_NAME, env.ORCA_VM_INSTANCE_ID);
  const instanceId = env.ORCA_VM_INSTANCE_ID || name;
  const secrets = selectedSecrets();

  const createArgs = [
    'create',
    '--name',
    name,
    '--template',
    'agent-browser',
    '--meta',
    `orca-instance=${instanceId}`,
    '--no-vault',
    '--secrets',
    secrets.length > 0 ? secrets.join(',') : 'none',
    '--json',
  ];
  log(`Creating machine ${name}.`);
  if (secrets.length > 0) {
    log(`Selecting Instabox Secrets ${secrets.join(', ')}.`);
  }

  let machineId = '';
  try {
    const output = must(createArgs, { quiet: true, timeoutSeconds: 900 });
    try {
      const created = JSON.parse(output);
      machineId = created.id || created.machineId || '';
    } catch {
      machineId = '';
    }
    if (!machineId) {
      machineId = JSON.parse(must(['get', name, '--json'], { quiet: true })).id || name;
    }

    const pwd = remote(machineId, 'pwd');
    const home = pwd.status === 0 ? pwd.stdout.trim() : '';
    if (!home.startsWith('/')) {
      throw new Error(`Could not read the home directory of ${name}.`);
    }
    const projectRoot = `${home}/${repoDirName(repoUrl)}`;

    const gitAuth = remote(machineId, 'gh auth setup-git', [], { quiet: true });
    if (gitAuth.status !== 0) {
      log(
        `gh auth setup-git failed: ${(gitAuth.stderr || gitAuth.stdout || '').trim()}`
      );
    }

    if (secrets.includes('OPENAI_API_KEY')) {
      const codexLogin = remote(
        machineId,
        'printenv OPENAI_API_KEY | codex login --with-api-key',
        [],
        { quiet: true }
      );
      if (codexLogin.status !== 0) {
        log(`Codex sign-in failed: ${(codexLogin.stderr || codexLogin.stdout || '').trim()}`);
      }
    }
    if (secrets.includes('CLAUDE_CODE_OAUTH_TOKEN')) {
      remote(machineId, `node -e ${shellQuote(CLAUDE_ONBOARDED)}`, [], { quiet: true });
    }

    log(`Cloning ${withoutCredentials(repoUrl)} into ${projectRoot}.`);
    syncRepo(machineId, repoUrl, repoRef, projectRoot);
    configureGitAccess(machineId, repoUrl, projectRoot, secrets);

    const result = connectionResult(machineId, name, projectRoot);
    process.stdout.write(`${JSON.stringify(result)}${NL}`);
  } catch (error) {
    log(error.message);
    if (machineId) {
      log(`Deleting ${name} after the failed create.`);
      removeMachine(machineId);
    }
    process.exit(1);
  }
};

const suspend = () => {
  const payload = readPayload();
  const { machineId } = resolveMachine(payload);
  const state = machineState(machineId);
  if (state === 'gone') {
    fail(`Instabox machine ${machineId} no longer exists.`);
  }
  if (state === 'suspended' || state === 'paused' || state === 'stopped') {
    return;
  }
  must(['suspend', machineId]);
};

const resume = () => {
  const payload = readPayload();
  const { machineId, recipeResult } = resolveMachine(payload);
  if (!recipeResult) {
    fail('Resume needs the recipeResult recorded when the workspace was created.');
  }
  const state = machineState(machineId);
  if (state === 'gone') {
    fail(`Instabox machine ${machineId} no longer exists.`);
  }
  if (state !== 'running') {
    must([state === 'stopped' ? 'start' : 'resume', machineId]);
  }
  const connection = recipeResult.connection || {};
  const projectRoot = connection.projectRoot;
  if (!projectRoot || !projectRoot.startsWith('/')) {
    fail('Recipe result has no absolute projectRoot.');
  }
  const name = recipeResult.userData?.machineName || machineId;
  const fresh = connectionResult(machineId, name, projectRoot);
  process.stdout.write(`${JSON.stringify(fresh)}${NL}`);
};

const destroy = () => {
  const payload = readPayload();
  const { machineId } = resolveMachine(payload);
  if (!removeMachine(machineId)) {
    fail(`Could not delete Instabox machine ${machineId}.`);
  }
};

const phases = {
  create,
  suspend,
  resume,
  destroy,
};

const phase = phases[process.argv[2]];
if (!phase) {
  fail(`Unknown Instabox recipe phase: ${process.argv[2] || '(missing)'}.`);
}

try {
  phase();
} catch (error) {
  fail(error.message);
}
