import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, DELETE_PATH } from '../dsh-session-delete/index.js'

for (const [role, method, status] of [['member','POST',403],['owner','GET',405],['owner','POST',415]]) {
  test('delete gate: ' + role + ' ' + method + ' → ' + status, async () => {
    let route
    apply({ effect: fn => fn(), webServer: { register(entry) { route = entry } } })
    assert.equal(route.path, DELETE_PATH)
    assert.equal(route.auth, 'required')
    const response = { writeHead(code) { this.status = code }, end() {} }
    await route.handler({ method, headers: {} }, response, { principal: { kind: role } })
    assert.equal(response.status, status)
  })
}
