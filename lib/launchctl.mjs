// launchctl, or the stand-in a test names in BUZZWAKE_LAUNCHCTL_BIN, so no test
// can reach the user's real launchd jobs.

import { spawnSync } from 'node:child_process'

const LAUNCHCTL = process.env.BUZZWAKE_LAUNCHCTL_BIN || '/bin/launchctl'

export const launchctl = (args) => spawnSync(LAUNCHCTL, args, { encoding: 'utf8' })
