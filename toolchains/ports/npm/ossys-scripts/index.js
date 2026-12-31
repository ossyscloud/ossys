// OSSys: npm asks before it runs the commands that packages name to be run as they are installed (ADR 0192).
//
// npm runs a package's preinstall, install and postinstall (and prepare, for a linked folder or a git repository) with
// all the user's rights, a dependency's dependency's too, which the user has never heard of. Here they run only once the
// user has said yes to those very commands of that very package: name, version and the checksum of its archive (or, where
// there is none, the commit or the folder). The answers, a digest a line, are in ~/.config/npm/ossys-scripts, which a
// program that OSSys confines can read and not write (ADR 0169). Used by arborist's rebuild.js, which runs the scripts
// of every install, ci, update, npx and rebuild, and by pacote's git.js, which prepares a git repository.
//
// BSD-3-Clause, as OSSys.
/* global process, require, module, setTimeout */
/* eslint-disable @typescript-eslint/no-require-imports -- (a CommonJS module, as npm's own are) */
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { homedir } = require('node:os')
const { dirname, join } = require('node:path')
const { input, log } = require('proc-log')

const GYP = 'node-gyp rebuild'

const file = () => join(homedir(), '.config', 'npm', 'ossys-scripts')

// Whether this npm is itself confined: then so is all it starts, and it asks nothing. As OSSys's git finds it out
// (ossys-trust.c): neither sign is something that a confined program could arrange for another.
let isConfined
const confined = () => {
  if (isConfined === undefined) {
    isConfined = !fs.existsSync('/proc/kmsg') && fs.existsSync('/proc/version')
    try {
      fs.chmodSync('/home/.ossys-not-there', 0o600)
    } catch (er) {
      isConfined ||= er.code === 'EROFS'
    }
  }
  return isConfined
}

// What came from outside, for the terminal: nothing in it moves the cursor, or is unseen or turned round.
const shown = s => String(s).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0).toString(16)}}`)

// An item: { name, version, identity, scripts: [[event, command], ...], shell, where, retry }.
const digest = it => createHash('sha256')
  .update(JSON.stringify(['ossys-scripts 1', it.name, it.version, it.identity, it.shell || '', it.scripts]))
  .digest('hex')

const title = it => shown(`${it.name}${it.version ? `@${it.version}` : ''}`)

const load = () => {
  const answers = new Map()
  let text = ''
  try {
    text = fs.readFileSync(file(), 'utf8')
  } catch {
    // (none given yet)
  }
  for (const line of text.split('\n')) {
    const [verdict, hex] = line.split('\t')
    if (hex && (verdict === 'yes' || verdict === 'no')) {
      answers.set(hex, verdict)
    }
  }
  return answers
}

const pause = ms => new Promise(res => setTimeout(res, ms))

// The answers put in place of those there were about the same items. The lock is the new file, as git has it.
const keep = async (items, verdict) => {
  const at = file()
  const lock = `${at}.lock`
  let fd
  try {
    fs.mkdirSync(dirname(at), { recursive: true })
    for (let tries = 0; fd === undefined; tries++) {
      try {
        fd = fs.openSync(lock, 'wx', 0o600)
      } catch (er) {
        if (er.code !== 'EEXIST' || tries === 20) {
          throw er
        }
        await pause(100)
      }
    }
    const mine = new Map(items.map(it => [digest(it), it]))
    let text = ''
    try {
      text = fs.readFileSync(at, 'utf8')
    } catch (er) {
      if (er.code !== 'ENOENT') {
        throw er
      }
    }
    const lines = text.split('\n').filter(l => l && !mine.has(l.split('\t')[1]))
    for (const [hex, it] of mine) {
      lines.push([verdict, hex, title(it), ...it.scripts.map(([event, cmd]) => shown(`${event}: ${cmd}`))].join('\t'))
    }
    fs.writeSync(fd, `${lines.join('\n')}\n`)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(lock, at)
  } catch (er) {
    if (fd !== undefined) {
      fs.closeSync(fd)
      fs.rmSync(lock, { force: true })
    }
    log.warn('scripts', `the answer could not be kept, and holds for this command only (${er.message})`)
  }
}

const onTerminal = () => !!(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY)

// A line from the terminal: true, false, or null for none (its end). What was typed before the question is dropped.
const answer = question => input.read(async () => {
  const { stdin, stderr } = process
  stdin.setRawMode(true)
  stdin.resume()
  await pause(50)
  stdin.pause()
  stdin.setRawMode(false)
  const rl = require('node:readline').createInterface({ input: stdin, output: stderr, terminal: true })
  return new Promise((res, rej) => {
    let line = null
    rl.on('line', l => {
      line = l
      rl.close()
    })
    rl.on('SIGINT', () => {
      rej(Object.assign(new Error('canceled'), { code: 'ECANCELED' }))
      rl.close()
    })
    rl.on('close', () => res(line === null ? null : /^\s*y/i.test(line)))
    stderr.write(question.slice(0, question.lastIndexOf('\n') + 1))
    rl.setPrompt(question.slice(question.lastIndexOf('\n') + 1))
    rl.prompt()
  })
})

const list = items => items.map(it => [
  `    ${title(it)}${it.where ? ` (${shown(it.where)})` : ''}`,
  ...it.scripts.map(([event, cmd]) => `        ${event}: ${shown(cmd)}`),
  ...(it.shell ? [`        run by: ${shown(it.shell)}`] : []),
].join('\n')).join('\n')

// What has been said not to be run (a git repository may be looked at twice).
const said = new Set()
// One question at a time.
let turn = Promise.resolve()

// Which of the items may run their commands: a Set of them. `again`: the user asked for the scripts to be run (npm
// rebuild), so one refused before is asked about again. `yes`: "npm rebuild --yes", as typed.
const judge = (items, opts = {}) => {
  const mine = turn.then(() => judgeNow(items, opts))
  turn = mine.catch(() => {})
  return mine
}
const judgeNow = async (items, { again = false, yes = false } = {}) => {
  if (!items.length || confined()) {
    return new Set(items)
  }
  const answers = load()
  const given = it => answers.get(digest(it))
  const open = items.filter(it => given(it) !== 'yes' && (again || !given(it)))
  if (open.length && (yes || onTerminal())) {
    const well = yes || await answer(`
