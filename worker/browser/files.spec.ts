import { expect, test } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

test('worker infrastructure: offline Chrome reads and downloads a binary file under a Chinese path', async ({ page }, info) => {
  const folder = info.outputPath('測試資料')
  const name = '二進位樣本.bin'
  const bytes = Buffer.from([0x00, 0x01, 0x0a, 0x0d, 0x7f, 0x80, 0xfe, 0xff])
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, name), bytes)

  // A synthetic page exercises the worker only. No product code or user data is loaded.
  await page.setContent(`
    <meta charset="utf-8">
    <label>選取檔案 <input type="file"></label>
    <output></output>
    <a hidden>下載</a>
    <script>
      document.querySelector('input').onchange = async event => {
        const file = event.target.files[0]
        const data = new Uint8Array(await file.arrayBuffer())
        document.querySelector('output').textContent = file.name + ' ' + data.join(',')
        const link = document.querySelector('a')
        link.download = file.name
        link.href = URL.createObjectURL(new Blob([data], {type: 'application/octet-stream'}))
        link.hidden = false
      }
    </script>
  `)
  await page.getByLabel('選取檔案').setInputFiles(join(folder, name))
  await expect(page.getByRole('status')).toHaveText(`${name} ${bytes.join(',')}`)

  const pending = page.waitForEvent('download')
  await page.getByRole('link', { name: '下載' }).click()
  const download = await pending
  expect(download.suggestedFilename()).toBe(name)
  const saved = join(folder, '下載結果.bin')
  await download.saveAs(saved)
  expect(await readFile(saved)).toEqual(bytes)
})
