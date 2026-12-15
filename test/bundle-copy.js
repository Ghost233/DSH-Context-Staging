import { cp, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function copyBundleFiles(source, destination, instrumented) {
  const { files } = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
  // The manifest lists top-level files and locale/*.json. Keep locale as a directory for the fixture.
  const names = new Set(['package.json', 'locale', ...(files ?? []).filter(name => /^[\w.-]+$/.test(name) && name !== '.' && name !== '..')])
  for (const name of names) {
    if (name !== instrumented) await cp(join(source, name), join(destination, name), { recursive: true })
  }
}
