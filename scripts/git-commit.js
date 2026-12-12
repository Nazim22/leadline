'use strict';

const { spawnSync } = require('node:child_process');

function hasCommit(repoPath, commit) {
  // Query the raw object ID: peeling with ^{commit} would also report a wrong type as missing.
  const result = spawnSync('git', ['-C', repoPath, 'cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: `${commit}\n`, encoding: 'utf8',
  });
  if (result.error && result.error.code !== 'EPIPE') throw result.error;
  if (result.status !== 0 || result.stderr) {
    throw new Error(`git cat-file failed: ${result.stderr.trim() || result.signal || `exit ${result.status}`}`);
  }
  if (result.stdout === `${commit} missing\n`) return false;
  if (result.stdout === `${commit} commit\n`) return true;
  throw new Error(`git cat-file: expected commit ${commit}, got ${JSON.stringify(result.stdout.trim())}`);
}

module.exports = { hasCommit };