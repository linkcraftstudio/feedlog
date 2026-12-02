import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getOrgMemberRole, requireOrgMember, requireOrgOwner, requireOrgPermission } from '../server/utils/auth.ts'
import { guardSsoAuthRequest } from '../server/utils/sso-auth-guard.ts'

function portalSession(orgId = 'one') {
  return {
    session: { id: 'session', ssoOrgId: orgId },
    // Same global user/email as an existing organization owner. This models
    // findOrCreateSsoUser resolving the JWT identity onto the owner's row.
    user: { id: 'existing-owner', email: 'owner@example.com', isAnonymous: false },
    orgList: [{ orgId, role: 'owner' }],
  }
}

function event(path: string, orgId = 'one') {
  return { path, headers: new Headers(), context: { orgId, orgSlug: orgId } } as never
}

test('an existing owner matched by email receives no staff role through portal SSO', async (t) => {
  const limit = t.mock.fn(async () => [{ suspendedAt: null as Date | null }])
  Object.assign(globalThis, {
    useDB: () => ({ select: () => ({ from: () => ({ where: () => ({ limit }) }) }) }),
  })
  assert.equal(await getOrgMemberRole(portalSession() as never, 'one'), null)
  assert.equal(limit.mock.callCount(), 0)
  const localSession = {
    session: { id: 'local', ssoOrgId: null },
    user: { id: 'user', isAnonymous: false },
    orgList: [{ orgId: 'one', role: 'manager' }],
  } as never
  assert.equal(await getOrgMemberRole(localSession, 'one'), 'manager')
  limit.mock.mockImplementation(async () => [{ suspendedAt: new Date() }])
  assert.equal(await getOrgMemberRole(localSession, 'one'), null)
})

test('an existing owner matched by email cannot pass any staff API authorization helper', async () => {
  let permissionChecked = false
  Object.assign(globalThis, {
    auth: { api: {
      getSession: async () => portalSession(),
      hasPermission: async () => {
        permissionChecked = true
        return { success: true, error: null }
      },
    } },
    createError: (input: Record<string, unknown>) => Object.assign(new Error(String(input.message)), input),
  })

  for (const authorize of [
    () => requireOrgMember(event('/api/admin/posts')),
    () => requireOrgPermission(event('/api/admin/posts'), { feedlog: ['moderate'] }),
    () => requireOrgOwner(event('/api/developer/sso/secrets')),
  ]) {
    await assert.rejects(
      authorize,
      (error: Error & { statusCode?: number, data?: { code?: string } }) => {
        assert.equal(error.statusCode, 403)
        assert.equal(error.data?.code, 'LOCAL_AUTH_REQUIRED')
        return true
      },
    )
  }
  assert.equal(permissionChecked, false, 'SSO must be rejected before Better Auth evaluates owner permissions')
})

test('an existing owner matched by email cannot call Better Auth organization or admin routes', async () => {
  Object.assign(globalThis, {
    auth: { api: { getSession: async () => portalSession() } },
    createError: (input: Record<string, unknown>) => Object.assign(new Error(String(input.message)), input),
  })

  for (const path of [
    '/api/auth/organization/list-members',
    '/api/auth/organization/accept-invitation',
    '/api/auth/admin/list-users',
  ]) {
    await assert.rejects(
      () => guardSsoAuthRequest(event(path), new Request(`https://one.example.com${path}`)),
      (error: Error & { statusCode?: number, data?: { code?: string } }) => {
        assert.equal(error.statusCode, 403)
        assert.equal(error.data?.code, 'LOCAL_AUTH_REQUIRED')
        return true
      },
    )
  }
})

test('portal session discovery remains host-bound while local sessions are unchanged', async () => {
  Object.assign(globalThis, {
    auth: { api: { getSession: async () => portalSession() } },
    createError: (input: Record<string, unknown>) => Object.assign(new Error(String(input.message)), input),
  })
  assert.equal(await guardSsoAuthRequest(event('/api/auth/get-session'), new Request('https://one.example.com/api/auth/get-session')), false)
  assert.equal(await guardSsoAuthRequest(event('/api/auth/get-session', 'two'), new Request('https://two.example.com/api/auth/get-session')), true)
  // A portal session may switch to a real dashboard identity through any
  // existing local method; these routes must remain untouched by the guard.
  for (const path of ['/api/auth/sign-in/email', '/api/auth/sign-in/social', '/api/auth/sign-up/email']) {
    assert.equal(await guardSsoAuthRequest(event(path), new Request(`https://one.example.com${path}`)), false)
  }

  ;(globalThis as { auth?: unknown }).auth = { api: { getSession: async () => ({
    session: { id: 'local', ssoOrgId: null },
    user: { id: 'user', isAnonymous: false },
  }) } }
  assert.equal(await guardSsoAuthRequest(event('/api/auth/organization/list-members'), new Request('https://one.example.com/api/auth/organization/list-members')), false)
  assert.equal(await guardSsoAuthRequest(event('/api/auth/organization/accept-invitation'), new Request('https://one.example.com/api/auth/organization/accept-invitation')), false)
})

test('dashboard entry requests local login and admits an existing local member', async () => {
  let currentSession: unknown = null
  let onboardingResolved = false
  Object.assign(globalThis, {
    defineNuxtRouteMiddleware: (handler: () => unknown) => handler,
    useAuthSession: async () => ({ data: { value: currentSession } }),
    navigateTo: (target: unknown) => target,
    useLocalePath: () => (path: string) => `/zh${path === '/' ? '' : path}`,
    useDashboardAccess: () => ({
      canVisit: () => true,
      entry: { value: '/dashboard' },
      notifyDenied: () => {},
    }),
    resolveOnboardingStatus: async () => { onboardingResolved = true },
  })
  const middleware = (await import('../app/middleware/admin.ts')).default as unknown as (
    to: { path: string, fullPath: string },
    from: { path: string, matched: unknown[] },
  ) => Promise<unknown>
  const to = { path: '/zh/dashboard/settings/portal', fullPath: '/zh/dashboard/settings/portal?tab=auth' }
  const from = { path: '/zh', matched: [] }
  const localLogin = {
    path: '/zh',
    query: {
      dashboard_login: '1',
      dashboard_return: '/zh/dashboard/settings/portal?tab=auth',
    },
  }

  assert.deepEqual(await middleware(to, from), localLogin)
  currentSession = { session: { id: 'guest' }, user: { id: 'guest', isAnonymous: true } }
  assert.deepEqual(await middleware(to, from), localLogin)
  currentSession = portalSession()
  assert.deepEqual(await middleware(to, from), localLogin)
  currentSession = {
    session: { id: 'local', ssoOrgId: null },
    user: { id: 'staff' },
    orgList: [{ orgId: 'one', role: 'manager' }],
  }
  assert.equal(await middleware(to, from), undefined)
  assert.equal(onboardingResolved, true)
})
