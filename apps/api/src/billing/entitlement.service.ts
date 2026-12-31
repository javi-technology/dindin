import { subscriptionDocument } from '../firestore/paths';
import { isBillingEnabled } from './billing-mode';
import {
  Entitlement,
  PublicSubscription,
  SubscriptionStatus,
  UserSubscription,
} from 'dindin-shared-types';

export const NO_SUBSCRIPTION: UserSubscription = {
  status: 'none',
  plan: null,
  interval: null,
  provider: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  updatedAt: new Date(0).toISOString(),
};

export function subscriptionDoc(uid: string) {
  return subscriptionDocument(uid);
}

/**
 * Documento como está gravado no Firestore. Os gravados pela cobrança que saiu
 * do DinDin na issue #616 trazem um provedor fora do contrato, o id do
 * cliente nele e campos que a API não lê mais.
 */
export type StoredSubscription = Omit<UserSubscription, 'provider'> & {
  provider: string | null;
  providerCustomerId?: string;
};

export async function getSubscription(uid: string): Promise<UserSubscription> {
  const snapshot = await subscriptionDoc(uid).get();
  if (!snapshot.exists) return NO_SUBSCRIPTION;
  return resolveSubscription({
    ...NO_SUBSCRIPTION,
    ...(snapshot.data() as Partial<StoredSubscription>),
  });
}

const IN_FORCE: SubscriptionStatus[] = ['active', 'trialing', 'past_due'];

const PROVIDERS: NonNullable<UserSubscription['provider']>[] = [
  'manual',
  'apple',
  'google',
];

function isKnownProvider(
  provider: StoredSubscription['provider'],
): provider is UserSubscription['provider'] {
  return (
    provider === null ||
    PROVIDERS.includes(provider as NonNullable<UserSubscription['provider']>)
  );
}

