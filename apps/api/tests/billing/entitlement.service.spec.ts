import { UserSubscription } from 'dindin-shared-types';

const getMock = jest.fn();
jest.mock('firebase-admin/firestore', () => ({
  ...jest.requireActual('firebase-admin/firestore'),
  getFirestore: jest.fn(() => ({
    collection: jest.fn(() => ({
      doc: jest.fn(() => ({
        collection: jest.fn(() => ({
          doc: jest.fn(() => ({ get: getMock })),
        })),
      })),
    })),
  })),
}));

import {
  effectiveStatus,
  getSubscription,
  hasEntitlement,
  isEntitled,
  listEntitlements,
  NO_SUBSCRIPTION,
  resolveSubscription,
  StoredSubscription,
  toPublicSubscription,
} from '../../src/billing/entitlement.service';

const NOW = new Date('2026-09-08T12:00:00Z');
const FUTURE = '2026-09-20T00:00:00.000Z';
const PAST = '2026-09-01T00:00:00.000Z';

function sub(partial: Partial<UserSubscription>): UserSubscription {
  return {
    ...NO_SUBSCRIPTION,
    plan: 'basic',
    interval: 'month',
    provider: 'manual',
    ...partial,
  };
}

describe('entitlement.service – isEntitled', () => {
  it.each(['active', 'trialing'] as const)(
    'deve liberar ai com status %s',
    (status) => {
      expect(isEntitled(sub({ status }), 'ai', false, NOW)).toBe(true);
    },
  );

  it.each(['none', 'canceled'] as const)(
    'deve negar ai com status %s',
    (status) => {
      expect(isEntitled(sub({ status }), 'ai', false, NOW)).toBe(false);
    },
  );

  it('deve liberar ai em past_due dentro da carência', () => {
    expect(
      isEntitled(
        sub({ status: 'past_due', currentPeriodEnd: FUTURE }),
        'ai',
        false,
        NOW,
      ),
    ).toBe(true);
  });

  it('deve negar ai em past_due fora da carência', () => {
    expect(
      isEntitled(
        sub({ status: 'past_due', currentPeriodEnd: PAST }),
        'ai',
        false,
        NOW,
      ),
    ).toBe(false);
  });

  it('deve negar ai em past_due sem currentPeriodEnd', () => {
    expect(
      isEntitled(
        sub({ status: 'past_due', currentPeriodEnd: null }),
        'ai',
        false,
        NOW,
      ),
    ).toBe(false);
  });

  it('deve liberar ai para admin sem assinatura', () => {
    expect(isEntitled(NO_SUBSCRIPTION, 'ai', true, NOW)).toBe(true);
  });

  describe('concessão manual', () => {
    const manual = (currentPeriodEnd: string | null) =>
      sub({
        status: 'active',
        provider: 'manual',
        interval: null,
        currentPeriodEnd,
      });

    it('deve liberar ai sem validade', () => {
      expect(isEntitled(manual(null), 'ai', false, NOW)).toBe(true);
    });

    it('deve liberar ai dentro da validade', () => {
      expect(isEntitled(manual(FUTURE), 'ai', false, NOW)).toBe(true);
    });

    it('deve negar ai após a validade', () => {
      expect(isEntitled(manual(PAST), 'ai', false, NOW)).toBe(false);
    });
  });
});

describe('entitlement.service – effectiveStatus', () => {
  it('deve tratar concessão manual expirada como canceled', () => {
    expect(
      effectiveStatus(
        sub({ status: 'active', provider: 'manual', currentPeriodEnd: PAST }),
        NOW,
      ),
    ).toBe('canceled');
  });

  it.each([
    [
      'manual sem validade',
      { provider: 'manual' as const, currentPeriodEnd: null },
    ],
    [
      'manual vigente',
      { provider: 'manual' as const, currentPeriodEnd: FUTURE },
    ],
  ])('deve manter o status para %s', (_label, partial) => {
    expect(effectiveStatus(sub({ status: 'active', ...partial }), NOW)).toBe(
      'active',
    );
  });
});

