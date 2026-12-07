# Copy capture (`/api/clips`)

Whatever you copy on any page can land in Files → **Clips**, one Markdown file per copy (the source link, the time,
the text, and the HTML as text). The route is `mcp/app/api/clips/route.ts`.

1. Settings → Claude & API → Upload keys → make one (`vbup_…`). It can only save files; revoke it there any time.
2. Paste this into the browser console on the page you're reading (it stops when the tab reloads):

```js
(() => {
  const targetUrl = 'https://voiceboxstudio.pages.dev/api/clips';
  const key = 'vbup_PASTE_YOUR_UPLOAD_KEY';

  const onCopy = async () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const container = document.createElement('div');
    for (let i = 0; i < sel.rangeCount; i++) container.appendChild(sel.getRangeAt(i).cloneContents());
    const payload = { sourceUrl: location.href, text: sel.toString(), html: container.innerHTML, copiedAt: new Date().toISOString() };
    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
      });
      console.log('✅ Clip saved:', res.status, await res.json());
    } catch (err) {
      console.error('❌ Clip failed:', err);
    }
  };

  document.addEventListener('copy', onCopy);
  window.stopAutoSend = () => { document.removeEventListener('copy', onCopy); console.log('🛑 Auto-send stopped'); };
  console.log('👂 Listening for copies... (run stopAutoSend() to stop)');
})();
```

Limits: text up to 200k characters, HTML up to 1 MB, 1.5 MB per request. Sites with a strict Content-Security-Policy
(`connect-src`) block the fetch from their console; nothing on our side can change that.

Why Markdown and not an `.html` file: a page's markup served from the studio's own address would run as the studio.
