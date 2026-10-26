// Runner setup: pnpm --dir build/inline-edit-ui add playwright
// Build/start the frontend, then run with UI_TEST_BASE_URL pointing to it.
// All API calls are mocked; this test never reads or writes the real database.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../build/inline-edit-ui/package.json', import.meta.url))
const { chromium } = require('playwright')
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext({ viewport: { width: 1100, height: 1100 } })
const user = { id: 1, role: 'admin', username: 'ui-test', display_name: '测试管理员', is_authenticated: true }
const queries = []
const saves = []
const errors = []
const requests = ['废鼠无荧光', '废鼠', '5xFAD'].map((strain, index) => ({
  id: index + 1, demander: `需求者${index + 1}`, strain, status: '申请中',
  source_room: '江湾发育所', target_room: '东五', age_gender_req: '成年/无要求',
  cage_count: 1, mouse_codes: '', mouse_gender: 'M', request_date: '2026-10-26'
}))
const makeMouse = (id, strain, extra = {}) => ({
  id, mouse_code: `UI${id}`, strain, gender: 'M', age_weeks: 10,
  cage_id: 1, cage_code: 'A1', cage_room: '江湾发育所', status: '在笼', ...extra
})
// The first available mouse is on page 2 when no strain is selected.
const mice = [
  ...Array.from({ length: 500 }, (_, index) => makeMouse(index + 1, 'C57BL/6J', { owner_name: '已领取人' })),
  makeMouse(501, '5xFAD'),
  makeMouse(502, 'C57BL/6J', { gender: 'F' })
]
const assigned = makeMouse(503, '其他品系', {
  assigned_to_request: true, status: '出笼', cage_id: null, cage_room: null,
  assignment_source_room: '原鼠房', assignment_source_cage: 'B1', owner_name: '需求者3'
})
requests[2].mouse_codes = assigned.mouse_code

await context.addInitScript(user => {
  localStorage.setItem('mouse_lab_token', 'ui-test-only')
  localStorage.setItem('mouse_lab_user', JSON.stringify(user))
}, user)
await context.route('**/api/**', async route => {
  const request = route.request()
  const url = new URL(request.url())
  const path = url.pathname
  let json = []
  if (path === '/api/auth/me') json = user
  else if (path === '/api/settings/public') json = { system_name: '候选小鼠测试', transfer_rooms: ['东五'] }
  else if (path === '/api/strains') json = ['5xFAD', 'C57BL/6J', '废鼠', '废鼠无荧光'].map(name => ({ name }))
  else if (path === '/api/cages/rooms') json = [{ name: '江湾发育所', category: '繁育鼠房' }]
  else if (path === '/api/transfer-requests') json = requests
  else if (path.endsWith('/assigned-mice')) json = path.includes('/3/') ? [assigned] : []
  else if (path === '/api/mice') {
    const params = Object.fromEntries(url.searchParams)
    queries.push(params)
    const matching = mice.filter(mouse => !params.strain || mouse.strain === params.strain)
    const offset = (Number(params.page) - 1) * Number(params.page_size)
    json = { total: matching.length, items: matching.slice(offset, offset + Number(params.page_size)) }
  } else if (request.method() === 'PUT' && path.startsWith('/api/transfer-requests/')) {
    saves.push(request.postDataJSON())
    json = { ...requests[0], ...request.postDataJSON() }
  }
  await route.fulfill({ json })
})

const page = await context.newPage()
page.setDefaultTimeout(10000)
page.on('pageerror', error => errors.push(error.message))
const dialog = page.getByRole('dialog', { name: '审批与处理转鼠申请', exact: true })
const panel = dialog.locator('.candidate-panel')
const strainSelect = panel.getByRole('combobox', { name: '候选小鼠品系筛选', exact: true })
const visibleCodes = () => panel.locator('.el-table__body-wrapper .el-table__row .font-mono').allTextContents()

