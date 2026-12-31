#!/usr/bin/env node
// Use a real add-on worktree. A symlink would resolve relative imports against the wrong core checkout.
// DOOP_ADDONS_REPO selects the remote, DOOP_ADDONS_CLONE the shared clone, and DOOP_ADDONS=off skips setup of add-ons.
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { git, gitOk, run } from './addons-git.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const dir = join(root, 'addons')
const repo =
  process.env.DOOP_ADDONS_REPO ??
  (gitOk(['config', '--get', 'doop.addonsRepo'], root) ? git(['config', '--get', 'doop.addonsRepo'], root).trim() : '')

/** This checkout's branch, or '' when HEAD is detached. */
const coreBranch = () => {
  const b = git(['rev-parse', '--abbrev-ref', 'HEAD'], root).trim()
  return b === 'HEAD' ? '' : b
}

/** The main checkout of the core when this is a linked worktree, else null. */
function mainCheckoutIfWorktree() {
  const gitDir = resolve(git(['rev-parse', '--path-format=absolute', '--git-dir'], root).trim())
  const common = resolve(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], root).trim())
  return gitDir === common ? null : dirname(common)
}

function cloneInto(target, branch) {
  console.log(`addons: cloning the add-on (${branch}) into ${target}`)
  if (!repo || !gitOk(['clone', '--branch', branch, '--', repo, target], root))
    throw Error('Cannot clone the configured add-on. Check the URL and Git access.')
}

function cloneForMainCheckout() {
  const core = coreBranch()

  // ls-remote also accepts suffix matches, so compare the full ref it returned.
  const ref = `refs/heads/${core}`
  const paired =
    core &&
    core !== 'main' &&
    git(['ls-remote', '--heads', '--', repo, ref], root)
      .split(/\r?\n/)
      .some((line) => line.endsWith(`\t${ref}`))
  cloneInto(dir, paired ? core : 'main')
}

function worktreeFromSharedClone(mainCheckout) {
  const shared = process.env.DOOP_ADDONS_CLONE ?? join(mainCheckout, 'addons')
  if (!existsSync(join(shared, '.git'))) {
    cloneInto(shared, 'main') // the shared clone every worktree hangs off
  }
  // fresh remote branches, and forget worktrees whose folder is gone (a core worktree removed without teardown)
  git(['fetch', '--prune', '--quiet', 'origin'], shared)
  git(['worktree', 'prune'], shared)

  const core = coreBranch()
  let args
  let note
  if (!core || core === 'main') {
    args = ['worktree', 'add', '--detach', dir, 'origin/main']
    note = 'detached at add-on main (this core worktree has no branch of its own)'
  } else if (gitOk(['show-ref', '--verify', '--quiet', `refs/heads/${core}`], shared)) {
    args = ['worktree', 'add', dir, core]
    note = `on the existing local add-on branch ${core}`
  } else if (gitOk(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${core}`], shared)) {
    args = ['worktree', 'add', '--track', '-b', core, dir, `origin/${core}`]
    note = `on add-on branch ${core} (paired with the core branch of the same name)`
  } else {
    args = ['worktree', 'add', '--no-track', '-b', core, dir, 'origin/main']
    note = `on a new local add-on branch ${core}, started from add-on main (not pushed)`
  }
  git(args, shared)
  console.log(`addons: worktree of ${shared} at addons/, ${note}`)
}

if (process.env.DOOP_ADDONS === 'off' || (!repo && !process.env.DOOP_ADDONS_CLONE)) {
  if (process.env.DOOP_ADDONS === 'off' && existsSync(join(dir, 'package.json')))
    throw Error('An add-on is already installed. Use a clean checkout for a standalone build.')
  console.log('addons: standalone build')
} else if (existsSync(dir)) {
  if (!existsSync(join(dir, '.git')) || !existsSync(join(dir, 'package.json')))
    throw Error('Expected an add-on checkout at addons/')
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).trim()
  console.log(`addons: already at addons/ (branch ${branch}); leaving it as is`)
} else {
  const mainCheckout = mainCheckoutIfWorktree()
  if (mainCheckout) worktreeFromSharedClone(mainCheckout)
  else cloneForMainCheckout()
}

const install = run('bun', ['install', '--frozen-lockfile'], root)
process.stdout.write(install.stdout ?? '')
process.stderr.write(install.stderr ?? '')
process.exit(install.status ?? 1)
