# @usesequential/browser

The [Sequential](https://www.usesequential.com) browser SDK as an npm package: product analytics and session replay
from one call. The code is `sequential.js`, the file that the Sequential script tag loads, with the same behaviour.

- Page views, clicks, form submits, rage clicks and dead clicks, recorded automatically.
- Session replay, when replay is on for your project. The SDK loads the recorder from your ingest host.
- `identify`, `account`, custom events and errors.
- Consent: start opted out, and nothing is stored on the device until `optIn()`.
- No dependencies. ES modules and CommonJS. Types included. Safe to import in server-rendered apps.

## Install

```bash
npm install @usesequential/browser
```

You need the project's **sequential** key (`sq_sequential_…`) and the API host, `https://api.usesequential.com`:

- **You have a Sequential project:** copy them from **Setup** in Sequential.
- **No account yet (for example, a coding agent installing this for someone):** create a trial with one call. No
  account is needed. The answer's `ingest_key` is the key; the person claims the trial from an email within 72 hours.
  Until then, the trial accepts events only from `localhost`.

  ```bash
  curl -X POST https://api.usesequential.com/api/agent/provision \
    -H 'content-type: application/json' \
    -d '{"owner_email": "person@example.com", "platform": "web"}'
  ```

  Details: [Let your agent set up a trial](https://www.usesequential.com/docs/agent-trial).

## Start it

Call `init()` once, in the browser, as early as you can:

```ts
import { init } from '@usesequential/browser';

const sequential = init({
  key: 'sq_sequential_…',
  api: 'https://api.usesequential.com',
  release: 'web@2.14.1', // optional: your app's build, on every event
});

sequential.identify(user.id, { email: user.email });
sequential.capture('checkout_started', { plan: 'pro' });
```

`init()` also sets `window.sequential`, the same object, so code written for the script tag works.

- **Server rendering.** Importing the package does nothing. Without a window, `init()` returns an object whose
  methods do nothing. Call it from client code: in SvelteKit in `onMount` or a `+layout.svelte` browser block, in
  Next.js in a client component's `useEffect`.
- **Call it once.** A second `init()` returns the running SDK and writes a warning to the console.
- **Not with the script tag.** Use the package or the tag, not both. If the tag already loaded the SDK, `init()`
  returns that SDK and does not read its options. If the tag's install snippet ran first, `init()` sends the calls
  that it queued.

## Options

| Option | Same as the tag's | |
|---|---|---|
| `key` | `data-key` | Required. |
| `api` | `data-api` | Required. |
| `release` | `data-release` | 1 to 64 printable ASCII characters. |
| `optOut: true` | `data-opt-out` | Start opted out. |
| `autocapture: false` | `data-autocapture="false"` | No automatic page views, clicks or form submits. |
| `identityText: false` | `data-identity-text="off"` | No check for the signed-in person's name and email in click text. |
| `contextCookieDomain` | `data-context-cookie-domain` | `Domain=` for the context cookie `__sq_ctx`. |
| `cookie: false` | `data-cookie="off"` | No visitor cookie: each subdomain keeps its own visitor id. |
| `cookieDomain` | `data-cookie-domain` | `Domain=` for the visitor cookie (`__sq_id_` and your project's code). |

Without `key` and `api`, `init()` writes one error to the console and sends nothing.

## Consent

For a site that waits for consent, start opted out and call `optIn()` when the visitor agrees:

```ts
const sequential = init({ key: 'sq_sequential_…', api: 'https://api.usesequential.com', optOut: true });
consentBanner.onAccept(() => sequential.optIn());
```

Before opt-in, and while a visitor is opted out, the SDK stores no id, no session value and no cookie on the device.
With `optOut: true`, it stores nothing at all. If the page also loads the recorder with its own script tag, put
`data-opt-out` on that tag too, or remove it. `optOut()` deletes the ids that the SDK stored and keeps one key,
`__sq_opt`, that holds only the visitor's choice, so the opt-out stays in force on the next pages. `optIn()` deletes
it.

## The visitor cookie

From version 1.1.0, the SDK keeps the visitor's anonymous id in a first-party cookie on your site's own domain, named `__sq_id_` and an 8-character code for your project, so a visitor who moves between your subdomains counts as one person. It lasts 13 months from when the id was made. Safari keeps it for up to 7 days. Every subdomain of that domain receives it, also a subdomain that another company hosts for you. List it with your analytics cookies. To keep a separate id on each subdomain, pass `cookie: false`. See https://www.usesequential.com/docs/sequential#the-visitor-cookie.

## Methods

`capture(name, props)`, `identify(userId, props)`, `account(id, traits)`, `register(props)`, `unregister(name)`,
`reset()`, `optOut()`, `optIn()`, `captureException(error, props)` and `flush()`. Names that start with `$` are
reserved, and `capture()` throws on them.

Full documentation: https://www.usesequential.com/docs/browser-npm and https://www.usesequential.com/docs/sequential.

## Licence

MIT
