const translate = require('google-translate-api-x');
const { translateContent, cleanClipboardHtml } = require('../utils/translateContent');
const LANGUAGES = new Set(['en', 'fr', 'id', 'ru', 'es']);

function getVisibleTextLength(htmlOrText) {
  return String(htmlOrText || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim().length;
}

class TranslationController {
  static async translateText(req, res) {
    try {
      const { text, source = 'en', targets = ['fr', 'id', 'ru', 'es'] } = req.body;
      if (typeof text !== 'string' || !text.trim()) {
        return res.status(400).json({ message: "text is required" });
      }
      const cleanedText = cleanClipboardHtml(text);
      const visibleLen = getVisibleTextLength(cleanedText);
      if (cleanedText.length > 500000 || visibleLen > 50000 || !LANGUAGES.has(source) || !Array.isArray(targets) ||
          !targets.length || targets.length > 5 || targets.some(t => !LANGUAGES.has(t))) {
        return res.status(400).json({ message: 'Bahasa atau panjang teks tidak valid' });
      }

      const results = {};
      const errors = {};
      
      // We can run these in parallel, retrying once per target on transient provider failure.
      const translationPromises = [...new Set(targets)].map(async (target) => {
        if (source === target) {
          results[target] = cleanedText;
          return;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            results[target] = await translateContent(cleanedText, source, target, translate);
            return;
          } catch (err) {
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 300));
              continue;
            }
            console.error(`Translation error for target ${target}:`, err);
            errors[target] = 'Terjemahan gagal. Silakan coba lagi.';
          }
        }
      });

      await Promise.all(translationPromises);
      
      const failed = Object.keys(errors).length;
      const succeeded = Object.keys(results).length;
      return res.status(succeeded ? 200 : 502).json({
        message: failed ? 'Sebagian atau seluruh terjemahan gagal' : 'Translation successful',
        status: failed ? (succeeded ? 'partial' : 'failed') : 'complete',
        translations: results,
        errors
      });
    } catch (error) {
      console.error("TRANSLATION_ERROR", error);
      return res.status(500).json({ message: "Terjadi kesalahan server saat translasi" });
    }
  }
}

module.exports = TranslationController;
