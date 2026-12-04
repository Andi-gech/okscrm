# Telegram Web integration

The renderer uses a dedicated persistent Electron session partition for each account. Telegram authentication is performed by the user in Telegram Web.

Telegram does not document a stable public API for reading its internal IndexedDB stores, identifying archived chats, or receiving message events. The preload bridge therefore uses best-effort DOM and URL observations only. It intentionally does not claim reliable archive detection, sender attribution, or full message coverage. A future production integration should use a Telegram-approved Bot API or a properly authorized Telegram client integration rather than depending on private Web internals.

The current `preload-telegram.ts` is a reference bridge and needs to be bundled as the preload for each Telegram `WebContentsView` in a production packaging pass. Keep the app's account ownership, consent, and privacy controls in place.
