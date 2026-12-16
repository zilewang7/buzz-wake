// The branch checked out where a session runs, for telling sessions apart in the
// Desktop manager. Read from .git/HEAD, never by running git: the snapshot is
// polled every few seconds.

import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

// A worktree's .git is a file: "gitdir: <path>", relative to where it sits.
const gitDirOf = (dotGit) => {
  let stat
  try {
    stat = statSync(dotGit)
  } catch {
    return undefined
  }
  if (stat.isDirectory()) return dotGit
  const pointer = readText(dotGit).match(/^gitdir:\s*(.+?)\s*$/m)
  return pointer ? resolve(dirname(dotGit), pointer[1]) : null
}

const branchFromHead = (head) => {
  const ref = head.match(/^ref: refs\/heads\/(.+)$/)
  if (ref) return ref[1]
  return /^[0-9a-f]{40,64}$/.test(head) ? head.slice(0, 7) : null
}

// The branch name, a short sha when detached, or null outside a repository.
// Looks upward from `cwd`, as git does, so a session started in a subdirectory
// still names its repository's branch.
export const gitBranch = (cwd) => {
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) return null
  for (let dir = cwd; ; dir = dirname(dir)) {
    const gitDir = gitDirOf(join(dir, '.git'))
    if (gitDir !== undefined) return gitDir === null ? null : branchFromHead(readText(join(gitDir, 'HEAD')).trim())
    if (dirname(dir) === dir) return null
  }
}
