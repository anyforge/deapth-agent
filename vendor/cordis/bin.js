#!/usr/bin/env node

import { Context } from '@deapth/cordis'
import { pathToFileURL } from 'node:url'
import Loader from '@deapth/cordis-plugin-loader'

const ctx = new Context()
ctx.baseUrl = pathToFileURL(process.cwd()).href + '/'

await ctx.plugin(Loader)
await ctx.loader.create({
  name: '@deapth/cordis-plugin-include',
  config: {
    path: './cordis.yml',
  },
})