// A Stripe saiu da API (issue #616). Documentos gravados enquanto ela existia
// continuam no Firestore e são lidos como assinatura não vigente, sem o
// provedor que o contrato deixou de ter.
describe('entitlement.service – resolveSubscription (docs da Stripe, #616)', () => {
  const stripeDoc = (partial: Partial<StoredSubscription> = {}) =>
    ({
      ...NO_SUBSCRIPTION,
      status: 'active',
      plan: 'basic',
      interval: 'month',
      provider: 'stripe',
      providerCustomerId: 'cus_1',
      providerSubscriptionId: 'sub_1',
      currentPeriodEnd: FUTURE,
      ...partial,
    }) as StoredSubscription;

  it.each(['active', 'trialing', 'past_due'] as const)(
    'deve tratar a assinatura Stripe %s como cancelada, sem provedor',
    (status) => {
      const resolved = resolveSubscription(stripeDoc({ status }));

      expect(resolved.status).toBe('canceled');
      expect(resolved.provider).toBeNull();
      expect(isEntitled(resolved, 'ai', false, NOW)).toBe(false);
      expect(listEntitlements(resolved)).toEqual([]);
    },
  );

  it.each(['none', 'canceled'] as const)(
    'deve manter o status %s da assinatura Stripe, sem provedor',
    (status) => {
      const resolved = resolveSubscription(stripeDoc({ status }));

      expect(resolved.status).toBe(status);
      expect(resolved.provider).toBeNull();
    },
  );

  it('deve descartar os ids e o estado guardado da Stripe', () => {
    const resolved = resolveSubscription(
      stripeDoc({
        providerEventCreated: 1,
        stripe: { status: 'active' },
      } as Partial<StoredSubscription>),
    );

    expect(resolved).not.toHaveProperty('providerCustomerId');
    expect(resolved).not.toHaveProperty('providerSubscriptionId');
    expect(resolved).not.toHaveProperty('providerEventCreated');
    expect(resolved).not.toHaveProperty('stripe');
  });

  it('deve ignorar a Stripe guardada sob concessão manual vencida', () => {
    const resolved = resolveSubscription({
      ...NO_SUBSCRIPTION,
      status: 'active',
      plan: 'basic',
      provider: 'manual',
      currentPeriodEnd: PAST,
      stripe: { status: 'active', currentPeriodEnd: FUTURE },
    } as StoredSubscription);

    expect(resolved.provider).toBe('manual');
    expect(resolved).not.toHaveProperty('stripe');
    expect(effectiveStatus(resolved, NOW)).toBe('canceled');
    expect(isEntitled(resolved, 'ai', false, NOW)).toBe(false);
  });

  it('deve manter a concessão manual vigente', () => {
    const doc = sub({
      status: 'active',
      provider: 'manual',
      currentPeriodEnd: FUTURE,
    });

    expect(resolveSubscription(doc)).toEqual(doc);
  });

  // Antes da #173, abrir o checkout gravava `provider: 'stripe'` sobre uma
  // concessão manual; sem `providerSubscriptionId`, o doc ativo é a concessão.
  describe('concessão manual marcada como Stripe por checkout abandonado (#173)', () => {
    const abandoned = (partial: Partial<StoredSubscription> = {}) =>
      stripeDoc({
        interval: null,
        providerSubscriptionId: undefined,
        currentPeriodEnd: PAST,
        ...partial,
      });

    it.each(['active', 'trialing'] as const)(
      'deve tratar como concessão manual com status %s',
      (status) => {
        const resolved = resolveSubscription(abandoned({ status }));

        expect(resolved.provider).toBe('manual');
        expect(isEntitled(resolved, 'ai', false, NOW)).toBe(false);
        expect(effectiveStatus(resolved, NOW)).toBe('canceled');
      },
    );

    it('deve manter a concessão manual vigente', () => {
      const resolved = resolveSubscription(
        abandoned({ currentPeriodEnd: FUTURE }),
      );

      expect(resolved.provider).toBe('manual');
      expect(isEntitled(resolved, 'ai', false, NOW)).toBe(true);
    });
  });
});

