import Anthropic from '@anthropic-ai/sdk';

const PROMPT =
  "This image contains a math expression written in Uzbek words using Cyrillic script, " +
  "overlaid with colored diagonal lines. Read the text carefully through the noise and compute the result. " +
  "Reply with ONLY the final integer number, nothing else.";

export class VisionCaptchaSolver {
  private client: Anthropic;
  private model: string;

  constructor(model = 'claude-sonnet-5') {
    this.client = new Anthropic();
    this.model = model;
  }

  async solve(imageBuffer: Buffer, retries = 2): Promise<string | null> {
    const b64 = imageBuffer.toString('base64');

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 1500 * attempt));

      try {
        const res = await this.client.messages.create({
          model: this.model,
          max_tokens: 500,
          messages: [{
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: b64 },
              },
              { type: 'text', text: PROMPT },
            ],
          }],
        });

        const textBlock = res.content.find(b => b.type === 'text');
        if (!textBlock || textBlock.type !== 'text') continue;

        const m = textBlock.text.trim().match(/^-?\d+/);
        if (m) return m[0];
      } catch {
        // retry
      }
    }

    return null;
  }
}
