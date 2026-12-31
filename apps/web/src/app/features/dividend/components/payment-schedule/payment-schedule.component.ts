import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import {
  PaymentSchedule,
  afterComDateNote,
  scheduleAmount,
  scheduleQuantity,
  soldAfterComDateNote,
} from '../../../../shared/utils/payment-schedule.util';
import {
  formatCurrency,
  formatDate,
} from '../../../../shared/utils/format.util';
import { ONDE_ASSINAR } from '../../../../shared/constants/onde-assinar';

/**
 * Agenda de pagamentos da tela de proventos (issue #311).
 *
 * A agenda chega montada pelo util compartilhado, já com o recorte gratuito
 * aplicado pelo `dividend.component` (#262): aqui só entram os números de
 * quantas datas e quantos ativos ficaram de fora, para o aviso do paywall.
 */
@Component({
  selector: 'app-payment-schedule',
  host: { class: 'block' },
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-schedule.component.html',
})
export class PaymentScheduleComponent {
  /** Onde assinar, já que o web não vende assinatura (issue #616). */
  readonly ondeAssinar = ONDE_ASSINAR;
  readonly schedule = input.required<PaymentSchedule>();
  readonly hiddenDateCount = input(0);
  readonly hiddenWithoutDateCount = input(0);

  formatCurrency = formatCurrency;
  formatDate = formatDate;
  scheduleAmount = scheduleAmount;
  scheduleQuantity = scheduleQuantity;
  afterComDateNote = afterComDateNote;
  soldAfterComDateNote = soldAfterComDateNote;
}