describe('entitlement.service – getSubscription / hasEntitlement', () => {
  beforeEach(() => getMock.mockReset());

  it('deve devolver status none quando o documento não existe', async () => {
    getMock.mockResolvedValue({ exists: false });

    await expect(getSubscription('user-1')).resolves.toEqual(NO_SUBSCRIPTION);
    await expect(hasEntitlement('user-1', 'ai')).resolves.toBe(false);
  });

  it('deve ler o documento de assinatura e liberar quando active', async () => {
    getMock.mockResolvedValue({
      exists: true,
      data: () => sub({ status: 'active' }),
    });

    const subscription = await getSubscription('user-1');
    expect(subscription.status).toBe('active');
    await expect(hasEntitlement('user-1', 'ai')).resolves.toBe(true);
  });

  it('deve ler a assinatura Stripe gravada como não vigente', async () => {
    getMock.mockResolvedValue({
      exists: true,
      data: () => ({
        ...NO_SUBSCRIPTION,
        status: 'active',
        plan: 'basic',
        provider: 'stripe',
        currentPeriodEnd: '2999-01-01T00:00:00.000Z',
        providerSubscriptionId: 'sub_1',
      }),
    });

    await expect(getSubscription('user-1')).resolves.toEqual(
      expect.objectContaining({ provider: null, status: 'canceled' }),
    );
    await expect(hasEntitlement('user-1', 'ai')).resolves.toBe(false);
  });

  it('deve liberar admin sem consultar o Firestore', async () => {
    await expect(hasEntitlement('admin-1', 'ai', true)).resolves.toBe(true);
    expect(getMock).not.toHaveBeenCalled();
  });
});

describe('entitlement.service – helpers', () => {
  it('toPublicSubscription deve omitir ids do provedor', () => {
    const result = toPublicSubscription(
      sub({
        status: 'active',
        providerSubscriptionId: 'sub_1',
        currentPeriodEnd: FUTURE,
      }),
    );

    expect(result).toEqual({
      status: 'active',
      plan: 'basic',
      interval: 'month',
      currentPeriodEnd: FUTURE,
      cancelAtPeriodEnd: false,
    });
    expect(result).not.toHaveProperty('providerSubscriptionId');
    expect(result).not.toHaveProperty('provider');
  });

  it('listEntitlements deve devolver os entitlements apenas quando liberados', () => {
    expect(listEntitlements(NO_SUBSCRIPTION)).toEqual([]);
    expect(listEntitlements(NO_SUBSCRIPTION, true)).toEqual([
      'ai',
      'projections',
    ]);
    expect(listEntitlements(sub({ status: 'active' }))).toEqual([
      'ai',
      'projections',
    ]);
  });
});

describe('entitlement.service – projections (#262)', () => {
  it.each(['active', 'trialing'] as const)(
    'deve liberar projections com status %s',
    (status) => {
      expect(isEntitled(sub({ status }), 'projections', false, NOW)).toBe(true);
    },
  );

  it.each(['none', 'canceled'] as const)(
    'deve negar projections com status %s',
    (status) => {
      expect(isEntitled(sub({ status }), 'projections', false, NOW)).toBe(
        false,
      );
    },
  );

  it('deve liberar projections em past_due dentro da carência', () => {
    expect(
      isEntitled(
        sub({ status: 'past_due', currentPeriodEnd: FUTURE }),
        'projections',
        false,
        NOW,
      ),
    ).toBe(true);
  });

  it('deve negar projections em past_due fora da carência', () => {
    expect(
      isEntitled(
        sub({ status: 'past_due', currentPeriodEnd: PAST }),
        'projections',
        false,
        NOW,
      ),
    ).toBe(false);
  });

  it('deve negar projections em concessão manual expirada', () => {
    expect(
      isEntitled(
        sub({ status: 'active', provider: 'manual', currentPeriodEnd: PAST }),
        'projections',
        false,
        NOW,
      ),
    ).toBe(false);
  });

  it('deve liberar projections para admin sem assinatura', () => {
    expect(isEntitled(NO_SUBSCRIPTION, 'projections', true, NOW)).toBe(true);
  });
});

