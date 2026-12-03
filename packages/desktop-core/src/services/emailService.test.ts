import assert from 'node:assert/strict';
import test from 'node:test';
import { composeEmailBodies, extractSignatureHtml, signatureHtmlToText } from './emailService';

const signatureFile = `<!doctype html>
<html lang="de">
<head><meta charset="utf-8"><title>E-Mail-Signatur</title></head>
<body style="margin:0">
<!-- Hinweis zum Kopieren -->
<table><tr><td>
  <div>Erika Muster</div>
  <div>Inhaberin, Muster &amp; Co</div>
  <div><a href="mailto:info@example.com">info@example.com</a><span>&nbsp;·&nbsp;</span><a href="https://example.com/">example.com</a></div>
  <div>Hauptstraße 1, 12345 Musterstadt</div>
</td></tr></table>
</body>
</html>`;

test('a pasted HTML file is reduced to its body content', () => {
  const html = extractSignatureHtml(signatureFile);
  assert.ok(html.startsWith('<table>'));
  assert.ok(!html.includes('<title>'));
  assert.ok(!html.includes('<!--'));
  assert.ok(!/<\/?(html|body|head)\b/i.test(html));
});

test('the signature gets a readable text version', () => {
  assert.equal(
    signatureHtmlToText(signatureFile),
    'Erika Muster\nInhaberin, Muster & Co\ninfo@example.com · example.com\nHauptstraße 1, 12345 Musterstadt',
  );
});

test('signature goes below the message in both parts', () => {
  const bodies = composeEmailBodies({ text: 'Guten Tag,\n\nanbei <Rechnung>.', signatureHtml: signatureFile });
  assert.ok(bodies.text.startsWith('Guten Tag,\n\nanbei <Rechnung>.\n\n-- \nErika Muster\n'));
  assert.ok(bodies.html.startsWith('<div>Guten Tag,<br><br>anbei &lt;Rechnung&gt;.</div>'));
  assert.ok(bodies.html.endsWith('</table>'));
});

test('without a signature the mail stays as before', () => {
  assert.deepEqual(composeEmailBodies({ text: 'Hallo\nWelt', signatureHtml: '  ' }), { text: 'Hallo\nWelt', html: 'Hallo<br>Welt' });
});
