'use strict';

/**
 * ocr-captcha-solver
 * ------------------
 * OCR CAPTCHA solver for Node.js.
 * Powered by tesseract.js (OCR) + jimp (image preprocessing).
 *
 * Author : Sagar Biswas
 * Repo   : https://github.com/sagar040/ocr-captcha-solver
 * License: MIT
 */

const { createWorker } = require('tesseract.js');
const axios = require('axios');
const JimpModule = require('jimp');

// Support both Jimp v0.x and v1.x exports
const Jimp = JimpModule.Jimp || JimpModule;

const DEFAULT_WHITELIST = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Inspects the buffer header to verify whether it is a valid image binary.
 * @param {Buffer} buffer
 * @returns {{ valid: boolean, format: string, size: number }}
 */
function inspectImageBuffer(buffer) {
  if (!buffer || buffer.length < 4) {
    return { valid: false, format: 'unknown', size: buffer ? buffer.length : 0 };
  }

  const hex = buffer.slice(0, 4).toString('hex').toUpperCase();
  let format = 'unknown';

  if (hex.startsWith('89504E47')) format = 'PNG';
  else if (hex.startsWith('FFD8FF')) format = 'JPEG';
  else if (hex.startsWith('47494638')) format = 'GIF';
  else if (hex.startsWith('52494646')) format = 'WEBP/RIFF';
  else if (hex.startsWith('424D')) format = 'BMP';
  else if (hex.startsWith('3C21444F') || hex.startsWith('3C68746D')) format = 'HTML (Error Page)';

  return {
    valid: format !== 'unknown' && format !== 'HTML (Error Page)',
    format,
    size: buffer.length
  };
}

/**
 * Normalizes any input format (Buffer, ArrayBuffer, Axios response, binary string, Base64, or URL)
 * into a valid binary Buffer.
 * @param {*} input
 * @returns {Promise<Buffer>}
 */
async function normalizeInput(input) {
  if (!input) {
    throw new Error('[OCR Error] No image input was provided.');
  }

  // 1. Full Axios response object
  if (typeof input === 'object' && input.data) {
    input = input.data;
  }

  // 2. URL string
  if (typeof input === 'string' && (input.startsWith('http://') || input.startsWith('https://'))) {
    const res = await axios.get(input, {
      responseType: 'arraybuffer',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });
    return Buffer.from(res.data);
  }

  // 3. Data URL or raw binary string
  if (typeof input === 'string') {
    if (input.startsWith('data:image')) {
      const base64Data = input.split(',')[1];
      return Buffer.from(base64Data, 'base64');
    }
    return Buffer.from(input, 'binary');
  }

  // 4. ArrayBuffer / TypedArray
  if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    return Buffer.from(input);
  }

  // 5. Node Buffer
  if (Buffer.isBuffer(input)) {
    return input;
  }

  throw new Error(`[OCR Error] Unsupported image input type: ${typeof input}`);
}

/**
 * Preprocesses a raw image buffer using Jimp to optimize Tesseract OCR accuracy.
 *
 * Pipeline:
 *  - Grayscale conversion
 *  - Contrast enhancement
 *  - Background auto-inversion (dark → light)
 *  - Luminance binarization / thresholding
 *  - Image upscaling
 *  - Quiet-zone border padding
 *
 * @param {Buffer} buffer
 * @param {Object} [options]
 * @param {number} [options.scale=2.5]
 * @param {number} [options.contrast=0.4]
 * @param {number|null} [options.threshold=140]
 * @param {boolean} [options.autoInvert=true]
 * @param {number} [options.padding=16]
 * @param {boolean} [options.debug=false]
 * @returns {Promise<Buffer>} Preprocessed PNG buffer
 */
