import request from 'supertest';

const verifyIdTokenMock = jest.fn();
const subscriptionGetMock = jest.fn();

jest.mock('firebase-admin/app', () => ({
  initializeApp: jest.fn(),
}));

jest.mock('firebase-admin/auth', () => ({
  getAuth: jest.fn(() => ({ verifyIdToken: verifyIdTokenMock })),
}));

jest.mock('firebase-admin/firestore', () => ({
  ...jest.requireActual('firebase-admin/firestore'),
  getFirestore: jest.fn(() => ({
    collection: jest.fn(() => ({
      doc: jest.fn(() => ({
        collection: jest.fn(() => ({
          doc: jest.fn(() => ({ get: subscriptionGetMock })),
        })),
      })),
    })),
  })),
}));

jest.mock('firebase-admin/storage', () => ({
  getStorage: jest.fn(),
}));

// Sem nenhum segredo da Stripe no ambiente: a API precisa subir e atender
// sem eles, porque serão apagados do Secret Manager depois do deploy (#616).
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_WEBHOOK_SECRET;
delete process.env.STRIPE_PRICE_BASIC_MONTHLY;
delete process.env.STRIPE_PRICE_BASIC_YEARLY;

import { app } from '../../src/index';

const FUTURE = '2999-01-01T00:00:00.000Z';

/**
 * Stripe removida da API (issue #616). A suíte roda com a cobrança ligada
 * (`tests/setup-env.js`), o modo em que uma assinatura gravada ainda daria
 * acesso.
 */
describe('API sem a Stripe (#616)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    verifyIdTokenMock.mockResolvedValue({ uid: 'user-1' });
    subscriptionGetMock.mockResolvedValue({ exists: false });
  });

  it('deve subir e responder ao health sem os segredos da Stripe', async () => {
    const response = await request(app).get('/api/health');

    expect(response.status).toBe(200);
  });

  it.each([
    '/api/billing/webhook',
    '/api/billing/checkout-session',
    '/api/billing/portal-session',
  ])('POST %s deve responder 404', async (rota) => {
    const response = await request(app)
      .post(rota)
      .send({ interval: 'month' })
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(404);
  });

  it('o webhook da Stripe deve deixar de ser público', async () => {
    const response = await request(app)
      .post('/api/billing/webhook')
      .set('stripe-signature', 't=1,v1=assinatura')
      .send({ id: 'evt_1' });

    expect(response.status).toBe(401);
  });

  it('GET /api/me deve tratar a assinatura Stripe gravada como não vigente', async () => {
    subscriptionGetMock.mockResolvedValue({
      exists: true,
      data: () => ({
        status: 'active',
        plan: 'basic',
        interval: 'month',
        provider: 'stripe',
        providerCustomerId: 'cus_1',
        providerSubscriptionId: 'sub_1',
        currentPeriodEnd: FUTURE,
        cancelAtPeriodEnd: false,
        updatedAt: '2026-09-01T00:00:00.000Z',
      }),
    });

    const response = await request(app)
      .get('/api/me')
      .set('Authorization', 'Bearer token');

    expect(response.status).toBe(200);
    expect(response.body.subscription.status).toBe('canceled');
    expect(response.body.entitlements).toEqual([]);
  });
});