/** Só os campos do contrato: o que a API não lê mais fica no documento. */
function contractFields(
  doc: StoredSubscription,
): Omit<UserSubscription, 'provider'> {
  return {
    status: doc.status,
    plan: doc.plan,
    interval: doc.interval,
    ...(doc.providerSubscriptionId
      ? { providerSubscriptionId: doc.providerSubscriptionId }
      : {}),
    ...(typeof doc.providerEventCreated === 'number'
      ? { providerEventCreated: doc.providerEventCreated }
      : {}),
    currentPeriodEnd: doc.currentPeriodEnd,
    cancelAtPeriodEnd: doc.cancelAtPeriodEnd,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Lê o documento gravado como assinatura do contrato.
 *
 * A cobrança pelo site saiu do DinDin (issue #616), sem assinante ativo: o
 * documento com o provedor dela, que o contrato não tem mais, vale como
 * assinatura encerrada e sem provedor, e o estado dela guardado sob uma
 * concessão manual (#171) é ignorado. A exceção é o checkout abandonado de
 * antes da #173, que gravava esse provedor sobre uma concessão manual: sem
 * `providerSubscriptionId`, que só a confirmação do pagamento gravava, o doc
 * `active`/`trialing` com cliente é a concessão manual original.
 */
export function resolveSubscription(doc: StoredSubscription): UserSubscription {
  const fields = contractFields(doc);
  if (isKnownProvider(doc.provider)) {
    const subscription = { ...fields, provider: doc.provider };
    return { ...subscription, status: effectiveStatusOf(subscription) };
  }

  const abandonedCheckout =
    !!doc.providerCustomerId &&
    !doc.providerSubscriptionId &&
    (doc.status === 'active' || doc.status === 'trialing');
  if (abandonedCheckout) return { ...fields, provider: 'manual' };

  const {
    providerSubscriptionId: _id,
    providerEventCreated: _created,
    ...rest
  } = fields;
  return {
    ...rest,
    status: IN_FORCE.includes(rest.status) ? 'canceled' : rest.status,
    provider: null,
  };
}

export function toPublicSubscription(
  subscription: UserSubscription,
): PublicSubscription {
  return {
    status: subscription.status,
    plan: subscription.plan,
    interval: subscription.interval,
    currentPeriodEnd: subscription.currentPeriodEnd,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  };
}

/** Assinatura vigente: a compra nas lojas não abre uma segunda por cima. */
export function isInForce(subscription: UserSubscription): boolean {
  return IN_FORCE.includes(effectiveStatus(subscription));
}

/**
 * Status considerado pela compra nas lojas e pelo `GET /api/me`: concessão `manual`
 * expirada equivale a `canceled` (o documento continua `active`).
 */
export function effectiveStatus(
  subscription: UserSubscription,
  now: Date = new Date(),
): SubscriptionStatus {
  const ended =
    subscription.currentPeriodEnd !== null &&
    new Date(subscription.currentPeriodEnd).getTime() <= now.getTime();
  // Concessão manual sem data não expira; assinatura de loja sem data não vale
  // (#405): a data é o que a loja confirmou ter sido pago.
  const expired =
    (subscription.provider === 'manual' && ended) ||
    (isStoreProvider(subscription.provider) &&
      (ended || subscription.currentPeriodEnd === null));
  if (
    expired &&
    (subscription.status === 'active' || subscription.status === 'trialing')
  ) {
    return 'canceled';
  }
  return effectiveStatusOf(subscription);
}

/**
 * Sem provedor, ninguém garante a vigência (issue #616): status em vigor vale
 * como `canceled`. Antes, `null` só aparecia com `status: 'none'`.
 */
function effectiveStatusOf(subscription: UserSubscription): SubscriptionStatus {
  return subscription.provider === null &&
    IN_FORCE.includes(subscription.status)
    ? 'canceled'
    : subscription.status;
}

/** App Store e Google Play: o acesso dura até o fim do período confirmado. */
export function isStoreProvider(
  provider: UserSubscription['provider'] | undefined,
): provider is 'apple' | 'google' {
  return provider === 'apple' || provider === 'google';
}

/** Recursos que o plano básico (e o admin) libera. */
const BASIC_PLAN_ENTITLEMENTS: Entitlement[] = ['ai', 'projections'];

/**
 * Todo entitlement do plano básico é liberado quando a assinatura está
 * `trialing`/`active`, ou `past_due` ainda dentro do período pago (carência
 * até `currentPeriodEnd`), ou o usuário é admin. Concessões `manual` expiram
 * em `currentPeriodEnd` (`null` = sem validade).
 *
 * Responde também "a concessão ainda vale?" à compra nas lojas e à
 * concessão do admin, e por isso **não** considera a
 * cobrança desligada (#594): quem libera o acesso gratuito é
 * [hasEntitlement] e [listEntitlements].
 */
export function isEntitled(
  subscription: UserSubscription,
  entitlement: Entitlement,
  isAdmin = false,
  now: Date = new Date(),
): boolean {
  if (isAdmin) return true;
  if (!BASIC_PLAN_ENTITLEMENTS.includes(entitlement)) return false;
  // Fail-closed (issue #616): sem provedor, nada garante a vigência.
  if (subscription.provider === null) return false;

  const withinPeriod =
    subscription.currentPeriodEnd !== null &&
    new Date(subscription.currentPeriodEnd).getTime() > now.getTime();

  switch (subscription.status) {
    case 'trialing':
    case 'active':
      // Loja vence no fim do período, mesmo que a notificação de expiração
      // nunca chegue (#405). Manual sem data não expira.
      if (isStoreProvider(subscription.provider)) return withinPeriod;
      return (
        subscription.provider === 'manual' &&
        (subscription.currentPeriodEnd === null || withinPeriod)
      );
    case 'past_due':
      return withinPeriod;
    default:
      return false;
  }
}

export async function hasEntitlement(
  uid: string,
  entitlement: Entitlement,
  isAdmin = false,
): Promise<boolean> {
  if (isAdmin) return true;
  if (freeAccess(entitlement)) return true;
  const subscription = await getSubscription(uid);
  return isEntitled(subscription, entitlement, isAdmin);
}

export function listEntitlements(
  subscription: UserSubscription,
  isAdmin = false,
): Entitlement[] {
  return BASIC_PLAN_ENTITLEMENTS.filter(
    (e) => freeAccess(e) || isEntitled(subscription, e, isAdmin),
  );
}

/** Com a cobrança desligada (#594), o plano básico inteiro é de todos. */
function freeAccess(entitlement: Entitlement): boolean {
  return !isBillingEnabled() && BASIC_PLAN_ENTITLEMENTS.includes(entitlement);
}