// Assinatura de loja vence no fim do período (issue #405): se a notificação de
// expiração falhar ou não chegar, o acesso não pode durar para sempre.
describe('entitlement.service – assinatura de loja', () => {
  it.each(['apple', 'google'] as const)(
    'deve liberar %s dentro do período',
    (provider) => {
      expect(
        isEntitled(
          sub({ status: 'active', provider, currentPeriodEnd: FUTURE }),
          'ai',
          false,
          NOW,
        ),
      ).toBe(true);
    },
  );

  it.each([
    ['período vencido', PAST],
    ['sem data de fim', null],
  ])('deve negar assinatura de loja com %s', (_label, currentPeriodEnd) => {
    expect(
      isEntitled(
        sub({ status: 'active', provider: 'apple', currentPeriodEnd }),
        'projections',
        false,
        NOW,
      ),
    ).toBe(false);
  });

  it('deve tratar assinatura de loja vencida como canceled', () => {
    expect(
      effectiveStatus(
        sub({ status: 'active', provider: 'google', currentPeriodEnd: PAST }),
        NOW,
      ),
    ).toBe('canceled');
  });
});

// Sem provedor não há quem garanta a vigência (issue #616): com a Stripe fora
// do contrato, `provider !== 'manual'` passou a valer para `null`, e um doc
// `active` sem provedor dava acesso permanente.
describe('entitlement.service – sem provedor (fail-closed, #616)', () => {
  const statuses = ['active', 'trialing', 'past_due'] as const;
  const fins = [
    ['sem data', null],
    ['com período futuro', FUTURE],
  ] as const;

  describe.each(statuses)('status %s', (status) => {
    it.each(fins)('deve negar acesso %s', (_label, currentPeriodEnd) => {
      const doc = sub({ status, provider: null, currentPeriodEnd });

      expect(isEntitled(doc, 'ai', false, NOW)).toBe(false);
      expect(isEntitled(doc, 'projections', false, NOW)).toBe(false);
      expect(listEntitlements(doc)).toEqual([]);
    });

    it.each(fins)(
      'deve tratar como canceled %s',
      (_label, currentPeriodEnd) => {
        const doc = sub({ status, provider: null, currentPeriodEnd });

        expect(effectiveStatus(doc, NOW)).toBe('canceled');
        expect(resolveSubscription(doc).status).toBe('canceled');
      },
    );
  });

  it('deve manter o admin com acesso sem provedor', () => {
    expect(
      isEntitled(sub({ status: 'none', provider: null }), 'ai', true, NOW),
    ).toBe(true);
  });

  it('deve manter none e canceled sem provedor como estão', () => {
    expect(
      resolveSubscription(sub({ status: 'none', provider: null })).status,
    ).toBe('none');
    expect(
      resolveSubscription(sub({ status: 'canceled', provider: null })).status,
    ).toBe('canceled');
  });

  describe('acesso que não muda', () => {
    it.each(['apple', 'google'] as const)(
      'deve liberar %s em past_due dentro da carência',
      (provider) => {
        const doc = sub({
          status: 'past_due',
          provider,
          currentPeriodEnd: FUTURE,
        });

        expect(isEntitled(doc, 'ai', false, NOW)).toBe(true);
        expect(effectiveStatus(doc, NOW)).toBe('past_due');
        expect(resolveSubscription(doc)).toEqual(doc);
      },
    );

    it.each(['apple', 'google'] as const)(
      'deve manter %s vigente intacta na leitura',
      (provider) => {
        const doc = sub({
          status: 'active',
          provider,
          currentPeriodEnd: '2999-01-01T00:00:00.000Z',
        });

        expect(resolveSubscription(doc)).toEqual(doc);
        expect(listEntitlements(resolveSubscription(doc))).toEqual([
          'ai',
          'projections',
        ]);
      },
    );

    it('deve manter a concessão manual sem validade', () => {
      const doc = sub({
        status: 'active',
        provider: 'manual',
        currentPeriodEnd: null,
      });

      expect(isEntitled(doc, 'ai', false, NOW)).toBe(true);
      expect(effectiveStatus(doc, NOW)).toBe('active');
    });

    it('deve manter o checkout abandonado da #173 como concessão manual vigente', () => {
      const resolved = resolveSubscription({
        ...NO_SUBSCRIPTION,
        status: 'active',
        plan: 'basic',
        provider: 'stripe',
        providerCustomerId: 'cus_1',
        currentPeriodEnd: FUTURE,
      });

      expect(resolved.provider).toBe('manual');
      expect(effectiveStatus(resolved, NOW)).toBe('active');
      expect(isEntitled(resolved, 'ai', false, NOW)).toBe(true);
    });
  });
});
