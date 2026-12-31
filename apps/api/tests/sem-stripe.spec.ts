import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';

// ---------------------------------------------------------------------------
// Stripe removida da API (issue #616)
//
// Com a cobrança desligada (#594) e sem assinante ativo na Stripe, o código,
// a dependência, as rotas e a configuração dela saem do repositório. É o que
// permite apagar STRIPE_SECRET_KEY e STRIPE_WEBHOOK_SECRET do Secret Manager
// sem derrubar a function `api`, que declarava os dois segredos e não subia
// sem eles.
// ---------------------------------------------------------------------------

const raiz = join(__dirname, '..', '..', '..');
const ler = (...partes: string[]): string =>
  readFileSync(join(raiz, ...partes), 'utf-8');

function arquivos(dir: string, extensao: string): string[] {
  return readdirSync(dir).flatMap((nome) => {
    const caminho = join(dir, nome);
    if (statSync(caminho).isDirectory()) return arquivos(caminho, extensao);
    return nome.endsWith(extensao) ? [caminho] : [];
  });
}

describe('Stripe removida da API (#616)', () => {
  it('nenhum arquivo do código da API deve citar a Stripe', () => {
    const comStripe = arquivos(join(raiz, 'apps', 'api', 'src'), '.ts')
      .filter((arquivo) => /stripe/i.test(readFileSync(arquivo, 'utf-8')))
      .map((arquivo) => arquivo.slice(raiz.length + 1));

    expect(comStripe).toEqual([]);
  });

  it('o web não deve citar a Stripe nem a página de assinatura', () => {
    // A política de privacidade continua citando a Stripe como processador de
    // pagamento de quem assinou: mudar o texto legal é decisão à parte.
    const privacidade = join('features', 'privacy', 'privacy.component.html');
    const web = join(raiz, 'apps', 'web', 'src');
    const ofensores = [...arquivos(web, '.ts'), ...arquivos(web, '.html')]
      // Os testes do web registram a remoção, e por isso citam a Stripe.
      .filter((arquivo) => !arquivo.endsWith('.spec.ts'))
      .filter((arquivo) => !arquivo.endsWith(privacidade))
      .filter((arquivo) => {
        const conteudo = readFileSync(arquivo, 'utf-8');
        return /stripe/i.test(conteudo) || conteudo.includes('/assinatura');
      })
      .map((arquivo) => arquivo.slice(raiz.length + 1));

    expect(ofensores).toEqual([]);
  });

  it('não deve depender do SDK da Stripe', () => {
    const pacote = JSON.parse(ler('apps', 'api', 'package.json'));
    const lock = JSON.parse(ler('package-lock.json'));

    expect({
      ...pacote.dependencies,
      ...pacote.devDependencies,
    }).not.toHaveProperty('stripe');
    expect(lock.packages).not.toHaveProperty(['node_modules/stripe']);
    expect(lock.packages).not.toHaveProperty(['apps/api/node_modules/stripe']);
  });

  it.each([
    ['.env.example', () => ler('apps', 'api', '.env.example')],
    ['workflow de CI/CD', () => ler('.github', 'workflows', 'ci-cd.yml')],
  ])('não deve configurar a Stripe (%s)', (_nome, conteudo) => {
    expect(conteudo()).not.toMatch(/stripe/i);
    // Só servia aos redirects do checkout e do portal da Stripe.
    expect(conteudo()).not.toContain('APP_BASE_URL');
  });

  describe('openapi/dindin.yaml', () => {
    const descricao = parse(ler('openapi', 'dindin.yaml')) as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, { enum?: string[] }> };
      'x-incompatible-changes': string[];
    };

    it.each([
      '/api/billing/webhook',
      '/api/billing/checkout-session',
      '/api/billing/portal-session',
    ])('não deve descrever a rota %s', (rota) => {
      expect(descricao.paths).not.toHaveProperty([rota]);
    });

    it.each([
      'StripeSubscriptionState',
      'CheckoutSessionRequest',
      'CheckoutSessionResponse',
      'PortalSessionResponse',
    ])('não deve ter o schema %s', (schema) => {
      expect(descricao.components.schemas).not.toHaveProperty([schema]);
    });

    it('não deve ter a Stripe entre os provedores de assinatura', () => {
      expect(descricao.components.schemas.SubscriptionProvider.enum).toEqual([
        'manual',
        'apple',
        'google',
      ]);
    });

    it('fora do registro de mudanças incompatíveis, não deve citar a Stripe', () => {
      const { 'x-incompatible-changes': _registro, ...resto } = descricao;
      expect(JSON.stringify(resto)).not.toMatch(/stripe/i);
    });

    it('deve registrar a remoção das rotas como mudança incompatível', () => {
      expect(
        descricao['x-incompatible-changes'].some((entrada) =>
          entrada.startsWith('issue #616:'),
        ),
      ).toBe(true);
    });
  });
});
