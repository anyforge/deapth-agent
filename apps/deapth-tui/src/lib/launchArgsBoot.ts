import { parseTuiLaunchArgs } from './launchArgs.js'

if (!process.env.DEAPTH_APP) process.env.DEAPTH_APP = 'deapth-tui'
parseTuiLaunchArgs(process.argv.slice(2))
