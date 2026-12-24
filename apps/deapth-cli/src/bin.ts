// tsx dev entry (`pnpm dev` points here): load main() and run argv dispatch.
import { main } from './index.ts'

process.exitCode = await main()
