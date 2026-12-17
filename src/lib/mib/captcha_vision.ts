import fs from 'fs';
import path from 'path';

const PROMPT =
  'This image contains a math expression written in Uzbek words using Cyrillic script, ' +
  'e.g. "ўн беш + тўрт" or "йигирма бир - саккиз" or "ўттиз икки - етти". ' +
  'Ignore any decorative colored diagonal lines, noise, or small random Arabic digits in the background. ' +
  'Read the Uzbek Cyrillic words and operator (+ or -), compute the result, and ' +
  'reply with ONLY the final integer number, nothing else.';

export class VisionCaptchaSolver {
  private model: string;

  constructor(model = 'claude-haiku-4-5-20251001') {
    this.model = model;
  }

  private logError(entry: Record<string, unknown>) {
    try {
      const dir = path.join(process.cwd(), 'data');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const line = JSON.stringify({ ts: new Date().toISOString(), model: this.model, ...entry }) + '\n';
      fs.appendFileSync(path.join(dir, 'vision_errors.jsonl'), line);
    } catch {
      /* ignore file write errors */
    }
  }

  async solve(imageBuffer: Buffer, retries = 2): Promise<string | null> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return null;

    const b64 = imageBuffer.toString('base64');

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 1200 * attempt));

      try {
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: this.model,
            max_tokens: 512,
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: 'image/png',
                      data: b64,
                    },
                  },
                  { type: 'text', text: PROMPT },
                ],
              },
            ],
          }),
          signal: AbortSignal.timeout(15000),
        });

        if (!res.ok) {
          const errBody = await res.text().catch(() => '');
          console.warn(`[VisionCaptcha] HTTP ${res.status} (attempt ${attempt + 1}/${retries + 1}): ${errBody.slice(0, 200)}`);
          this.logError({ reason: 'http_error', status: res.status, attempt: attempt + 1, detail: errBody.slice(0, 500) });
          // Do not retry on auth or invalid request errors
          if (res.status === 401 || res.status === 403 || res.status === 400) return null;
          continue;
        }

        const data = (await res.json()) as {
          content?: Array<{ type?: string; text?: string }>;
          stop_reason?: string;
        };
        const textBlock = data.content?.find((b) => b.type === 'text' && typeof b.text === 'string');
        if (!textBlock?.text) {
          console.warn(`[VisionCaptcha] Bo'sh javob (attempt ${attempt + 1}/${retries + 1}, stop=${data.stop_reason ?? '?'})`);
          this.logError({ reason: 'empty_text', attempt: attempt + 1, stop_reason: data.stop_reason ?? null });
          continue;
        }

        const m = textBlock.text.trim().match(/-?\d+/);
        if (m) {
          const n = parseInt(m[0], 10);
          if (!Number.isNaN(n) && n >= 0 && n <= 99) return String(n);
        }
        console.warn(`[VisionCaptcha] Son topilmadi: "${textBlock.text.trim().slice(0, 60)}"`);
        this.logError({ reason: 'invalid_number', attempt: attempt + 1, raw: textBlock.text.trim().slice(0, 200) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[VisionCaptcha] Xato (attempt ${attempt + 1}/${retries + 1}): ${msg}`);
        this.logError({ reason: 'exception', attempt: attempt + 1, detail: msg });
      }
    }

    return null;
  }
}
