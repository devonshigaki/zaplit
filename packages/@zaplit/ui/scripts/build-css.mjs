import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(__dirname, '..')
const repoRoot = path.resolve(pkgRoot, '../../..')
const req = createRequire(import.meta.url)

const postcss = req(req.resolve('postcss', { paths: [pkgRoot, path.join(repoRoot, 'zaplit-com')] }))
const tailwindcss = req(req.resolve('@tailwindcss/postcss', { paths: [pkgRoot, repoRoot] }))
const twAnimateCss = req.resolve('tw-animate-css', {
  paths: [pkgRoot, path.join(repoRoot, 'zaplit-com')],
})

const srcPath = path.join(pkgRoot, 'src/styles/globals.css')
const outDir = path.join(pkgRoot, 'dist')
const outPath = path.join(outDir, 'styles.css')

const rawCss = fs
  .readFileSync(srcPath, 'utf8')
  .replace(/@import\s+['"]tw-animate-css['"]\s*;/, `@import '${twAnimateCss}';`)

const result = await postcss([
  tailwindcss({ base: pkgRoot, optimize: { minify: true } }),
]).process(rawCss, {
  from: srcPath,
  to: outPath,
})

fs.mkdirSync(outDir, { recursive: true })
fs.writeFileSync(outPath, result.css, 'utf8')
console.log(`Built ${path.relative(pkgRoot, outPath)} (${result.css.length} bytes)`)
