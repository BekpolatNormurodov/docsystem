import path from 'path';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';

const CHARS = " абвгдеёжзийклмнопрстуфхцчшщъыьэюяўқғҳ0123456789+-=";
const IDX2CHAR: Record<number, string> = {};
for (let i = 0; i < CHARS.length; i++) {
  IDX2CHAR[i + 1] = CHARS[i];
}

const NUMBER_MAP: Record<string, number> = {
  'ноль': 0, 'бир': 1, 'икки': 2, 'уч': 3, 'тўрт': 4, 'турт': 4, 'беш': 5,
  'олти': 6, 'етти': 7, 'саккиз': 8, 'тўққиз': 9, 'туққиз': 9, 'ўн': 10, 'ун': 10,
  'йигирма': 20, 'ўтиз': 30, 'утиз': 30, 'қирқ': 40, 'эллик': 50
};

export class OnnxCaptchaSolver {
  private session: ort.InferenceSession | null = null;

  async init() {
    if (this.session) return;
    const modelPath = path.join(process.cwd(), 'data', 'models', 'mib_crnn.onnx');
    this.session = await ort.InferenceSession.create(modelPath);
  }

  async solve(buffer: Buffer): Promise<number | null> {
    if (!this.session) await this.init();

    try {
      const imageBuffer = await sharp(buffer)
        .resize(256, 48, { fit: 'fill' })
        .grayscale()
        .raw()
        .toBuffer();

      const floatData = new Float32Array(1 * 1 * 48 * 256);
      for (let i = 0; i < imageBuffer.length; i++) {
        floatData[i] = (imageBuffer[i] / 255.0 - 0.5) / 0.5;
      }

      const inputTensor = new ort.Tensor('float32', floatData, [1, 1, 48, 256]);
      const results = await this.session!.run({ input: inputTensor });
      const output = results.output;

      const dims = output.dims;
      const seqLen = dims[1];
      const numClasses = dims[2];
      const data = output.data as Float32Array;

      let recognizedText = '';
      let lastIdx = 0;

      for (let t = 0; t < seqLen; t++) {
        let maxIdx = 0;
        let maxVal = -Infinity;
        for (let c = 0; c < numClasses; c++) {
          const val = data[t * numClasses + c];
          if (val > maxVal) {
            maxVal = val;
            maxIdx = c;
          }
        }

        if (maxIdx !== 0 && maxIdx !== lastIdx) {
          recognizedText += IDX2CHAR[maxIdx] || '';
        }
        lastIdx = maxIdx;
      }

      return this.parseCyrillicMath(recognizedText);
    } catch {
      return null;
    }
  }

  private parseCyrillicMath(text: string): number | null {
    const clean = text.toLowerCase().replace(/[^а-яўқғҳ0-9\+\-\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const tokens = clean.split(' ');

    let currentNum = 0;
    let numbers: number[] = [];
    let operator: '+' | '-' | null = null;

    for (const t of tokens) {
      if (t === '+' || t === '-') {
        if (currentNum > 0) {
          numbers.push(currentNum);
          currentNum = 0;
        }
        operator = t as '+' | '-';
      } else if (NUMBER_MAP[t] !== undefined) {
        currentNum += NUMBER_MAP[t];
      } else if (!isNaN(parseInt(t))) {
        if (currentNum > 0) {
          numbers.push(currentNum);
          currentNum = 0;
        }
        numbers.push(parseInt(t));
      }
    }
    if (currentNum > 0) numbers.push(currentNum);

    if (numbers.length >= 2 && operator) {
      return operator === '+' ? numbers[0] + numbers[1] : numbers[0] - numbers[1];
    }
    return null;
  }
}