${open.length === 1 ? 'This package has commands of its' : 'These packages have commands of their'} own to run as they are installed:

${list(open)}

They would run with all your rights. If you do not know them, say no: npm installs
without them, and asks again only if they change.
Run them? [y/N] `)
    if (well !== null) {
      await keep(open, well ? 'yes' : 'no')
      open.forEach(it => answers.set(digest(it), well ? 'yes' : 'no'))
    }
  }
  const left = items.filter(it => given(it) !== 'yes' && !said.has(digest(it)))
  left.forEach(it => said.add(digest(it)))
  if (left.length) {
    log.warn('scripts', `Not run, as you have not approved them:\n${list(left)}`)
    for (const retry of new Set(left.map(it => it.retry))) {
      // (To be copied into a shell: a name that is not a plain one is left out, and then all are asked about.)
      let names = [...new Set(left.filter(it => it.retry === retry).map(it => it.name))]
      if (names.length > 8 || !names.every(n => /^[@\w][\w./~-]*$/.test(n))) {
        names = []
      }
      log.warn('scripts', retry ? `To see them again and choose, at a terminal: ${shown([retry, ...names].join(' '))}`
        : process.env._OSSYS_GIT_DEP ? 'They are of the preparation of a git repository, in which npm cannot ask. One from the registry can be approved by installing it by itself.'
        : `To be asked again, take their lines out of ${file()} and install again at a terminal.`)
    }
  }
  return new Set(items.filter(it => given(it) === 'yes'))
}

const scriptsOf = (pkg, events) => events.filter(e => pkg.scripts?.[e]).map(e => [e, String(pkg.scripts[e])])

// Arborist's nodes that are not to run their scripts. Not asked about: the project's own and its workspaces', which are
// what the user works on (as "npm run" does not ask); and "node-gyp rebuild" alone, which rebuild.js has OSSys's
// node-gyp do, that only says it cannot.
const refusedNodes = async (nodes, options, again) => {
  const nested = !!process.env._OSSYS_GIT_DEP
  const items = new Map()
  // (A linked package's folder may be there as a link and by itself: every event of both is shown.)
  const targets = new Map()
  for (const [node, events] of nodes) {
    const seen = targets.get(node.target)
    targets.set(node.target, seen ? { node: seen.node.isLink ? seen.node : node, events: new Set([...seen.events, ...events]) } : { node, events })
  }
  for (const [target, { node, events }] of targets) {
    if (target.isProjectRoot || (!nested && (node.isWorkspace || target.isWorkspace))) {
      continue
    }
    const scripts = scriptsOf(target.package, [...events]).filter(([event, cmd]) => !(event === 'install' && cmd === GYP))
    if (!scripts.length) {
      continue
    }
    const root = target.root?.path || process.cwd()
    const real = target.realpath || target.path
    const git = /^git[+:]/.test(target.resolved || '') && /#[0-9a-f]{40,}$/.test(target.resolved)
    const folder = node.isLink || !(target.integrity || git)
    items.set(target, {
      name: target.packageName || node.name,
      version: target.package.version,
      identity: folder ? `folder ${real}` : target.integrity || target.resolved,
      where: folder ? real : git ? target.resolved : '',
      shell: options.scriptShell,
      scripts,
      retry: nested ? '' : options.global ? 'npm rebuild -g'
        : (root === process.cwd() ? 'npm rebuild' : `npm rebuild --prefix '${root.replaceAll("'", "'\\''")}'`),
    })
  }
  const may = await judge([...items.values()], { again, yes: options.ossysYes })
  return new Set([...items].filter(([, it]) => !may.has(it)).map(([target]) => target))
}

// Whether a git repository that is a dependency may be prepared: npm installs in a copy of it, as its author would, which
// runs these. The scripts of what that install brings are judged by that npm, which has no terminal (its lines about
// them are passed on by `passOn`); its workspaces' are no more the user's own.
// A folder packed for an install (install-links) has its `prepare` run alone.
const OF_GIT = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']
const mayPrepare = async (pkg, resolved, scriptShell, events = OF_GIT) => {
  const scripts = scriptsOf(pkg, events)
  if (!scripts.length) {
    return true
  }
  const it = { name: pkg.name || 'git repository', version: pkg.version, identity: resolved, where: resolved, shell: scriptShell, scripts }
  return (await judge([it])).has(it)
}
const passOn = stderr => {
  for (const line of String(stderr || '').split('\n')) {
    if (line.startsWith('npm warn scripts ')) {
      log.warn('scripts', line.slice(17))
    }
  }
}

module.exports = { GYP, mayPrepare, passOn, refusedNodes }