async function preprocessCaptcha(buffer, options = {}) {
  const {
    scale = 2.5,
    contrast = 0.4,
    threshold = 140,
    autoInvert = true,
    padding = 16,
    debug = false
  } = options;

  const image = await Jimp.read(buffer);

  // 1. Grayscale
  image.greyscale();

  // 2. Contrast boost
  if (typeof contrast === 'number' && contrast !== 0) {
    image.contrast(contrast);
  }

  // 3. Auto-invert dark backgrounds
  if (autoInvert) {
    let totalLuminance = 0;
    let sampleCount = 0;
    const w = image.bitmap.width;
    const h = image.bitmap.height;

    for (let x = 0; x < w; x += 2) {
      const topPx = Jimp.intToRGBA(image.getPixelColor(x, 0));
      const btmPx = Jimp.intToRGBA(image.getPixelColor(x, h - 1));
      totalLuminance += (topPx.r + topPx.g + topPx.b) / 3;
      totalLuminance += (btmPx.r + btmPx.g + btmPx.b) / 3;
      sampleCount += 2;
    }

    const avgLuminance = totalLuminance / (sampleCount || 1);
    if (avgLuminance < 128) {
      if (debug) console.log(`    [Jimp] Dark background detected (Luminance: ${Math.round(avgLuminance)}). Inverting...`);
      image.invert();
    }
  }

  // 4. Binarize
  if (threshold !== null && typeof threshold === 'number') {
    image.scan(0, 0, image.bitmap.width, image.bitmap.height, function (x, y, idx) {
      const r = this.bitmap.data[idx];
      const g = this.bitmap.data[idx + 1];
      const b = this.bitmap.data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const val = lum < threshold ? 0 : 255;

      this.bitmap.data[idx] = val;
      this.bitmap.data[idx + 1] = val;
      this.bitmap.data[idx + 2] = val;
    });
  }

  // 5. Upscale
  if (scale && scale !== 1) {
    const targetW = Math.round(image.bitmap.width * scale);
    const targetH = Math.round(image.bitmap.height * scale);
    image.resize(targetW, targetH);
  }

  // 6. Border padding
  if (padding > 0) {
    const paddedW = image.bitmap.width + padding * 2;
    const paddedH = image.bitmap.height + padding * 2;
    const background = new Jimp(paddedW, paddedH, 0xFFFFFFFF);
    background.composite(image, padding, padding);

    const mime = Jimp.MIME_PNG || 'image/png';
    return typeof background.getBufferAsync === 'function'
      ? await background.getBufferAsync(mime)
      : await background.getBuffer(mime);
  }

  const mime = Jimp.MIME_PNG || 'image/png';
  return typeof image.getBufferAsync === 'function'
    ? await image.getBufferAsync(mime)
    : await image.getBuffer(mime);
}

/**
 * Detects text from CAPTCHA image data with automated Jimp preprocessing,
 * multi-pass OCR recognition, and validation fallbacks.
 *
 * Supported signatures:
 *   detectCaptcha(image)
 *   detectCaptcha(image, 5)
 *   detectCaptcha(image, 5, '0123456789')
 *   detectCaptcha(image, { expectedLength: 5, preprocess: true, scale: 2.5 })
 *
 * @param {*} imageData - Buffer | ArrayBuffer | string | Axios response
 * @param {number|string|Object|null} [expectedLengthOrOptions=null]
 * @param {string} [charWhitelist=DEFAULT_WHITELIST]
 * @param {Object} [options={}]
 * @returns {Promise<string>} Cleaned, whitelisted text
 */
