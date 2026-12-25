#!/usr/bin/env node
// node-gyp for OSSys (toolchains/ports/npm/build.sh puts this in place of npm's bundled node-gyp, whose 3.6 MB could
// do nothing here). It builds native addons: machine code that a browser cannot load, so OSSys's Node cannot use what
// it would build. It says so at once and fails, rather than fetching Node's headers and looking for a compiler.
'use strict'
/* global process, console */
const args = process.argv.slice(2)
if (args[0] === '-v' || args[0] === '--version') {
  console.log('v11.4.2 (OSSys: builds nothing)')
  process.exit(0)
}
const pkg = process.env.npm_package_name ? `${process.env.npm_package_name}@${process.env.npm_package_version} ` : ''
console.error(`gyp ERR! ${pkg}needs a native addon built (node-gyp ${args.join(' ')}).`)
console.error('gyp ERR! OSSys\'s Node runs in a browser, where native machine code cannot be loaded, so none can be built.')
console.error('gyp ERR! Look for the package\'s WebAssembly or pure JavaScript build (as esbuild-wasm, @swc/wasm or bcryptjs), or install with --ignore-scripts if the addon is optional.')
process.exit(1)
