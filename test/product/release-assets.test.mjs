import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const read = (path) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8')

test('Release 上传真实 npm 包名与固定别名', () => {
  const workflow = read('.github/workflows/release.yml')
  assert.match(workflow, /qiu77777-chorus-\$\{version\}\.tgz/)
  assert.match(workflow, /chorus\.tgz/)
})

test('安装脚本从 Chorus 仓库下载 chorus.tgz', () => {
  for (const path of ['install/install.sh', 'install/install.ps1']) {
    const text = read(path)
    assert.match(text, /https:\/\/github\.com\/QIU-77777\/Chorus\/releases\/latest\/download\/chorus\.tgz/)
  }
})