async function loaded() {
  await panel.locator('.el-loading-mask').waitFor({ state: 'hidden' })
}

async function chooseStrain(label) {
  await strainSelect.click()
  const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/mice')
  await page.getByRole('listbox', { name: '候选小鼠品系筛选', exact: true })
    .getByRole('option', { name: label, exact: true }).click()
  await response
  await loaded()
}

async function openRequest(demander) {
  const button = page.locator('.transfer-requests-page .el-table__row').filter({ hasText: demander })
    .getByRole('button', { name: '审批处理', exact: true })
  await button.waitFor({ state: 'visible' })
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/mice'),
    button.click()
  ])
  await loaded()
}

try {
  await page.goto(`${process.env.UI_TEST_BASE_URL || 'http://127.0.0.1:8000'}/transfer-requests`)
  await openRequest('需求者1')
  assert.equal(queries.at(-1).strain, undefined, '废鼠无荧光 defaults to all strains')
  assert.equal(queries.at(-1).page, '2', 'Candidates beyond the first 500 are loaded')
  assert.deepEqual(await visibleCodes(), ['UI501', 'UI502'])

  await chooseStrain('5xFAD')
  assert.equal(queries.at(-1).strain, '5xFAD')
  assert.deepEqual(await visibleCodes(), ['UI501'])
  await panel.locator('.el-table__body-wrapper .el-table__row .el-checkbox').click()
  const codeInput = dialog.getByPlaceholder('可从上方勾选，也可直接输入耳标；多个编号用逗号、空格或换行分隔')
  assert.equal(await codeInput.inputValue(), 'UI501')

  await chooseStrain('不筛选品系')
  assert.equal(queries.at(-1).strain, undefined)
  assert.deepEqual(await visibleCodes(), ['UI501', 'UI502'])
  assert.equal(await codeInput.inputValue(), 'UI501', 'Changing strain retains selected codes')
  assert.equal(await panel.getByRole('checkbox', { checked: true }).count(), 1)

  await dialog.getByRole('button', { name: '确认处理', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(saves[0].strain, '废鼠无荧光', 'Candidate filtering does not change the request strain')
  assert.equal(saves[0].mouse_codes, 'UI501')
  assert.equal(Object.hasOwn(saves[0], 'candidateFilters'), false)

  await openRequest('需求者2')
  assert.equal(queries.at(-1).strain, undefined, '废鼠 still defaults to all strains')
  assert.deepEqual(await visibleCodes(), ['UI501', 'UI502'])
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })

  await openRequest('需求者3')
  assert.equal(queries.at(-1).strain, '5xFAD', 'Ordinary requests default to their strain')
  assert.deepEqual(await visibleCodes(), ['UI501', 'UI503'], 'Assigned mice remain visible across strains/rooms')
  await chooseStrain('C57BL/6J')
  assert.deepEqual(await visibleCodes(), ['UI502', 'UI503'])
  await chooseStrain('不筛选品系')
  assert.deepEqual(await visibleCodes(), ['UI501', 'UI502', 'UI503'])

  const requestStrain = dialog.locator('.el-form-item').filter({ hasText: '小鼠品系' }).getByRole('combobox')
  await requestStrain.click()
  const listboxId = await requestStrain.getAttribute('aria-controls')
  await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/mice'),
    page.locator(`[id="${listboxId}"]`).getByRole('option', { name: '废鼠无荧光', exact: true }).click()
  ])
  await loaded()
  assert.equal(queries.at(-1).strain, undefined, 'Changing the request strain resets its candidate default')
  assert.deepEqual(await visibleCodes(), ['UI501', 'UI502', 'UI503'])
  assert.deepEqual(errors, [])
  console.log('PASS: special/ordinary strain defaults, independent filtering, selection retention, pagination, assigned mice and save payload')
} catch (error) {
  console.error({ errors, pageText: await page.locator('body').innerText() })
  throw error
} finally {
  await browser.close()
}