async function detectCaptcha(imageData, expectedLengthOrOptions = null, charWhitelist = DEFAULT_WHITELIST, options = {}) {
  // Normalize flexible arguments
  let expectedLength = expectedLengthOrOptions;
  let finalWhitelist = charWhitelist;
  let opts = options;

  if (typeof expectedLengthOrOptions === 'object' && expectedLengthOrOptions !== null) {
    opts = expectedLengthOrOptions;
    expectedLength = opts.expectedLength ?? null;
    finalWhitelist = opts.charWhitelist ?? DEFAULT_WHITELIST;
  } else if (typeof expectedLengthOrOptions === 'string') {
    finalWhitelist = expectedLengthOrOptions;
    expectedLength = null;
  }

  const debug = opts.debug ?? true;
  const psm = opts.psm ?? '8';
  const usePreprocessing = opts.preprocess ?? true;

  if (debug) console.log('\n--- [CAPTCHA OCR DEBUG START] ---');

  // 1. Normalize + inspect
  const rawBuffer = await normalizeInput(imageData);
  const inspection = inspectImageBuffer(rawBuffer);

  if (debug) {
    console.log(`[1] Input Buffer Size: ${inspection.size} bytes`);
    console.log(`[2] Detected Format:   ${inspection.format}`);
  }

  if (inspection.format === 'HTML (Error Page)') {
    throw new Error('[OCR Error] Received HTML text instead of an image. Ensure Axios has responseType: "arraybuffer".');
  }

  if (inspection.size === 0) {
    throw new Error('[OCR Error] Received an empty 0-byte buffer. The server may have blocked the request.');
  }

  // 2. Preprocess
  let ocrBuffer = rawBuffer;
  if (usePreprocessing) {
    try {
      if (debug) console.log('[3] Running Jimp image preprocessing pipeline...');
      ocrBuffer = await preprocessCaptcha(rawBuffer, {
        scale: opts.scale ?? 2.5,
        contrast: opts.contrast ?? 0.4,
        threshold: opts.threshold ?? 140,
        autoInvert: opts.autoInvert ?? true,
        padding: opts.padding ?? 16,
        debug
      });
      if (debug) console.log(`    [Jimp] Preprocessed buffer size: ${ocrBuffer.length} bytes`);
    } catch (jimpErr) {
      if (debug) console.warn(`    [!] Jimp preprocessing warning: ${jimpErr.message}. Falling back to raw buffer.`);
      ocrBuffer = rawBuffer;
    }
  }

  let worker = null;

  try {
    if (debug) console.log('[4] Initializing Tesseract worker...');
    worker = await createWorker('eng', 1, {
      logger: debug ? (m) => console.log(`    [Tesseract] ${m.status}: ${Math.round((m.progress || 0) * 100)}%`) : undefined
    });

    // Pass 1: preprocessed + whitelist + configured PSM
    await worker.setParameters({
      tessedit_char_whitelist: finalWhitelist,
      tessedit_pageseg_mode: psm
    });

    let result = await worker.recognize(ocrBuffer);
    let rawText = (result.data.text || '').trim();

    // Pass 2: fallback to PSM 7 (single line)
    if (!rawText) {
      if (debug) console.log('[!] Pass 1 yielded empty text. Retrying with tolerant Line Mode (PSM 7)...');
      await worker.setParameters({
        tessedit_char_whitelist: '',
        tessedit_pageseg_mode: '7'
      });
      result = await worker.recognize(ocrBuffer);
      rawText = (result.data.text || '').trim();
    }

    // Pass 3: fallback to raw image
    if (!rawText && usePreprocessing) {
      if (debug) console.log('[!] Preprocessed attempt failed. Retrying on original unprocessed image...');
      await worker.setParameters({
        tessedit_char_whitelist: finalWhitelist,
        tessedit_pageseg_mode: '7'
      });
      result = await worker.recognize(rawBuffer);
      rawText = (result.data.text || '').trim();
    }

    if (debug) {
      console.log(`[5] OCR Raw Output:    "${rawText.replace(/\n/g, '\\n')}"`);
      console.log(`[6] Confidence Score:  ${result.data.confidence}%`);
    }

    // Filter text using whitelist
    const escapedWhitelist = finalWhitelist.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
    const filterRegex = new RegExp(`[^${escapedWhitelist}]`, 'g');
    const cleanText = rawText.replace(filterRegex, '').trim();

    if (debug) {
      console.log(`[7] Sanitized Text:    "${cleanText}"`);
      if (expectedLength !== null) {
        const matches = cleanText.length === expectedLength;
        console.log(`[8] Length Validation: ${cleanText.length}/${expectedLength} (${matches ? 'PASSED' : 'MISMATCH'})`);
      }
      console.log('--- [CAPTCHA OCR DEBUG END] ---\n');
    }

    return cleanText;
  } finally {
    if (worker) {
      await worker.terminate();
    }
  }
}

module.exports = {
  detectCaptcha,
  preprocessCaptcha,
  DEFAULT_WHITELIST
};
