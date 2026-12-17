import { VisionCaptchaSolver } from './mib/captcha_vision';

/** Billing.sud.uz invoice challenge solver; kept separate from the MIB solver. */
export class InvoiceCaptchaVision extends VisionCaptchaSolver {
  constructor() {
    super('claude-haiku-4-5-20251001');
  }
}
