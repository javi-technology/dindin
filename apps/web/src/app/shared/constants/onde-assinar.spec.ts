import { ONDE_ASSINAR } from './onde-assinar';

// Sem a Stripe (issue #616), o web não vende assinatura: os paywalls dizem
// onde ela é feita, com a mesma frase em todos.
describe('ONDE_ASSINAR', () => {
  it('deve indicar o app DinDin nas lojas como caminho para assinar', () => {
    expect(ONDE_ASSINAR).toBe(
      'A assinatura é feita pelo app DinDin, na App Store ou no Google Play.',
    );
  });
});
