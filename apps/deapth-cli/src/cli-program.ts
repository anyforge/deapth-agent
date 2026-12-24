/**
 * Commander program: dynamically registered from registry.ts CommandSpecs (commands/subcommands/options/help).
 * Parsing handles: --help / --version / subcommand and option validation with unified error output; actual business dispatch is still done by index.ts's dispatch.
 */
import { Command, Help } from 'commander'
import { bold, cyan, dim, green } from './term.ts'
import { COMMANDS, type CommandSpec, type OptionSpec } from './registry.ts'

function optionFlags(opt: OptionSpec): string {
  const names = [...(opt.aliases ?? []), opt.flag].join(', ')
  return opt.arg ? `${names} ${opt.arg}` : names
}

/** Unified Hermes-style help: lowercase usage, subcommand title as Subcommands, colored title/command/option. */
class DeapthHelp extends Help {
  override formatHelp(cmd: Command, helper: Help): string {
    let out = super.formatHelp(cmd, helper)
    out = out.replace(/^Usage:/m, 'usage:')
    // The old CLI output usage only showed the main name (not list|ls aliases), keep script compatibility
    out = out.replace(/^(usage: .+)$/m, (line) => line.split(' ').map((tok, i) => (i >= 1 && i <= 3 && !tok.startsWith('-') && !tok.startsWith('<') && !tok.startsWith('[') && tok.includes('|')) ? tok.split('|')[0]! : tok).join(' '))
    if (cmd.parent) out = out.replace(/^Commands:/m, 'Subcommands:')
    // title coloring
    out = out.replace(/^(usage:|Arguments:|Subcommands:|Commands:|Options:|Global Options:|Examples:)(.*)$/gm, (_m, h: string, rest: string) => `${cyan(bold(h))}${rest}`)
    // command/option lines: leading indent + name column + description column
    const lines = out.split('\n').map((line) => {
      if (/^\s{2}\S/.test(line) && !/^\s{2}-/.test(line)) {
        // subcommand/command line (not a - option)
        const m = /^(\s{2})(\S+)(\s+)(.*)$/.exec(line)
        if (m) return `${m[1]}${green(m[2]!)}${m[3]}${dim(m[4]!)}`
      }
      if (/^\s{2}-/.test(line)) {
        const m = /^(\s{2})(\S+(?:,\s*\S+)?(?:\s+<[^>]+>|\s+\[[^\]]+\])?)(\s+)(.*)$/.exec(line)
        if (m) return `${m[1]}${cyan(m[2]!)}${m[3]}${dim(m[4]!)}`
      }
      return line
    })
    return lines.join('\n')
  }
}

export function buildProgram(version: string): { program: Command; commands: Map<string, Command> } {
  const program = new Command()
  program
    .name('deapth')
    .description('Deapth Agent')
    .version(version, '-V, --version', 'output the version number')
    .helpOption('-h, --help', 'display help for command')
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .configureOutput({ outputError: (str, write) => write(str) })

  const commands = new Map<string, Command>()
  const withHelp = (c: Command): Command => { c.createHelp = () => new DeapthHelp(); return c }
  withHelp(program)
  for (const spec of COMMANDS) {
    if (spec.name === 'help' || spec.name === 'version') continue
    const cmd = withHelp(program.command(spec.name).description(spec.summary))
    const aliases = (spec.aliases ?? []).filter((a) => !a.startsWith('-'))
    if (aliases.length) cmd.aliases(aliases)
    if (spec.usage) cmd.usage(spec.usage)
    if (spec.description) cmd.addHelpText('after', `\n${spec.description}`)
    for (const opt of spec.options ?? []) cmd.option(optionFlags(opt), opt.desc)
    for (const sub of spec.subcommands ?? []) {
      const sc = withHelp(cmd.command(sub.name).description(sub.desc))
      const subAliases = (sub.aliases ?? []).filter((a) => !a.startsWith('-'))
      if (subAliases.length) sc.aliases(subAliases)
      if (sub.usage) sc.usage(sub.usage)
      for (const opt of sub.options ?? []) sc.option(optionFlags(opt), opt.desc)
      sc.allowUnknownOption(true).allowExcessArguments(true).action(() => {})
    }
    cmd.action(() => {})
    cmd.allowUnknownOption(true).allowExcessArguments(true)
    commands.set(spec.name, cmd)
  }
  return { program, commands }
}

export type { CommandSpec }
