// Dynamic import — webpack bu faylni bundle qilmaydi (webpackIgnore).
// @anthropic-ai/sdk runtime'da yuklanadi (Docker image ichida npm install orqali).

const PROMPT =
  "This image contains a math expression written in Uzbek words using Cyrillic script, " +
  "overlaid with colored diagonal lines. Read the text carefully through the noise and compute the result. " +
  "Reply with ONLY the final integer number, nothing else.";

export class VisionCaptchaSolver {
  private model: string;

  constructor(model = 'claude-sonnet-5') {
    this.model = model;
  }

  async solve(imageBuffer: Buffer, retries = 2): Promise<string | null> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let AnthropicClass: any;
    try {
      const mod = await import(/* webpackIgnore: true */ '@anthropic-ai/sdk');
      AnthropicClass = (mod as any).default ?? mod;
    } catch {
      return null;
    }

    const client = new AnthropicClass({ apiKey });
    const b64 = imageBuffer.toString('base64');

    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 1500 * attempt));

      try {
        const res = await client.messages.create({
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

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const textBlock = res.content.find((b: any) => b.type === 'text');
        if (!textBlock) continue;

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const m = (textBlock as any).text.trim().match(/^-?\d+/);
        if (m) return m[0];
      } catch {
        // retry
      }
    }

    return null;
  }
}
