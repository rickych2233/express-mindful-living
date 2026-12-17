const { parseFragment, serialize } = require('parse5');

const MAX_CHUNK_CHARS = 4000;
const MAX_BATCH_NODES = 40;
const MAX_BATCH_CHARS = 10000;
const CLIPBOARD_DATA_ATTR = /^data-(?:buffer|metadata|sheets-[a-z0-9_-]*|pm-slice|ccp-[a-z0-9_-]*|contrast)$/i;

function cleanClipboardHtml(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/<p>\s*<google-sheets-html-origin[^>]*>[\s\S]*?<\/google-sheets-html-origin>\s*<\/p>/gi, '')
    .replace(/<google-sheets-html-origin[^>]*>[\s\S]*?<\/google-sheets-html-origin>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\sdata-(?:buffer|metadata|sheets-[a-z0-9_-]*|pm-slice|ccp-[a-z0-9_-]*|contrast)=(["'])[\s\S]*?\1/gi, '');
}

function splitLongSegment(str, maxLen = MAX_CHUNK_CHARS) {
  if (str.length <= maxLen) return [str];
  const chunks = [];
  let remaining = str;
  while (remaining.length > maxLen) {
    let splitIdx = -1;
    const slice = remaining.slice(0, maxLen);
    for (const sep of ['\n', '. ', '! ', '? ', '; ', ', ', ' ']) {
      const idx = slice.lastIndexOf(sep);
      if (idx >= Math.floor(maxLen * 0.3)) {
        splitIdx = idx + sep.length;
        break;
      }
    }
    if (splitIdx <= 0) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

async function translateSegments(segments, source, target, translate) {
  if (
    segments.length <= MAX_BATCH_NODES &&
    segments.every((s) => s.length <= MAX_CHUNK_CHARS) &&
    segments.reduce((sum, s) => sum + s.length, 0) <= MAX_BATCH_CHARS
  ) {
    const results = await translate(segments, { from: source, to: target });
    if (!Array.isArray(results) || results.length !== segments.length) {
      throw new Error('Incomplete translation');
    }
    return results.map((r) => {
      const value = r?.text;
      if (typeof value !== 'string' || !value.trim()) throw new Error('Empty translation');
      return value;
    });
  }

  const expanded = [];
  const mapping = [];
  for (const seg of segments) {
    const parts = splitLongSegment(seg, MAX_CHUNK_CHARS);
    const indices = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed) {
        indices.push(expanded.length);
        expanded.push(trimmed);
      }
    }
    mapping.push(indices);
  }

  const translatedExpanded = new Array(expanded.length);
  let i = 0;
  while (i < expanded.length) {
    const batch = [];
    let batchChars = 0;
    const startIdx = i;
    while (
      i < expanded.length &&
      batch.length < MAX_BATCH_NODES &&
      (batch.length === 0 || batchChars + expanded[i].length <= MAX_BATCH_CHARS)
    ) {
      batch.push(expanded[i]);
      batchChars += expanded[i].length;
      i++;
    }
    const batchRes = await translate(batch, { from: source, to: target });
    if (!Array.isArray(batchRes) || batchRes.length !== batch.length) {
      throw new Error('Incomplete translation');
    }
    for (let j = 0; j < batch.length; j++) {
      const value = batchRes[j]?.text;
      if (typeof value !== 'string' || !value.trim()) throw new Error('Empty translation');
      translatedExpanded[startIdx + j] = value;
    }
  }

  return mapping.map((indices) => indices.map((idx) => translatedExpanded[idx]).join(' '));
}

// Translate only visible text. Tags, links, and media markers never reach
// the translation provider and retain their structure in every language.
async function translateContent(text, source, target, translate) {
  const cleanedInput = cleanClipboardHtml(text);
  if (!/<[a-z][\s\S]*>/i.test(cleanedInput)) {
    if (cleanedInput.length <= MAX_CHUNK_CHARS) {
      const result = await translate(cleanedInput, { from: source, to: target });
      if (!result || typeof result.text !== 'string' || !result.text.trim()) throw new Error('Empty translation');
      return result.text;
    }
    const parts = splitLongSegment(cleanedInput, MAX_CHUNK_CHARS);
    const out = [];
    for (const part of parts) {
      const result = await translate(part, { from: source, to: target });
      if (!result || typeof result.text !== 'string' || !result.text.trim()) throw new Error('Empty translation');
      out.push(result.text);
    }
    return out.join(' ');
  }
  const fragment = parseFragment(cleanedInput);
  const nodes = [];
  function visit(node) {
    if (Array.isArray(node.attrs)) {
      node.attrs = node.attrs.filter((a) => !CLIPBOARD_DATA_ATTR.test(a.name));
    }
    const attrs = Object.fromEntries((node.attrs || []).map(a => [a.name, a.value]));
    if (['script', 'style', 'code', 'pre', 'google-sheets-html-origin'].includes(node.tagName) ||
        (attrs.class || '').split(/\s+/).includes('media-embed')) return;
    if (node.nodeName === '#text' && node.value.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) nodes.push(node);
    if (Array.isArray(node.childNodes)) {
      node.childNodes = node.childNodes.filter(
        (child) => child.nodeName !== '#comment' && child.tagName !== 'google-sheets-html-origin'
      );
      for (const child of node.childNodes) visit(child);
      node.childNodes = node.childNodes.filter((child) => {
        if (child.tagName === 'span' && (!child.attrs || !child.attrs.length) && (!child.childNodes || !child.childNodes.length)) {
          return false;
        }
        return true;
      });
    }
  }
  visit(fragment);
  if (!nodes.length) return serialize(fragment);
  const segments = nodes.map(n => n.value.replace(/[\u200B-\u200D\uFEFF]/g, '').trim());
  const translatedValues = await translateSegments(segments, source, target, translate);
  nodes.forEach((node, index) => {
    const value = translatedValues[index];
    node.value = node.value.match(/^\s*/)[0] + value + node.value.match(/\s*$/)[0];
  });
  return serialize(fragment);
}

module.exports = { translateContent, cleanClipboardHtml };
